import { createHash } from "node:crypto";
import { ExtensionError, object } from "./mcp.ts";
import { markdown, referenceKey, resource, slug, validText, type TextResource } from "./text-resources.ts";

export interface VendorPackage {
  package_id: string;
  name: string;
  version: string;
  format: "savalet" | "pi" | "dsh" | "skills";
  description: string;
  folder: string;
  resources: (TextResource & { kind: "skill" | "prompt" })[];
  warnings: string[];
}

const notices = ["STATIC_ONLY", "UNUSED_FILES", "UNSUPPORTED_PATHS", "PROMPT_LITERAL", "SKIPPED_RESTRICTED"];
const semver = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\da-z-]+(?:\.[\da-z-]+)*)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i;
const text = (s: unknown, n: number): s is string => typeof s === "string" && s.length <= n &&
  !!s.trim() && !/[\p{Cc}\p{Cf}]/u.test(s);
const folderName = (s: unknown): s is string => text(s, 128) && !/[/\\:]|^\.+$/.test(s);
const invalid = (): never => { throw new ExtensionError("INVALID_VENDOR"); };
const limit = (): never => { throw new ExtensionError("EXTENSION_LIMIT"); };
const native = "savalet.plugin.json";
const pkg = "package.json";

function manifest(s: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(s);
    if (object(value)) return value;
  } catch { /* Invalid user file. Do not echo its contents. */ }
  return invalid();
}

function metadata(input: Record<string, unknown>) {
  return text(input.package_id, 48) && slug.test(input.package_id) && text(input.version, 64) &&
    semver.test(input.version) && text(input.name, 64) && text(input.description, 512) && folderName(input.folder) &&
    typeof input.format === "string" && ["savalet", "pi", "dsh", "skills"].includes(input.format);
}

export function validVendor(input: Record<string, unknown>, runtime = false) {
  if (!metadata(input) || !Array.isArray(input.resources) || (!runtime && !input.resources.length) || input.resources.length > 12 ||
      !Array.isArray(input.warnings) || input.warnings.length > notices.length ||
      !input.warnings.every(w => notices.includes(w))) return false;
  const names = new Set<string>();
  const prefix = input.package_id + "--";
  return input.resources.every((r: unknown) => {
    if (!object(r) || (r.kind !== "skill" && r.kind !== "prompt") ||
        typeof r.name !== "string" || !r.name.startsWith(prefix) || !slug.test(r.name.slice(prefix.length)) ||
        r.name.length > prefix.length + 64 || names.has(r.name) || !validText(r)) return false;
    names.add(r.name);
    return true;
  });
}

function packageId(name: string) {
  if (slug.test(name) && name.length <= 48) return name;
  // Namespaced npm names and non-Latin directory names must remain distinct.
  const readable = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 34).replace(/^-|-$/g, "");
  return (readable || "local") + "-" + createHash("sha256").update(name).digest("hex").slice(0, 12);
}

// Only keys in the upload map. No stat/read/fetch and no package or path
// resolution. Omitted files cannot be recovered by a manifest declaration.
function snapshot(input: unknown) {
  if (!object(input)) return invalid();
  const files = new Map<string, string>();
  const seen = new Set<string>();
  let bytes = 0;
  if (Object.keys(input).length > 64) return limit();
  for (const [key, value] of Object.entries(input)) {
    const path = key.normalize("NFC");
    const parts = path.split("/");
    if (parts.length > 9 || path.length > 240 || seen.has(path.toLowerCase()) ||
        parts.some(p => !/^[\p{L}\p{N}_-][\p{L}\p{M}\p{N}_. -]{0,95}$/u.test(p) || /[. ]$/.test(p) ||
          p.toLowerCase() === "node_modules")) return invalid();
    if (path !== native && path !== pkg && path !== "SKILL.md" && !referenceKey.test(path) &&
        !/^(?:resources\/)?(?:skills|prompts)\/.+\.md$/iu.test(path) &&
        !/^(?:resources\/)?skills\/.+\/references\/[^/]+\.txt$/iu.test(path)) return invalid();
    const content = markdown(value);
    bytes += Buffer.byteLength(value as string);
    if (bytes > 300 * 1024) return limit();
    seen.add(path.toLowerCase());
    files.set(path, content);
  }
  return files;
}

function requested(value: unknown) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64 || !value.every(p => text(p, 256))) return invalid();
  return value as string[];
}

// A small, intentionally non-recursive glob language. An unrepresentable
// exclusion skips that whole section rather than implicitly widening it.
function selectPi(paths: string[], field: unknown, root: "skills" | "prompts", warnings: Set<string>,
    references: string[] = [], excluded = new Set<string>()) {
  const result = new Set<string>();
  for (const declaration of requested(field)) {
    const exclude = declaration.startsWith("!");
    const pattern = declaration.replace(/^!/, "").replace(/^\.\//, "").replace(/\/$/, "").normalize("NFC");
    const pieces = pattern.split("/");
    const base = pieces[0] === "resources" ? pieces[1] : pieces[0];
    if (base !== root || pieces.some(p => !p || p.startsWith(".") || /[\\:[\]{}?]/.test(p) ||
        p.includes("*") && !["*", "**", "*.md"].includes(p))) {
      warnings.add("UNSUPPORTED_PATHS");
      if (exclude) return [];
      continue;
    }
    // References are attached to their skill, never activated independently.
    // Apply negative globs to them as well, before attaching the snapshot.
    const matches = (exclude ? [...paths, ...references] : paths).filter(path => {
      const segments = path.split("/");
      // A declared directory includes its resources. Match ** iteratively
      // against the finite keys in the snapshot, never against the disk.
      let offsets = new Set([0]);
      for (const piece of pieces) {
        const next = new Set<number>();
        for (const i of offsets) {
          if (piece === "**") {
            for (let j = i; j <= segments.length; j++) next.add(j);
          } else if (i < segments.length && (piece === segments[i] || piece === "*" ||
              piece === "*.md" && segments[i]!.endsWith(".md"))) next.add(i + 1);
        }
        offsets = next;
      }
      return offsets.has(segments.length) || !pattern.endsWith(".md") && offsets.size > 0;
    });
    if (!matches.length) warnings.add("UNSUPPORTED_PATHS");
    for (const path of matches) (exclude ? excluded : result).add(path);
  }
  return [...result].filter(path => !excluded.has(path));
}

function selectNative(field: unknown, root: "skills" | "prompts", paths: string[]) {
  return requested(field).map(entry => {
    const path = entry.normalize("NFC");
    const key = root === "skills" && !path.endsWith(".md") ? path + "/SKILL.md" : path;
    if (!path.startsWith(root + "/") || !paths.includes(key)) return invalid();
    return key;
  });
}

export function parseVendor(input: unknown, folder: unknown, runtime?: "pi" | "dsh"): VendorPackage {
  if (!folderName(folder)) return invalid();
  const files = snapshot(input);
  const warnings = new Set<string>(runtime ? [] : ["STATIC_ONLY"]);
  const used = new Set<string>();
  const excluded = new Set<string>();
  const skills = [...files.keys()].filter(key => key === "SKILL.md" ||
    /^(?:resources\/)?skills\/(?:[^/]+\.md|(?:[^/]+\/)+SKILL\.md)$/.test(key) && !key.includes("/references/"));
  const prompts = [...files.keys()].filter(key => /^(?:resources\/)?prompts\/.+\.md$/.test(key));
  let chosenSkills = skills.filter(key => !key.startsWith("resources/"));
  let chosenPrompts = prompts.filter(key => !key.startsWith("resources/"));
  let info: Omit<VendorPackage, "resources" | "warnings">;
  if (files.has(native)) {
    if (runtime) return invalid();
    const m = manifest(files.get(native)!);
    if (m.schema !== 1 || Object.keys(m).some(key =>
        !["schema", "id", "name", "version", "description", "skills", "prompts"].includes(key))) return invalid();
    if (!text(m.id, 48) || !text(m.name, 64) || !text(m.version, 64) || !text(m.description, 512)) return invalid();
    info = { package_id: m.id, name: m.name, version: m.version, description: m.description, format: "savalet", folder };
    used.add(native);
    chosenSkills = selectNative(m.skills, "skills", skills);
    chosenPrompts = selectNative(m.prompts, "prompts", prompts);
  } else {
    const m = files.has(pkg) ? manifest(files.get(pkg)!) : {};
    if (files.has(pkg)) used.add(pkg);
    const keywords = Array.isArray(m.keywords) ? m.keywords : [];
    const pi = Object.hasOwn(m, "pi") || keywords.includes("pi-package");
    const dsh = runtime === "dsh" || Object.hasOwn(m, "dsh") || keywords.includes("dsh-plugin") || [m.dependencies, m.peerDependencies]
      .some(field => object(field) && Object.keys(field).some(dep => dep.startsWith("@deepseek-ai/dsh")));
    if (Object.hasOwn(m, "pi")) {
      if (!object(m.pi)) return invalid();
      chosenSkills = selectPi(skills, m.pi.skills, "skills", warnings,
        [...files.keys()].filter(key => key.includes("/references/")), excluded);
      chosenPrompts = selectPi(prompts, m.pi.prompts, "prompts", warnings);
    } else if (dsh) {
      chosenSkills = chosenSkills.filter(p => p === "SKILL.md" || p.split("/").length <= 3);
      chosenPrompts = [];
    }
    const name = text(m.name, 128) ? m.name : folder;
    info = { package_id: packageId(name), name: name.slice(0, 64),
      version: text(m.version, 64) && semver.test(m.version) ? m.version : "0.0.0",
      description: text(m.description, 512) ? m.description : name,
      format: runtime ?? (pi ? "pi" : dsh ? "dsh" : "skills"), folder };
  }
  if (!metadata(info)) return invalid();
  if (chosenSkills.length + chosenPrompts.length > 12) return limit();
  const resources: VendorPackage["resources"] = [];
  for (const path of [...chosenSkills, ...chosenPrompts]) {
    const prompt = chosenPrompts.includes(path);
    const filesForSkill: Record<string, string> = {};
    if (!prompt && (path === "SKILL.md" || path.endsWith("/SKILL.md"))) {
      const dir = path.slice(0, -"SKILL.md".length);
      for (const [key, value] of files) if (!excluded.has(key) && key.startsWith(dir) && referenceKey.test(key.slice(dir.length))) {
        filesForSkill[key.slice(dir.length)] = value;
        used.add(key);
      }
    }
    used.add(path);
    try {
      const parsed = resource(files.get(path), filesForSkill, prompt ? path.split("/").at(-1)!.slice(0, -3) : undefined);
      const name = info.package_id + "--" + parsed.name;
      if (resources.some(r => r.name === name)) return invalid();
      if (prompt) warnings.add("PROMPT_LITERAL");
      resources.push({ ...parsed, kind: prompt ? "prompt" : "skill", name });
    } catch (error) {
      if (!(error instanceof ExtensionError) || error.message !== "MANUAL_ONLY") throw error;
      warnings.add("SKIPPED_RESTRICTED");
    }
  }
  if (!resources.length && !runtime) throw new ExtensionError("NO_VENDOR_RESOURCES");
  if (used.size < files.size) warnings.add("UNUSED_FILES");
  return { ...info, resources, warnings: [...warnings] };
}
