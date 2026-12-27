import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { redactText } from "@savalet/policy-core";
import { compatBridgeSource, compatModules } from "./compat-bridge.ts";
import { ExtensionError, object } from "./mcp.ts";

export type CompatFormat = "dsh" | "pi";
export const maxPluginResultChars = 12_000;
type Tool = {
  name: string; description: string; field: string | null;
  numeric_fields?: string[];
  required_fields?: string[];
};
export type RuntimePlugin = { entry: string; source: string; hash: string; tools: Tool[] };
type Snapshot = Pick<RuntimePlugin, "entry" | "source">;
const identifier = /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/;
const fieldList = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 8 &&
  new Set(v).size === v.length && v.every(k => typeof k === "string" && identifier.test(k) &&
    k !== "constructor" && k !== "prototype");
const worker = fileURLToPath(new URL("./compat-worker.mjs", import.meta.url));
let active = 0;
const hash = (source: string) => createHash("sha256").update(source).digest("hex");
const fail = (reason: string): never => { throw new ExtensionError(reason); };

function snapshot(entry: unknown, source: unknown): Snapshot {
  if (typeof entry !== "string" || entry.length > 240 || !/\.(js|mjs|ts|cjs)$/.test(entry) ||
      entry.split("/").some(p => !/^[\p{L}\p{N}_@-][\p{L}\p{M}\p{N}_. -]{0,95}$/u.test(p) || /[. ]$/.test(p)) ||
      typeof source !== "string" || !source.trim() || source.includes("\0") ||
      Buffer.byteLength(source) > 128 * 1024) return fail("COMPAT_UNSUPPORTED");
  return { entry, source };
}

// The guest can forge every byte of its response. Rebuild narrow records in
// the parent and never merge arbitrary properties into a grant or tool schema.
function catalog(input: unknown): Tool[] {
  if (!Array.isArray(input) || !input.length || input.length > 12) return fail("COMPAT_UNSUPPORTED");
  const names = new Set<string>();
  return input.map(row => {
    if (!object(row)) return fail("COMPAT_UNSUPPORTED");
    const { name, description, field, numeric_fields, required_fields } = row;
    if (typeof name !== "string" || !identifier.test(name) || names.has(name) ||
        typeof description !== "string" || !description.trim() || description.length > 512 ||
        /[\p{Cc}\p{Cf}]/u.test(description) ||
        (field !== null && (typeof field !== "string" || !identifier.test(field)))) return fail("COMPAT_UNSUPPORTED");
    names.add(name);
    if (numeric_fields !== undefined || required_fields !== undefined) {
      if (field !== "json" || !fieldList(numeric_fields) || !numeric_fields.length ||
          !fieldList(required_fields) || !required_fields.every(k => numeric_fields.includes(k))) {
        return fail("COMPAT_UNSUPPORTED");
      }
      return { name, description: redactText(description), field, numeric_fields, required_fields };
    }
    return { name, description: redactText(description), field };
  });
}

export function validRuntime(value: unknown) {
  if (!object(value)) return false;
  try {
    const { source } = snapshot(value.entry, value.source);
    return hash(source) === value.hash && catalog(value.tools).length > 0;
  } catch { return false; }
}

function launch(format: CompatFormat, { entry, source }: Snapshot, signal: AbortSignal, tool?: string, query?: string) {
  if (signal.aborted) return fail("EXTENSION_REVOKED");
  if (active >= 2) return fail("COMPAT_BUSY");
  const data = JSON.stringify({ format, entry, source, modules: compatModules, bridge: compatBridgeSource, tool, query });
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    // No inherited environment, package installation, shell or plugin paths.
    // Only the bundled worker runs in Node. Inside it the guest has no host bindings.
    const child = spawn(process.execPath, ["--no-warnings", "--max-old-space-size=64", worker], {
      env: {}, windowsHide: true, shell: false, stdio: ["pipe", "pipe", "ignore"],
    });
    active++;
    const chunks: Buffer[] = [];
    let bytes = 0;
    let error: string | undefined;
    const stop = (reason: string) => {
      error ??= reason;
      child.kill("SIGKILL");
    };
    const cancel = () => stop("EXTENSION_REVOKED");
    const timer = setTimeout(() => stop("COMPAT_TIMEOUT"), 5000);
    signal.addEventListener("abort", cancel, { once: true });
    child.on("error", () => { error ??= "COMPAT_UNAVAILABLE"; });
    child.stdin.on("error", () => { error ??= "COMPAT_UNAVAILABLE"; });
    child.stdout.on("error", () => stop("COMPAT_FAILED"));
    child.stdout.on("data", (chunk: Buffer) => {
      if ((bytes += chunk.length) > 64 * 1024) stop("COMPAT_FAILED");
      else chunks.push(chunk);
    });
    child.once("close", code => {
      active--;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      try {
        if (error || code !== 0) return fail(error ?? "COMPAT_UNAVAILABLE");
        const reply: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (object(reply) && object(reply.value)) return resolve(reply.value);
        if (object(reply) && (reply.error === "COMPAT_UNSUPPORTED" || reply.error === "COMPAT_TIMEOUT")) return fail(reply.error);
        fail("COMPAT_FAILED");
      } catch (err) {
        reject(err instanceof ExtensionError ? err : new ExtensionError("COMPAT_FAILED"));
      }
    });
    child.stdin.end(data);
  });
}

export async function inspectRuntime(format: CompatFormat, entry: unknown, source: unknown,
    signal: AbortSignal): Promise<RuntimePlugin> {
  const snap = snapshot(entry, source);
  const result = await launch(format, snap, signal);
  return { ...snap, hash: hash(snap.source), tools: catalog(result.tools) };
}

export function acceptsInput(tool: Tool, query: unknown) {
  if (tool.field === null) return query === undefined;
  if (typeof query !== "string" || query.length > 2000 || !query.trim() || /[\p{Cc}\p{Cf}\\/@]/u.test(query) ||
      redactText(query) !== query) return false;
  if (!tool.numeric_fields) return true;
  try {
    const args: unknown = JSON.parse(query);
    if (!object(args)) return false;
    const entries = Object.entries(args);
    // In a flat object of identifier keys and numbers, commas can only be
    // field separators. Do not let JSON.parse silently coalesce duplicate keys.
    return query.split(",").length === Math.max(1, entries.length) &&
      entries.every(([k, v]) => tool.numeric_fields!.includes(k) && typeof v === "number" &&
        Number.isFinite(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER) &&
      !!tool.required_fields?.every(k => Object.hasOwn(args, k));
  } catch { return false; }
}

export async function runRuntime(format: string, runtime: RuntimePlugin, name: unknown, query: unknown, signal: AbortSignal) {
  const tool = runtime.tools.find(t => t.name === name);
  if ((format !== "pi" && format !== "dsh") || !tool || runtime.hash !== hash(runtime.source)) return fail("PLUGIN_UNAVAILABLE");
  if (!acceptsInput(tool, query)) return fail("INVALID_ARGUMENTS");
  const result = await launch(format, runtime, signal, tool.name, typeof query === "string" ? query : undefined);
  if (signal.aborted) return fail("EXTENSION_REVOKED");
  const live = catalog(result.tools).find(t => t.name === tool.name);
  if (!live || live.field !== tool.field || live.description !== tool.description ||
      JSON.stringify(live.numeric_fields) !== JSON.stringify(tool.numeric_fields) ||
      JSON.stringify(live.required_fields) !== JSON.stringify(tool.required_fields)) return fail("PLUGIN_UNAVAILABLE");
  if (typeof result.text !== "string" || !result.text.trim() || result.text.length > maxPluginResultChars ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(result.text)) return fail("COMPAT_FAILED");
  return redactText(result.text);
}
