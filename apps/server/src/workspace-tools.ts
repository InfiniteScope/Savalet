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

function deny(reason_code: string): ToolResult {
  return result("denied", { reason_code });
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
  if (!before.isFile() || before.size > MAX_FILE_BYTES) throw new Error("PATH_FORBIDDEN");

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
      throw new Error("PATH_FORBIDDEN");
    }
    return text;
  } finally {
    closeSync(fd);
  }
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
    description: "读取可见工作区的 UTF-8 文本文件，支持未建立索引的工作目录。每次最多读取 200 行。",
    parameters: {
      type: "object",
      properties: {
        workspace_id: workspaceId,
        rel_path: { type: "string", description: "相对于工作区根目录的文件路径" },
        start_line: { type: "integer", minimum: 1 },
        end_line: { type: "integer", minimum: 1 },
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
        return result("success", {
          workspace_id: current.id, rel_path: relPath, start_line: startLine, end_line: endLine,
          total_lines: lines.length, content: lines.slice(startLine - 1, endLine).join("\n"), truncated,
        }, truncated);
      } catch {
        return deny("PATH_FORBIDDEN");
      }
    },
  }];
}
