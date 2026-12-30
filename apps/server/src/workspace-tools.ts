import {
  closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { setImmediate as yieldToServer } from "node:timers/promises";
import { IpcClientError, PARSED_DOCUMENT_PATH, type FileRecord, type RequestContext, type SavaletdClient, type ToolResult } from "@savalet/contracts";
import { checkRelativePathSafety, effectiveVisibleScopes, redactText } from "@savalet/policy-core";
import { documentFailure, hasDocumentText, readDocumentPage, tailPage, textPage, type RegisteredTool } from "@savalet/tool-runtime";
import { workspaceRoot, type SavaletAppConfig } from "./config.ts";
import { generatedOfficeCheck } from "./work-journal.ts";
import { activityBlock, workspaceActivity } from "./workspace-activity.ts";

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

function fileNotFound(workspace_id: string, rel_path: string): ToolResult {
  return result("failed", {
    reason_code: "PATH_NOT_FOUND", workspace_id, rel_path,
    hint: "指定路径没有这个文件。用户只要求核实这一位置时直接说明未找到。需要在其他目录定位时，先按文件名查询，避免逐页展开目录。",
  });
}

function safeRelativePath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const { allowed, normalized } = checkRelativePathSafety(value);
  if (!allowed) return undefined;
  if (normalized?.split("/").some((part) => IGNORED_DIRECTORIES.has(part.toLowerCase()))) {
    return undefined;
  }
  return normalized;
}

// A root query has no target file. Only accept these exact directory shorthands.
function directoryArgument(value: unknown): unknown {
  return value === "." || value === "./" || value === "" ? undefined : value;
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

function readDirectBytes(root: string, relPath: string, maxBytes = MAX_FILE_BYTES): Buffer {
  const target = resolveDirectPath(root, relPath);
  const before = lstatSync(target);
  if (!before.isFile()) throw new Error("NOT_A_FILE");
  if (before.nlink !== 1) throw new Error("PATH_FORBIDDEN");
  if (before.size > maxBytes) throw new Error("FILE_TOO_LARGE");

  const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maxBytes || info.ino !== before.ino || info.dev !== before.dev ||
        resolveDirectPath(root, relPath) !== target) {
      throw new Error("PATH_FORBIDDEN");
    }
    const buffer = Buffer.alloc(info.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      if (count === 0) break;
      size += count;
    }
    if (size !== info.size || resolveDirectPath(root, relPath) !== target) {
      throw new Error("PATH_FORBIDDEN");
    }
    return buffer.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}

function readDirectText(root: string, relPath: string): string {
  const bytes = readDirectBytes(root, relPath);
  const text = bytes.toString("utf8");
  if (bytes.includes(0) || !Buffer.from(text, "utf8").equals(bytes)) throw new Error("BINARY_FILE");
  return text;
}

const MAX_SEARCH_SCANNED_FILES = 250;
const MAX_SEARCH_DEPTH = 8;
// A restrictive glob may otherwise walk a whole repository without ever
// reaching the matching-file limit. Do not monopolize the HTTP event loop.
const MAX_SEARCH_ENTRIES = 10_000;

// Literal names remain substring searches. Glob patterns match the whole
// filename (or relative path when a slash is supplied), including the suffix.
function matchesPath(relPath: string, pattern: string, sensitive: boolean): boolean {
  let candidate = relPath;
  if (!sensitive) {
    candidate = candidate.toLowerCase();
    pattern = pattern.toLowerCase();
  }
  if (!/[*?]/.test(pattern)) return candidate.includes(pattern);
  if (!pattern.includes("/")) candidate = candidate.slice(candidate.lastIndexOf("/") + 1);
  let i = 0, j = 0, star = -1, resume = 0;
  while (i < candidate.length) {
    if (pattern[j] === "*") {
      star = j++;
      resume = i;
    } else if (pattern[j] === "?" || pattern[j] === candidate[i]) {
      i++;
      j++;
    } else if (star >= 0) {
      j = star + 1;
      i = ++resume;
    } else {
      return false;
    }
  }
  while (pattern[j] === "*") j++;
  return j === pattern.length;
}

async function collectSearchableFiles(
  root: string,
  relDir: string,
  pathPattern: string,
  sensitive: boolean,
  maxFiles = MAX_SEARCH_SCANNED_FILES,
): Promise<{ files: string[]; truncated: boolean }> {
  const found: string[] = [];
  let visited = 0;
  let truncated = false;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: relDir, depth: 0 }];
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const next = queue[cursor]!;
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
        if (++visited > MAX_SEARCH_ENTRIES) return { files: found, truncated: true };
        if (visited % 64 === 0) await yieldToServer();
        if (entry.isSymbolicLink()) continue;
        const entryRel = next.dir ? `${next.dir}/${entry.name}` : entry.name;
        if (safeRelativePath(entryRel) !== entryRel) continue;
        if (entry.isFile() && pathPattern && !matchesPath(entryRel, pathPattern, sensitive)) continue;
        const info = lstatSync(resolve(currentPath, entry.name), { throwIfNoEntry: false });
        if (!info || info.isSymbolicLink()) continue;
        if (info.isDirectory()) {
          if (next.depth < MAX_SEARCH_DEPTH) queue.push({ dir: entryRel, depth: next.depth + 1 });
          else truncated = true;
          continue;
        }
        if (!entry.isFile() || !info.isFile()) continue;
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
  // Private to this tool runtime. Never persist the text or reuse authorization.
  // A second page read can skip parsing, but must revalidate the file itself.
  const parsedOriginals = new Map<string, { text: string; expires: number }>();

  const entries: RegisteredTool[] = [{
    name: "workspace.aggregate",
    action: "index.read",
    description: "在同一工作区对完整 CSV/TSV/JSON 对象数组/单页 XLSX 做精确统计，无需分页读取。inspect=true 获取列名和行数。filter 列等于 equals 时计入 count，按 group_by 分组，对 sum 列求和。可按主表唯一 key 左关联 join_path，多条匹配记录先按键加总 join_sum，不重复计主表。返回 group、count、sum、joined_sum、difference（主表和减关联和）。",
    parameters: {
      type: "object", additionalProperties: false, required: ["workspace_id","rel_path"],
      properties: {
        workspace_id: workspaceId, rel_path: {type:"string",description:"主表相对路径"},
        inspect: {type:"boolean",description:"仅查看列名和行数，不计算"},
        group_by:{type:"string"}, sum:{type:"string",description:"主表求和列名"},
        filter:{type:"string",description:"主表过滤列名"}, equals:{type:"string"},
        key:{type:"string",description:"主表唯一关联列名"},
        join_path:{type:"string",description:"关联表相对路径"}, join_key:{type:"string",description:"关联列，默认与主表同名"},
        join_filter:{type:"string"}, join_equals:{type:"string"}, join_sum:{type:"string",description:"关联表求和列名"},
      },
    },
    resolveTarget: args => resolveTarget(args.workspace_id,args.rel_path),
    async execute(ctx,args) {
      const current = workspace(args.workspace_id);
      const allowed = () => current && workspace(current.id) === current && ctx.viewer.role === "owner" &&
        (!ctx.location?.workspace_id || ctx.location.workspace_id === current.id) &&
        effectiveVisibleScopes(ctx).includes(current.visibility);
      if (!current || !allowed()) return deny("SCOPE_FORBIDDEN");
      const paths = args.join_path === undefined ? [args.rel_path] : [args.rel_path,args.join_path];
      const files: Buffer[] = [];
      for (const path of paths) {
        if (typeof path !== "string" || !path.trim()) {
          return result("failed",{reason_code:"INVALID_ARGUMENTS",hint:"主表与关联表路径须为非空的相对文件名。"});
        }
        const rel = safeRelativePath(path);
        if (!rel) return deny("PATH_FORBIDDEN");
        if (!/\.(?:csv|tsv|xlsx|json)$/i.test(rel)) {
          return result("failed",{reason_code:"INVALID_ARGUMENTS",hint:"请确认表格文件名，只支持 CSV、TSV、XLSX 和 JSON。"});
        }
        const checked = await ipc.checkPath({ workspace_id:current.id,visible_scopes:effectiveVisibleScopes(ctx),
          rel_path:rel,op:"read" }).catch(() => undefined);
        if (!allowed()) return deny("SCOPE_FORBIDDEN");
        if (!checked?.allowed && checked?.reason_code === "PATH_NOT_FOUND") return fileNotFound(current.id,rel);
        if (!checked?.allowed || (checked.resolved_rel_path !== undefined && checked.resolved_rel_path !== rel)) {
          return deny(checked?.allowed ? "PATH_FORBIDDEN" : checked?.reason_code ?? "PATH_FORBIDDEN");
        }
        try { files.push(readDirectBytes(workspaceRoot(current,cwd),rel)); }
        catch (e) {
          if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return fileNotFound(current.id,rel);
          if (e instanceof Error && e.message === "FILE_TOO_LARGE") return result("failed",{reason_code:"FILE_TOO_LARGE",hint:"单表超过 512 KiB。"});
          return deny("PATH_FORBIDDEN");
        }
      }
      const { summarizeTable, TableError } = await import("./table-aggregate.ts");
      try {
        const data = await summarizeTable(args,files[0]!,files[1]);
        if (!allowed()) return deny("SCOPE_FORBIDDEN");
        // Bind separate grouped calculations to the exact bytes already
        // checked and read. A version is not a capability or a disk lock.
        return result("success", files.length === 1 && (args.inspect===true || data.group_by && data.sum) ? {
          ...data, workspace_id:current.id, content_version:createHash("sha256").update(files[0]!).digest("hex"),
        } : data);
      } catch (e) {
        return result("failed",{reason_code:"INVALID_ARGUMENTS",hint:e instanceof TableError ? e.message : "表格格式错误或超过解析上限。"});
      }
    },
  }, {
    name: "workspace.list_files",
    action: "catalog.read",
    description: "浏览可见工作区中的直接子目录和文件。支持未建立索引的工作目录。",
    parameters: {
      type: "object",
      properties: {
        workspace_id: workspaceId,
        rel_dir: { type: "string", description: "相对子目录；浏览根目录时不要传此字段，禁止传绝对路径或 /" },
        max_entries: { type: "integer", description: "结果条数，默认 50，范围 1 到 100" },
      },
      required: ["workspace_id"],
      additionalProperties: false,
    },
    resolveTarget: (args) => resolveTarget(args.workspace_id, directoryArgument(args.rel_dir)),
    async execute(ctx: RequestContext, args) {
      const scopes = effectiveVisibleScopes(ctx);
      const current = workspace(args.workspace_id);
      if (!current || ctx.viewer.role !== "owner" || !scopes.includes(current.visibility) ||
          (ctx.location?.workspace_id && ctx.location.workspace_id !== current.id)) return deny("SCOPE_FORBIDDEN");
      const dir = directoryArgument(args.rel_dir);
      const relDir = dir === undefined ? "" : safeRelativePath(dir);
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
      "按精确路径读正文。支持文本、已索引 PDF、Office、电子书、图片 OCR 等。末尾传 tail_lines，续读按 next_cursor 设 start_line 和可选的 start_column。",
    parameters: {
      type: "object",
      properties: {
        workspace_id: workspaceId,
        rel_path: { type: "string", description: "相对于工作区根目录的文件路径（使用正斜杠，如 src/main.ts）" },
        start_line: { type: "integer", minimum: 1, description: "起始行号（从 1 开始，默认 1）" },
        start_column: { type: "integer", minimum: 1, description: "仅在续读超长单行时填写游标中的列号" },
        end_line: { type: "integer", minimum: 1, description: "结束行号（默认向后最多读 200 行）" },
        tail_lines: { type: "integer", minimum: 1, maximum: MAX_LINES, description: "读取末尾 N 行，不能与行号或列号同时设置" },
      },
      required: ["workspace_id", "rel_path"],
      additionalProperties: false,
    },
    resolveTarget: (args) => resolveTarget(args.workspace_id, args.rel_path),
    async execute(ctx: RequestContext, args, limits) {
      const scopes = effectiveVisibleScopes(ctx);
      const current = workspace(args.workspace_id);
      if (!current || ctx.viewer.role !== "owner" || !scopes.includes(current.visibility) ||
          (ctx.location?.workspace_id && ctx.location.workspace_id !== current.id)) return deny("SCOPE_FORBIDDEN");
      const relPath = safeRelativePath(args.rel_path);
      if (!relPath) return deny("PATH_FORBIDDEN");
      const start = args.start_line ?? 1;
      const column = args.start_column ?? 1;
      const end = args.end_line;
      const tail = args.tail_lines;
      if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 1 ||
          typeof column !== "number" || !Number.isSafeInteger(column) || column < 1 ||
          (tail !== undefined && (typeof tail !== "number" || !Number.isSafeInteger(tail) || tail < 1 || tail > MAX_LINES ||
            args.start_line !== undefined || args.start_column !== undefined || end !== undefined)) ||
          (end !== undefined && (typeof end !== "number" || !Number.isSafeInteger(end) || end < start))) {
        return result("failed", { reason_code: "INVALID_ARGUMENTS" });
      }
      const checked = await ipc.checkPath({
        visible_scopes: scopes, workspace_id: current.id, rel_path: relPath, op: "read",
      }).catch(() => undefined);
      if (workspace(current.id) !== current) return deny("SCOPE_FORBIDDEN");
      if (!checked?.allowed && checked?.reason_code === "PATH_NOT_FOUND") return fileNotFound(current.id, relPath);
      if (!checked?.allowed) return deny(checked?.reason_code ?? "POLICY_ERROR");
      if (checked.resolved_rel_path !== undefined && checked.resolved_rel_path !== relPath) {
        return deny("PATH_FORBIDDEN");
      }
      const stillAllowed = () => workspace(current.id) === current && effectiveVisibleScopes(ctx).includes(current.visibility);
      const indexedPage = async (file: FileRecord) => {
        const page = await readDocumentPage(ipc, {
          scopes, workspaceId: current.id, docId: file.doc_id, start,
          end: Math.min(start + MAX_LINES - 1, typeof end === "number" ? end : Infinity),
          column, chars: limits?.max_content_chars ?? 4000, file,
          ...(typeof tail === "number" ? { tail } : {}),
        });
        return stillAllowed() ? page : deny("SCOPE_FORBIDDEN");
      };
      try {
        const root = workspaceRoot(current, cwd);
        const rich = PARSED_DOCUMENT_PATH.test(relPath);
        const generated = rich && current.visibility !== "blog-public" &&
          args.rel_path === relPath && generatedOfficeCheck(ctx,current.id,relPath);
        let text: string;
        if (generated) {
          // An index can lag, or describe an older file at the same path.
          // Only parse the exact locally generated bytes of this live task.
          const bytes = readDirectBytes(root,relPath,Math.min(64,config.document_parser.max_file_mb)*1024*1024);
          if (!generated(bytes)) return documentFailure({code:"INDEX_STALE"});
          const unavailable = (hint: string) => result("failed",{
            reason_code:"DOCUMENT_UNAVAILABLE", workspace_id:current.id, rel_path:relPath,
            package_verified:true, hint,
          });
          if (config.document_parser.provider === "disabled") {
            return unavailable("未启用正文解析。磁盘字节与生成包一致，无法核对正文或排版。");
          }
          const parsed = await import("./doc-parser.ts").then(({parseDocumentBuffer}) =>
            parseDocumentBuffer(bytes,{fileName:relPath,config:{...config.document_parser,provider:"builtin"},
              allowLocalOcr:false})).catch(()=>undefined);
          const check = await ipc.checkPath({
            visible_scopes:effectiveVisibleScopes(ctx),workspace_id:current.id,rel_path:relPath,op:"read",
          }).catch(()=>undefined);
          if (!stillAllowed()) return deny("SCOPE_FORBIDDEN");
          if (!check?.allowed) return deny(check?.reason_code ?? "POLICY_ERROR");
          if (check.resolved_rel_path !== undefined && check.resolved_rel_path !== relPath) return deny("PATH_FORBIDDEN");
          if (!generated(bytes)) return documentFailure({code:"INDEX_STALE"});
          if (!parsed?.text || parsed.skipped_reason) {
            return unavailable("内置解析器未能提取正文。磁盘字节与生成包一致，无法核对正文或排版。");
          }
          text = parsed.text;
        } else if (ipc.readOriginal && /\.(?:pdf|html?)$/i.test(relPath) &&
                   !current.visibility.startsWith("blog-public") && config.document_parser.provider !== "disabled" &&
                   lstatSync(resolveDirectPath(root, relPath)).size <= (/\.pdf$/i.test(relPath) ? 16 : 1) * 1024 * 1024) {
          const target = { workspace_id: current.id, visible_scopes: [current.visibility], path: relPath };
          const original = await ipc.readOriginal(target).catch(error =>
            error instanceof IpcClientError && error.code === "METHOD_NOT_FOUND" ? "unsupported" as const : undefined);
          if (!stillAllowed()) return deny("SCOPE_FORBIDDEN");
          if (original === "unsupported") {
            // Only a known older daemon may fall back. Never substitute stale index data after revocation.
            const list = await ipc.listCatalog({
              workspace_id: current.id, visible_scopes: target.visible_scopes,
              filters: { path_prefix: relPath }, offset: 0, limit: 20,
            });
            if (!stillAllowed()) return deny("SCOPE_FORBIDDEN");
            const file = list.files.find(row => row.rel_path === relPath && row.workspace_id === current.id &&
              row.visibility === current.visibility && row.index_state !== "deleted" && hasDocumentText(row));
            if (!file) return result("failed", {
              reason_code: "DOCUMENT_UNAVAILABLE", hint: "当前数据服务不支持读取原件。请更新并重启 Savalet。",
            });
            return await indexedPage(file);
          }
          if (!original?.bytes_base64 || original.file.rel_path !== relPath || original.file.visibility !== current.visibility ||
              original.file.workspace_id !== current.id || original.file.index_state === "deleted") {
            return documentFailure({ code: "DOCUMENT_UNAVAILABLE" });
          }
          const hash = original.file.content_hash;
          const key = JSON.stringify([current.id, original.file.doc_id, hash]);
          const cached = parsedOriginals.get(key);
          if (cached && cached.expires > Date.now()) {
            text = cached.text;
          } else {
            const bytes = Buffer.from(original.bytes_base64, "base64");
            const pdf = /\.pdf$/i.test(relPath);
            if (pdf) {
              const { readNativePdf } = await import("./pdf-reader.ts");
              text = (await readNativePdf(bytes, config.document_parser)).text;
            } else {
              const { parseDocumentBuffer } = await import("./doc-parser.ts");
              text = (await parseDocumentBuffer(bytes, {
                fileName: relPath, config: { ...config.document_parser, provider: "builtin" }, allowLocalOcr: false,
              })).text;
            }
            const checked = await ipc.readOriginal({ ...target, verify_hash: hash }).catch(() => undefined);
            if (!stillAllowed()) return deny("SCOPE_FORBIDDEN");
            if (checked?.file.content_hash !== hash || checked.file.doc_id !== original.file.doc_id) {
              return documentFailure({ code: "INDEX_STALE" });
            }
            if (text.trim() && text.length <= 512 * 1024) {
              for (const [id, item] of parsedOriginals) if (item.expires <= Date.now()) parsedOriginals.delete(id);
              if (parsedOriginals.size >= 3) parsedOriginals.delete(parsedOriginals.keys().next().value!);
              parsedOriginals.set(key, { text, expires: Date.now() + 90_000 });
            }
          }
          // An existing OCR layer may be the only readable source for a scanned document.
          if (!text.trim()) {
            if (!hasDocumentText(original.file)) return documentFailure({ code: "UNSUPPORTED_CONTENT" });
            return await indexedPage(original.file);
          }
        } else if (rich || lstatSync(resolveDirectPath(root, relPath)).size > MAX_FILE_BYTES) {
          const list = await ipc.listCatalog({
            workspace_id: current.id, visible_scopes: scopes, filters: { path_prefix: relPath }, offset: 0, limit: 20,
          });
          if (!stillAllowed()) return deny("SCOPE_FORBIDDEN");
          const file = list.files.find(f => f.rel_path === relPath && f.workspace_id === current.id &&
            f.visibility === current.visibility && f.index_state !== "deleted");
          if (!file) return result("failed", {
            reason_code: rich ? "DOCUMENT_UNAVAILABLE" : "FILE_TOO_LARGE",
            hint: rich ? "未找到此路径的正文记录，检查路径或刷新目录。" : "文本超过 512 KiB 且没有可读索引。",
          });
          if (hasDocumentText(file)) {
            return await indexedPage(file);
          }
          // A catalog-only private work folder allows an explicit, ephemeral
          // local read. No indexing, cloud parser, or bypass of excluded files.
          if (!rich || current.default_depth !== "catalog-only" || current.visibility === "blog-public" ||
              config.document_parser.provider === "disabled") {
            return result("failed", {
              reason_code: rich ? "UNSUPPORTED_CONTENT" : "FILE_TOO_LARGE", index_state: file.index_state,
              hint: file.index_state === "pending" ? "正文仍在索引中，请稍后再读。" :
                file.index_state === "failed" ? "该文件索引失败，可检查解析状态或选其他文件。" :
                rich ? "此文件未提取到正文，请查同目录其他已索引资料。" : "文本超过 512 KiB 且没有可读索引。",
            });
          }
          const { parseDocumentBuffer } = await import("./doc-parser.ts");
          if (!stillAllowed()) return deny("SCOPE_FORBIDDEN");
          const bytes = readDirectBytes(root, relPath, Math.min(64, config.document_parser.max_file_mb) * 1024 * 1024);
          const parsed = await parseDocumentBuffer(bytes, {
            fileName: relPath, config: { ...config.document_parser, provider: "builtin" },
          });
          if (!stillAllowed()) return deny("SCOPE_FORBIDDEN");
          if (parsed.skipped_reason || !parsed.text) return documentFailure({ code: "UNSUPPORTED_CONTENT" });
          text = parsed.text;
        } else {
          text = readDirectText(root, relPath);
        }
        const lines = redactText(text, { preserve_line_breaks: true }).split(/\r\n|\n|\r/);
        if (lines.at(-1) === "") lines.pop();
        const source = rich ? { source: "local_parser", ...(generated ? {package_verified:true} : {}) } : {};
        const chars = limits?.max_content_chars ?? 4000;
        if (typeof tail === "number") {
          const page = tailPage(lines, tail, chars);
          if (!page) return result("failed", { reason_code: "INVALID_ARGUMENTS" });
          return result("success", {
            workspace_id: current.id, rel_path: relPath,
            ...source, start_line: page.start, end_line: lines.length, total_lines: lines.length,
            ...(page.column > 1 ? { start_column: page.column } : {}),
            content: page.text, truncated: page.clipped,
          }, page.clipped);
        }
        if (start > Math.max(1, lines.length)) return documentFailure({ code: "INVALID_RANGE" });
        const startLine = start;
        const endLine = Math.min(lines.length, startLine + MAX_LINES - 1, typeof end === "number" ? end : Infinity);
        const page = textPage(lines.slice(startLine - 1, endLine), startLine, column, chars);
        if (!page) return result("failed", { reason_code: "INVALID_ARGUMENTS" });
        const nextCursor = page.next ?? (endLine < lines.length ? `line:${endLine + 1}` : undefined);
        const truncated = !!nextCursor;
        return {
          call_id: "",
          status: "success",
          content: {
            workspace_id: current.id,
            rel_path: relPath,
            ...source,
            start_line: startLine,
            ...(column > 1 ? { start_column: column } : {}),
            end_line: page.end,
            total_lines: lines.length,
            content: page.text,
            truncated,
          },
          evidence_ids: [],
          truncated,
          ...(nextCursor ? { next_cursor: nextCursor } : {}),
        };
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        const errCode = (error as NodeJS.ErrnoException)?.code;
        if (errCode === "ENOENT") return fileNotFound(current.id, relPath);
        if (code === "FILE_TOO_LARGE") {
          return result("failed", { reason_code: "FILE_TOO_LARGE", hint: "文件超过直接读取上限，可改用已索引的正文。" });
        }
        if (code === "BINARY_FILE") {
          return result("failed", { reason_code: "UNSUPPORTED_CONTENT", hint: "此文件为二进制或非 UTF-8 编码，无法直接读取。" });
        }
        if (code === "NOT_A_FILE") return result("failed", { reason_code: "NOT_A_FILE", hint: "路径指向目录，请列出文件。" });
        if (code === "PATH_FORBIDDEN" || errCode === "EPERM" || errCode === "EACCES") return deny("PATH_FORBIDDEN");
        return documentFailure(error);
      }
    },
  }, {
    name: "workspace.search_files",
    action: "index.read",
    description:
      "path_pattern 可查任意大小的文件名。query 只查 512 KiB 内 UTF-8 纯文本行。文档、图片和大文件的正文用 knowledge.search 或 workspace.read_file。",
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
    resolveTarget: (args) => resolveTarget(args.workspace_id, directoryArgument(args.rel_dir)),
    async execute(ctx: RequestContext, args, limits) {
      const scopes = effectiveVisibleScopes(ctx);
      const current = workspace(args.workspace_id);
      if (!current || ctx.viewer.role !== "owner" || !scopes.includes(current.visibility) ||
          (ctx.location?.workspace_id && ctx.location.workspace_id !== current.id)) return deny("SCOPE_FORBIDDEN");
      const dir = directoryArgument(args.rel_dir);
      const relDir = dir === undefined ? "" : safeRelativePath(dir);
      if (relDir === undefined) return deny("PATH_FORBIDDEN");
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const pathPattern = typeof args.path_pattern === "string" ? args.path_pattern.trim().replace(/\\/g, "/") : "";
      if (pathPattern.length > 160 || query.length > 160) {
        return result("failed", { reason_code: "INVALID_ARGUMENTS" });
      }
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
      const maxMatches = Math.max(1, Math.min(50, rawMax, limits?.max_items ?? 50));
      const caseSensitive = args.case_sensitive === true;
      const needle = caseSensitive ? query : query.toLowerCase();
      const root = workspaceRoot(current, cwd);

      try {
        resolveDirectPath(root, relDir);
      } catch {
        return deny("PATH_FORBIDDEN");
      }

      const { files, truncated: scanTruncated } = await collectSearchableFiles(root, relDir, pathPattern, caseSensitive);
      if (workspace(current.id) !== current) return deny("SCOPE_FORBIDDEN");
      const matches: Array<{ rel_path: string; line: number; text: string }> = [];
      const allowedNames: string[] = [];
      let scanned = 0;
      let skipped = 0;
      let truncated = scanTruncated;
      for (const relPath of files) {
        if (matches.length >= maxMatches) {
          truncated = true;
          break;
        }
        const checked = await ipc.checkPath({
          visible_scopes: scopes, workspace_id: current.id, rel_path: relPath, op: "read",
        }).catch(() => undefined);
        if (workspace(current.id) !== current) return deny("SCOPE_FORBIDDEN");
        if (!checked) return deny("POLICY_ERROR");
        if (!checked.allowed || (checked.resolved_rel_path !== undefined && checked.resolved_rel_path !== relPath)) continue;
        if (!query) {
          allowedNames.push(relPath);
          continue;
        }
        if (PARSED_DOCUMENT_PATH.test(relPath)) { skipped++; continue; }
        let text: string;
        try {
          text = readDirectText(root, relPath);
        } catch {
          skipped++;
          continue;
        }
        scanned++;
        const lines = redactText(text, { preserve_line_breaks: true }).split(/\r\n|\n|\r/);
        for (let idx = 0; idx < lines.length; idx += 1) {
          const lineText = lines[idx] ?? "";
          const hay = caseSensitive ? lineText : lineText.toLowerCase();
          if (hay.includes(needle)) {
            matches.push({
              rel_path: relPath,
              line: idx + 1,
              text: lineText.trim().slice(0, 240),
            });
            if (matches.length >= maxMatches) {
              truncated = true;
              break;
            }
          }
        }
      }

      if (!query) {
        truncated ||= allowedNames.length > maxMatches;
        return result("success", {
          workspace_id: current.id, rel_dir: relDir, files: allowedNames.slice(0, maxMatches),
          total_matched_files: allowedNames.length, truncated,
        }, truncated);
      }
      return result(
        "success",
        {
          workspace_id: current.id,
          rel_dir: relDir,
          query,
          matches,
          scanned_files: scanned,
          ...(skipped ? { skipped_files: skipped, hint: "仅查了小型纯文本。查其他文件请用 knowledge.search 或按路径读取。" } : {}),
          truncated,
        },
        truncated,
      );
    },
  }];

  return entries.map(tool => guardFolderAccess(config, ipc, tool));
}

// Direct reads and plugin approval previews can both read unindexed files.
// Keep policy and validation in ToolRuntime, then check actual folder activity
// before opening a file and again before handing its contents to the caller.
export function guardFolderAccess(config: SavaletAppConfig, ipc: SavaletdClient, tool: RegisteredTool): RegisteredTool {
  const workspace = (id: unknown) => config.workspaces.find(item => item.id === id);
  const guard = (run: RegisteredTool["execute"]): RegisteredTool["execute"] => async (ctx, args, limits) => {
    const root = workspace(args.workspace_id);
    if (!root || ctx.viewer.role !== "owner" ||
        (!tool.prepareApproval && !effectiveVisibleScopes(ctx).includes(root.visibility)) ||
        (ctx.location?.workspace_id && ctx.location.workspace_id !== root.id)) return deny("SCOPE_FORBIDDEN");
    const blocked = async () => {
      const snapshot = await workspaceActivity(ipc, root.id);
      if (workspace(root.id) !== root) return "SCOPE_FORBIDDEN";
      return activityBlock(snapshot, root.id);
    };
    const before = await blocked();
    if (before) return deny(before);
    const output = await run.call(tool, ctx, args, limits);
    const after = await blocked();
    return after ? deny(after) : output;
  };
  return {
    ...tool, execute: guard(tool.execute),
    ...(tool.prepareApproval ? { prepareApproval: guard(tool.prepareApproval) } : {}),
  };
}
