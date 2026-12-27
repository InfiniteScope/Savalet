import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, parse, resolve } from "node:path";
import { ExtensionError, object } from "./mcp.ts";

type Format = "pi" | "dsh";
export interface CompatDiscoveryOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}
interface Candidate {
  id: string;
  format: Format;
  name: string;
  location: string;
  skills: boolean;
  entry?: string;
  reason?: "UNSUPPORTED" | "MULTIPLE_ENTRIES";
}
interface Scan {
  candidates: Candidate[];
  skipped: number;
  truncated: boolean;
}
interface Bundle {
  format: Format;
  folder: string;
  files: Record<string, string>;
  entry?: string;
  source?: string;
}

// Only server-owned locations may be enumerated. Tickets contain file identities,
// never script bodies. Discovery reads package metadata, not settings or history.
const maxCandidates = 96;
const maxEntries = 2048;
const maxProfiles = 16;
const maxBytes = 128 * 1024;
const ttl = 3 * 60 * 1000;
const script = /(?<!\.d)\.ts$|\.(?:js|mjs|cjs)$/;
const safe = (s: string) => /^[\p{L}\p{N}_-][\p{L}\p{M}\p{N}_. -]{0,95}$/u.test(s) &&
  !/[. ]$/.test(s) && !/^(?:node_modules|con|prn|aux|nul|(?:com|lpt)\d)(?:\.|$)/i.test(s);
const scoped = (s: string) => s.startsWith("@") && safe(s.slice(1));
const changed = (): never => { throw new ExtensionError("CANDIDATE_CHANGED"); };
const missing = (e: unknown) => object(e) && e.code === "ENOENT";
const stop = Symbol("scan-limit");

interface FileRef { path: string; key: string; identity: string; size: number }
interface Ticket {
  expires: number;
  format: Format;
  folder: string;
  files: FileRef[];
  entry?: string;
}

// The root is canonical. Check every descendant, including intermediate
// directories (junctions on Windows). A manifest is never a path capability.
async function directory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || await realpath(path) !== path) changed();
  return path;
}

async function inspect(path: string, key: string) {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > maxBytes || await realpath(path) !== path) changed();
  const identity = [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
  return { path, key, identity, size: Number(stat.size) };
}

async function readText(ref: FileRef) {
  const current = await inspect(ref.path, ref.key);
  if (current.identity !== ref.identity) changed();
  const handle = await open(ref.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n ||
        [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":") !== ref.identity) changed();
    const buffer = Buffer.alloc(ref.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== ref.size || (await inspect(ref.path, ref.key)).identity !== ref.identity) changed();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset));
    if (!text.trim() || text.includes("\0")) changed();
    return text;
  } finally { await handle.close(); }
}

function matchesPackage(format: Format, pkg: Record<string, unknown>) {
  const keywords = Array.isArray(pkg.keywords) ? pkg.keywords : [];
  if (format === "pi") return Object.hasOwn(pkg, "pi") || keywords.includes("pi-package");
  return Object.hasOwn(pkg, "dsh") || keywords.includes("dsh-plugin") || keywords.includes("dsh-bundle") ||
    [pkg.dependencies, pkg.peerDependencies].some(v => object(v) &&
      Object.keys(v).some(k => k.startsWith("@deepseek-ai/dsh")));
}

// An exported package.json, declarations or stylesheet is not a second plugin.
// Count logical JS subpaths rather than import/require variants of one entry.
function multiEntry(pkg: Record<string, unknown>) {
  if (!object(pkg.exports)) return false;
  const root = pkg.exports["."] ?? pkg.main ?? pkg.module;
  const scripts = (target: unknown, depth = 0): string[] => {
    if (typeof target === "string") return script.test(target) ? [target.replace(/^\.\//, "")] : [];
    if (depth >= 4 || !object(target) && !Array.isArray(target)) return [];
    return Object.entries(target).flatMap(([key, value]) => key === "types" ? [] : scripts(value, depth + 1));
  };
  const known = new Set(scripts(root));
  for (const [key, target] of Object.entries(pkg.exports)) {
    if (key.startsWith("./") && scripts(target).some(file => !known.has(file))) return true;
  }
  return false;
}

// No import(), require(), package manager, wildcard expansion or recursive
// resolution. A DSH bundle can expose an empty main and its services as
// independent subpaths. Do not claim to support it by inspecting just main.
function declaredEntry(format: Format, pkg: Record<string, unknown>) {
  if (format === "pi" && object(pkg.pi)) {
    const entries = pkg.pi.extensions;
    return Array.isArray(entries) && entries.length === 1 ? entries[0] : null;
  }
  const exports = object(pkg.exports) ? pkg.exports["."] ?? pkg.exports : pkg.exports;
  return pkg.main ?? pkg.module ?? (object(exports) ? exports.import ?? exports.default ?? exports.require : exports);
}

class Search {
  result: Scan = { candidates: [], skipped: 0, truncated: false };
  tickets = new Map<string, Ticket>();
  seen = new Set<string>();
  remaining = maxEntries;
  manifestBytes = 4 * 1024 * 1024;
  signal?: AbortSignal;

  async list(path: string, visit: (path: string, name: string, dir: boolean) => Promise<void>) {
    this.signal?.throwIfAborted();
    let visiting = false;
    try {
      const dir = await opendir(await directory(path));
      for await (const item of dir) {
        this.signal?.throwIfAborted();
        if (--this.remaining < 0 || this.result.candidates.length >= maxCandidates) throw stop;
        if (item.name.startsWith(".")) continue;
        if ((!item.isDirectory() && !item.isFile()) || (!safe(item.name) && !scoped(item.name))) {
          this.result.skipped++;
          continue;
        }
        visiting = true;
        await visit(join(path, item.name), item.name, item.isDirectory());
        visiting = false;
      }
    } catch (e) {
      this.signal?.throwIfAborted();
      if (e === stop || visiting) throw e;
      if (!missing(e)) this.result.skipped++;
    }
  }

  async resources(path: string, files: FileRef[], skillOnly = false) {
    // Only the resource grammar of vendor.ts. Never descend into arbitrary
    // plugin subtrees (e.g. dependencies, repository metadata or configuration).
    const add = async (key: string) => {
      if (files.length >= 64 || key.length > 240 || !key.split("/").every(safe)) changed();
      files.push(await inspect(join(path, key), key));
    };
    const references = (prefix: string) => this.list(join(path, prefix, "references"), async (_, name, dir) => {
      if (!dir && /\.(?:md|txt)$/i.test(name)) await add(prefix + "references/" + name);
    });
    const skill = async (prefix: string) => {
      try { await add(prefix + "SKILL.md"); } catch (e) { if (missing(e)) return; throw e; }
      await references(prefix);
    };
    await skill("");
    if (skillOnly) return;
    for (const base of ["", "resources/"]) {
      await this.list(join(path, base, "skills"), async (_, name, dir) => {
        if (dir) await skill(base + "skills/" + name + "/");
        else if (name.endsWith(".md")) await add(base + "skills/" + name);
      });
      await this.list(join(path, base, "prompts"), async (_, name, dir) => {
        if (!dir && name.endsWith(".md")) await add(base + "prompts/" + name);
      });
    }
  }

  async candidate(path: string, format: Format, location: string,
      kind: "bundle" | "package" | "script" | "skill" | "skill-folder" | "prompt") {
    if (this.seen.has(path)) return;
    this.seen.add(path);
    const files: FileRef[] = [];
    const folder = basename(path);
    let entry: string | undefined;
    let multiple = false;
    let name = folder;
    try {
      if (kind === "script") {
        entry = folder;
        files.push(await inspect(path, folder));
      } else if (kind === "skill" || kind === "prompt") {
        files.push(await inspect(path, kind === "skill" ? "SKILL.md" : "prompts/" + folder));
      } else if (kind === "skill-folder") {
        await this.resources(await directory(path), files, true);
      } else {
        await directory(path);
        let pkg: Record<string, unknown> = {};
        try {
          const file = await inspect(join(path, "package.json"), "package.json");
          this.manifestBytes -= file.size;
          if (this.manifestBytes < 0) throw stop;
          const data: unknown = JSON.parse(await readText(file));
          if (!object(data)) return changed();
          pkg = data;
          files.push(file);
        } catch (e) { if (!missing(e)) throw e; }
        if (kind === "package" && !matchesPackage(format, pkg)) return;
        if (typeof pkg.name === "string" && pkg.name.length <= 128) {
          const parts = pkg.name.split("/");
          if (safe(pkg.name) || parts.length === 2 && scoped(parts[0]!) && safe(parts[1]!)) name = pkg.name;
        }
        await this.resources(path, files);
        multiple = format === "dsh" ? multiEntry(pkg) :
          object(pkg.pi) && Array.isArray(pkg.pi.extensions) && pkg.pi.extensions.length > 1;
        const main: unknown = multiple ? null : declaredEntry(format, pkg);
        const scripts = main === undefined ? ["index.ts", "index.js", "index.mjs", "index.cjs"] :
          typeof main === "string" ? [main.replace(/^\.\//, "")] : [];
        for (const key of scripts) {
          const parts = key.split("/");
          if (!script.test(key) || key.length > 240 || parts.length > 9 || !parts.every(safe)) break;
          try {
            files.push(await inspect(join(path, key), key));
            entry = key;
            break;
          } catch (e) {
            if (missing(e)) continue;
            // A large or linked entry must never grant code access. Safe static
            // resources remain independently available, without a fallback entry.
            if (!files.some(file => file.key !== "package.json")) throw e;
            this.result.skipped++;
            break;
          }
        }
      }
      const skills = files.some(file => file.key !== "package.json" && file.key !== entry);
      const resources = files.filter(file => file.key !== entry);
      if (resources.reduce((sum, f) => sum + f.size, 0) > 300 * 1024) changed();
      const id = randomUUID();
      const reason = multiple ? "MULTIPLE_ENTRIES" : !entry && !skills ? "UNSUPPORTED" : undefined;
      this.result.candidates.push({ id, format, name, location, skills, entry, reason });
      if (entry || skills) this.tickets.set(id, { expires: 0, format, folder, files, entry });
    } catch (e) {
      this.signal?.throwIfAborted();
      if (e === stop) throw e;
      this.result.skipped++;
    }
  }

  async packages(dir: string, format: Format, location: string) {
    await this.list(dir, async (path, name, isDir) => {
      if (!isDir) return;
      if (scoped(name)) await this.list(path, async (child, _, folder) => {
        if (folder) await this.candidate(child, format, location, "package");
      });
      else await this.candidate(path, format, location, "package");
    });
  }

  async root(root: string, format: Format, label: string) {
    const plugins = format === "pi" ? "extensions" : "vendor";
    const location = label + "/" + plugins;
    await this.list(join(root, plugins), async (path, name, dir) => {
      if (dir && scoped(name)) await this.list(path, async (child, _, folder) => {
        if (folder) await this.candidate(child, format, location, "bundle");
      });
      else if (dir) await this.candidate(path, format, location, "bundle");
      else if (script.test(name)) await this.candidate(path, format, location, "script");
    });
    await this.list(join(root, "skills"), async (path, name, dir) => {
      if (dir) await this.candidate(path, format, label + "/skills", "skill-folder");
      else if (name.endsWith(".md")) await this.candidate(path, format, label + "/skills", "skill");
    });
    if (format === "pi") {
      await this.list(join(root, "prompts"), async (path, name, dir) => {
        if (!dir && name.endsWith(".md")) await this.candidate(path, format, label + "/prompts", "prompt");
      });
      await this.packages(join(root, "npm", "node_modules"), format, label + "/npm");
      await this.list(join(root, "git"), async (host, _, h) => {
        if (h) await this.list(host, async (owner, _, o) => {
          if (o) await this.list(owner, async (repo, _, r) => {
            if (r) await this.candidate(repo, format, label + "/git", "package");
          });
        });
      });
    }
  }
}

export class CompatDiscovery {
  private options: CompatDiscoveryOptions;
  private tickets = new Map<string, Ticket>();
  private generation = 0;
  constructor(options: CompatDiscoveryOptions = {}) { this.options = options; }

  async scan(signal?: AbortSignal): Promise<Scan> {
    const generation = ++this.generation;
    const env = this.options.env ?? process.env;
    const home = resolve(this.options.home ?? homedir());
    const search = new Search();
    search.signal = signal;
    const configured = (path: string) => {
      if (!isAbsolute(path) || /^(?:\\\\|\/\/)/.test(path)) return;
      const root = resolve(path);
      if (root !== parse(root).root && root !== home) return root;
    };
    const pi = configured(env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent"));
    const dsh = configured(env.DSH_HOME || join(home, ".dsh"));
    const profile = configured(env.DSH_PROFILE_DIR || "");
    try {
      if (pi) await search.root(pi, "pi", "Pi");
      if (dsh) await search.root(dsh, "dsh", "DSH");
      const profiles = new Set<string>();
      if (profile) profiles.add(profile);
      if (dsh) await search.list(join(dsh, "profiles"), async (path, _, dir) => {
        if (!dir) return;
        if (profiles.size < maxProfiles) profiles.add(path);
        else search.result.truncated = true;
      });
      for (const [index, path] of [...profiles].entries()) {
        const label = "DSH/profile-" + (index + 1);
        await search.root(path, "dsh", label);
        await search.packages(join(path, "node_modules"), "dsh", label + "/node_modules");
      }
    } catch (e) {
      if (e !== stop) throw e;
      search.result.truncated = true;
    }
    signal?.throwIfAborted();
    if (generation !== this.generation) return changed();
    const expires = (this.options.now ?? Date.now)() + ttl;
    for (const ticket of search.tickets.values()) ticket.expires = expires;
    this.tickets = search.tickets;
    return search.result;
  }

  async read(id: string, signal?: AbortSignal, includeSource = true): Promise<Bundle> {
    signal?.throwIfAborted();
    const ticket = this.tickets.get(id);
    if (!ticket || ticket.expires <= (this.options.now ?? Date.now)()) return changed();
    const { format, folder, entry } = ticket;
    const files: Record<string, string> = {};
    let source: string | undefined;
    try {
      for (const ref of ticket.files) {
        signal?.throwIfAborted();
        if (!includeSource && ref.key === entry) continue;
        const text = await readText(ref);
        if (ref.key === entry) source = text;
        else files[ref.key] = text;
      }
      signal?.throwIfAborted();
      if (ticket !== this.tickets.get(id) || ticket.expires <= (this.options.now ?? Date.now)()) return changed();
      return includeSource ? { format, folder, files, entry, source } : { format, folder, files };
    } catch {
      signal?.throwIfAborted();
      return changed();
    }
  }
}
