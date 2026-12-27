import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync, type Stats,
} from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import type {
  FilesystemErrorDetail,
  PluginManifest,
  PolicyReasonCode,
  RequestContext,
  SavaletdClient,
  ToolResult,
} from "@savalet/contracts";
import {
  checkRelativePathSafety,
  describeFilesystemError,
  effectiveVisibleScopes,
  SAFE_WRITABLE_TEXT_EXTENSIONS as DEFAULT_ALLOWED_EXTENSIONS,
  type PluginToolDefinition,
  type SavaletPlugin,
} from "@savalet/plugin-host";

/**
 * 本地主人受控笔记/备注写入插件。
 *
 * 安全边界：
 * - `local_notes.write` 永远只返回 `pending_approval`，不会写盘；
 * - 真正的落盘只能通过 `executeApprovedNoteWrite`，且必须：
 *   1. 当前身份是本地主人（guest 一律拒绝）；
 *   2. 调用方显式提供与主人身份一致的确认人；
 *   3. 先经 `ipc.checkPath(..., op: "write_note")` 硬校验；
 *   4. 再拒绝 `blog-public`、非白名单后缀、软链接与工作区逃逸。
 */

export const LOCAL_NOTES_PLUGIN_ID = "local-notes";
export const LOCAL_PATCH_TOOL = "local_notes.patch";
export const LOCAL_NOTES_TOOL_NAME = "local_notes.write";
export const LOCAL_NOTES_CONTROLLED_ACTION = "note.write";
export { correctedOfficeSource } from "./office-spec.ts";

export const localNotesManifest: PluginManifest = {
  id: LOCAL_NOTES_PLUGIN_ID,
  version: "0.1.0",
  provides: {
    routes: ["AGENT_LOOP"],
    tools: [LOCAL_NOTES_TOOL_NAME],
  },
  requires: {
    services: ["ipc_client", "policy_core"],
  },
  hooks: [],
};

const DEFAULT_FORBIDDEN_WORKSPACES = ["ws_blog_public"];
const OFFICE_FORMATS = new Set([".xlsx", ".docx", ".pptx"]);
const DEFAULT_MAX_CONTENT_BYTES = 256 * 1024;
const MAX_EXISTING_NOTE_BYTES = 8 * 1024 * 1024;
const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export type LocalNoteWriteMode = "create" | "append";

export type LocalNoteWriteReason =
  | PolicyReasonCode
  | "CONFIRMATION_REQUIRED"
  | "INVALID_ARGUMENTS"
  | "TARGET_EXISTS"
  | "WORKSPACE_UNAVAILABLE"
  | "WRITE_FAILED";

export interface LocalNotesWriteParams {
  workspace_id: string;
  scope: string;
  rel_path: string;
  content: string;
  mode?: LocalNoteWriteMode;
  /** 由本地入口（CLI / Web 控制台）在人工确认后填写的确认人；不得来自模型。 */
  confirmed_by: string;
  confirmed_at?: string;
}

export interface LocalNoteAuditEntry {
  audit_id: string;
  timestamp: string;
  action: "note.write";
  workspace_id: string;
  scope: string;
  rel_path: string;
  mode: LocalNoteWriteMode;
  bytes: number;
  allowed: boolean;
  reason_code: LocalNoteWriteReason;
  confirmed_by: string;
  path_check: "allowed" | "denied" | "not_called";
}

export interface LocalNotesWriteDeps {
  /** Only the trusted host supplies the checkpoint barrier. */
  before_write?: (relPath: string, original: Buffer | null, updated: Buffer) => void;
  /** Only a live host journal can replace its own verified, just-created package. */
  correct_generated?: (relPath:string, bytes:Buffer)=>void;
  still_enabled?: () => boolean;
  /** 由服务端配置解析得到的受控工作区根目录，绝不接受客户端传入。 */
  workspace_root: string;
  /** 工作区可见范围；为 `blog-public` 时禁止写入。 */
  workspace_visibility?: string;
  forbidden_workspace_ids?: readonly string[];
  allowed_extensions?: readonly string[];
  max_content_bytes?: number;
  audit?: (entry: Readonly<LocalNoteAuditEntry>) => void;
  now?: () => Date;
}

export interface LocalNoteWriteResult {
  status: "success" | "denied" | "failed";
  reason_code: LocalNoteWriteReason;
  rel_path: string;
  bytes_written: number;
  audit: LocalNoteAuditEntry;
  error_detail?: FilesystemErrorDetail;
}

export interface LocalNotesPluginOptions {
  /** Reuse the server's exact-edit implementation without requiring the research plugin. */
  patch_tool?: PluginToolDefinition;
  approval_prompt?: (relPath: string) => string;
  resolve_workspace_scope?: (workspaceId: string) => string | undefined;
}

interface AuditDraft {
  workspace_id: string;
  scope: string;
  rel_path: string;
  mode: LocalNoteWriteMode;
  bytes: number;
  allowed: boolean;
  reason_code: LocalNoteWriteReason;
  confirmed_by: string;
  path_check: "allowed" | "denied" | "not_called";
}

export function parseLocalNoteWriteMode(value: unknown): LocalNoteWriteMode | null {
  if (value === undefined) return "create";
  if (value === "create" || value === "append") return value;
  return null;
}

function defaultApprovalPrompt(relPath: string): string {
  return `确认将内容写入受控笔记 ${relPath} 吗？确认前不会写盘。`;
}

function recordAudit(
  draft: AuditDraft,
  deps: LocalNotesWriteDeps,
): LocalNoteAuditEntry {
  const now = deps.now ? deps.now() : new Date();
  const entry: LocalNoteAuditEntry = Object.freeze({
    audit_id: `note_audit_${randomUUID()}`,
    timestamp: now.toISOString(),
    action: "note.write",
    workspace_id: draft.workspace_id,
    scope: draft.scope,
    rel_path: draft.rel_path,
    mode: draft.mode,
    bytes: draft.bytes,
    allowed: draft.allowed,
    reason_code: draft.reason_code,
    confirmed_by: draft.confirmed_by,
    path_check: draft.path_check,
  });
  if (deps.audit) {
    try {
      deps.audit(entry);
    } catch {
      // 审计回调失败不改变已经做出的拒绝/允许结果，也不能让调用方获得额外能力。
    }
  }
  return entry;
}

function result(
  status: LocalNoteWriteResult["status"],
  reason_code: LocalNoteWriteReason,
  rel_path: string,
  bytes_written: number,
  draft: AuditDraft,
  deps: LocalNotesWriteDeps,
  error_detail?: FilesystemErrorDetail,
): LocalNoteWriteResult {
  return {
    status,
    reason_code,
    rel_path,
    bytes_written,
    audit: recordAudit({ ...draft, reason_code }, deps),
    ...(error_detail ? { error_detail } : {}),
  };
}

function isSafeExtension(relPath: string, allowed: readonly string[]): boolean {
  const extension = extname(relPath).toLowerCase();
  return DEFAULT_ALLOWED_EXTENSIONS.includes(extension) && allowed.includes(extension);
}

/**
 * 检查目录路径上已存在的每一级组件，拒绝软链接；同时确认最终父目录仍在工作区根内。
 * 该检查是 Rust `savalet-security` 之外的纵深防御，不替代 `ipc.checkPath`。
 */
function assertNoSymlinkComponents(root: string, target: string): boolean {
  const relativeTarget = relative(root, target);
  if (relativeTarget === ".." || relativeTarget.startsWith(".." + sep) || isAbsolute(relativeTarget)) {
    return false;
  }
  const segments = relativeTarget.split(/[\\/]/).filter(Boolean);
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!segment) continue;
    current = resolve(current, segment);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (!info) continue;
    if (info.isSymbolicLink()) return false;
    const isLast = index === segments.length - 1;
    if (!isLast && !info.isDirectory()) return false;
  }
  return true;
}

type NoteWriteStage = "workspace_realpath" | "path_components" | "parent_lstat" | "parent_mkdir" |
  "parent_realpath" | "target_lstat" | "append_open" | "append_read" | "append_recheck" |
  "append_close" | "checkpoint" | "create_open" | "write_or_close";

function appendExistingText(
  root: string, target: string, existing: Stats, content: string, setStage: (stage: NoteWriteStage) => void,
  checkpoint?: (before: Buffer, after: Buffer) => void,
): boolean {
  if (existing.size > MAX_EXISTING_NOTE_BYTES || existing.nlink > 1) return false;
  setStage("append_open");
  const fd = openSync(target, constants.O_RDWR | constants.O_APPEND |
    (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  let writeStarted = false;
  let failed = false;
  try {
    setStage("append_read");
    const info = fstatSync(fd);
    if (!info.isFile() || info.dev !== existing.dev || info.ino !== existing.ino ||
        info.nlink > 1 || info.size > MAX_EXISTING_NOTE_BYTES) return false;
    const original = checkpoint ? Buffer.alloc(info.size) : undefined;
    const buffer = Buffer.alloc(64 * 1024);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    // Read the original bytes through the same descriptor used to append.
    for (let offset = 0; offset < info.size;) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, info.size - offset), offset);
      if (count === 0) return false;
      const bytes = buffer.subarray(0, count);
      if (original) bytes.copy(original, offset);
      if (bytes.includes(0)) return false;
      try {
        decoder.decode(bytes, { stream: offset + count < info.size });
      } catch {
        return false;
      }
      offset += count;
    }
    setStage("append_recheck");
    const latest = fstatSync(fd);
    if (!assertNoSymlinkComponents(root, dirname(target)) ||
        latest.size !== info.size || latest.nlink > 1) return false;
    const current = lstatSync(target);
    if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino ||
        current.nlink > 1 || current.size !== info.size) return false;
    setStage("checkpoint");
    if (original) checkpoint?.(original, Buffer.concat([original, Buffer.from(content)]));
    setStage("write_or_close");
    writeStarted = true;
    writeFileSync(fd, content, "utf8");
    return true;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (!failed && !writeStarted) setStage("append_close");
    try {
      closeSync(fd);
    } catch (error) {
      if (!failed) throw error;
    }
  }
}

/**
 * 仅由人类显式确认后调用的受控写入函数。
 *
 * 未通过 `ipc.checkPath(..., "write_note")`、`blog-public` 工作区、非白名单后缀、
 * 软链接或任何工作区逃逸都会在落盘前被拒绝。
 */
export async function executeApprovedNoteWrite(
  ctx: RequestContext,
  ipc: SavaletdClient,
  params: LocalNotesWriteParams,
  deps: LocalNotesWriteDeps,
): Promise<LocalNoteWriteResult> {
  const mode = parseLocalNoteWriteMode(params?.mode);
  const rawRelPath = typeof params?.rel_path === "string" ? params.rel_path : "";
  const confirmedBy = typeof params?.confirmed_by === "string" ? params.confirmed_by.trim() : "";
  const workspaceId = typeof params?.workspace_id === "string" ? params.workspace_id : "";
  const scope = typeof params?.scope === "string" ? params.scope : "";
  const content = typeof params?.content === "string" ? params.content : "";
  const office = OFFICE_FORMATS.has(extname(rawRelPath).toLowerCase());
  const allowedExtensions =
    Array.isArray(deps?.allowed_extensions) && deps.allowed_extensions.length > 0
      ? deps.allowed_extensions.map((extension) => extension.toLowerCase())
      : [...DEFAULT_ALLOWED_EXTENSIONS, ...OFFICE_FORMATS];
  const forbiddenWorkspaces = new Set(
    Array.isArray(deps?.forbidden_workspace_ids) && deps.forbidden_workspace_ids.length > 0
      ? deps.forbidden_workspace_ids
      : DEFAULT_FORBIDDEN_WORKSPACES,
  );
  const maxBytes =
    typeof deps?.max_content_bytes === "number" && deps.max_content_bytes > 0
      ? Math.floor(deps.max_content_bytes)
      : DEFAULT_MAX_CONTENT_BYTES;

  const baseDraft: AuditDraft = {
    workspace_id: workspaceId.slice(0, 128),
    scope: scope.slice(0, 128),
    rel_path: rawRelPath.slice(0, 512),
    mode: mode ?? "create",
    bytes: Buffer.byteLength(content, "utf8"),
    allowed: false,
    reason_code: "INVALID_ARGUMENTS",
    confirmed_by: confirmedBy.slice(0, 128),
    path_check: "not_called",
  };

  // 1. 身份与确认人必须一致；guest 永远不能进入受控写入。
  if (!ctx || !ctx.viewer || ctx.viewer.role !== "owner") {
    return result("denied", "ACTION_FORBIDDEN", baseDraft.rel_path, 0, baseDraft, deps);
  }
  if (confirmedBy.length === 0 || confirmedBy !== ctx.viewer.user_id) {
    return result("denied", "CONFIRMATION_REQUIRED", baseDraft.rel_path, 0, baseDraft, deps);
  }

  // 2. 参数基础校验。
  if (
    mode === null ||
    !WORKSPACE_ID_PATTERN.test(workspaceId) ||
    scope.length === 0 ||
    content.length === 0 ||
    content.includes("\0") ||
    !content.isWellFormed() ||
    Buffer.byteLength(content, "utf8") > maxBytes
  ) {
    return result("denied", "INVALID_ARGUMENTS", baseDraft.rel_path, 0, baseDraft, deps);
  }

  // 3. 公开博客工作区与 `blog-public` 作用域一律禁止写入。
  if (
    forbiddenWorkspaces.has(workspaceId) ||
    (typeof deps.workspace_visibility === "string" &&
      deps.workspace_visibility.startsWith("blog-public")) ||
    scope === "blog-public" ||
    scope.startsWith("blog-public:") ||
    scope === "global"
  ) {
    return result("denied", "SCOPE_FORBIDDEN", baseDraft.rel_path, 0, baseDraft, deps);
  }
  const scopes = effectiveVisibleScopes(ctx);
  if (!scopes.includes(scope)) {
    return result("denied", "SCOPE_FORBIDDEN", baseDraft.rel_path, 0, baseDraft, deps);
  }

  // 4. 相对路径硬校验（拒绝绝对路径、`..`、敏感文件名与控制字符）。
  const pathCheck = checkRelativePathSafety(rawRelPath);
  if (!pathCheck.allowed || !pathCheck.normalized) {
    baseDraft.reason_code = "PATH_FORBIDDEN";
    return result("denied", "PATH_FORBIDDEN", baseDraft.rel_path, 0, baseDraft, deps);
  }
  const relPath = pathCheck.normalized;
  baseDraft.rel_path = relPath;
  if (office ? mode !== "create" || !allowedExtensions.includes(extname(relPath).toLowerCase())
      : !isSafeExtension(relPath, allowedExtensions)) {
    baseDraft.reason_code = "PATH_FORBIDDEN";
    return result("denied", "PATH_FORBIDDEN", relPath, 0, baseDraft, deps);
  }

  // 只对尚未打开文件的创建操作重试。重新经过 Rust 和本地路径校验，最终仅审计一次。
  let binary: Buffer | undefined;
  const retryDelays = [60, 180];
  const attempt = async (index: number): Promise<LocalNoteWriteResult> => {
    if (deps.still_enabled && !deps.still_enabled()) {
      return result("denied", "ACTION_FORBIDDEN", relPath, 0, baseDraft, deps);
    }
    // 5. 必须经 Rust 数据面 checkPath(write_note) 校验。
    let pathCheckResult;
    try {
      pathCheckResult = await ipc.checkPath({
        visible_scopes: scopes,
        workspace_id: workspaceId,
        rel_path: relPath,
        op: "write_note",
      });
    } catch {
      baseDraft.reason_code = "POLICY_ERROR";
      baseDraft.path_check = "denied";
      return result("denied", "POLICY_ERROR", relPath, 0, baseDraft, deps);
    }
    if (!pathCheckResult || pathCheckResult.allowed !== true) {
      baseDraft.reason_code = pathCheckResult?.reason_code ?? "PATH_FORBIDDEN";
      baseDraft.path_check = "denied";
      return result(
        "denied",
        baseDraft.reason_code,
        relPath,
        0,
        baseDraft,
        deps,
      );
    }
    baseDraft.path_check = "allowed";
    if (deps.still_enabled && !deps.still_enabled()) {
      return result("denied", "ACTION_FORBIDDEN", relPath, 0, baseDraft, deps);
    }

    const resolvedRelPath =
      typeof pathCheckResult.resolved_rel_path === "string" &&
      pathCheckResult.resolved_rel_path.length > 0
        ? pathCheckResult.resolved_rel_path
        : relPath;
    const resolvedCheck = checkRelativePathSafety(resolvedRelPath);
    if (!resolvedCheck.allowed || !resolvedCheck.normalized) {
      baseDraft.reason_code = "PATH_FORBIDDEN";
      return result("denied", "PATH_FORBIDDEN", relPath, 0, baseDraft, deps);
    }
    const finalRelPath = resolvedCheck.normalized;
    baseDraft.rel_path = finalRelPath;
    if (office ? finalRelPath !== relPath : !isSafeExtension(finalRelPath, allowedExtensions)) {
      baseDraft.reason_code = "PATH_FORBIDDEN";
      return result("denied", "PATH_FORBIDDEN", finalRelPath, 0, baseDraft, deps);
    }

    if (office && !binary) {
      try {
        const { renderOffice } = await import("./office.ts");
        binary = await renderOffice(extname(finalRelPath).toLowerCase(), content);
        baseDraft.bytes = binary.length;
      } catch {
        return result("failed", "INVALID_ARGUMENTS", finalRelPath, 0, baseDraft, deps);
      }
      if (deps.still_enabled && !deps.still_enabled()) {
        return result("denied", "ACTION_FORBIDDEN", finalRelPath, 0, baseDraft, deps);
      }
      // Rendering is asynchronous. Recheck the authorized destination
      // before handing bytes to the request-scoped commit barrier.
      if (deps.correct_generated) return attempt(index);
    }
    // 6. 文件系统纵深防御：工作区根必须真实存在，目标不得借助软链接逃逸。
    const fail = (status: "denied" | "failed", reason: LocalNoteWriteReason, detail?: FilesystemErrorDetail) =>
      result(status, reason, finalRelPath, 0, baseDraft, deps, detail);
    let stage: NoteWriteStage = "workspace_realpath";
    const setStage = (next: NoteWriteStage) => { stage = next; };
    try {
      const rootReal = realpathSync.native(resolve(deps.workspace_root));
      const target = resolve(rootReal, finalRelPath);
      const parent = dirname(target);
      setStage("path_components");
      if (!assertNoSymlinkComponents(rootReal, parent)) return fail("denied", "PATH_FORBIDDEN");

      setStage("parent_lstat");
      const parentInfo = lstatSync(parent, { throwIfNoEntry: false });
      if (parentInfo && !parentInfo.isDirectory()) return fail("denied", "PATH_FORBIDDEN");
      if (!parentInfo) {
        if (deps.correct_generated) return fail("denied","PATH_FORBIDDEN");
        setStage("parent_mkdir");
        mkdirSync(parent, { recursive: true, mode: 0o700 });
      }
      setStage("parent_realpath");
      const parentReal = realpathSync.native(parent);
      const parentRelative = relative(rootReal, parentReal);
      if (parentRelative === ".." || parentRelative.startsWith(".." + sep) || isAbsolute(parentRelative)) {
        return fail("denied", "PATH_FORBIDDEN");
      }
      setStage("path_components");
      if (!assertNoSymlinkComponents(rootReal, parent)) return fail("denied", "PATH_FORBIDDEN");

      setStage("target_lstat");
      const existing = lstatSync(target, { throwIfNoEntry: false });
      if (existing && !existing.isFile()) return fail("denied", "PATH_FORBIDDEN");
      if (deps.correct_generated) {
        if (!binary || !existing || existing.nlink!==1 || relPath!==rawRelPath) return fail("denied","PATH_FORBIDDEN");
        setStage("checkpoint");
        deps.correct_generated(finalRelPath,binary);
      } else if (existing) {
        if (mode === "create") return fail("failed", "TARGET_EXISTS");
        if (!appendExistingText(rootReal, target, existing, content, setStage, deps.before_write
          ? (before, after) => deps.before_write!(finalRelPath, before, after) : undefined)) {
          return fail("denied", "PATH_FORBIDDEN");
        }
      } else {
        setStage("checkpoint");
        deps.before_write?.(finalRelPath, null, binary ?? Buffer.from(content));
        setStage("create_open");
        const fd = openSync(target, binary ? "wx+" : "wx", 0o600);
        setStage("write_or_close");
        try {
          if (binary) {
            writeFileSync(fd, binary);
            const actual = Buffer.alloc(binary.length);
            let offset = 0;
            while (offset < actual.length) {
              const n = readSync(fd, actual, offset, actual.length - offset, offset);
              if (!n) throw new Error("Short office read");
              offset += n;
            }
            if (fstatSync(fd).size !== binary.length || !actual.equals(binary)) throw new Error("Office readback mismatch");
          } else writeFileSync(fd, content, "utf8");
        } catch (error) {
          try { closeSync(fd); } catch { /* Preserve the write error. */ }
          throw error;
        }
        closeSync(fd);
      }
    } catch (error) {
      const detail = describeFilesystemError(stage, error);
      const delay = retryDelays[index];
      if (mode === "create" && delay !== undefined &&
          (detail.stage === "parent_mkdir" || detail.stage === "create_open") &&
          (detail.code === "EBUSY" || (process.platform === "win32" && detail.code === "EPERM"))) {
        await new Promise((resume) => setTimeout(resume, delay));
        return attempt(index + 1);
      }
      const reason = detail.stage === "workspace_realpath" ? "WORKSPACE_UNAVAILABLE" :
        detail.stage === "create_open" && detail.code === "EEXIST" ? "TARGET_EXISTS" : "WRITE_FAILED";
      return fail("failed", reason, detail);
    }

    baseDraft.allowed = true;
    baseDraft.reason_code = "ALLOWED";
    return result(
      "success",
      "ALLOWED",
      finalRelPath,
      baseDraft.bytes,
      baseDraft,
      deps,
    );
  };
  return attempt(0);
}

function textArgument(
  args: Record<string, unknown>,
  field: string,
  options: { required?: boolean; min?: number; max?: number; pattern?: RegExp } = {},
): Array<{ field: string; message: string }> {
  const value = args?.[field];
  if (value === undefined || value === null) {
    return options.required ? [{ field, message: `缺少必填参数 ${field}` }] : [];
  }
  if (typeof value !== "string") return [{ field, message: `参数 ${field} 必须是字符串` }];
  const min = options.min ?? 0;
  const max = options.max ?? 4096;
  if (value.length < min || value.length > max) {
    return [{ field, message: `参数 ${field} 长度必须在 ${min} 到 ${max} 之间` }];
  }
  if (options.pattern && !options.pattern.test(value)) {
    return [{ field, message: `参数 ${field} 格式不合法` }];
  }
  if (value.includes("\u0000")) {
    return [{ field, message: `参数 ${field} 不能包含 NUL 字符` }];
  }
  return [];
}

/**
 * 创建 `local-notes` 插件。插件工具只请求审批，不执行写盘。
 */
export function createLocalNotesPlugin(
  options: LocalNotesPluginOptions = {},
): SavaletPlugin {
  const promptFor =
    typeof options.approval_prompt === "function"
      ? options.approval_prompt
      : defaultApprovalPrompt;
  const resolveWorkspaceScope = options.resolve_workspace_scope;

  async function requestApproval(
    _ctx: RequestContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const path = checkRelativePathSafety(String(args.rel_path ?? ""));
    const office = path.normalized && OFFICE_FORMATS.has(extname(path.normalized).toLowerCase());
    if (!path.allowed || !path.normalized || (office ? parseLocalNoteWriteMode(args.mode) !== "create" :
        !isSafeExtension(path.normalized, DEFAULT_ALLOWED_EXTENSIONS))) {
      return {
        call_id: "",
        status: "denied",
        content: { reason_code: "PATH_FORBIDDEN" },
        evidence_ids: [],
        truncated: false,
      };
    }
    if (office) {
      const { validateOffice } = await import("./office-spec.ts");
      const hint = validateOffice(extname(path.normalized).toLowerCase(), args.content);
      if (hint) return {
        call_id: "", status: "failed", content: { reason_code: "INVALID_ARGUMENTS", hint },
        evidence_ids: [], truncated: false,
      };
    }
    const relPath = path.normalized.slice(0, 200);
    return {
      call_id: "",
      status: "pending_approval",
      content: {
        reason_code: "APPROVAL_REQUIRED",
        approval_prompt: promptFor(relPath),
        confirmed_by_human: false,
      },
      evidence_ids: [],
      truncated: false,
    };
  }

  const tool: PluginToolDefinition = {
    name: LOCAL_NOTES_TOOL_NAME,
    action: "note.write",
    description:
      "在本地授权可写工作区新建（mode=create）或末尾追加（mode=append）笔记、纯文本源码或数据文件。新建 xlsx/docx/pptx 时 content 为规定结构的 JSON 字符串，由系统生成原生文件。mode=create 不覆盖已有文件。只有纯文本可用精确替换工具，Office 文件禁止使用文本补丁和追加。受控写入模式下需主人确认后才会落盘。",
    parameters: {
      type: "object",
      properties: {
        workspace_id: { type: "string", maxLength: 128, description: "目标可写工作区 ID（来自当前工作区上下文）" },
        scope: { type: "string", maxLength: 128, description: "工作区作用域（若工作区已绑定可省略，系统会自动解析）" },
        rel_path: { type: "string", minLength: 1, maxLength: 512, description: "工作区内相对文件路径（如 notes/summary.md 或 src/demo.py）" },
        content: { type: "string", minLength: 1, maxLength: 65536, description: "完整 UTF-8 文本或 Office 结构的 JSON 字符串" },
        mode: { type: "string", enum: ["create", "append"], description: "create=新建文件（已存在会报 TARGET_EXISTS）；append=末尾追加（默认 create）" },
      },
      required: resolveWorkspaceScope
        ? ["workspace_id", "rel_path", "content"]
        : ["workspace_id", "scope", "rel_path", "content"],
      additionalProperties: false,
    },
    validate: (args) => [
      ...textArgument(args, "workspace_id", {
        required: true,
        min: 1,
        max: 128,
        pattern: WORKSPACE_ID_PATTERN,
      }),
      ...(resolveWorkspaceScope && (args.scope === undefined || args.scope === "")
        ? []
        : textArgument(args, "scope", { required: true, min: 1, max: 128 })),
      ...textArgument(args, "rel_path", { required: true, min: 1, max: 512 }),
      ...textArgument(args, "content", { required: true, min: 1, max: 65536 }),
      ...(parseLocalNoteWriteMode(args.mode) !== null
        ? []
        : [{ field: "mode", message: "参数 mode 必须是 create 或 append" }]),
    ],
    resolveTarget: (args) => {
      const explicitScope = typeof args.scope === "string" ? args.scope : undefined;
      const workspaceScope = resolveWorkspaceScope?.(String(args.workspace_id ?? ""));
      const scope = resolveWorkspaceScope ? explicitScope || workspaceScope : explicitScope;
      const relPath = typeof args.rel_path === "string" ? args.rel_path : undefined;
      return {
        ...(scope !== undefined ? { scope } : {}),
        ...(resolveWorkspaceScope ? { workspace_scope: workspaceScope || null } : {}),
        ...(relPath !== undefined ? { rel_path: relPath } : {}),
      };
    },
    prepareApproval: requestApproval,
    execute: requestApproval,
  };

  const tools = options.patch_tool ? [tool, { ...options.patch_tool, name: LOCAL_PATCH_TOOL }] : [tool];
  return {
    manifest: { ...localNotesManifest, provides: { ...localNotesManifest.provides, tools: tools.map(t => t.name) } },
    createContributions() {
      return { tools, hooks: [] };
    },
  };
}
