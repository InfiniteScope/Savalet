import { createHash, randomUUID } from "node:crypto";
import { constants, copyFileSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { replaceStagedFile } from "./local-state.ts";
import { dirname, join } from "node:path";
import { isPublicWorkspace, workspaceRoot, type WorkspaceConfig } from "./config.ts";
import { pathsOverlap, realPathOrSelf, resolveNotesDirectory, resolveWorkspaceDirectory } from "./local-directory.ts";

export const CONTEXT_PACK_SCHEMA_VERSION = "savalet.context_pack.v1" as const;

export interface ContextPackFile {
  rel_path: string;
  content: string;
  bytes: number;
}

export interface WriteContextPackResult {
  target_dir: string;
  written_files: Array<{ rel_path: string; bytes: number }>;
  total_bytes: number;
}

export class ContextPackError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "ContextPackError";
    this.code = code;
    this.status = status;
  }
}

const MANIFEST = "MANIFEST.json";
const DIGEST = /^digests\/[a-z0-9_\u4e00-\u9fff-]+\.md$/i;
const RESERVED = /^digests\/(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\.md$/i;
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export function manifestContent(metadata: Record<string, unknown>, files: ContextPackFile[]) {
  const payload = {
    ...metadata,
    files: files.map(({ rel_path, bytes, content }) => ({ rel_path, bytes, sha256: sha256(content) })),
  };
  // A later export should match exactly what the owner previewed, excluding only the clock.
  return {
    content: JSON.stringify({ ...payload, checksum: sha256(JSON.stringify(payload)) }, null, 2) + "\n",
    preview_hash: sha256(JSON.stringify({ ...payload, generated_at: undefined })),
  };
}

type ExportLocation = { workspaces: readonly WorkspaceConfig[]; cwd?: string };

export function validateContextPackTargetDir(rawDir: string, location?: ExportLocation): string {
  if (typeof rawDir !== "string" || !rawDir.trim() || /[\u0000-\u001f\u007f]/.test(rawDir)) {
    throw new ContextPackError("INVALID_TARGET_DIR", "请提供有效的导出目录。");
  }
  const target = resolveWorkspaceDirectory(rawDir, process.cwd(), "notes-output");
  if (!target.ok) {
    throw new ContextPackError("FORBIDDEN_TARGET_DIR", "请选择独立的普通目录，避开系统目录、根目录、用户主目录和目录链接。");
  }
  for (const ws of location?.workspaces ?? []) {
    if (!isPublicWorkspace(ws.visibility)) continue;
    const root = workspaceRoot(ws, location?.cwd);
    if (pathsOverlap(target.path, root) || pathsOverlap(target.path, realPathOrSelf(root))) {
      throw new ContextPackError("FORBIDDEN_TARGET_DIR", "导出目录与公开知识库重叠，请选择私人目录。", 403);
    }
  }
  return target.path;
}

function conflict(detail: string): never {
  throw new ContextPackError("CONTEXT_PACK_CONFLICT", detail + " 请另选空目录导出。", 409);
}

function managedPath(path: string) {
  return path === "PROFILE.md" || path === "MAP.md" || (DIGEST.test(path) && !RESERVED.test(path));
}

function checkParent(dir: string, allowMissing = false) {
  if (!resolveNotesDirectory(dir, { allowMissing }).ok) {
    throw new ContextPackError("FORBIDDEN_TARGET_DIR", "导出路径包含链接或不可访问的目录。");
  }
}

function existingFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) {
    conflict("目标包含链接或同名目录，不能安全更新。");
  }
  return stat;
}

type Fingerprint = { bytes: number; sha256: string };

// Only update files that still match an earlier export. The checksum detects
// manual edits, not authorization. Never use a manifest path without validating it.
function priorExport(dir: string) {
  const prior = new Map<string, Fingerprint>();
  const path = join(dir, MANIFEST);
  const stat = existingFile(path);
  if (!stat) return prior;
  if (stat.size > 8 * 1024 * 1024) conflict("已有清单过大，无法校验。");
  const raw = readFileSync(path);
  try {
    const { checksum, ...data } = JSON.parse(raw.toString("utf8"));
    if (data.schema_version !== CONTEXT_PACK_SCHEMA_VERSION || !Array.isArray(data.files) ||
        checksum !== sha256(JSON.stringify(data))) throw new Error();
    for (const { rel_path, bytes, sha256: hash } of data.files) {
      if (typeof rel_path !== "string" || !managedPath(rel_path) || prior.has(rel_path) ||
          !Number.isSafeInteger(bytes) || bytes < 0 || !/^[0-9a-f]{64}$/.test(hash)) throw new Error();
      prior.set(rel_path, { bytes, sha256: hash });
    }
    if (!prior.has("PROFILE.md") || (data.profile_only === true ? prior.size !== 1 : !prior.has("MAP.md"))) throw new Error();
  } catch {
    conflict("已有 MANIFEST.json 可能来自旧版本或已被修改，无法确认文件归属。");
  }
  prior.set(MANIFEST, { bytes: raw.length, sha256: sha256(raw) });
  return prior;
}

function unchanged(path: string, previous: Fingerprint | undefined): boolean {
  const stat = existingFile(path);
  if (!stat) return false;
  if (!previous || stat.size !== previous.bytes || sha256(readFileSync(path)) !== previous.sha256) {
    conflict("同名文件已存在或在上次导出后被修改，已保留原文件。");
  }
  return true;
}

export function writeContextPackToDir(
  pack: { files: readonly ContextPackFile[] },
  rawTargetDir: string,
  location?: ExportLocation,
): WriteContextPackResult {
  const target = validateContextPackTargetDir(rawTargetDir, location);
  const prior = priorExport(target);
  const names = new Set<string>();
  const parents = new Set([target]);
  const files = pack.files.map(file => {
    const name = file.rel_path;
    if ((!managedPath(name) && name !== MANIFEST) || names.has(name.toLowerCase())) {
      throw new ContextPackError("INVALID_PACK_PATH", "上下文包包含非法或重复的文件路径。");
    }
    names.add(name.toLowerCase());
    const dest = join(target, name);
    parents.add(dirname(dest));
    return { file, dest, previous: prior.get(name) };
  });
  // Preflight *all* paths before writing even the first file. Never remove old
  // digests for a renamed or excluded partition, or present them as current.
  if ([...prior.keys()].some(name => DIGEST.test(name))) parents.add(join(target, "digests"));
  for (const parent of parents) checkParent(parent, true);
  for (const name of prior.keys()) {
    if (!names.has(name.toLowerCase()) && existingFile(join(target, name))) {
      conflict("上次导出的部分分区已移出本次范围，旧清单仍在目录中。");
    }
  }
  const plan = files.map(item => ({ ...item, replace: unchanged(item.dest, item.previous) }));
  for (const parent of parents) {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    checkParent(parent);
  }

  const staged: string[] = [];
  try {
    for (const { dest, file } of plan) {
      const temp = join(dirname(dest), ".savalet-" + randomUUID() + ".tmp");
      writeFileSync(temp, file.content, { flag: "wx", mode: 0o600, encoding: "utf8" });
      staged.push(temp);
    }
    for (const parent of parents) checkParent(parent);
    for (const { dest, previous, replace } of plan) {
      if (unchanged(dest, previous) !== replace) conflict("导出期间目标文件发生变化。");
    }
    // The compiler places MANIFEST.json last. New files use exclusive creation.
    for (const [index, { dest, replace, previous, file }] of plan.entries()) {
      const temp = staged[index]!;
      if (replace) replaceStagedFile(temp, dest, () => {
        for (const parent of parents) checkParent(parent);
        if (!unchanged(dest, previous) || !existingFile(temp) || readFileSync(temp, "utf8") !== file.content) {
          conflict("导出期间文件发生变化，已停止替换。");
        }
      });
      else copyFileSync(temp, dest, constants.COPYFILE_EXCL);
    }
  } finally {
    for (const temp of staged) {
      try { unlinkSync(temp); } catch { /* Already renamed or unavailable. */ }
    }
  }

  return {
    target_dir: target,
    written_files: files.map(({ file }) => ({ rel_path: file.rel_path, bytes: file.bytes })),
    total_bytes: files.reduce((bytes, { file }) => bytes + file.bytes, 0),
  };
}
