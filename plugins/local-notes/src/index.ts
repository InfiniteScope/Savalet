import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync, type Stats,
} from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import type {
  PluginManifest,
  PolicyReasonCode,
  RequestContext,
  SavaletdClient,
  ToolResult,
} from "@savalet/contracts";
import {
  checkRelativePathSafety,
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
 *   4. 再拒绝 `blog-public`、非文本后缀、软链接与工作区逃逸。
 */

export const LOCAL_NOTES_PLUGIN_ID = "local-notes";
export const LOCAL_NOTES_TOOL_NAME = "local_notes.write";
export const LOCAL_NOTES_CONTROLLED_ACTION = "note.write";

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
const DEFAULT_MAX_CONTENT_BYTES = 256 * 1024;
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
}

export interface LocalNotesPluginOptions {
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

function normalizeMode(value: unknown): LocalNoteWriteMode | null {
  if (value === undefined || value === null || value === "") return "create";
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
): LocalNoteWriteResult {
  return {
    status,
    reason_code,
    rel_path,
    bytes_written,
    audit: recordAudit(draft, deps),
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
  if (relativeTarget.length === 0 || relativeTarget.startsWith("..") || isAbsolute(relativeTarget)) {
    return false;
  }
  const segments = relativeTarget.split(/[\\/]/).filter(Boolean);
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!segment) continue;
    current = resolve(current, segment);
    let info;
    try {
      info = lstatSync(current, { throwIfNoEntry: false });
    } catch {
      return false;
    }
    if (!info) continue;
    if (info.isSymbolicLink()) return false;
    const isLast = index === segments.length - 1;
    if (!isLast && !info.isDirectory()) return false;
  }
  return true;
}

function appendExistingText(root: string, target: string, existing: Stats, content: string): boolean {
  const fd = openSync(target, constants.O_RDWR | constants.O_APPEND |
    (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.dev !== existing.dev || info.ino !== existing.ino) return false;
    const buffer = Buffer.alloc(64 * 1024);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    // Read the original bytes through the same descriptor used to append.
    for (let offset = 0; offset < info.size;) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, info.size - offset), offset);
      if (count === 0) return false;
      const bytes = buffer.subarray(0, count);
      if (bytes.includes(0)) return false;
      try {
        decoder.decode(bytes, { stream: offset + count < info.size });
      } catch {
        return false;
      }
      offset += count;
    }
    if (!assertNoSymlinkComponents(root, target) || fstatSync(fd).size !== info.size) return false;
    const current = lstatSync(target);
    if (current.dev !== info.dev || current.ino !== info.ino) return false;
    writeFileSync(fd, content, "utf8");
    return true;
  } finally {
    closeSync(fd);
  }
}

/**
 * 仅由人类显式确认后调用的受控写入函数。
 *
 * 未通过 `ipc.checkPath(..., "write_note")`、`blog-public` 工作区、非文本后缀、
 * 软链接或任何工作区逃逸都会在落盘前被拒绝。
 */
export async function executeApprovedNoteWrite(
  ctx: RequestContext,
  ipc: SavaletdClient,
  params: LocalNotesWriteParams,
  deps: LocalNotesWriteDeps,
): Promise<LocalNoteWriteResult> {
  const mode = normalizeMode(params?.mode);
  const rawRelPath = typeof params?.rel_path === "string" ? params.rel_path : "";
  const confirmedBy = typeof params?.confirmed_by === "string" ? params.confirmed_by.trim() : "";
  const workspaceId = typeof params?.workspace_id === "string" ? params.workspace_id : "";
  const scope = typeof params?.scope === "string" ? params.scope : "";
  const content = typeof params?.content === "string" ? params.content : "";
  const allowedExtensions =
    Array.isArray(deps?.allowed_extensions) && deps.allowed_extensions.length > 0
      ? deps.allowed_extensions.map((extension) => extension.toLowerCase())
      : DEFAULT_ALLOWED_EXTENSIONS;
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
  if (!isSafeExtension(relPath, allowedExtensions)) {
    baseDraft.reason_code = "PATH_FORBIDDEN";
    return result("denied", "PATH_FORBIDDEN", relPath, 0, baseDraft, deps);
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
  if (!isSafeExtension(finalRelPath, allowedExtensions)) {
    baseDraft.reason_code = "PATH_FORBIDDEN";
    return result("denied", "PATH_FORBIDDEN", finalRelPath, 0, baseDraft, deps);
  }

  // 6. 文件系统纵深防御：工作区根必须真实存在，目标不得借助软链接逃逸。
  let rootReal: string;
  try {
    rootReal = realpathSync(resolve(deps.workspace_root));
  } catch {
    baseDraft.reason_code = "WORKSPACE_UNAVAILABLE";
    return result("failed", "WORKSPACE_UNAVAILABLE", finalRelPath, 0, baseDraft, deps);
  }
  const target = resolve(rootReal, finalRelPath);
  const relativeTarget = relative(rootReal, target);
  if (
    relativeTarget.length === 0 ||
    relativeTarget.startsWith("..") ||
    isAbsolute(relativeTarget)
  ) {
    baseDraft.reason_code = "PATH_FORBIDDEN";
    return result("denied", "PATH_FORBIDDEN", finalRelPath, 0, baseDraft, deps);
  }
  if (!assertNoSymlinkComponents(rootReal, target)) {
    baseDraft.reason_code = "PATH_FORBIDDEN";
    return result("denied", "PATH_FORBIDDEN", finalRelPath, 0, baseDraft, deps);
  }

  const parent = dirname(target);
  try {
    const parentInfo = lstatSync(parent, { throwIfNoEntry: false });
    if (parentInfo?.isSymbolicLink()) {
      baseDraft.reason_code = "PATH_FORBIDDEN";
      return result("denied", "PATH_FORBIDDEN", finalRelPath, 0, baseDraft, deps);
    }
    if (!parentInfo) {
      mkdirSync(parent, { recursive: true, mode: 0o700 });
    }
    const parentReal = realpathSync(parent);
    const parentRelative = relative(rootReal, parentReal);
    if (parentRelative.startsWith("..") || isAbsolute(parentRelative)) {
      baseDraft.reason_code = "PATH_FORBIDDEN";
      return result("denied", "PATH_FORBIDDEN", finalRelPath, 0, baseDraft, deps);
    }
    if (!assertNoSymlinkComponents(rootReal, target)) {
      baseDraft.reason_code = "PATH_FORBIDDEN";
      return result("denied", "PATH_FORBIDDEN", finalRelPath, 0, baseDraft, deps);
    }
  } catch {
    baseDraft.reason_code = "WRITE_FAILED";
    return result("failed", "WRITE_FAILED", finalRelPath, 0, baseDraft, deps);
  }

  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) {
    baseDraft.reason_code = "PATH_FORBIDDEN";
    return result("denied", "PATH_FORBIDDEN", finalRelPath, 0, baseDraft, deps);
  }
  if (existing && !existing.isFile()) {
    baseDraft.reason_code = "PATH_FORBIDDEN";
    return result("denied", "PATH_FORBIDDEN", finalRelPath, 0, baseDraft, deps);
  }
  if (existing && mode === "create") {
    baseDraft.reason_code = "TARGET_EXISTS";
    return result("failed", "TARGET_EXISTS", finalRelPath, 0, baseDraft, deps);
  }

  try {
    if (existing) {
      if (!appendExistingText(rootReal, target, existing, content)) {
        baseDraft.reason_code = "PATH_FORBIDDEN";
        return result("denied", "PATH_FORBIDDEN", finalRelPath, 0, baseDraft, deps);
      }
    } else {
      writeFileSync(target, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    }
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    baseDraft.reason_code = code === "EEXIST" ? "TARGET_EXISTS" : "WRITE_FAILED";
    return result(
      "failed",
      baseDraft.reason_code,
      finalRelPath,
      0,
      baseDraft,
      deps,
    );
  }

  baseDraft.allowed = true;
  baseDraft.reason_code = "ALLOWED";
  return result(
    "success",
    "ALLOWED",
    finalRelPath,
    Buffer.byteLength(content, "utf8"),
    baseDraft,
    deps,
  );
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
    if (!path.normalized || !isSafeExtension(path.normalized, DEFAULT_ALLOWED_EXTENSIONS)) {
      return {
        call_id: "",
        status: "denied",
        content: { reason_code: "PATH_FORBIDDEN" },
        evidence_ids: [],
        truncated: false,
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
      "在本地授权可写工作区创建或追加笔记、纯文本源码和数据文件。受控写入模式需主人确认。",
    parameters: {
      type: "object",
      properties: {
        workspace_id: { type: "string", maxLength: 128 },
        scope: { type: "string", maxLength: 128 },
        rel_path: { type: "string", minLength: 1, maxLength: 512 },
        content: { type: "string", minLength: 1, maxLength: 65536 },
        mode: { type: "string", enum: ["create", "append"] },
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
      ...(args.mode === undefined || args.mode === "create" || args.mode === "append"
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
    ...(resolveWorkspaceScope ? { prepareApproval: requestApproval } : {}),
    execute: requestApproval,
  };

  return {
    manifest: localNotesManifest,
    createContributions() {
      return { tools: [tool], hooks: [] };
    },
  };
}
