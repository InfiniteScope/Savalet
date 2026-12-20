import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseDocument } from "yaml";
import { endpoint, ExtensionError, object, withMcp, type Reader } from "./mcp.ts";

type RecordJson = Record<string, unknown>;
interface Base { id: string; enabled: boolean; name: string }
export interface Skill extends Base {
  kind: "skill";
  description: string;
  body: string;
  references: Record<string, string>;
}
export interface Connection extends Base {
  kind: "mcp";
  url: string;
  readers: Reader[];
}
type Item = Skill | Connection;
const invalid = (): never => { throw new ExtensionError("INVALID_EXTENSION"); };
const maxFileBytes = 128 * 1024;
const maxStoreBytes = 4 * 1024 * 1024;
const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const serviceName = /^[\p{L}\p{N}_-][\p{L}\p{N}_ -]{0,39}$/u;
const referenceKey = /^references\/[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,95}\.(md|txt)$/iu;

function markdown(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || Buffer.byteLength(value) > maxFileBytes) return invalid();
  return value.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

function skill(content: unknown, files: unknown = {}): Skill {
  const text = markdown(content);
  const parts = /^---[ \t]*\n([\s\S]{1,8192}?)\n---[ \t]*\n([\s\S]+)$/.exec(text);
  if (!parts || !parts[2]?.trim()) throw new ExtensionError("INVALID_SKILL");
  let head: unknown;
  try {
    const doc = parseDocument(parts[1]!, { schema: "failsafe", uniqueKeys: true });
    if (doc.errors.length || doc.warnings.length) throw new Error("invalid metadata");
    head = doc.toJS({ maxAliasCount: 0 });
  } catch {
    throw new ExtensionError("INVALID_SKILL");
  }
  if (!object(head) || typeof head.name !== "string" || !skillName.test(head.name) ||
      head.name.length > 64 || typeof head.description !== "string" || !head.description.trim() || head.description.length > 1024) {
    throw new ExtensionError("INVALID_SKILL");
  }
  const references: Record<string, string> = {};
  if (!object(files) || Object.keys(files).length > 12) return invalid();
  for (const [path, source] of Object.entries(files)) {
    // Names are keys in an in-memory snapshot, never paths on the host.
    if (!referenceKey.test(path)) return invalid();
    references[path] = markdown(source);
  }
  const entry: Skill = { id: randomUUID(), kind: "skill", enabled: true, name: head.name,
    description: head.description.replace(/\s+/g, " ").trim(), body: parts[2].trim(), references };
  if (Buffer.byteLength(JSON.stringify(entry)) > 300 * 1024) return invalid();
  return entry;
}

function valid(item: unknown): item is Item {
  if (!object(item) || typeof item.enabled !== "boolean" || typeof item.id !== "string" ||
      !/^[\da-f-]{36}$/.test(item.id) || typeof item.name !== "string" || item.name.length > 64) return false;
  if (item.kind === "skill") {
    return skillName.test(item.name) && typeof item.description === "string" && item.description.length <= 1024 &&
      markdown(item.body) === item.body && object(item.references) && Object.keys(item.references).length <= 12 &&
      Object.entries(item.references).every(([key, value]) => referenceKey.test(key) && markdown(value) === value);
  }
  return item.kind === "mcp" && serviceName.test(item.name) && endpoint(item.url) === item.url && Array.isArray(item.readers) &&
    item.readers.length > 0 && item.readers.length <= 12 &&
    item.readers.every(reader => object(reader) && typeof reader.name === "string" &&
      /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(reader.name) && typeof reader.description === "string" &&
      typeof reader.fingerprint === "string" && /^[a-f0-9]{64}$/.test(reader.fingerprint) &&
      (reader.field === null || typeof reader.field === "string"));
}

function summary(item: Item) {
  const { id, enabled, name, kind } = item;
  return item.kind === "skill"
    ? { id, enabled, name, kind, description: item.description, references: Object.keys(item.references) }
    : { id, enabled, name, kind, url: item.url, readers: item.readers.map(({ name, description, field }) => ({ name, description, field })) };
}

function preview(item: Item) {
  return item.kind === "skill" ? { ...summary(item), body: item.body, files: item.references } : summary(item);
}

export class ExtensionStore {
  private readonly path: string;
  private entries: Item[] = [];
  private readonly pending = new Map<string, { expires: number; item: Item }>();
  private readonly controllers = new Map<string, AbortController>();
  readonly signalFor = (item: Item): AbortSignal => {
    if (!this.controllers.has(item.id)) this.controllers.set(item.id, new AbortController());
    return this.controllers.get(item.id)!.signal;
  };
  private broken = false;

  constructor(root: string) {
    this.path = join(root, "extensions.json");
    if (!existsSync(this.path)) return;
    try {
      const stat = lstatSync(this.path);
      if (!stat.isFile() || stat.size > maxStoreBytes) throw new Error("invalid settings file");
      const saved: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      if (!Array.isArray(saved) || saved.length > 32 || !saved.every(valid) ||
          new Set(saved.map(item => item.id)).size !== saved.length ||
          new Set(saved.map(item => item.kind + ":" + item.name)).size !== saved.length) throw new Error("invalid settings");
      this.entries = saved;
    } catch { this.broken = true; }
  }

  current() { return this.entries.filter(item => item.enabled); }
  active(item: Item) { return item.enabled && this.entries.includes(item); }

  private save(next: Item[], revoked?: Item) {
    const json = JSON.stringify(next);
    if (next.length > 32 || Buffer.byteLength(json) > maxStoreBytes) throw new ExtensionError("EXTENSION_LIMIT");
    mkdirSync(dirname(this.path), { recursive: true });
    const temp = this.path + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(temp, json, { mode: 0o600, flag: "wx" });
      renameSync(temp, this.path);
    } finally { rmSync(temp, { force: true }); }
    this.entries = next;
    if (revoked) {
      this.controllers.get(revoked.id)?.abort();
      this.controllers.delete(revoked.id);
    }
  }

  /** A grant refers only to an unexpired server-side preview. Never accept an
   * endpoint, body, description or tool schema supplied on the grant request. */
  async manage(input: RecordJson = {}, signal: AbortSignal = new AbortController().signal) {
    if (this.broken) throw new ExtensionError("EXTENSION_STORE_INVALID");
    for (const [id, row] of this.pending) if (row.expires < Date.now()) this.pending.delete(id);
    const action = input.action;
    let view: Item | undefined;
    if (action === "preview_skill" || action === "discover") {
      if (action === "preview_skill") {
        view = skill(input.markdown, input.references);
      } else {
        const url = endpoint(input.url);
        if (typeof input.name !== "string" || !serviceName.test(input.name)) return invalid();
        const readers = await withMcp(url, signal, client => client.list());
        if (!readers.length) throw new ExtensionError("NO_READERS");
        view = { id: randomUUID(), kind: "mcp", enabled: true, name: input.name, url, readers };
      }
      if (this.pending.size >= 12) this.pending.delete(this.pending.keys().next().value!);
      this.pending.set(view.id, { expires: Date.now() + 300_000, item: view });
    } else if (action === "grant") {
      const pending = typeof input.id === "string" && this.pending.get(input.id);
      if (!pending || input.confirm !== true) throw new ExtensionError("PREVIEW_EXPIRED");
      let item = pending.item;
      if (item.kind === "mcp") {
        const names = input.tools;
        if (!Array.isArray(names) || !names.length || names.length > 12) return invalid();
        const readers = item.readers.filter(reader => names.includes(reader.name));
        if (readers.length !== names.length) return invalid();
        item = { ...item, readers };
      }
      const existing = this.entries.find(row => row.kind === item.kind && row.name === item.name);
      if (existing) throw new ExtensionError("EXTENSION_EXISTS");
      this.save([...this.entries, item]);
      this.pending.delete(item.id);
    } else if (action === "toggle" || action === "remove" || action === "show") {
      const entry = this.entries.find(row => row.id === input.id);
      if (!entry) return invalid();
      if (action === "show") view = entry;
      else if (action === "remove") this.save(this.entries.filter(row => row !== entry), entry);
      else {
        const enabled = input.enabled;
        if (typeof enabled !== "boolean") return invalid();
        this.save(this.entries.map(row => row === entry ? { ...entry, enabled } : row), entry);
      }
    } else if (action !== undefined) return invalid();
    return { entries: this.entries.map(summary), ...(view ? { preview: preview(view) } : {}) };
  }
}
