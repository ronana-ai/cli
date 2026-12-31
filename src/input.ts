// The CLI's input handling, kept free of any network or terminal I/O so it
// can be tested: argv parsing, and turning flags into a model's `input` using
// the contract `get_model` publishes.

import { existsSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export interface Args {
  positional: string[];
  flags: Map<string, string[]>;
  /** Flags given nothing, or an empty value (an unset shell variable). Only a
   *  yes/no field may stand alone. */
  bare: Set<string>;
}

const BOOLEAN_FLAGS = new Set([
  "json",
  "wait",
  "help",
  "no_browser",
  "favorites",
  "all",
]);
/** `model list --image` narrows a list, while `generate create m --image x.png`
 *  attaches a file: these take no value where there is nothing to attach to. */
const LIST_KIND_FLAGS = new Set(["image", "video"]);
const SUBCOMMANDS = new Set(["list", "get", "create", "cost", "wait"]);
const listsByKind = (command: string | undefined, argv: string[]) =>
  command === "models" ||
  ((command === "model" || command === "generate") &&
    argv.find((arg) => SUBCOMMANDS.has(arg)) === "list");
/** CLI options that are meaningless without a value. A model's own fields stay
 *  for `buildInput` to judge, since a bare `--sound` means true. */
const VALUE_FLAGS = new Set([
  "out",
  "input",
  "idempotency_key",
  "base_url",
  "wait_timeout",
  "wait_interval",
  "limit",
  "kind",
  "file",
  "app",
  "heartbeat",
  "model",
  "with",
  "command",
  "resolution",
  "folder",
  "source",
]);

export function parseArgs(argv: string[], command?: string): Args {
  const kindOnly = listsByKind(command, argv) ? LIST_KIND_FLAGS : null;
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  const bare = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h") {
      flags.set("help", ["true"]);
      continue;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = (eq > 0 ? arg.slice(2, eq) : arg.slice(2)).replaceAll("-", "_");
    let value: string;
    if (eq > 0) value = arg.slice(eq + 1);
    else if (!BOOLEAN_FLAGS.has(name) && !kindOnly?.has(name) && i + 1 < argv.length && !argv[i + 1]!.startsWith("--"))
      value = argv[++i]!;
    else if (VALUE_FLAGS.has(name))
      throw new Error(`--${name.replaceAll("_", "-")} needs a value.`);
    else {
      value = "true";
      bare.add(name);
    }
    if (!value.trim()) {
      // An empty --app means "work it out" and spends nothing.
      if (VALUE_FLAGS.has(name) && name !== "app") throw new Error(`--${name.replaceAll("_", "-")} needs a value.`);
      bare.add(name);
    }
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  return { positional, flags, bare };
}

export const flag = (args: Args, name: string) => args.flags.get(name)?.at(-1);
export const has = (args: Args, name: string) => args.flags.has(name);
const takeFlag = (args: Args, name: string) => {
  const v = flag(args, name);
  args.flags.delete(name);
  return v;
};

/** `--image` / `--video` (or `--kind image|video`) on a list command. */
export function listKind(args: Args): "image" | "video" | undefined {
  const kind = flag(args, "kind") ?? (has(args, "image") ? "image" : has(args, "video") ? "video" : undefined);
  if (has(args, "image") && has(args, "video")) return undefined;
  if (kind !== undefined && kind !== "image" && kind !== "video")
    throw new Error("--kind must be image or video.");
  return kind;
}

/** A length of time: seconds, or a number with s, m or h ("90", "20m"). */
export function seconds(args: Args, name: string, fallback: number): number {
  const raw = flag(args, name);
  if (raw === undefined) return fallback;
  const match = /^(\d+(?:\.\d+)?)(s|m|h)?$/i.exec(raw.trim());
  const value = match ? Number(match[1]) * { s: 1, m: 60, h: 3600 }[(match[2] ?? "s").toLowerCase() as "s" | "m" | "h"] : 0;
  if (value <= 0)
    throw new Error(`--${name.replaceAll("_", "-")} must be a positive number of seconds, or a time like 20m.`);
  return value;
}

/** Checks a paid command's own options BEFORE anything is sent, so a typo is
 *  never found out after the credits are spent. `words` is how many plain words
 *  the command takes; `fields`, where given, the only other flags it knows. */
export function checkSpend(args: Args, words: number, fields?: readonly string[]) {
  const extra = args.positional[words];
  if (extra !== undefined)
    throw new Error(
      `Unexpected "${extra}". Put text with spaces in quotes, and repeat a flag for each file (--image a.png --image b.png).`,
    );
  for (const name of fields ? args.flags.keys() : [])
    if (!fields!.includes(name) && (name === "input" || !RESERVED.has(name)))
      throw new Error(`Unknown option --${name.replaceAll("_", "-")}. This command takes ${fields!.map((f) => `--${f}`).join(", ")}.`);
  // The command's own options hold one value each; `buildInput` judges a model's.
  for (const [name, values] of args.flags)
    if (values.length > 1 && !BOOLEAN_FLAGS.has(name) && (RESERVED.has(name) || fields?.includes(name)))
      throw new Error(`--${name.replaceAll("_", "-")} was given more than once.`);
  seconds(args, "wait_timeout", 600);
  seconds(args, "wait_interval", 3);
  const out = flag(args, "out");
  if (out === undefined) return;
  let path = resolve(out);
  while (!existsSync(path)) {
    if (dirname(path) === path) throw new Error(`--out: ${path} does not exist.`);
    path = dirname(path);
  }
  if (!statSync(path).isDirectory()) throw new Error(`--out must be a folder; ${path} is a file.`);
}

/** `ronana library` / `ronana folder items` flags → list_library's input.
 *  `folder` may also come positionally (`folder items <name>`). */
export function libraryInput(args: Args, folder?: string): Record<string, unknown> {
  const kind = flag(args, "kind") ?? "all";
  if (!["all", "images", "videos", "audio"].includes(kind))
    throw new Error("--kind is images, videos or audio.");
  const source = flag(args, "source") ?? "all";
  if (!["all", "uploads", "generated"].includes(source))
    throw new Error("--source is uploads or generated.");
  const rawLimit = flag(args, "limit");
  const limit = rawLimit === undefined ? 50 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error("--limit is a whole number from 1 to 100.");
  const name = (folder ?? flag(args, "folder"))?.trim();
  if (name !== undefined && (name.length === 0 || name.length > 60))
    throw new Error("A folder is a name or id of 1 to 60 characters.");
  return {
    ...(name ? { folder: name } : {}),
    kind,
    source,
    favorites: has(args, "favorites"),
    limit,
  };
}

export interface JsonSchema {
  type?: string | string[];
  enum?: unknown[];
  default?: unknown;
  description?: string;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  minimum?: number;
  maximum?: number;
}
export interface ModelContract {
  id: string;
  kind: "image" | "video";
  name: string;
  input_schema: JsonSchema;
  media_fields: { field: string; kind: string; mask?: boolean }[];
  priced_fields: string[];
}

export const typeOf = (schema: JsonSchema) =>
  (Array.isArray(schema.type) ? schema.type.find((t) => t !== "null") : schema.type) ?? "string";

const RESERVED = new Set([
  "json",
  "wait",
  "out",
  "input",
  "wait_timeout",
  "wait_interval",
  "idempotency_key",
  "help",
]);
/** A URL (the server says which schemes it accepts) or a Ronana id. */
export const isRemoteValue = (v: string) =>
  /^https?:\/\//i.test(v) || /^(ref|img|gen)_[A-Za-z0-9]+$/.test(v);
const isLocalFile = (path: string) => existsSync(path) && statSync(path).isFile();

function coerce(field: string, raw: string, schema: JsonSchema | undefined): unknown {
  const type = schema ? typeOf(schema) : "string";
  if (type === "integer" || type === "number") {
    const n = Number(raw);
    if (!Number.isFinite(n) || (type === "integer" && !Number.isInteger(n)))
      throw new Error(`--${field} must be ${type === "integer" ? "a whole number" : "a number"}.`);
    return n;
  }
  if (type === "boolean") {
    if (raw !== "true" && raw !== "false") throw new Error(`--${field} must be true or false.`);
    return raw === "true";
  }
  if (type === "object") {
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`--${field} must be JSON.`);
    }
  }
  return raw;
}

/** One JSON object, from text. `what` names the source in the error. */
export function parseJsonObject(text: string, what: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${what} is not valid JSON.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(`${what} must be one JSON object, like {"key": "value"}.`);
  return parsed as Record<string, unknown>;
}

/** A JSON-object argument: inline, `@file.json`, or `-` for stdin. */
export async function readJsonArg(raw: string, what: string): Promise<Record<string, unknown>> {
  if (raw === "-") return parseJsonObject(readFileSync(0, "utf8"), what);
  if (!raw.startsWith("@")) return parseJsonObject(raw, what);
  const path = raw.slice(1);
  return parseJsonObject(
    await readFile(path, "utf8").catch(() => {
      throw new Error(`${what}: cannot read ${path}.`);
    }),
    what,
  );
}

async function readInputFlag(raw: string | undefined): Promise<Record<string, unknown>> {
  return raw ? readJsonArg(raw, "--input") : {};
}

/** A flag value written as a JSON array (`--images '["a","b"]'`), else null —
 *  so a plain value that merely starts with "[" stays a plain value. */
function jsonArray(raw: string): unknown[] | null {
  if (!raw.startsWith("[")) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Top-level media fields of one kind, for the --image/--video/--audio shorthands. */
function shorthandTarget(contract: ModelContract, kind: string): string | undefined {
  const fields = contract.media_fields
    .filter((m) => m.kind === kind && !m.mask)
    .map((m) => m.field.replace(/\[\]$/, ""))
    .filter((f) => !f.includes("."));
  return fields.length ? fields[0] : undefined;
}

export async function buildInput(
  contract: ModelContract,
  args: Args,
): Promise<Record<string, unknown>> {
  const input = await readInputFlag(takeFlag(args, "input"));
  const properties = contract.input_schema.properties ?? {};
  const kinds = ["image", "video", "audio"];
  const filled = new Set<string>();
  for (const [rawName, values] of args.flags) {
    if (RESERVED.has(rawName)) continue;
    let name =
      rawName in properties
        ? rawName
        : rawName.replaceAll("_", "-") in properties
          ? rawName.replaceAll("_", "-")
          : rawName;
    if (kinds.includes(name) && !(name in properties))
      name = shorthandTarget(contract, name) ?? name;
    const schema = properties[name];
    if (!schema) {
      throw new Error(
        `${contract.id} has no field "${rawName}". Fields: ${Object.keys(properties).join(", ")}.`,
      );
    }
    // `--negative-prompt ""` is the one empty value that means what it says:
    // nothing to avoid. An empty prompt would run a job nobody described.
    const cleared = name === "negative_prompt" && !values.at(-1)!.trim();
    if (args.bare.has(rawName) && typeOf(schema) !== "boolean" && !cleared)
      throw new Error(`--${rawName.replaceAll("_", "-")} needs a value.`);
    if (typeOf(schema) === "array") {
      const items = values.flatMap((v) => jsonArray(v) ?? [coerce(name, v, schema.items)]);
      input[name] = [...(Array.isArray(input[name]) ? (input[name] as unknown[]) : []), ...items];
    } else {
      // Two values for a field that holds one, from one flag repeated or from
      // two that mean the same field here (--image, --start-image): keeping
      // either would run, and charge for, something else than was typed.
      if (values.length > 1 || filled.has(name))
        throw new Error(
          contract.media_fields.some((m) => m.field === name)
            ? `${contract.id} takes one file for "${name}".`
            : `--${name.replaceAll("_", "-")} was given more than once.`,
        );
      filled.add(name);
      input[name] = coerce(name, values.at(-1)!, schema);
    }
  }
  return input;
}

/** Replace every local file named in a media field with an uploaded ref id.
 *  Only media fields are looked at, so a prompt that happens to match a file
 *  name is never uploaded. A file named twice uploads once. */
export async function replaceLocalMedia(
  contract: ModelContract,
  input: Record<string, unknown>,
  upload: (path: string) => Promise<string>,
) {
  const cache = new Map<string, Promise<string>>();
  const resolveValue = async (value: unknown): Promise<unknown> => {
    if (typeof value !== "string") return value;
    // A file on disk wins, so a local file named like an id still uploads.
    const path = resolve(value);
    if (!isLocalFile(path)) {
      if (isRemoteValue(value)) return value;
      throw new Error(`"${value}" is not a file, a URL, or a ref_/img_/gen_ id.`);
    }
    if (!cache.has(path)) cache.set(path, upload(path));
    return cache.get(path);
  };
  const walk = async (node: unknown, segments: string[]): Promise<unknown> => {
    if (!segments.length) return resolveValue(node);
    if (!node || typeof node !== "object") return node;
    const [head, ...rest] = segments as [string, ...string[]];
    const isList = head.endsWith("[]");
    const key = isList ? head.slice(0, -2) : head;
    const target = node as Record<string, unknown>;
    if (!(key in target)) return node;
    target[key] =
      isList && Array.isArray(target[key])
        ? await Promise.all((target[key] as unknown[]).map((item) => walk(item, rest)))
        : await walk(target[key], rest);
    return node;
  };
  for (const media of contract.media_fields) await walk(input, media.field.split("."));
}
