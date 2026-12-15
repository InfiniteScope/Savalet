import {
  closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync,
} from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { RequestContext, SavaletdClient, ToolResult } from "@savalet/contracts";
import { checkRelativePathSafety, effectiveVisibleScopes, redactText } from "@savalet/policy-core";
import type { RegisteredTool } from "@savalet/tool-runtime";
import { workspaceRoot, type SavaletAppConfig } from "./config.ts";

const IGNORED_DIRECTORIES = new Set([".git", ".savalet", "node_modules", "target", "dist", "__pycache__", ".venv"]);
const MAX_FILE_BYTES = 512 * 1024;
const MAX_LINES = 200;

interface DirectoryEntry {
  name: string;
  rel_path: string;
  kind: "dir" | "file";
  size_bytes?: number;
}

function result(
  status: ToolResult["status"], content: Record<string, unknown>, truncated = false,
): ToolResult {
  return { call_id: "", status, content, evidence_ids: [], truncated };
}

function deny(reason_code: string, hint?: string): ToolResult {
  return result("denied", hint ? { reason_code, hint } : { reason_code });
}

function safeRelativePath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const { normalized } = checkRelativePathSafety(value);
  if (normalized?.split("/").some((part) => IGNORED_DIRECTORIES.has(part.toLowerCase()))) {
    return undefined;
  }
  return normalized;
}

/** Resolve an existing path, rejecting symlinks along the entire path and canonical root. */
function resolveDirectPath(root: string, relPath: string): string {
  const rootInfo = lstatSync(root);
  const canonicalRoot = realpathSync.native(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || relative(root, canonicalRoot) !== "") {
    throw new Error("PATH_FORBIDDEN");
  }
  let target = canonicalRoot;
  for (const part of relPath ? relPath.split("/") : []) {
    target = resolve(target, part);
    if (lstatSync(target).isSymbolicLink()) throw new Error("PATH_FORBIDDEN");
  }
  const canonicalTarget = realpathSync.native(target);
  const pathFromRoot = relative(canonicalRoot, canonicalTarget);
  if (pathFromRoot === ".." || pathFromRoot.startsWith(".." + sep) ||
      isAbsolute(pathFromRoot) || relative(target, canonicalTarget) !== "") {
    throw new Error("PATH_FORBIDDEN");
  }
  return canonicalTarget;
}

function listDirectory(root: string, relDir: string, limit: number) {
  const directory = resolveDirectPath(root, relDir);
  const entries: DirectoryEntry[] = [];
  const handle = opendirSync(directory);
  let truncated = false;
  try {
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink() || safeRelativePath(relPath) !== relPath) continue;
      const info = lstatSync(resolve(directory, entry.name), { throwIfNoEntry: false });
      if (!info || (!info.isDirectory() && !info.isFile())) continue;
      if (entries.length === limit) {
        truncated = true;
        break;
      }
      entries.push(info.isDirectory()
        ? { name: entry.name, rel_path: relPath, kind: "dir" }
        : { name: entry.name, rel_path: relPath, kind: "file", size_bytes: info.size });
    }
    if (resolveDirectPath(root, relDir) !== directory) throw new Error("PATH_FORBIDDEN");
  } finally {
    handle.closeSync();
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return { entries, truncated };
}

function readDirectText(root: string, relPath: string): string {
  const target = resolveDirectPath(root, relPath);
  const before = lstatSync(target);
  if (!before.isFile()) throw new Error("NOT_A_FILE");
  if (before.size > MAX_FILE_BYTES) throw new Error("FILE_TOO_LARGE");

  const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_FILE_BYTES || info.ino !== before.ino || info.dev !== before.dev ||
        resolveDirectPath(root, relPath) !== target) {
      throw new Error("PATH_FORBIDDEN");
    }
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      if (count === 0) break;
      size += count;
    }
    if (size > MAX_FILE_BYTES || resolveDirectPath(root, relPath) !== target) {
      throw new Error("PATH_FORBIDDEN");
    }
    const bytes = buffer.subarray(0, size);
    const text = bytes.toString("utf8");
    if (bytes.includes(0) || !Buffer.from(text, "utf8").equals(bytes)) {
      throw new Error("BINARY_FILE");
    }
    return text;
  } finally {
    closeSync(fd);
  }
}

const MAX_SEARCH_SCANNED_FILES = 250;
const MAX_SEARCH_DEPTH = 8;

function globMatch(relPath: string, pattern: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(escaped, "i").test(relPath);
}

function collectSearchableFiles(
  root: string,
  relDir: string,
  pathPattern: string,
  maxFiles = MAX_SEARCH_SCANNED_FILES,
): { files: string[]; truncated: boolean } {
  const found: string[] = [];
  let truncated = false;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: relDir, depth: 0 }];
  while (queue.length > 0) {
    const next = queue.shift()!;
    let currentPath: string;
    try {
      currentPath = resolveDirectPath(root, next.dir);
    } catch {
      continue;
    }
    let handle;
    try {
      handle = opendirSync(currentPath);
    } catch {
      continue;
    }
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (entry.isSymbolicLink()) continue;
        const entryRel = next.dir ? `${next.dir}/${entry.name}` : entry.name;
        if (safeRelativePath(entryRel) !== entryRel) continue;
        const info = lstatSync(resolve(currentPath, entry.name), { throwIfNoEntry: false });
        if (!info || info.isSymbolicLink()) continue;
        if (info.isDirectory()) {
          if (next.depth < MAX_SEARCH_DEPTH) {
            queue.push({ dir: entryRel, depth: next.depth + 1 });
          }
          continue;
        }
        if (!info.isFile() || info.size > MAX_FILE_BYTES) continue;
        if (pathPattern && !globMatch(entryRel, pathPattern)) continue;
        found.push(entryRel);
        if (found.length >= maxFiles) {
          truncated = true;
          return { files: found, truncated };
        }
      }
    } finally {
      handle.closeSync();
    }
  }
  return { files: found, truncated };
}

export function createWorkspaceTools(
  config: SavaletAppConfig, ipc: SavaletdClient, cwd?: string,
): RegisteredTool[] {
  const workspace = (id: unknown) => config.workspaces.find((item) => item.id === id);
  const resolveTarget = (id: unknown, path: unknown) => ({
    owner_only: true,
    scope: workspace(id)?.visibility,
    ...(typeof path === "string" ? { rel_path: path } : {}),
  });
  const workspaceId = { type: "string", description: "要访问的工作区 ID" };

  return [{
    name: "workspace.list_files",
    action: "catalog.read",
    description: "浏览可见工作区中的直接子目录和文件。支持未建立索引的工作目录。",
    parameters: {
      type: "object",
      properties: {
        workspace_id: workspaceId,
        rel_dir: { type: "string", description: "相对目录路径，省略时浏览根目录" },
        max_entries: { type: "integer", description: "结果条数，默认 50，范围 1 到 100" },
      },
      required: ["workspace_id"],
      additionalProperties: false,
    },
    resolveTarget: (args) => resolveTarget(args.workspace_id, args.rel_dir),
    async execute(ctx: RequestContext, args) {
      const scopes = effectiveVisibleScopes(ctx);
      const current = workspace(args.workspace_id);
      if (!current || !scopes.includes(current.visibility)) return deny("SCOPE_FORBIDDEN");
      const relDir = args.rel_dir === undefined ? "" : safeRelativePath(args.rel_dir);
      if (relDir === undefined) return deny("PATH_FORBIDDEN");
      const maxEntries = args.max_entries ?? 50;
      if (typeof maxEntries !== "number" || !Number.isSafeInteger(maxEntries)) {
        return result("failed", { reason_code: "INVALID_ARGUMENTS" });
      }
      const limit = Math.max(1, Math.min(100, maxEntries));
      // 优先经由 Rust savaletd `workspace.list_dir` 执行统一安全边界校验与目录枚举；
      // 仅在单测注入的精简 mock IPC 未实现 `listDir` 时回退本地受控遍历。
      if (typeof ipc.listDir === "function") {
        try {
          const listing = await ipc.listDir({
            visible_scopes: scopes,
            workspace_id: current.id,
            rel_dir: relDir,
            limit,
          });
          if (workspace(current.id) !== current) return deny("SCOPE_FORBIDDEN");
          return result(
            "success",
            {
              workspace_id: listing.workspace_id,
              rel_dir: listing.rel_dir,
              entries: listing.entries,
              truncated: listing.truncated,
            },
            listing.truncated,
          );
        } catch (error) {
          const reason =
            error && typeof error === "object" && "reason_code" in error && typeof (error as { reason_code?: unknown }).reason_code === "string"
              ? (error as { reason_code: string }).reason_code
              : "PATH_FORBIDDEN";
          return deny(reason);
        }
      }
      try {
        const listing = listDirectory(workspaceRoot(current, cwd), relDir, limit);
        return result("success", { workspace_id: current.id, rel_dir: relDir, ...listing }, listing.truncated);
      } catch {
        return deny("PATH_FORBIDDEN");
      }
    },
  }, {
    name: "workspace.read_file",
    action: "index.read",
    description:
      "读取可见工作区的 UTF-8 文本文件（支持未建立索引的工作目录，每次最多读取 200 行，超长时返回 next_cursor 便于续读）。读取前建议先用 workspace.list_files 或 workspace.search_files 确认路径。",
    parameters: {
      type: "object",
      properties: {
        workspace_id: workspaceId,
        rel_path: { type: "string", description: "相对于工作区根目录的文件路径（使用正斜杠，如 src/main.ts）" },
        start_line: { type: "integer", minimum: 1, description: "起始行号（从 1 开始，默认 1）" },
        end_line: { type: "integer", minimum: 1, description: "结束行号（默认向后最多读 200 行）" },
      },
      required: ["workspace_id", "rel_path"],
      additionalProperties: false,
    },
    resolveTarget: (args) => resolveTarget(args.workspace_id, args.rel_path),
    async execute(ctx: RequestContext, args) {
      const scopes = effectiveVisibleScopes(ctx);
      const current = workspace(args.workspace_id);
      if (!current || !scopes.includes(current.visibility)) return deny("SCOPE_FORBIDDEN");
      const relPath = safeRelativePath(args.rel_path);
      if (!relPath) return deny("PATH_FORBIDDEN");
      const start = args.start_line ?? 1;
      const end = args.end_line;
      if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 1 ||
          (end !== undefined && (typeof end !== "number" || !Number.isSafeInteger(end) || end < start))) {
        return result("failed", { reason_code: "INVALID_ARGUMENTS" });
      }
      const checked = await ipc.checkPath({
        visible_scopes: scopes, workspace_id: current.id, rel_path: relPath, op: "read",
      }).catch(() => undefined);
      if (!checked?.allowed) return deny(checked?.reason_code ?? "POLICY_ERROR");
      if (checked.resolved_rel_path !== undefined && checked.resolved_rel_path !== relPath) {
        return deny("PATH_FORBIDDEN");
      }
      if (workspace(current.id) !== current) return deny("SCOPE_FORBIDDEN");

      try {
        const text = readDirectText(workspaceRoot(current, cwd), relPath);
        const lines = redactText(text, { preserve_line_breaks: true }).split(/\r\n|\n|\r/);
        if (lines.at(-1) === "") lines.pop();
        const startLine = Math.min(start, lines.length + 1);
        const endLine = Math.min(lines.length, startLine + MAX_LINES - 1, typeof end === "number" ? end : Infinity);
        const truncated = endLine < lines.length;
        const nextCursor = truncated ? `line:${endLine + 1}` : undefined;
        return {
          call_id: "",
          status: "success",
          content: {
            workspace_id: current.id,
            rel_path: relPath,
            start_line: startLine,
            end_line: endLine,
            total_lines: lines.length,
            content: lines.slice(startLine - 1, endLine).join("\n"),
            truncated,
          },
          evidence_ids: [],
          truncated,
          ...(nextCursor ? { next_cursor: nextCursor } : {}),
        };
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        const errCode = (error as NodeJS.ErrnoException)?.code;
        if (errCode === "ENOENT") {
          return deny("PATH_FORBIDDEN", "目标文件不存在，请先用 workspace.list_files 或 workspace.search_files 确认相对路径。");
        }
        if (code === "FILE_TOO_LARGE") {
          return deny("PATH_FORBIDDEN", "文件超过 512KB 读取上限，请改用知识库切片工具或缩小范围。");
        }
        if (code === "BINARY_FILE") {
          return deny("PATH_FORBIDDEN", "目标文件为二进制或非 UTF-8 编码，无法作为纯文本读取。");
        }
        return deny("PATH_FORBIDDEN");
      }
    },
  }, {
    name: "workspace.search_files",
    action: "index.read",
    description:
      "在可见工作区中按文件名模式（path_pattern）或正文子串（query）快速搜索文件与匹配行（支持未建立索引的工作目录，自动跳过 .git/node_modules/target 等目录与软链接）。",
    parameters: {
      type: "object",
      properties: {
        workspace_id: workspaceId,
        query: { type: "string", minLength: 1, maxLength: 160, description: "可选：在 UTF-8 文本文件正文中查找的关键词子串" },
        path_pattern: { type: "string", minLength: 1, maxLength: 160, description: "可选：文件名或路径匹配模式（支持 * 与 ? 通配符，如 *.ts 或 notes/*）" },
        rel_dir: { type: "string", maxLength: 200, description: "可选：限定搜索的子目录路径，默认从工作区根目录搜索" },
        case_sensitive: { type: "boolean", description: "是否区分大小写（默认 false）" },
        max_matches: { type: "integer", minimum: 1, maximum: 50, description: "最多返回匹配条数（默认 25，最大 50）" },
      },
      required: ["workspace_id"],
      additionalProperties: false,
    },
    resolveTarget: (args) => resolveTarget(args.workspace_id, args.rel_dir),
    async execute(ctx: RequestContext, args) {
      const scopes = effectiveVisibleScopes(ctx);
      const current = workspace(args.workspace_id);
      if (!current || !scopes.includes(current.visibility)) return deny("SCOPE_FORBIDDEN");
      const relDir = args.rel_dir === undefined ? "" : safeRelativePath(args.rel_dir);
      if (relDir === undefined) return deny("PATH_FORBIDDEN");
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const pathPattern = typeof args.path_pattern === "string" ? args.path_pattern.trim() : "";
      if (query.length === 0 && pathPattern.length === 0) {
        return result("failed", {
          reason_code: "INVALID_ARGUMENTS",
          hint: "query 与 path_pattern 至少需提供一项。",
        });
      }
      const rawMax = args.max_matches ?? 25;
      if (typeof rawMax !== "number" || !Number.isSafeInteger(rawMax)) {
        return result("failed", { reason_code: "INVALID_ARGUMENTS" });
      }
      const maxMatches = Math.max(1, Math.min(50, rawMax));
      const caseSensitive = args.case_sensitive === true;
      const needle = caseSensitive ? query : query.toLowerCase();
      const root = workspaceRoot(current, cwd);

      try {
        resolveDirectPath(root, relDir);
      } catch {
        return deny("PATH_FORBIDDEN");
      }

      const { files, truncated: scanTruncated } = collectSearchableFiles(root, relDir, pathPattern);
      if (query.length === 0) {
        const sliced = files.slice(0, maxMatches);
        const truncated = scanTruncated || files.length > sliced.length;
        return result(
          "success",
          {
            workspace_id: current.id,
            rel_dir: relDir,
            files: sliced,
            total_matched_files: files.length,
            truncated,
          },
          truncated,
        );
      }

      const matches: Array<{ rel_path: string; line: number; text: string }> = [];
      let truncated = scanTruncated;
      for (const relPath of files) {
        if (matches.length >= maxMatches) {
          truncated = true;
          break;
        }
        const checked = await ipc.checkPath({
          visible_scopes: scopes, workspace_id: current.id, rel_path: relPath, op: "read",
        }).catch(() => undefined);
        if (!checked?.allowed) continue;
        if (checked.resolved_rel_path !== undefined && checked.resolved_rel_path !== relPath) continue;
        let text: string;
        try {
          text = readDirectText(root, relPath);
        } catch {
          continue;
        }
        const lines = text.split(/\r\n|\n|\r/);
        for (let idx = 0; idx < lines.length; idx += 1) {
          const lineText = lines[idx] ?? "";
          const hay = caseSensitive ? lineText : lineText.toLowerCase();
          if (hay.includes(needle)) {
            matches.push({
              rel_path: relPath,
              line: idx + 1,
              text: redactText(lineText.trim()).slice(0, 240),
            });
            if (matches.length >= maxMatches) {
              truncated = true;
              break;
            }
          }
        }
      }

      return result(
        "success",
        {
          workspace_id: current.id,
          rel_dir: relDir,
          query,
          matches,
          scanned_files: files.length,
          truncated,
        },
        truncated,
      );
    },
  }];
}
