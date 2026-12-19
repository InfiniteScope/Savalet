import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { exportAnnotationRows, restoreAnnotationRows } from "@savalet/annotations";
import { assertValidSessionId } from "./sessions.ts";
import { parseConfigYaml, type WorkspaceConfig } from "./config.ts";

export const sections = ["sessions", "profile", "knowledge", "annotations", "models", "settings", "discovery"] as const;
export type Section = typeof sections[number];
export type Snapshot = {
  sections: Section[];
  files: Record<string, string>;
  workspaces: WorkspaceConfig[];
};

export class TransferError extends Error {}
export const digest = (raw: unknown) => createHash("sha256").update(JSON.stringify(raw)).digest("hex");
const limit = 128 * 1024 * 1024;
const known = new Map<string, Section>([
  ["chat-feedback.json", "profile"], ["user-profile.json", "profile"],
  ["knowledge-org.json", "knowledge"], ["models.json", "models"],
  ["harness-settings.json", "settings"], ["rag-settings.json", "settings"],
  ["discovery.json", "discovery"], ["annotations.json", "annotations"],
]);

export function selection(value: unknown): Section[] {
  if (!Array.isArray(value) || !value.length || value.some(k => !sections.includes(k))) {
    throw new TransferError("请至少选择一项数据。");
  }
  return sections.filter(s => value.includes(s));
}

// Components, both in the picked folder and in the live store, must not be
// junctions, symbolic links or hard-linked files.
export function plain(path: string, directory = false): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
    throw new TransferError("目录中包含链接或异常文件，请选择原始数据目录。");
  }
  return true;
}
export function checkDir(path: string) {
  if (!isAbsolute(path) || /^(?:\\\\|\/\/)/.test(path) || /[\x00-\x1f]/.test(path) ||
      (process.platform === "win32" && /:/.test(path.slice(2)))) throw new TransferError("请选择本机上的绝对路径。");
  const dir = resolve(path);
  const root = parse(dir).root;
  if (dir === root || !relative(dir, homedir())) throw new TransferError("请选择具体数据目录。");
  let cursor = root;
  for (const part of dir.slice(root.length).split(sep)) {
    cursor = join(cursor, part);
    if (!plain(cursor, true)) throw new TransferError("未找到数据目录。");
  }
  return realpathSync(dir);
}

export function readText(path: string, max = limit): string {
  if (!plain(path) || lstatSync(path).size > max) throw new TransferError("文件不存在或超过单次备份上限（128 MB）。");
  return readFileSync(path, "utf8");
}
export function writeAtomic(path: string, text: string) {
  const tmp = join(dirname(path), ".transfer-" + randomUUID() + ".tmp");
  plain(path);
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: "wx", flush: true });
    renameSync(tmp, path);
  } finally { if (existsSync(tmp)) rmSync(tmp); }
}

function validateWorkspaceList(value: unknown): asserts value is WorkspaceConfig[] {
  if (!Array.isArray(value) || value.length > 4096 || value.some(w =>
    !w || typeof w.name !== "string" || typeof w.id !== "string" || typeof w.visibility !== "string" ||
    typeof w.path !== "string" || !isAbsolute(w.path) || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(w.id))) {
    throw new TransferError("知识库目录记录无效。");
  }
}

function component(name: string): Section {
  const section = known.get(name);
  if (section) return section;
  if (/^sessions\/[A-Za-z0-9_-]{1,80}\.json$/.test(name)) {
    if (name !== "sessions/settings.json") assertValidSessionId(basename(name, ".json"));
    return "sessions";
  }
  throw new TransferError("备份中有不支持的文件名。");
}

function checkedData(name: string, raw: string) {
  let data;
  try { data = JSON.parse(raw.replace(/^\uFEFF/, "")); }
  catch { throw new TransferError("数据格式有误，无法读取 " + name); }
  const invalid = !data || typeof data !== "object" ||
    (name.startsWith("sessions/") && name !== "sessions/settings.json" &&
      (data.schema_version !== "savalet.session.v1" || data.session_id !== basename(name, ".json") || !Array.isArray(data.messages))) ||
    (name === "user-profile.json" && !Array.isArray(data.entries)) ||
    (name === "knowledge-org.json" && (!Array.isArray(data.groups) || !Array.isArray(data.partitions))) ||
    (name === "annotations.json" && !Array.isArray(data)) ||
    (name === "models.json" && (data.version !== 1 || !Array.isArray(data.providers) || !Array.isArray(data.llm_models))) ||
    (name === "discovery.json" && !Array.isArray(data.items)) ||
    (name === "harness-settings.json" && !data.safety) ||
    (name === "rag-settings.json" && !data.retrieval);
  if (invalid) throw new TransferError("无法识别 " + name + "，请检查数据版本。");
  return data;
}

export function validate(snapshot: Snapshot) {
  selection(snapshot.sections);
  validateWorkspaceList(snapshot.workspaces);
  if (!snapshot.sections.includes("knowledge") && snapshot.workspaces.length) throw new TransferError("备份范围无效。");
  let total = 0;
  const seen = new Set<string>();
  for (const [name, raw] of Object.entries(snapshot.files)) {
    if (!snapshot.sections.includes(component(name)) || typeof raw !== "string") throw new TransferError("文件超出选择范围。");
    if (seen.has(name.toLowerCase())) throw new TransferError("备份中有重复文件。");
    seen.add(name.toLowerCase());
    if ((total += Buffer.byteLength(raw)) > limit) throw new TransferError("数据超过 128 MB，请分批选择备份项目。");
    const parsed = checkedData(name, raw);
    if (name === "rag-settings.json" && Object.hasOwn(parsed, "document_parser")) {
      throw new TransferError("文档解析服务和密钥仅保存在当前设备上。");
    }
  }
}

function sessionFiles(dir: string): string[] {
  const path = join(dir, "sessions");
  if (!plain(path, true)) return [];
  return readdirSync(path).filter(name => name.endsWith(".json")).sort().map(name => {
    const key = "sessions/" + name;
    component(key);
    return key;
  });
}

function annotationPath(dir: string) {
  const path = join(dir, "annotations.sqlite");
  for (const suffix of ["", "-wal", "-shm", "-journal"]) plain(path + suffix);
  if (plain(path + "-journal") && lstatSync(path + "-journal").size > 0) {
    throw new TransferError("批注库有未完成的写入，请先正常打开并退出原版本。");
  }
  if (plain(path + "-wal") && lstatSync(path + "-wal").size > 0 && !plain(path + "-shm")) {
    throw new TransferError("批注库的写入日志不完整，请先正常打开并退出原版本。");
  }
  return path;
}

function legacyRoots(dir: string, raw: string): WorkspaceConfig[] {
  const parent = dirname(dir);
  const home = basename(parent) === ".savalet" ? dirname(parent) : parent;
  const yaml = join(home, "config", "savalet.local.yaml");
  let configured: unknown = [];
  if (plain(dirname(yaml), true) && plain(yaml)) configured = parseConfigYaml(readText(yaml, 2 * 1024 * 1024)).workspaces;
  const workspaces: WorkspaceConfig[] = [];
  for (const part of checkedData("knowledge-org.json", raw).partitions) {
    for (const root of part.roots ?? []) {
      const w = Array.isArray(configured) ? configured.find(v => v?.id === root.workspace_id && v.path === root.path) : undefined;
      workspaces.push({ id: root.workspace_id, path: resolve(home, root.path), name: root.name || part.name,
        visibility: part.scope, default_depth: w?.default_depth || "metadata", allow_owner_write: false });
    }
  }
  return workspaces;
}

export function available(dir: string): Section[] {
  const found = new Set<Section>();
  if (sessionFiles(dir).some(key => key !== "sessions/settings.json")) found.add("sessions");
  for (const [name, section] of known) {
    if (plain(join(dir, section === "annotations" ? "annotations.sqlite" : name))) found.add(section);
  }
  return sections.filter(s => found.has(s));
}

export function capture(dir: string, selected: Section[], active?: WorkspaceConfig[]): Snapshot {
  checkDir(dir);
  const files: Record<string, string> = {};
  let remaining = limit;
  const names = [...known.keys(), ...(selected.includes("sessions") ? sessionFiles(dir) : [])];
  for (const name of names) {
    if (!selected.includes(component(name))) continue;
    const path = name === "annotations.json" ? annotationPath(dir) : join(dir, name);
    if (!plain(path)) continue;
    const raw = name === "annotations.json" ? exportAnnotationRows(path) : readText(path, remaining).replace(/^\uFEFF/, "");
    remaining -= Buffer.byteLength(raw);
    // MinerU endpoints and credentials are device-specific. Never stage or
    // back them up as part of ordinary application settings.
    if (name === "rag-settings.json") {
      const { version, retrieval, chunking, updated_at } = checkedData(name, raw);
      files[name] = JSON.stringify({ version, retrieval, chunking, updated_at });
    } else files[name] = raw;
  }
  const workspaces = !selected.includes("knowledge") ? [] : active ??
    (files["knowledge-org.json"] ? legacyRoots(dir, files["knowledge-org.json"]) : []);
  const snapshot = { sections: selected, files, workspaces };
  validate(snapshot);
  return snapshot;
}

export function subset(source: Snapshot, selected: Section[]): Snapshot {
  if (selected.some(section => !source.sections.includes(section))) throw new TransferError("当前来源不包含所选内容。");
  return { sections: selected, files: Object.fromEntries(Object.entries(source.files)
    .filter(([name]) => selected.includes(component(name)))), workspaces: selected.includes("knowledge") ? source.workspaces : [] };
}

export function describe(snapshot: Snapshot) {
  let sessions = 0, messages = 0, profiles = 0, models = 0, annotations = 0, articles = 0, partitions = 0;
  for (const [name, raw] of Object.entries(snapshot.files)) {
    const data = checkedData(name, raw);
    if (name.startsWith("sessions/") && name !== "sessions/settings.json") { sessions++; messages += data.messages.length; }
    if (name === "user-profile.json") profiles = data.entries.length;
    if (name === "models.json") models = data.llm_models.length;
    if (name === "annotations.json") annotations = data.length;
    if (name === "discovery.json") articles = data.items.length;
    if (name === "knowledge-org.json") partitions = data.partitions.length;
  }
  return { sessions, messages, profiles, models, annotations, articles, partitions };
}

// Runs only before the local service opens its stores. A durable journal holds
// the exact previous selection until all files and the workspace config commit.
export function replaceFiles(dir: string, snapshot: Snapshot) {
  validate(snapshot);
  const existing = [...known.keys(), ...(snapshot.sections.includes("sessions") ? sessionFiles(dir) : [])];
  if (snapshot.sections.includes("sessions")) {
    mkdirSync(join(dir, "sessions"), { recursive: true, mode: 0o700 });
    plain(join(dir, "sessions"), true);
  }
  for (const name of new Set([...existing, ...Object.keys(snapshot.files)])) {
    if (!snapshot.sections.includes(component(name))) continue;
    let content = snapshot.files[name];
    if (name === "annotations.json") {
      const path = annotationPath(dir);
      if (content !== undefined || existsSync(path)) restoreAnnotationRows(path, content ?? "[]");
      continue;
    }
    const path = join(dir, name);
    if (name === "rag-settings.json" && plain(path)) {
      const { document_parser } = checkedData(name, readText(path));
      if (document_parser) {
        const updated = content ? checkedData(name, content) : { version: 1, retrieval: {} };
        content = JSON.stringify({ ...updated, document_parser });
      }
    }
    if (content !== undefined) writeAtomic(path, content);
    else if (plain(path)) rmSync(path);
  }
}
