// A studio request as the CLI's chat loop (`ronana next`) handles it: the one
// wait loop, the files a request leaves for the AI to read, and the old-file
// sweep.
//
// A request's long parts become files the AI reads once: the model's prompt
// guide and the user's project (each named by model / version, so a chat that
// already read one skips it), and every attached image, video and audio clip
// (downloaded, since a chat reads a local file more reliably than a link).
// They are temporary: the sweep removes them a day later.

import { randomUUID } from "node:crypto";
import {
  createWriteStream,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { extname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { callTool, remoteClient, ToolError, type Remote } from "./remote.js";
import { CLI_VERSION } from "./version.js";

/* ── the request, as the server describes it ───────────────────────────── */

export interface RequestReference {
  kind: "image" | "video" | "audio";
  /** What the user's prompt calls it: "image1" for @image1. */
  label: string;
  /** A signed link, valid for 15 minutes from when the request was read. */
  url?: string;
  duration_s?: number;
  target?: unknown;
}

export interface RequestProject {
  label: string;
  body: string;
  hash: string;
}

interface Common {
  id: string;
  instructions?: string;
  references?: RequestReference[];
  keep_alive?: string;
}
export interface EnhanceRequest extends Common {
  kind: "enhance";
  model: { id: string; name: string };
  draft: string;
  brief?: string;
  guide: string;
  max_chars: number;
  project?: RequestProject;
}
export interface AssistantRequest extends Common {
  kind: "assistant";
  model: { id: string; name: string };
  message: string;
  draft?: string;
  guide: string;
  max_chars: number;
  project?: RequestProject;
}
export interface AgentRequest extends Common {
  kind: "agent";
  messages: { role: string; content: string }[];
  context?: string;
  approval_mode: string;
  max_cards: number;
  card_schema: unknown;
  tools?: { name: string; description?: string; input_schema?: unknown }[];
  /** The finished videos on their board, in board order. */
  board_clips?: BoardClip[];
}

export interface BoardClip {
  /** clip1, clip2… in board order. */
  label: string;
  /** A signed link, valid for 15 minutes from when the request was read. */
  url?: string;
  duration_s?: number;
  prompt?: string;
}
export type StudioRequest = EnhanceRequest | AssistantRequest | AgentRequest;

/** The user's latest message on an agent board. */
export const lastUserMessage = (request: AgentRequest) =>
  request.messages.filter((m) => m.role === "user").at(-1)?.content ?? "";

/** What a reply holds for each kind, as the chat is shown it. */
export const REPLY_SHAPE: Record<StudioRequest["kind"], string> = {
  enhance: '{"prompt": "the rewritten prompt"}',
  assistant:
    '{"message": "your answer", "prompt": "a prompt for their composer, only if your answer has one"}',
  agent:
    '{"message": "what the user reads on their board", "cards": [ ...cards following card_schema in the request file ], "local_file": {"path": "only if you saved an edited video on this computer"}}',
};

/* ── waiting ────────────────────────────────────────────────────────────── */

/** A failure that retrying cannot fix: the sign-in ended, or the plan has no
 *  connected tools. Everything else (offline, a server hiccup) is retried. */
export function isFatal(error: unknown): boolean {
  if (error instanceof ToolError)
    return (
      error.error.code === "SCOPE_REQUIRED" ||
      error.error.code === "UNAUTHORIZED" ||
      error.error.code === "UPGRADE_REQUIRED"
    );
  return (
    error instanceof Error && /sign.?in|401|pricing|no ronana mcp endpoint/i.test(error.message)
  );
}

/** The least time between two empty waits: the server answers at once (not
 *  after holding) when its budget of held calls is spent. */
const IDLE_FLOOR_MS = 30_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One chat loop's session, as the server tells loops apart. ONE listens per
 *  account: a new id takes over and the older one stops. A quiet loop checks
 *  less often after 15 minutes and stops after an hour. `mode` is what the server expects on the wire. */
export interface ListenerSession {
  id: string;
  mode: "next";
  chatSession?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A fresh session for this process. A chat loop names its Claude Code chat
 *  (when it runs in one), so the studio can reopen that same chat later. */
export function listenerSession(
  env: Record<string, string | undefined> = process.env,
): ListenerSession {
  const chat = env.CLAUDE_CODE_SESSION_ID;
  return {
    id: randomUUID(),
    mode: "next",
    ...(chat && UUID.test(chat) ? { chatSession: chat } : {}),
  };
}

/** Connect, retrying while the network is not there yet. */
export async function connectWithRetry(log: (line: string) => void): Promise<Remote> {
  for (let backoff = 2_000; ; backoff = Math.min(60_000, backoff * 2)) {
    try {
      return await remoteClient();
    } catch (error) {
      if (isFatal(error)) throw error;
      log(
        `Can't reach Ronana yet (${error instanceof Error ? error.message : String(error)}). Retrying in ${backoff / 1000}s.`,
      );
      await new Promise((resolve) => setTimeout(resolve, backoff));
    }
  }
}

/** The server stopped this listener: another one started (`replaced`), or `idle`
 *  (no request for an hour). It never restarts itself. */
export class ListenerStopped extends Error {
  constructor(readonly reason: "replaced" | "idle") {
    super(
      reason === "idle"
        ? "Listening stopped: no requests for an hour."
        : "Listening stopped: another app or computer took over listening for this account.",
    );
  }
}

/** A newer CLI the server knows of, and the command that installs it. */
export interface CliUpdate {
  latest: string;
  command: string;
}

/** Hold `wait_for_requests` until a request arrives. A dropped connection is
 *  retried with backoff (reported through `onRetry`); a fatal one throws, and
 *  a stop throws ListenerStopped. Also returns the newest CLI the server
 *  reported, when this one is older. */
export async function waitForRequest(
  remote: Remote,
  app: string,
  session: ListenerSession,
  onRetry?: (error: unknown, waitMs: number) => void,
  maxWaitMs?: number,
): Promise<{ request: StudioRequest | null; update: CliUpdate | null; timedOut?: boolean }> {
  let backoff = 0;
  let update: CliUpdate | null = null;
  const deadline = maxWaitMs != null && maxWaitMs > 0 ? Date.now() + maxWaitMs : null;
  const args = {
    app,
    listener_id: session.id,
    mode: session.mode,
    cli_version: CLI_VERSION,
    ...(session.chatSession ? { chat_session: session.chatSession } : {}),
  };
  for (;;) {
    const asked = Date.now();
    if (deadline !== null && asked >= deadline) {
      return { request: null, update, timedOut: true };
    }
    const callArgs =
      deadline !== null
        ? { ...args, wait_seconds: Math.max(1, Math.min(45, Math.ceil((deadline - asked) / 1000))) }
        : args;
    let request: StudioRequest | null;
    try {
      let reported: CliUpdate | undefined;
      ({ request, update: reported } = await callTool<{
        request: StudioRequest | null;
        update?: CliUpdate;
      }>(remote, "wait_for_requests", callArgs));
      update = reported ?? null;
      backoff = 0;
    } catch (error) {
      if (error instanceof ToolError && error.error.code === "LISTENER_STOPPED") {
        throw new ListenerStopped(error.error.reason === "idle" ? "idle" : "replaced");
      }
      if (isFatal(error)) throw error;
      backoff = Math.min(30_000, backoff ? backoff * 2 : 2_000);
      onRetry?.(error, backoff);
      await sleep(backoff);
      continue;
    }
    if (request) return { request, update };
    if (deadline !== null && Date.now() >= deadline) {
      return { request: null, update, timedOut: true };
    }
    if (Date.now() - asked < IDLE_FLOOR_MS) {
      const wait = deadline !== null ? Math.min(IDLE_FLOOR_MS, Math.max(0, deadline - Date.now())) : IDLE_FLOOR_MS;
      if (wait > 0) await sleep(wait);
    }
  }
}

/* ── the files a request leaves ─────────────────────────────────────────── */

/** Request files (and each request's media folder) older than this go. */
export const KEEP_FILES_MS = 24 * 60 * 60 * 1000;
/** A downloaded reference larger than this is skipped (the AI keeps its link). */
export const MAX_REFERENCE_BYTES = 512 * 1024 * 1024;

export const safeName = (value: string) =>
  value
    .replace(/[^\w.-]+/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 120) || "_";

/** Remove what is older than a day. One entry that can't be removed (in use,
 *  no permission) never stops the rest. */
export function sweep(dir: string, now = Date.now()): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    try {
      const path = join(dir, name);
      if (now - statSync(path).mtimeMs > KEEP_FILES_MS)
        rmSync(path, { recursive: true, force: true });
    } catch {
      /* keep going */
    }
  }
}

const EXT_BY_TYPE: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/avif": ".avif",
  "image/heic": ".heic",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/mp4": ".m4a",
  "audio/ogg": ".ogg",
};

/** Download one reference into `dir`. Only https, capped in size; a failure
 *  leaves no partial file and returns null (the AI still has the link). */
export async function downloadReference(
  reference: RequestReference,
  dir: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  if (!reference.url || !/^https:\/\//i.test(reference.url)) return null;
  let file = "";
  try {
    const response = await fetchImpl(reference.url);
    if (!response.ok || !response.body) return null;
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > MAX_REFERENCE_BYTES) return null;
    const type = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
    const urlExt = extname(new URL(reference.url).pathname).toLowerCase();
    const ext = EXT_BY_TYPE[type] ?? (/^\.[a-z0-9]{1,5}$/.test(urlExt) ? urlExt : "");
    mkdirSync(dir, { recursive: true });
    file = join(dir, `${safeName(reference.label)}${ext}`);
    let seen = 0;
    const cap = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        seen += chunk.length;
        done(seen > MAX_REFERENCE_BYTES ? new Error("too large") : null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as never), cap, createWriteStream(file));
    return file;
  } catch {
    if (file)
      try {
        rmSync(file, { force: true });
      } catch {
        /* ignore */
      }
    return null;
  }
}

export interface RequestFiles {
  /** The request as JSON (without the guide and project text). */
  request: string;
  /** The model's prompt guide, one file per model. */
  guide?: string;
  /** The user's project, one file per version. */
  project?: string;
  /** Each attachment, with its local copy when the download worked. */
  references: { label: string; kind: string; file?: string; url?: string; duration_s?: number }[];
  /** The board's finished videos, with each local copy when the download worked. */
  clips?: { label: string; file?: string; duration_s?: number; prompt?: string }[];
}

/** Write a request's files into `dir` (sweeping old ones first). */
export async function saveRequestFiles(
  dir: string,
  request: StudioRequest,
  extra: Record<string, unknown> = {},
  fetchImpl: typeof fetch = fetch,
): Promise<RequestFiles> {
  mkdirSync(dir, { recursive: true });
  sweep(dir);
  const id = safeName(request.id);
  const { guide, project, ...rest } = request as StudioRequest & {
    guide?: string;
    project?: RequestProject;
  };
  const files: RequestFiles = { request: join(dir, `${id}.json`), references: [] };
  if (guide && "model" in request) {
    files.guide = join(dir, `guide-${safeName(request.model.id)}.md`);
    writeFileSync(files.guide, guide);
  }
  if (project) {
    files.project = join(dir, `project-${safeName(project.hash)}.md`);
    writeFileSync(files.project, `# ${project.label}\n\n${project.body}\n`);
  }
  // One at a time: a few files, and parallel downloads would only race the disk.
  for (const reference of request.references ?? []) {
    const file = await downloadReference(reference, join(dir, id), fetchImpl);
    files.references.push({
      label: reference.label,
      kind: reference.kind,
      ...(file ? { file } : reference.url ? { url: reference.url } : {}),
      ...(reference.duration_s != null ? { duration_s: reference.duration_s } : {}),
    });
  }
  // The board's videos, into their own folder so a clip can never share a
  // name with an attachment. Only a copy that downloaded is offered for editing.
  const boardClips = request.kind === "agent" ? (request.board_clips ?? []) : [];
  if (boardClips.length) {
    // Together: the chat waits on these before it sees the request at all.
    files.clips = await Promise.all(
      boardClips.map(async (clip) => {
        const file = await downloadReference({ kind: "video", label: clip.label, url: clip.url }, join(dir, id, "board"), fetchImpl);
        return {
          label: clip.label,
          ...(file ? { file } : {}),
          ...(clip.duration_s != null ? { duration_s: clip.duration_s } : {}),
          ...(clip.prompt ? { prompt: clip.prompt } : {}),
        };
      }),
    );
  }
  writeFileSync(
    files.request,
    JSON.stringify(
      {
        ...rest,
        ...(project ? { project: { label: project.label, file: files.project } } : {}),
        references: files.references,
        ...(files.clips ? { board_clips: files.clips } : {}),
        ...extra,
      },
      null,
      2,
    ),
  );
  return files;
}

/** The attachment lines an AI reads: each label with its local file, or its link. */
export function referenceLines(references: RequestFiles["references"]): string[] {
  return references.map((reference) => {
    const where = reference.file ?? reference.url ?? "(not available)";
    const length = reference.duration_s != null ? `, ${reference.duration_s}s` : "";
    return `  @${reference.label} (${reference.kind}${length}): ${where}`;
  });
}
