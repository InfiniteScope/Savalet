import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { writeLocalState } from "../local-state.ts";
import { dirname, join } from "node:path";
import { resource, slug, validText, type TextResource } from "./text-resources.ts";
import { parseVendor, validVendor, type VendorPackage } from "./vendor.ts";
import { endpoint, ExtensionError, object, withMcp, type Reader } from "./mcp.ts";
import { CompatDiscovery, type CompatDiscoveryOptions } from "./compat-discovery.ts";
import { inspectRuntime, runRuntime, validRuntime, type RuntimePlugin } from "./compat.ts";
import { previewDsh, searchDsh, validDsh, verifyGrant, type DshBridge } from "./dsh.ts";

type RecordJson = Record<string, unknown>;
interface Base { id: string; enabled: boolean; name: string }
export interface Skill extends Base, TextResource {
  kind: "skill";
}
export interface Vendor extends Base, VendorPackage { kind: "vendor"; runtime?: RuntimePlugin }
export interface Connection extends Base {
  kind: "mcp";
  url: string;
  readers: Reader[];
}
type Item = Skill | Connection | Vendor | DshBridge;
const invalid = (): never => { throw new ExtensionError("INVALID_EXTENSION"); };
const maxStoreBytes = 4 * 1024 * 1024;
const serviceName = /^[\p{L}\p{N}_-][\p{L}\p{N}_ -]{0,39}$/u;

function skill(content: unknown, files: unknown = {}): Skill {
  const entry: Skill = { id: randomUUID(), kind: "skill", enabled: true, ...resource(content, files) };
  if (Buffer.byteLength(JSON.stringify(entry)) > 300 * 1024) return invalid();
  return entry;
}

const identity = (item: Item) => item.kind + ":" + (item.kind === "vendor" ? item.package_id : item.name);
const capacity = (items: Item[]) => items.reduce((n, e) =>
  n + (e.kind === "vendor" ? e.resources.length + (e.runtime?.tools.length ?? 0) : 1), 0);

function valid(item: unknown): item is Item {
  if (!object(item) || typeof item.enabled !== "boolean" || typeof item.id !== "string" ||
      !/^[\da-f-]{36}$/.test(item.id) || typeof item.name !== "string" || item.name.length > 64) return false;
  if (item.kind === "dsh") return validDsh(item);
  if (item.kind === "vendor") return item.runtime === undefined ? validVendor(item) :
    (item.format === "pi" || item.format === "dsh") && validRuntime(item.runtime) && validVendor(item, true);
  if (item.kind === "skill") return slug.test(item.name) && validText(item);
  return item.kind === "mcp" && serviceName.test(item.name) && endpoint(item.url) === item.url && Array.isArray(item.readers) &&
    item.readers.length > 0 && item.readers.length <= 12 &&
    item.readers.every(reader => object(reader) && typeof reader.name === "string" &&
      /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(reader.name) && typeof reader.description === "string" &&
      typeof reader.fingerprint === "string" && /^[a-f0-9]{64}$/.test(reader.fingerprint) &&
      (reader.field === null || typeof reader.field === "string"));
}

function summary(item: Item, details = false) {
  const { id, enabled, name, kind } = item;
  if (item.kind === "dsh") {
    const { provider, version, port, tool, fingerprint } = item;
    return { id, enabled, name, kind, provider, version, port, tool, fingerprint,
      ...(item.scope && { scope: item.scope, base_count: item.base_count }) };
  }
  if (item.kind === "vendor") {
    const { package_id, version, description, format, folder, warnings } = item;
    return { id, enabled, name, kind, package_id, version, description, format, folder, warnings: [...warnings],
      ...(item.runtime && { runtime: { entry: item.runtime.entry, hash: item.runtime.hash,
        tools: item.runtime.tools.map(({ name, description, field, numeric_fields, required_fields }) => ({
          name, description, field, ...(numeric_fields && { numeric_fields, required_fields }),
        })) } }),
      resources: item.resources.map(r => ({
        name: r.name, kind: r.kind, description: r.description, references: Object.keys(r.references),
        ...(details && { body: r.body, files: { ...r.references } }),
      })) };
  }
  return item.kind === "skill"
    ? { id, enabled, name, kind, description: item.description, references: Object.keys(item.references) }
    : { id, enabled, name, kind, url: item.url, readers: item.readers.map(({ name, description, field }) => ({ name, description, field })) };
}

function preview(item: Item) {
  return item.kind === "skill" ? { ...summary(item), body: item.body, files: { ...item.references } } : summary(item, true);
}

export class ExtensionStore {
  private readonly discovery: CompatDiscovery;
  private readonly path: string;
  private entries: Item[] = [];
  private readonly pending = new Map<string, { expires: number; item: Item; replace?: Vendor | DshBridge }>();
  private readonly controllers = new Map<string, AbortController>();
  readonly signalFor = (item: Item): AbortSignal => {
    if (!this.controllers.has(item.id)) this.controllers.set(item.id, new AbortController());
    return this.controllers.get(item.id)!.signal;
  };
  private broken = false;

  constructor(root: string, discovery?: CompatDiscoveryOptions) {
    this.discovery = new CompatDiscovery(discovery);
    this.path = join(root, "extensions.json");
    if (!existsSync(this.path)) return;
    try {
      const stat = lstatSync(this.path);
      if (!stat.isFile() || stat.size > maxStoreBytes) throw new Error("invalid settings file");
      const saved: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      if (!Array.isArray(saved) || saved.length > 32 || !saved.every(valid) ||
          new Set(saved.map(item => item.id)).size !== saved.length ||
          capacity(saved) > 32 || new Set(saved.map(identity)).size !== saved.length) throw new Error("invalid settings");
      this.entries = saved;
    } catch { this.broken = true; }
  }

  current() { return this.entries.filter(item => item.enabled); }
  active(item: Item) { return item.enabled && this.entries.includes(item); }

  async search(item: DshBridge, query: unknown, signal: AbortSignal) {
    if (!this.active(item) || signal.aborted) throw new ExtensionError("EXTENSION_REVOKED");
    const abort = AbortSignal.any([signal, this.signalFor(item)]);
    const hits = await searchDsh(item, query, abort);
    if (abort.aborted || !this.active(item)) throw new ExtensionError("EXTENSION_REVOKED");
    return hits;
  }

  async run(item: Vendor, name: unknown, query: unknown, signal: AbortSignal) {
    if (!item.runtime || !this.active(item)) throw new ExtensionError("PLUGIN_UNAVAILABLE");
    const abort = AbortSignal.any([signal, this.signalFor(item)]);
    const text = await runRuntime(item.format, item.runtime, name, query, abort);
    if (abort.aborted || !this.active(item)) throw new ExtensionError("EXTENSION_REVOKED");
    return text;
  }

  private save(next: Item[], revoked?: Item) {
    const json = JSON.stringify(next);
    if (capacity(next) > 32 || Buffer.byteLength(json) > maxStoreBytes) throw new ExtensionError("EXTENSION_LIMIT");
    mkdirSync(dirname(this.path), { recursive: true });
    writeLocalState(this.path, json);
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
    let replace: Vendor | DshBridge | undefined;
    let scan: Awaited<ReturnType<CompatDiscovery["scan"]>> | undefined;
    let test: { text: string } | { hits: Awaited<ReturnType<typeof searchDsh>> } | undefined;
    if (action === "scan_plugins") {
      scan = await this.discovery.scan(signal);
    } else if (action === "test_dsh") {
      const item = this.entries.find(e => e.id === input.id);
      if (item?.kind !== "dsh") throw new ExtensionError("DSH_UNAVAILABLE");
      test = { hits: await this.search(item, input.query, signal) };
    } else if (action === "test_runtime") {
      const item = this.entries.find(e => e.id === input.id);
      if (item?.kind !== "vendor") throw new ExtensionError("PLUGIN_UNAVAILABLE");
      test = { text: await this.run(item, input.tool, input.query, signal) };
    } else if (action === "preview_skill" || action === "discover" || action === "preview_vendor" ||
        action === "preview_candidate" || action === "preview_runtime" || action === "preview_dsh") {
      if (action === "preview_dsh") {
        const current = this.entries.find(e => e.kind === "dsh");
        if (input.replace !== undefined) {
          if (!current || current.id !== input.replace) throw new ExtensionError("DSH_CHANGED");
          replace = current;
        } else if (current) throw new ExtensionError("EXTENSION_EXISTS");
        const peer = await previewDsh(input.pair, signal);
        view = { kind: "dsh", id: randomUUID(), name: "DSH", enabled: current?.enabled ?? true, ...peer };
      } else if (action === "preview_skill") {
        view = skill(input.markdown, input.references);
      } else if (action !== "discover") {
        const execute = action === "preview_runtime";
        const fromScan = action === "preview_candidate" || (execute && input.id !== undefined);
        if (fromScan && typeof input.id !== "string") return invalid();
        const candidate = fromScan ? await this.discovery.read(String(input.id), signal, execute) : undefined;
        const format = candidate ? candidate.format : input.format;
        if (execute && (format !== "dsh" && format !== "pi" ||
            !candidate && (typeof input.entry !== "string" || input.entry.includes("/")))) return invalid();
        const pack = parseVendor(candidate ? candidate.files : execute ? {} : input.files,
          candidate ? candidate.folder : input.folder, execute && (format === "pi" || format === "dsh") ? format : undefined);
        if (candidate && pack.format === "skills") pack.format = candidate.format;
        if (input.replace !== undefined) {
          const current = this.entries.find(entry => entry.id === input.replace);
          if (!current || current.kind !== "vendor") throw new ExtensionError("VENDOR_CHANGED");
          if (current.package_id !== pack.package_id) throw new ExtensionError("VENDOR_MISMATCH");
          replace = current;
        } else if (this.entries.some(e => e.kind === "vendor" && e.package_id === pack.package_id)) {
          throw new ExtensionError("EXTENSION_EXISTS");
        }
        view = { ...pack, kind: "vendor", id: randomUUID(), enabled: replace?.enabled ?? true };
        if (execute && (format === "dsh" || format === "pi")) {
          view.runtime = await inspectRuntime(format, candidate ? candidate.entry : input.entry,
            candidate ? candidate.source : input.source, signal);
        }
      } else {
        const url = endpoint(input.url);
        if (typeof input.name !== "string" || !serviceName.test(input.name)) return invalid();
        const readers = await withMcp(url, signal, client => client.list());
        if (!readers.length) throw new ExtensionError("NO_READERS");
        view = { id: randomUUID(), kind: "mcp", enabled: true, name: input.name, url, readers };
      }
      if (this.pending.size >= 12) this.pending.delete(this.pending.keys().next().value!);
      this.pending.set(view.id, { expires: Date.now() + 300_000, item: view, replace });
    } else if (action === "grant") {
      const pending = typeof input.id === "string" && this.pending.get(input.id);
      if (!pending || input.confirm !== true) throw new ExtensionError("PREVIEW_EXPIRED");
      let item = pending.item;
      if (item.kind === "dsh") {
        if (!Array.isArray(input.tools) || input.tools.length !== 1 || input.tools[0] !== item.tool) return invalid();
        await verifyGrant(item, signal);
        if (signal.aborted || this.pending.get(item.id) !== pending || pending.expires < Date.now()) {
          throw new ExtensionError("PREVIEW_EXPIRED");
        }
      } else if (item.kind === "mcp") {
        const names = input.tools;
        if (!Array.isArray(names) || !names.length || names.length > 12) return invalid();
        const readers = item.readers.filter(reader => names.includes(reader.name));
        if (readers.length !== names.length) return invalid();
        item = { ...item, readers };
      } else if (item.kind === "vendor" && item.runtime) {
        const names = input.tools;
        if (!Array.isArray(names) || !names.length || names.length > 12) return invalid();
        const tools = item.runtime.tools.filter(tool => names.includes(tool.name));
        if (tools.length !== names.length) return invalid();
        item = { ...item, runtime: { ...item.runtime, tools } };
      }
      // Updates are authorized against the exact previous grant, never
      // a directory or a client-supplied identity on the confirmation.
      const previous = pending.replace;
      if (previous) {
        if (!this.entries.includes(previous)) throw new ExtensionError(previous.kind === "dsh" ? "DSH_CHANGED" : "VENDOR_CHANGED");
        this.save(this.entries.map(row => row === previous ? item : row), previous);
      } else {
        if (this.entries.some(row => identity(row) === identity(item))) throw new ExtensionError("EXTENSION_EXISTS");
        this.save([...this.entries, item]);
      }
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
    return { entries: this.entries.map(item => summary(item)), ...(scan && { scan }), ...(test && { test }),
      ...(view ? { preview: { ...preview(view), ...(replace && { replaces: replace.id }) } } : {}) };
  }
}
