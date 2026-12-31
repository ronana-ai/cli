#!/usr/bin/env node

// `ronana`: the command line for Ronana. A thin client over the same remote MCP
// tools an agent uses, so every request runs the server's own validation,
// pricing, credit gates and rate limits. Nothing here prices or bills.
//
//   ronana auth login | logout | status
//   ronana account
//   ronana model list [filter] [--image|--video]
//   ronana model get <model>
//   ronana upload <file | https-url> | list
//   ronana generate create <model> --prompt "…" [--<field> value …] [--wait] [--out dir]
//   ronana generate cost <model> [same flags as create]
//   ronana generate get | wait <id> [--out dir]
//   ronana generate list [--image|--video] [--limit n]
//   ronana upscale <id | file | https-url> [--resolution r] [--model m] [--wait] [--out dir]
//   ronana folder list | add <folder> <id…>
//
// Answering the studio with your own AI (no credits):
//   ronana next [--app "name"]           a chat's loop: wait for one request, print it, exit
//   ronana reply <id> --file <f | ->     send that chat's answer
//   ronana push --file <f | ->           send cards to the open board (or a prompt to the composer)
//   ronana agent-tool <id|board> <tool>  an agent request's read-only lookups (board: for push)
//   ronana listen                        (discontinued) removes the old terminal listener

import { randomUUID } from "node:crypto";
import { constants, createWriteStream, existsSync, statSync } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { login, logout, readCredentials } from "./oauth.js";
import { callTool, remoteClient, ToolError, uploadFile, type Remote } from "./remote.js";
import { claimListener, holdsListenerLock } from "./lock.js";
import { describeStop, heartbeat, nextRequest, spawnHeartbeat } from "./next.js";
import { requestsDir } from "./paths.js";
import { connectWithRetry, listenerSession } from "./requests.js";
import { removeOldListener } from "./startup.js";
import { CLI_VERSION } from "./version.js";
import {
  buildInput,
  checkSpend,
  flag,
  has,
  isRemoteValue,
  libraryInput,
  listKind,
  parseArgs,
  readJsonArg,
  replaceLocalMedia,
  seconds,
  typeOf,
  type Args,
  type JsonSchema,
  type ModelContract,
} from "./input.js";

/** Detect the current AI harness from its environment when --app is omitted. */
function detectHarnessApp(env: Record<string, string | undefined> = process.env): string {
  if (env.CLAUDE_CODE_SESSION_ID) return "Claude Code";
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX || env.CODEX_CI) return "Codex";
  if (env.CURSOR_TRACE_ID || env.CURSOR_SESSION_ID) return "Cursor";
  if (env.GEMINI_CLI || env.GEMINI_CLI_SESSION_ID) return "Gemini CLI";
  return "MCP";
}

/** How often a waiting chat loop checks it still holds the listener lock. */
const LOCK_CHECK_MS = 2_000;

const HELP = `Usage: ronana <command>

Start
  auth login                    Sign in with your browser
  auth status | logout          Who is signed in; sign out
  account                       Plan and credits

Models
  model list [filter]           Models you can run (--image, --video)
  model get <model>             What a model takes, with its defaults

Generate
  generate create <model>       Make an image or video (costs credits)
  generate cost <model>         What it would cost (free, same flags)
  generate list                 Recent generations (--image, --video, --limit n)
  generate get <id>             Status and links
  generate wait <id…>           Wait for it to finish
  upscale <id|file|url>         Upscale a video (--resolution, --model)

Library
  upload <file|https-url>       Add a file, print its id
  upload list                   Your uploads
  library                       Everything, newest first (--kind, --source,
                                --folder, --favorites, --limit n, --all)
  folder list                   Your folders
  folder items <folder>         What is in one
  folder add <folder> <id…>     File items (makes the folder if missing)

Flags for generate
  --prompt "…"                  What to make
  --image, --video, --audio     Files to work from: a path, https URL or id. Repeatable
  --start-image, --end-image    First and last frame of a video
  --aspect-ratio, --resolution, --duration, --count, …
                                Any field \`model get\` lists
  --wait                        Wait for the result and print its link
  --out <dir>                   Wait, then download into <dir>
  --wait-timeout <time>         How long to wait: 600, 20m (default 10m)
  --input <json|@file.json>     The whole request as JSON
  --idempotency-key <key>       Resend safely: the same key bills once

  ronana generate create seedance-2.5 --prompt "a fox in snow" --out ./renders

Every command takes --json. Answer the studio with your own AI: ronana help studio
`;

const STUDIO_HELP = `Answer the studio with your own AI (Enhance, assistant, agent; no credits)

  next [--app "name"]           For any AI chat (Claude Code, Codex, Cursor, etc.):
                                wait for one request, save its files, print it, and exit
                                (background if your harness auto-wakes on exit, otherwise
                                foreground — never poll it in a loop; optional --max-wait <sec>)
  reply <id> --file <f|->       Send a chat's answer to a request (a JSON object)
  push --file <f|->             Unasked: { cards, message? } onto the open agent board
                                (each waits for Confirm), or { prompt } into the composer
  agent-tool <id> <tool>        An agent request's read-only lookups
                                (--input <json|@file.json>); id "board" for a push
                                (board list_models also prints card_schema)

One loop runs per account, on every device: a new one replaces it. With no
request it checks every ~4s for 15 minutes, every ~15s to an hour, then stops.
`;
const STUDIO_COMMANDS = new Set(["next", "reply", "push", "agent-tool"]);

// ── output ───────────────────────────────────────────────────────────────────

let JSON_OUT = false;
const print = (line = "") => process.stdout.write(`${line}\n`);
const note = (line: string) => {
  if (!JSON_OUT) process.stderr.write(`${line}\n`);
};
const emit = (data: unknown, human: () => void) =>
  JSON_OUT ? print(JSON.stringify(data, null, 2)) : human();

/** Rows in columns as wide as their widest value; the last one runs free, cut
 *  to the terminal's width so a row stays one line. */
function table(rows: string[][]) {
  const widths = (rows[0] ?? []).map((_, i) => Math.max(...rows.map((row) => row[i]!.length)));
  for (const row of rows) {
    const line = row
      .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!)))
      .join("  ")
      .trimEnd();
    const width = process.stdout.isTTY ? process.stdout.columns : 0;
    print(width && line.length > width ? `${line.slice(0, width - 1)}…` : line);
  }
}

// ── models ───────────────────────────────────────────────────────────────────

function describeField(name: string, schema: JsonSchema, required: boolean) {
  const type = typeOf(schema);
  const parts = [type === "array" ? `${typeOf(schema.items ?? {})}[]` : type];
  const choices = schema.enum ?? schema.items?.enum;
  if (choices) parts.push(choices.map(String).join("|"));
  if (schema.minimum !== undefined || schema.maximum !== undefined)
    parts.push(`${schema.minimum ?? ""}..${schema.maximum ?? ""}`);
  if (schema.default !== undefined) parts.push(`default ${JSON.stringify(schema.default)}`);
  const line = `  --${name.replaceAll("_", "-").padEnd(22)} ${parts.join("  ")}${required ? "  (required)" : ""}`;
  return schema.description ? `${line}\n${" ".repeat(27)}${schema.description}` : line;
}

/** Model names are lowercase; forgive the casing and a trailing slash. */
const modelId = (raw: string) => raw.trim().replace(/\/+$/, "").toLowerCase();

// ── generations ──────────────────────────────────────────────────────────────

interface Generation {
  id: string;
  kind: string;
  status: string;
  model: string;
  url: string | null;
  outputs: { id: string; url: string | null }[];
  error: { reason?: string; message?: string } | null;
  charged: boolean;
}
const TERMINAL = new Set(["completed", "failed", "canceled"]);

async function waitFor(remote: Remote, id: string, args: Args): Promise<Generation> {
  const timeoutMs = seconds(args, "wait_timeout", 600) * 1000;
  const intervalMs = Math.max(1, seconds(args, "wait_interval", 3)) * 1000;
  const deadline = Date.now() + timeoutMs;
  let last = "";
  for (;;) {
    let gen: Generation;
    const asked = Date.now();
    try {
      // The server holds the call until the job settles (up to 25s), so this
      // loop makes one request per 25s rather than one every few seconds.
      const wait_seconds = Math.max(0, Math.min(25, Math.floor((deadline - asked) / 1000)));
      gen = await callTool<Generation>(remote, "get_generation", { id, wait_seconds });
    } catch (error) {
      // A server answer (not found, no access) is final; anything else is the
      // connection, and the generation carries on without us.
      if (error instanceof ToolError) throw error;
      throw new Error(`${error instanceof Error ? error.message : String(error)}
${id} is still running. Resume with \`ronana generate wait ${id}\`.`);
    }
    if (gen.status !== last) {
      note(`${id}: ${gen.status}`);
      last = gen.status;
    }
    if (TERMINAL.has(gen.status)) return gen;
    if (Date.now() > deadline)
      throw new Error(
        `Still ${gen.status} after ${timeoutMs / 1000}s. Check later with \`ronana generate wait ${id}\`.`,
      );
    // A server that answered at once (an older one, or a short wait) still gets
    // the local pause, so the loop never spins.
    const left = intervalMs - (Date.now() - asked);
    if (left > 0) await new Promise((r) => setTimeout(r, left));
  }
}

const EXT_BY_TYPE: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
};

/** Make the --out folder just before a paid call, so one that cannot be made
 *  (a name the system forbids) stops it while it is free. */
async function makeOut(args: Args) {
  const out = flag(args, "out");
  if (!out) return;
  await mkdir(out, { recursive: true });
  await access(out, constants.W_OK);
}

async function download(gen: Generation, dir: string): Promise<string[]> {
  if (existsSync(dir) && !statSync(dir).isDirectory())
    throw new Error(`--out must be a folder; ${dir} is a file.`);
  await mkdir(dir, { recursive: true });
  const saved: string[] = [];
  for (const output of gen.outputs) {
    if (!output.url) continue;
    const response = await fetch(output.url);
    if (!response.ok || !response.body)
      throw new Error(`Download of ${output.id} failed (${response.status}).`);
    const type = response.headers.get("content-type")?.split(";")[0] ?? "";
    const urlExt = extname(new URL(output.url).pathname).toLowerCase();
    const ext = EXT_BY_TYPE[type] ?? (/^\.[a-z0-9]{1,5}$/.test(urlExt) ? urlExt : "");
    // The name comes from server data: keep it a plain file name inside `dir`.
    const file = join(dir, `${output.id.replace(/[^A-Za-z0-9_-]/g, "_")}${ext}`);
    await pipeline(Readable.fromWeb(response.body as never), createWriteStream(file));
    saved.push(file);
  }
  return saved;
}

/** Follow several jobs to the end. One that fails or outlasts the wait never
 *  costs the others: each finished result is still printed and saved. */
async function waitForAll(remote: Remote, ids: string[], args: Args) {
  if (ids.length === 1) return finish(await waitFor(remote, ids[0]!, args), args);
  const settled = await Promise.allSettled(ids.map((id) => waitFor(remote, id, args)));
  const out = flag(args, "out");
  const rows: Record<string, unknown>[] = [];
  for (const [i, result] of settled.entries()) {
    try {
      if (result.status === "rejected") throw result.reason;
      const gen = result.value;
      if (!JSON_OUT) await finish(gen, args);
      else {
        rows.push({ ...gen, ...(out ? { files: gen.status === "completed" ? await download(gen, out) : [] } : {}) });
        if (gen.status !== "completed") process.exitCode = 1;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (JSON_OUT) rows.push({ id: ids[i], error: { message } });
      else process.stderr.write(`${ids[i]}: ${message}\n`);
      process.exitCode = 1;
    }
  }
  if (JSON_OUT) print(JSON.stringify(rows, null, 2));
}

async function finish(gen: Generation, args: Args) {
  const out = flag(args, "out");
  const files = gen.status === "completed" && out ? await download(gen, out) : [];
  emit({ ...gen, ...(out ? { files } : {}) }, () => {
    if (gen.status === "completed") {
      if (files.length) files.forEach((f) => print(f));
      else gen.outputs.forEach((o) => o.url && print(o.url));
    } else if (gen.status === "failed") {
      print(`Failed: ${gen.error?.message ?? gen.error?.reason ?? "unknown error"}`);
      print(
        gen.charged
          ? "Credits were kept (the provider billed this attempt)."
          : "Credits were refunded.",
      );
    } else {
      print(`${gen.id}: ${gen.status}`);
    }
  });
  if (gen.status === "failed" || gen.status === "canceled") process.exitCode = 1;
}

// ── commands ─────────────────────────────────────────────────────────────────

async function withRemote<T>(fn: (remote: Remote) => Promise<T>): Promise<T> {
  const remote = await remoteClient();
  try {
    return await fn(remote);
  } finally {
    await remote.close().catch(() => null);
  }
}

/** A queued job: print its id, or with --wait / --out follow it to the end. */
async function queuedThenFinish(remote: Remote, queued: { id: string; ids?: string[] }, args: Args) {
  const ids = queued.ids ?? [queued.id];
  if (!has(args, "wait") && !has(args, "out")) {
    return emit(queued, () => {
      ids.forEach((id) => print(id));
      note(`Check it with \`ronana generate wait ${ids.join(" ")}\`.`);
    });
  }
  note(`Queued ${ids.join(", ")}.`);
  await waitForAll(remote, ids, args);
}

async function generateCommand(sub: string | undefined, args: Args) {
  const [target] = args.positional;
  if (sub === "list") {
    const kind = listKind(args);
    const limit = Number(flag(args, "limit") ?? 25);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new Error("--limit must be a whole number from 1 to 100.");
    const rows = await withRemote((r) =>
      callTool<{ id: string; status: string; kind?: string; model?: string; prompt?: string | null; created_at: string }[]>(
        r,
        "list_generations",
        { limit, ...(kind ? { kind } : {}) },
      ),
    );
    return emit(rows, () =>
      table(
        rows.map((g) => [
          g.id,
          g.status,
          g.kind ?? "",
          g.model ?? "",
          g.created_at.slice(0, 16).replace("T", " "),
          (g.prompt ?? "").replace(/\s+/g, " ").slice(0, 80),
        ]),
      ),
    );
  }
  if (sub !== undefined && !["create", "cost", "get", "wait"].includes(sub))
    throw new Error("Use generate create | cost | get | wait | list.");
  if (!target)
    throw new Error(
      `Usage: ronana generate ${sub ?? "create"} <${sub === "get" || sub === "wait" ? "id" : "model"}>`,
    );
  if (sub === "get") {
    const gen = await withRemote((r) => callTool<Generation>(r, "get_generation", { id: target }));
    return finish(gen, args);
  }
  if (sub === "wait")
    return withRemote((r) => waitForAll(r, args.positional, args));
  checkSpend(args, 1);

  await withRemote(async (remote) => {
    const contract = await callTool<ModelContract>(remote, "get_model", { id: modelId(target) });
    const input = await buildInput(contract, args);
    await replaceLocalMedia(contract, input, async (path) => {
      note(`Uploading ${basename(path)}…`);
      return (await uploadFile(remote, path)).id;
    });
    if (sub === "cost") {
      const quote = await callTool<{ credits?: number; available?: boolean; settings?: Record<string, unknown> }>(
        remote,
        "estimate_cost",
        { model: contract.id, input },
      );
      return emit(quote, () => {
        print(
          quote.available === false ? "This request cannot be priced." : `${quote.credits} credits`,
        );
        // The settings it would run at, defaults included.
        const settings = Object.entries(quote.settings ?? {});
        if (settings.length) note(settings.map(([k, v]) => `${k.replaceAll("_", " ")} ${v}`).join(", "));
      });
    }
    /* Always send a key. The server otherwise derives one from the JSON-RPC
       id, which restarts at the same value in every CLI process, so the same
       command run twice in ten minutes would return the first generation. */
    const idempotency_key = flag(args, "idempotency_key") ?? randomUUID();
    await makeOut(args);
    const queued = await callTool<{ id: string; ids?: string[] }>(remote, "generate", {
      model: contract.id,
      input,
      idempotency_key,
    });
    await queuedThenFinish(remote, queued, args);
  });
}

async function modelCommand(sub: string | undefined, args: Args) {
  if (sub === "list" || sub === undefined) {
    const kind = listKind(args);
    const filter = args.positional[0]?.toLowerCase();
    const models = (
      await withRemote((r) =>
        callTool<{ id: string; kind: string; name: string; best_for?: string }[]>(
          r,
          "list_models",
          kind ? { kind } : {},
        ),
      )
    ).filter(
      (m) =>
        !filter || m.id.toLowerCase().includes(filter) || m.name.toLowerCase().includes(filter),
    );
    return emit(models, () => {
      if (!models.length)
        note(
          filter
            ? `No models match "${args.positional[0]}".`
            : "No models are available on your plan.",
        );
      table(models.map((m) => [m.id, m.kind, m.name, m.best_for ?? ""]));
    });
  }
  if (sub !== "get") throw new Error("Use model list | get.");
  const id = args.positional[0];
  if (!id) throw new Error("Usage: ronana model get <model>");
  const contract = await withRemote((r) =>
    callTool<ModelContract>(r, "get_model", { id: modelId(id) }),
  );
  emit(contract, () => {
    print(`${contract.name}  (${contract.kind})`);
    print(contract.id);
    print();
    const required = new Set(contract.input_schema.required ?? []);
    for (const [name, schema] of Object.entries(contract.input_schema.properties ?? {}))
      print(describeField(name, schema, required.has(name)));
    if (contract.media_fields.length) {
      print();
      print(
        `Files (path, https URL or id): ${contract.media_fields.map((m) => `${m.field.replace(/\[\]$/, "")} (${m.kind})`).join(", ")}`,
      );
    }
    if (contract.priced_fields.length) print(`Priced by: ${contract.priced_fields.join(", ")}`);
  });
}

async function upscaleCommand(args: Args) {
  const [source] = args.positional;
  if (!source)
    throw new Error(
      "Usage: ronana upscale <gen_…|ref_… id | file | https-url> [--resolution 4k] [--out dir]",
    );
  checkSpend(args, 1, ["resolution", "model"]);
  await withRemote(async (remote) => {
    // A local file uploads first; an id or a URL goes as-is.
    const resolved = isRemoteValue(source)
      ? source
      : (note(`Uploading ${basename(source)}…`), (await uploadFile(remote, resolve(source))).id);
    await makeOut(args);
    const queued = await callTool<{ id: string }>(remote, "upscale", {
      source: resolved,
      ...(flag(args, "model") ? { model: flag(args, "model") } : {}),
      ...(flag(args, "resolution") ? { resolution: flag(args, "resolution") } : {}),
      idempotency_key: flag(args, "idempotency_key") ?? randomUUID(),
    });
    await queuedThenFinish(remote, queued, args);
  });
}

async function folderCommand(sub: string | undefined, args: Args) {
  if (sub === "list" || sub === undefined) {
    const folders = await withRemote((r) =>
      callTool<{ id: string; name: string; count: number }[]>(r, "list_folders"),
    );
    return emit(folders, () =>
      folders.forEach((f) => print(`${f.id.padEnd(28)} ${String(f.count).padStart(5)}  ${f.name}`)),
    );
  }
  if (sub === "items") {
    const [folder] = args.positional;
    if (!folder?.trim()) throw new Error("Usage: ronana folder items <folder>");
    return libraryCommand(args, folder);
  }
  if (sub !== "add") throw new Error("Use folder list | items | add.");
  const [folder, ...ids] = args.positional;
  if (!folder?.trim() || ids.length === 0)
    throw new Error("Usage: ronana folder add <folder> <id…>");
  if (folder.trim().length > 60) throw new Error("Folder names are at most 60 characters.");
  const filed = await withRemote((r) =>
    callTool<{ folder: { name: string }; filed: string[]; not_found?: string[] }>(
      r,
      "add_to_folder",
      { ids, folder, create: true },
    ),
  );
  emit(filed, () => {
    print(`Filed ${filed.filed.length} in "${filed.folder.name}".`);
    if (filed.not_found?.length) note(`Not found: ${filed.not_found.join(", ")}`);
  });
  if (filed.not_found?.length) process.exitCode = 1;
}

interface LibraryItem { id: string; kind: string; source: string; label: string }
/** --all stops here: a folder bigger than this is better read in pages. */
const LIBRARY_ALL_MAX = 1000;

/** One page of the library (or every page with --all, up to LIBRARY_ALL_MAX). */
async function libraryCommand(args: Args, folder?: string) {
  const input = libraryInput(args, folder);
  const all = has(args, "all");
  const items: LibraryItem[] = [];
  let capped = false;
  let next: string | null = null;
  await withRemote(async (r) => {
    let cursor: string | undefined;
    for (;;) {
      const page: { items: LibraryItem[]; next_cursor: string | null } = await callTool(r, "list_library", {
        ...input,
        ...(all ? { limit: 100 } : {}),
        ...(cursor ? { cursor } : {}),
      });
      items.push(...page.items);
      next = page.next_cursor;
      if (!all || !next) break;
      if (items.length >= LIBRARY_ALL_MAX) {
        capped = true;
        items.length = LIBRARY_ALL_MAX;
        break;
      }
      cursor = next;
    }
  });
  emit(items, () => {
    if (!items.length) return print(folder || input.folder ? "Nothing in this folder." : "Nothing in your library yet.");
    items.forEach((item) => print(`${item.id.padEnd(28)} ${item.kind.padEnd(6)} ${item.label}`));
    if (capped) note(`Stopped at ${LIBRARY_ALL_MAX} items. Narrow it with --kind or --source.`);
    else if (next && !all) note("More items: add --all to list every page.");
  });
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const takesSub =
    command === "auth" || command === "model" || command === "generate" || command === "folder";
  const args = parseArgs(rest, command);
  // The subcommand is the first word that is not a flag, wherever the flags
  // sit (`ronana generate --json list`, `ronana generate --help`).
  const sub = takesSub ? args.positional.shift() : undefined;
  JSON_OUT = has(args, "json");
  if (!command || ["help", "--help", "-h"].includes(command) || has(args, "help"))
    return void process.stdout.write(
      STUDIO_COMMANDS.has(command ?? "") || (command === "help" && args.positional[0] === "studio")
        ? STUDIO_HELP
        : HELP,
    );
  if (["version", "--version", "-v"].includes(command)) return print(CLI_VERSION);

  switch (command) {
    case "auth":
    case "login":
    case "logout":
    case "status": {
      const action = command === "auth" ? sub : command;
      if (action === "login") {
        await login(
          flag(args, "base_url") ?? process.env.RONANA_BASE_URL,
          !has(args, "no_browser"),
        );
        return print(`Signed in to ${readCredentials()!.baseUrl}.`);
      }
      if (action === "logout") {
        await logout();
        return print("Signed out.");
      }
      if (action === "status") {
        const credentials = readCredentials();
        if (!credentials)
          return emit({ signed_in: false, base_url: null }, () => print("Not signed in."));
        // Ask the server: a sign-in stored here may have been disconnected on
        // the website or have expired, and only the server knows.
        let email: string | undefined;
        const problem = await withRemote((r) =>
          callTool<{ email?: string }>(r, "get_account"),
        ).then(
          (account) => {
            email = account.email;
            return null;
          },
          (error: unknown) =>
            error instanceof ToolError
              ? null
              : error instanceof Error
                ? error.message
                : String(error),
        );
        return emit(
          {
            signed_in: problem === null,
            base_url: credentials.baseUrl,
            ...(email ? { email } : {}),
            ...(problem ? { error: problem } : {}),
          },
          () =>
            print(problem ?? `Signed in to ${credentials.baseUrl}${email ? ` as ${email}` : ""}.`),
        );
      }
      throw new Error("Use auth login | logout | status.");
    }
    case "account": {
      const account = await withRemote((r) =>
        callTool<{ email?: string; tier: string; credits: number }>(r, "get_account"),
      );
      return emit(account, () =>
        print(
          `${account.email ? `${account.email} · ` : ""}${account.credits} credits · ${account.tier} plan`,
        ),
      );
    }
    case "model":
    case "models":
      return modelCommand(command === "models" ? "list" : sub, args);
    case "upload": {
      const source = args.positional[0];
      if (!source) throw new Error("Usage: ronana upload <file | https-url>");
      if (source === "list" && !existsSync(resolve(source))) {
        args.flags.set("source", ["uploads"]);
        return libraryCommand(args);
      }
      if (/^http:\/\//i.test(source))
        throw new Error("Use an https:// link; plain http is not accepted.");
      const ref = await withRemote((r) =>
        /^https:\/\//i.test(source)
          ? callTool<{ id: string; kind: string; reused: boolean }>(r, "upload_reference", {
              url: source,
              filename: basename(new URL(source).pathname) || "upload",
            })
          : uploadFile(r, resolve(source)),
      );
      return emit(ref, () => print(ref.id));
    }
    case "generate":
      return generateCommand(sub, args);
    case "upscale":
      return upscaleCommand(args);
    case "folder":
    case "folders":
      return folderCommand(command === "folders" ? "list" : sub, args);
    case "library":
      return libraryCommand(args);
    case "next": {
      process.noDeprecation = true;
      // The detached "still working" helper a `next` run leaves behind.
      const beatFor = flag(args, "heartbeat");
      if (beatFor) return withRemote((r) => heartbeat(r, beatFor));
      // One loop per computer: the newest takes over.
      claimListener();
      const app = flag(args, "app")?.trim() || detectHarnessApp();
      const maxWaitRaw = flag(args, "max_wait");
      const maxWaitMs = maxWaitRaw !== undefined ? seconds(args, "max_wait", 0) * 1000 : undefined;
      // A newer chat's loop takes the lock without killing this one: while it
      // still waits, this loop stops and tells its chat why. (Once a request
      // is in hand it finishes; the server lets only the newest loop claim.)
      const watch = setInterval(() => {
        if (holdsListenerLock()) return;
        print(describeStop({ reason: "new-chat" }, app));
        process.exit(0);
      }, LOCK_CHECK_MS);
      const remote = await connectWithRetry((line) => process.stderr.write(`${line}\n`));
      try {
        const text = await nextRequest(
          remote,
          app,
          requestsDir(),
          listenerSession(),
          spawnHeartbeat,
          maxWaitMs,
        );
        clearInterval(watch);
        return print(text);
      } finally {
        clearInterval(watch);
        await remote.close().catch(() => null);
      }
    }
    case "reply": {
      const id = args.positional[0];
      const file = flag(args, "file");
      if (!id || !file) throw new Error("Usage: ronana reply <request id> --file <reply.json | ->");
      const body = await readJsonArg(file === "-" ? "-" : `@${resolve(file)}`, "The reply");
      await withRemote((r) => callTool(r, "reply", { ...body, id }));
      return print("Sent to the studio.");
    }
    case "push": {
      // No request to answer: the user asked in this chat. One call, no loop.
      const file = flag(args, "file");
      if (!file) throw new Error("Usage: ronana push --file <push.json | ->");
      const body = await readJsonArg(file === "-" ? "-" : `@${resolve(file)}`, "The push");
      delete body.id;
      const data = await withRemote((r) => callTool<{ board_waiting?: boolean | null; studio_waiting?: boolean | null }>(r, "reply", body));
      const toBoard = Array.isArray(body.cards) && body.cards.length > 0;
      const waiting = toBoard ? data?.board_waiting : data?.studio_waiting;
      return print(waiting === false
        ? `Saved, but no ${toBoard ? "agent board" : "studio tab"} has you picked right now: it shows up when one opens within 10 minutes.`
        : toBoard ? "Sent to the board. The cards wait for Confirm." : "Sent to the composer.");
    }
    case "agent-tool": {
      const [id, name] = args.positional;
      if (!id || !name)
        throw new Error(
          "Usage: ronana agent-tool <request id> <tool> [--input <json | @file.json>]",
        );
      const raw = flag(args, "input");
      const input = raw ? await readJsonArg(raw, "--input") : {};
      // "board": no request, the lookups a push's cards are checked with.
      const result = await withRemote((r) => callTool(r, "agent_tool", { ...(id === "board" ? {} : { id }), name, input }));
      return print(JSON.stringify(result, null, 2));
    }
    case "listen":
    case "chat": {
      // The terminal listener was discontinued: a chat's `next` loop answers
      // the studio now. Clean up what an older version left behind (a startup
      // entry, a listener still running), so it can never answer again.
      const removed = removeOldListener();
      if (removed) print("Removed the old Ronana listener from this computer.");
      print(
        'The terminal listener was discontinued. Your AI answers the studio from its own chat now: ask it to run `ronana next --app "<its name>"` as a background task.',
      );
      return;
    }
    default:
      throw new Error(`Unknown command "${command}". Run \`ronana --help\`.`);
  }
}

main().catch((error) => {
  if (error instanceof ToolError) {
    const { code, url, billing, field } = error.error as Record<string, unknown> & {
      billing?: { url?: string };
    };
    let message = String(error.error.message ?? "The request failed.");
    if (code === "MODEL_UNKNOWN")
      message = "This model is not available. Run `ronana model list` for the current names.";
    // Name the field the server refused, unless the message already does.
    else if (typeof field === "string" && !message.includes(field))
      message = `${field}: ${message}`;
    if (JSON_OUT)
      process.stdout.write(`${JSON.stringify({ ok: false, error: error.error }, null, 2)}\n`);
    else
      process.stderr.write(
        `${code ? `${code}: ` : ""}${message}${(billing?.url ?? url) ? `\n${billing?.url ?? url}` : ""}\n`,
      );
  } else {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  }
  process.exitCode = 1;
});
