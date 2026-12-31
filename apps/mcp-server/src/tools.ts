import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  ANNOTATION_KINDS,
  createAnnotationStore,
  formatAnnotationsMarkdown,
  readAutoApproveAnnotationsSetting,
  type AnnotationStore,
} from "@savalet/annotations";
import {
  USER_PROFILE_CATEGORIES,
  APPROXIMATE_MATCH_NOTE,
  sourcePath,
  createLocalKnowledgeClient,
  ipcDenialCode,
  formatOutlineMarkdown,
  textPage,
  resolveDocumentOutline,
  type AnnotationKind,
  type ContextBriefRequest,
  type EnrichedDocumentAnnotation,
  type Evidence,
  type EvidenceLocator,
  type IndexOutlineParams,
  type PolicyDecision,
  type RequestContext,
  type UserProfileCategory,
} from "@savalet/contracts";
import { AuditTrail, distinctEvidenceWindows, evaluatePolicy, evidenceWindow, redactText } from "@savalet/policy-core";
import { buildAgentProfileMarkdown, createUserProfileService, externalPreference, isLesson, normalizeProfileKey, projectStatement, type UserProfileService } from "@savalet/profile-user";
import { discoverProjects, isProjectEntry, projectCall, projectScopes } from "./project-memory.ts";
import {
  buildContextBrief,
  evidenceRetrievalParams,
  knowledgeFailureCode,
  searchContextEvidence,
  loadProfileMarkdown,
  ContextBriefError,
} from "./brief.ts";

import {
  createMcpEndpoint, isRecord, serveStdio, textResult, toolError,
  type McpServer, type McpStdioIo, type McpToolCallResult, type ToolExecutor,
} from "./protocol.ts";
import {
  createToolCatalog, MCP_ANNOTATION_TOOL_NAME, MCP_DRAFT_TOOL_NAME, SCOPE_PATTERN,
  type McpServerOptions, type McpToolCatalog,
} from "./tool-catalog.ts";
import type { McpEnvOptions } from "./config.ts";
import { textPrefix } from "./text.ts";

const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const DOC_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_EVIDENCE_CHARS = 4000;
const MAX_SLICE_LINES = 400;

const PROFILE_CATEGORIES: ReadonlySet<UserProfileCategory> = new Set<UserProfileCategory>(
  USER_PROFILE_CATEGORIES,
);

function isAbsoluteLikePath(value: string): boolean {
  return (
    value.startsWith("/") ||
    value.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith("~") ||
    value.toLowerCase().startsWith("file:")
  );
}

function safeText(value: unknown, maxChars = MAX_EVIDENCE_CHARS): string {
  if (typeof value !== "string") return "";
  const clean = redactText(value);
  return clean.length > maxChars ? textPrefix(clean, maxChars) + "\n…[truncated]" : clean;
}

function safeLocator(locator: EvidenceLocator | undefined): Record<string, unknown> {
  if (!isRecord(locator)) return {};
  const result: Record<string, unknown> = {};
  if (typeof locator.workspace_id === "string" && WORKSPACE_ID_PATTERN.test(locator.workspace_id)) {
    result.workspace_id = locator.workspace_id;
  }
  if (typeof locator.path === "string" && !isAbsoluteLikePath(locator.path)) {
    result.path = redactText(locator.path);
  }
  if (typeof locator.start_line === "number") result.start_line = locator.start_line;
  if (typeof locator.end_line === "number") result.end_line = locator.end_line;
  if (typeof locator.url === "string" && /^https?:\/\//i.test(locator.url)) {
    result.url = locator.url;
  }
  return result;
}

function sanitizeEvidence(evidence: Evidence): Record<string, unknown> {
  return {
    evidence_id: evidence.evidence_id,
    doc_id: evidence.doc_id,
    source_type: evidence.source_type,
    source_id: typeof evidence.source_id === "string" ? safeText(evidence.source_id, 256) : "",
    title: safeText(evidence.title, 300),
    locator: safeLocator(evidence.locator),
    text: safeText(evidence.text),
    content_version:
      typeof evidence.content_version === "string" ? safeText(evidence.content_version, 128) : "",
    visibility: evidence.visibility,
    score: typeof evidence.score === "number" ? evidence.score : null,
  };
}

function isUsableEvidence(value: unknown, scopes: readonly string[]): value is Evidence {
  if (!isRecord(value)) return false;
  return (
    typeof value.evidence_id === "string" &&
    typeof value.doc_id === "string" &&
    typeof value.visibility === "string" &&
    scopes.includes(value.visibility) &&
    value.source_type !== "web"
  );
}

function documentError(error: unknown): McpToolCallResult {
  const denial = ipcDenialCode(error);
  if (denial) return toolError(denial);
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (code === "SCOPE_FORBIDDEN" || /SCOPE_FORBIDDEN|无权访问/i.test(message)) return toolError("SCOPE_FORBIDDEN");
  if (code === "PATH_FORBIDDEN" || /PATH_FORBIDDEN/i.test(message)) return toolError("PATH_FORBIDDEN");
  if (code === "PATH_NOT_FOUND") return toolError("PATH_NOT_FOUND");
  if (code === "UNSUPPORTED_CONTENT" || code === "DOCUMENT_UNAVAILABLE" ||
      code === "INDEX_STALE" || code === "INVALID_RANGE") return toolError(code);
  return toolError(knowledgeFailureCode(error));
}

const PROFILE_WRITE_ERROR_CODES: ReadonlySet<string> = new Set([
  "ACTION_FORBIDDEN",
  "AUTH_REQUIRED",
  "SCOPE_FORBIDDEN",
  "POLICY_ERROR",
  "VALIDATION_ERROR",
  "STORAGE_ERROR",
  "ENTRY_NOT_FOUND",
  "INVALID_STATE",
]);

/** 只透出稳定错误码，避免把存储路径等内部细节泄露给外部 Agent。 */
function profileWriteErrorCode(error: unknown): string {
  if (isRecord(error) && typeof error.code === "string" && PROFILE_WRITE_ERROR_CODES.has(error.code)) {
    return error.code;
  }
  return "PROFILE_WRITE_FAILED";
}

function stringArg(
  args: Record<string, unknown>,
  field: string,
  options: { required?: boolean; min?: number; max?: number; pattern?: RegExp } = {},
): string | null | undefined {
  const value = args[field];
  if (value === undefined || value === null) {
    return options.required ? null : undefined;
  }
  if (typeof value !== "string") return null;
  const min = options.min ?? 0;
  const max = options.max ?? 4096;
  if (value.length < min || value.length > max) return null;
  if (/\u0000/.test(value)) return null;
  if (options.pattern && !options.pattern.test(value)) return null;
  return value;
}

function integerArg(
  args: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
): number | null | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return null;
  }
  return value;
}

function booleanArg(args: Record<string, unknown>, field: string): boolean {
  return args[field] === true;
}

export function createMcpServer(options: McpServerOptions, transport: "stdio" | "http" = "stdio"): McpServer {
  if (!options?.ipc) throw new Error("MCP 服务端需要 ipc 客户端");
  const catalog = createToolCatalog(options);
  return createMcpEndpoint(catalog, createExecutor(options, catalog, transport));
}

export async function runStdioServer(options: McpServerOptions, io?: McpStdioIo): Promise<void> {
  await serveStdio(createMcpServer(options), io);
}

function createExecutor(
  options: McpServerOptions, catalog: McpToolCatalog, transport: "stdio" | "http",
  openForProposal?: () => AnnotationStore | undefined,
  current?: () => boolean,
): ToolExecutor {
  const { allowedScopes, role, feedback } = catalog;
  const clock = options.now ?? Date.now;
  const audit = options.audit;
  const userId =
    typeof options.user_id === "string" && options.user_id.length > 0
      ? options.user_id
      : role === "guest"
        ? "guest"
        : "owner";

  function contextFor(toolName: string): RequestContext {
    return {
      request_id: `mcp_${randomUUID()}`,
      session_id: role === "guest" ? "mcp:http:guest" : "mcp:" + transport,
      message: toolName,
      received_at: new Date(clock()).toISOString(),
      viewer: {
        role,
        user_id: userId,
        visible_scopes: [...allowedScopes],
      },
      location: { kind: "local" },
    };
  }

  function policy(
    ctx: RequestContext,
    action: Parameters<typeof evaluatePolicy>[1],
    target: Parameters<typeof evaluatePolicy>[2] = {},
  ): PolicyDecision {
    const decision = evaluatePolicy(ctx, action, target);
    audit?.record(ctx, action, target, decision);
    return decision;
  }

  async function searchEvidence(
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpToolCallResult> {
    const query = stringArg(args, "query", { required: true, min: 1, max: 500 });
    if (typeof query !== "string" || !query.trim()) return toolError("INVALID_ARGUMENTS");
    const workspaceId = stringArg(args, "workspace_id", {
      max: 128,
      pattern: WORKSPACE_ID_PATTERN,
    });
    if (workspaceId === null) return toolError("INVALID_ARGUMENTS");
    const source = sourcePath(args.source_path);
    if (args.source_path !== undefined && !source) {
      return toolError("INVALID_ARGUMENTS", "source_path 只接受已入库的文件名或工作区相对路径。");
    }
    const topKValue = integerArg(args, "top_k", 1, 20);
    if (topKValue === null) return toolError("INVALID_ARGUMENTS");
    const topK = topKValue ?? 5;
    const ctx = contextFor("savalet_search_evidence");
    if (args.mode === "catalog") {
      const decision = policy(ctx, "catalog.read", { owner_only: true });
      if (!decision.allowed) return toolError(decision.reason_code);
      if (args.source_path !== undefined) {
        return toolError("INVALID_ARGUMENTS", "目录查询只接受 query、mode、workspace_id 和 top_k。");
      }
      const term = query.trim().replaceAll("\\", "/");
      const prefix = term.includes("/");
      const path = sourcePath(term.replace(/\/$/, ""));
      if (!path || /[\p{Cf}*?]/u.test(term) || redactText(path) !== path) return toolError("INVALID_ARGUMENTS");
      const target = policy(ctx, "catalog.read", { owner_only: true, rel_path: path });
      if (!target.allowed) return toolError(target.reason_code);
      // The registered IPC/readonly adapters filter frozen and excluded files
      // before pagination. Never fall back to a text search or inspect a root.
      try {
        signal?.throwIfAborted();
        const page = await options.ipc.listCatalog({
          visible_scopes: allowedScopes, ...(workspaceId ? { workspace_id: workspaceId } : {}),
          filters: prefix ? { path_prefix: term } : { name_contains: term },
          limit: topK + 1, offset: 0,
        }, signal);
        signal?.throwIfAborted();
        if (!Array.isArray(page?.files) || !Number.isSafeInteger(page.total) || page.total < page.files.length) {
          return toolError("IPC_PROTOCOL_ERROR");
        }
        const fold = (value: string) => value.replace(/[A-Z]/g, c => c.toLowerCase());
        const needle = fold(term);
        const files = [];
        for (const file of page.files.slice(0, topK + 1)) {
          if (!file || !allowedScopes.includes(file.visibility) || workspaceId && file.workspace_id !== workspaceId ||
              typeof file.doc_id !== "string" || !DOC_ID_PATTERN.test(file.doc_id) ||
              typeof file.workspace_id !== "string" || !WORKSPACE_ID_PATTERN.test(file.workspace_id) ||
              !["pending", "indexed", "skipped", "failed"].includes(file.index_state) ||
              !Number.isSafeInteger(file.size_bytes) || file.size_bytes < 0) continue;
          const relative = sourcePath(file.rel_path);
          if (!relative || /[\p{Cf}]/u.test(relative) || redactText(relative) !== relative ||
              redactText(file.doc_id) !== file.doc_id || redactText(file.workspace_id) !== file.workspace_id) continue;
          if (!(prefix ? fold(relative).startsWith(needle) : fold(relative).includes(needle))) continue;
          if (!policy(ctx, "catalog.read", { owner_only: true, scope: file.visibility, rel_path: relative }).allowed) continue;
          files.push({ doc_id: file.doc_id, workspace_id: file.workspace_id, path: relative,
            index_state: file.index_state, size_bytes: file.size_bytes });
        }
        return textResult({ mode: "catalog", files: files.slice(0, topK), count: Math.min(topK, files.length),
          truncated: files.length > topK || page.total > page.files.length,
          note: "仅供定位，目录项不能作为证据。用 doc_id 调用 savalet_slice_evidence 核对可读原文。" });
      } catch (error) {
        return toolError(knowledgeFailureCode(error));
      }
    }
    const mode =
      args.mode === "lexical" || args.mode === "vector" || args.mode === "hybrid"
        ? args.mode
        : args.mode === undefined
          ? "hybrid"
          : null;
    if (mode === null) return toolError("INVALID_ARGUMENTS");

    const decision = policy(ctx, "knowledge.search");
    if (!decision.allowed) return toolError(decision.reason_code);

    try {
      let approximate = false;
      const hits = await searchContextEvidence(options.ipc, {
        ...evidenceRetrievalParams(options.retrieval),
        ...(source ? { source_path: source } : {}),
        visible_scopes: allowedScopes, ...(workspaceId ? { workspace_id: workspaceId } : {}), query, mode,
      }, topK, () => policy(ctx, "catalog.read").allowed,
      scope => policy(ctx, "knowledge.slice", { scope }).allowed, () => { approximate = true; }, signal);
      const sanitized = distinctEvidenceWindows(hits).map(hit => sanitizeEvidence({
        ...hit, text: evidenceWindow(hit, query, MAX_EVIDENCE_CHARS).text,
      }));
      return textResult({ hits: sanitized, count: sanitized.length, visible_scopes: allowedScopes,
        ...(approximate && sanitized.length ? { match_note: APPROXIMATE_MATCH_NOTE } : {}) });
    } catch (error) {
      return toolError(knowledgeFailureCode(error));
    }
  }

  async function sliceEvidence(
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpToolCallResult> {
    const docId = stringArg(args, "doc_id", {
      required: true,
      min: 1,
      max: 128,
      pattern: DOC_ID_PATTERN,
    });
    if (typeof docId !== "string") return toolError("INVALID_ARGUMENTS");
    const startValue = integerArg(args, "start_line", 1, 1_000_000);
    const endValue = integerArg(args, "end_line", 1, 1_000_000);
    const column = integerArg(args, "start_column", 1, Number.MAX_SAFE_INTEGER);
    if (startValue === null || endValue === null || column === null) return toolError("INVALID_ARGUMENTS");
    const startLine = startValue ?? 1;
    const endLine = endValue ?? startLine + 79;
    if (endLine < startLine) return toolError("INVALID_ARGUMENTS");
    if (endLine - startLine + 1 > MAX_SLICE_LINES) {
      return toolError("INVALID_ARGUMENTS", `单次最多读取 ${MAX_SLICE_LINES} 行`);
    }

    const ctx = contextFor("savalet_slice_evidence");
    const decision = policy(ctx, "knowledge.slice");
    if (!decision.allowed) return toolError(decision.reason_code);

    try {
      const result = await options.ipc.sliceDocument({
        visible_scopes: allowedScopes,
        doc_id: docId,
        start_line: startLine,
        end_line: endLine,
      }, signal);
      signal?.throwIfAborted();
      if (!isRecord(result?.evidence) || typeof result.evidence.text !== "string") return toolError("IPC_PROTOCOL_ERROR");
      if (!isUsableEvidence(result?.evidence, allowedScopes) || result.evidence.doc_id !== docId) {
        return toolError("SCOPE_FORBIDDEN");
      }
      let docAnnotations: EnrichedDocumentAnnotation[] = [];
      if (options.annotations) {
        try {
          const rawAnns = options.annotations.list({
            viewer_role: role,
            visible_scopes: allowedScopes,
            doc_id: docId,
            status: "active",
            limit: 8,
          });
          if (rawAnns.length > 0) {
            const hashMap = new Map<string, string>();
            if (result.evidence.content_version) {
              hashMap.set(docId, result.evidence.content_version);
            }
            docAnnotations = options.annotations.enrichWithDrift(rawAnns, hashMap);
          }
        } catch {
          docAnnotations = [];
        }
      }
      const evidence = result.evidence;
      const first = evidence.locator?.start_line ?? startLine;
      const lines = redactText(evidence.text, { preserve_line_breaks: true }).split(/\r\n|\r|\n/);
      const page = textPage(lines, first, column ?? 1, MAX_EVIDENCE_CHARS);
      if (!page) return toolError("INVALID_ARGUMENTS");
      const next = page.next ?? result.next_cursor;
      return textResult({
        evidence: sanitizeEvidence({
          ...evidence,
          ...(column && column > 1 ? { evidence_id: evidence.evidence_id + "_c" + column } : {}),
          locator: { ...evidence.locator, start_line: first, end_line: page.end },
          text: page.text,
        }),
        truncated: result.truncated === true || !!page.next,
        ...(column && column > 1 ? { start_column: column } : {}),
        ...(result.total_lines ? { total_lines: result.total_lines } : {}),
        ...(next ? { next_cursor: next } : {}),
        ...(docAnnotations.length > 0 ? { annotations: docAnnotations } : {}),
      });
    } catch (error) {
      return documentError(error);
    }
  }

  async function getOutline(args: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolCallResult> {
    const docId = stringArg(args, "doc_id", {
      required: true,
      min: 1,
      max: 128,
      pattern: DOC_ID_PATTERN,
    });
    if (typeof docId !== "string") return toolError("INVALID_ARGUMENTS");
    const maxDepthVal = integerArg(args, "max_depth", 1, 6);
    if (maxDepthVal === null) return toolError("INVALID_ARGUMENTS");
    const maxDepth = maxDepthVal ?? 4;

    const ctx = contextFor("savalet_get_outline");
    const decision = policy(ctx, "knowledge.slice");
    if (!decision.allowed) return toolError(decision.reason_code);

    try {
      const outlineParams: IndexOutlineParams = {
        visible_scopes: allowedScopes,
        doc_id: docId,
        max_depth: maxDepth,
      };
      const outline = options.outline_resolver
        ? await options.outline_resolver(outlineParams, signal)
        : (await resolveDocumentOutline(options.ipc, outlineParams, signal)).outline;
      signal?.throwIfAborted();
      if (!isRecord(outline) || typeof outline.doc_id !== "string") return toolError("IPC_PROTOCOL_ERROR");
      if (outline.doc_id !== docId || !allowedScopes.includes(outline.visibility)) {
        return toolError("SCOPE_FORBIDDEN");
      }

      let annotations: EnrichedDocumentAnnotation[] = [];
      if (options.annotations) {
        try {
          const rawAnns = options.annotations.list({
            viewer_role: role,
            visible_scopes: allowedScopes,
            doc_id: docId,
            status: "active",
            limit: 10,
          });
          if (rawAnns.length > 0) {
            const hashMap = new Map<string, string>();
            if (outline.content_hash) hashMap.set(docId, outline.content_hash);
            annotations = options.annotations.enrichWithDrift(rawAnns, hashMap);
          }
        } catch {
          annotations = [];
        }
      }

      let rendered = formatOutlineMarkdown(outline, { max_depth: maxDepth });
      if (annotations.length > 0) {
        const annMd = formatAnnotationsMarkdown(annotations, 1200);
        if (annMd.length > 0) {
          rendered += `\n\n## 关联知识批注\n${annMd}`;
        }
      }

      return {
        content: [{ type: "text", text: rendered }],
        structuredContent: {
          outline,
          ...(annotations.length > 0 ? { annotations } : {}),
        },
      };
    } catch (error) {
      return documentError(error);
    }
  }

  async function getUserProfile(
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpToolCallResult> {
    const service = options.profile_user;
    if (!service) return toolError("PROFILE_SERVICE_UNAVAILABLE");

    if (options.preferences_only || args.query !== undefined) {
      const query = stringArg(args, "query", { required: true, min: 1, max: 500 });
      if (typeof query !== "string" || !query.trim() || Object.keys(args).some(k => k !== "query")) {
        return toolError("INVALID_ARGUMENTS", "按任务读取偏好时只传 query，省略其他参数。");
      }
      const ctx = contextFor("savalet_get_user_profile");
      const brief = await loadProfileMarkdown(options, ctx, ctx.viewer.visible_scopes,
        query, 500, { signal });
      if (!brief) return toolError("PROFILE_SERVICE_UNAVAILABLE");
      return { content: [{ type: "text", text: brief.text || "没有相关偏好，按本轮要求回答。" }] };
    }

    const isOwnerLogicalScope = (scope: string): boolean =>
      role === "owner" && (scope === "global" || /^domain:[a-z0-9_-]{2,40}$/.test(scope));

    if (args.include_drafts !== undefined && typeof args.include_drafts !== "boolean") return toolError("INVALID_ARGUMENTS");
    let requested: string[] = [];
    if (args.domain !== undefined && args.domain !== null) {
      if (typeof args.domain !== "string") return toolError("INVALID_ARGUMENTS");
      const rawDomain = args.domain.trim().toLowerCase();
      if (rawDomain === "global") {
        if (role === "guest") return toolError("ACTION_FORBIDDEN");
        requested.push("global");
      } else {
        const normalized = rawDomain.startsWith("domain:") ? rawDomain : `domain:${rawDomain}`;
        if (!isOwnerLogicalScope(normalized)) {
          return toolError(role === "guest" ? "ACTION_FORBIDDEN" : "INVALID_ARGUMENTS");
        }
        requested.push("global", normalized);
      }
    }
    if (args.scope_filter !== undefined) {
      if (!Array.isArray(args.scope_filter) || args.scope_filter.length === 0 || args.scope_filter.length > 50) {
        return toolError("INVALID_ARGUMENTS");
      }
      for (const scope of args.scope_filter) {
        if (
          typeof scope !== "string" ||
          !SCOPE_PATTERN.test(scope) ||
          (!allowedScopes.includes(scope) && !isOwnerLogicalScope(scope))
        ) {
          return toolError("SCOPE_FORBIDDEN");
        }
        if (!requested.includes(scope)) requested.push(scope);
      }
    }
    const allDomains = requested.length === 0 && allowedScopes.includes("global");
    if (requested.length === 0) requested = [...allowedScopes];

    const ctx = contextFor("savalet_get_user_profile");
    for (const scope of requested) {
      const decision = policy(ctx, "profile.user.read", { scope });
      if (!decision.allowed) return toolError(decision.reason_code);
    }

    try {
      let exported = await service.exportProfile(ctx, {
        scope_filter: requested,
        ...(allDomains ? { all_domains: true } : {}),
        include_drafts: booleanArg(args, "include_drafts"),
      });
      // The generic export (even include_drafts) is not a project history API.
      if (exported.entries?.some(isProjectEntry)) {
        exported = { ...exported, entries: exported.entries.filter(entry => !isProjectEntry(entry)) };
        exported.markdown_snippet = buildAgentProfileMarkdown(exported);
      }
      const conciseText =
        typeof exported.markdown_snippet === "string" && exported.markdown_snippet.trim().length > 0
          ? exported.markdown_snippet.trim()
          : "（当前场景暂无生效用户偏好）";
      // content 仅返回可直接阅读的精炼 Markdown，消除 4x JSON 冗余；完整结构化字段通过 structuredContent 提供。
      return {
        content: [{ type: "text", text: conciseText }],
        structuredContent: exported as unknown as Record<string, unknown>,
      };
    } catch {
      return toolError("PROFILE_EXPORT_FAILED");
    }
  }

  async function brief(args: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolCallResult> {
    if (args.domain !== undefined && (typeof args.domain !== "string" || !args.domain.trim() || args.domain.length > 64)) {
      return toolError("INVALID_ARGUMENTS", "domain 应为场景 ID 或 global。无需指定时请省略。");
    }
    if (args.include_profile !== undefined && typeof args.include_profile !== "boolean") {
      return toolError("INVALID_ARGUMENTS", "include_profile 请使用布尔值 true 或 false，不加引号。");
    }
    try {
      const response = await buildContextBrief(
        {
          retrieval: options.retrieval,
          get profile_embedding() { return options.profile_embedding; },
          preferenceReview: options.preferenceReview,
          ipc: options.ipc,
          allowed_scopes: allowedScopes,
          role,
          user_id: userId,
          ...(role === "owner" && args.include_profile !== false && options.profile_user
            ? { profile_user: options.profile_user } : {}),
          get annotations() { return options.annotations; },
          ...(options.sqlite_path ? { sqlite_path: options.sqlite_path } : {}),
          ...(audit ? { audit } : {}),
          ...(options.now ? { now: options.now } : {}),
        },
        args as unknown as ContextBriefRequest,
        signal,
      );
      // content 仅输出按预算裁剪的 rendered_markdown，避免与 structuredContent 双重序列化造成 2x+ Token 膨胀；
      // MCP 2025-06-18 及以上的客户端可直接读取 structuredContent 获取 evidences / doc_id / estimated_tokens。
      return {
        content: [{ type: "text", text: response.rendered_markdown }],
        structuredContent: response as unknown as Record<string, unknown>,
      };
    } catch (error) {
      if (error instanceof ContextBriefError) {
        if (error.code === "INVALID_ARGUMENTS") return toolError("INVALID_ARGUMENTS", error.message);
        if (error.retrievalCode) return toolError(error.retrievalCode);
        if (error.code === "POLICY_DENIED") return toolError("SCOPE_FORBIDDEN");
        return toolError("TOOL_EXECUTION_FAILED");
      }
      return toolError(knowledgeFailureCode(error));
    }
  }

  async function collectFeedback(args: Record<string, unknown>): Promise<McpToolCallResult> {
    if (!feedback || !options.profile_user) return toolError("ACTION_FORBIDDEN");
    const statement = stringArg(args, "statement", { required: true, min: 4, max: 240 })?.trim();
    if (!statement || statement.length < 4 || projectStatement(statement) || Object.keys(args).length !== 1) {
      return toolError("INVALID_ARGUMENTS");
    }
    const candidate = externalPreference(statement);
    if (!candidate) return textResult({ status: "skipped" });
    const scope = candidate.scope;
    if (scope !== "global" && !/^domain:[a-z0-9_-]{2,40}$/.test(scope)) return toolError("SCOPE_FORBIDDEN");
    const ctx = contextFor(MCP_DRAFT_TOOL_NAME);
    const decision = policy(ctx, "profile.user.write", { scope });
    if (!decision.allowed) return toolError(decision.reason_code);
    try {
      const item = await options.profile_user.upsertEntry(ctx, {
        user_id: ctx.viewer.user_id, scope, category: candidate.category, key: candidate.key,
        label: candidate.label, value: candidate.value, meta: candidate.meta, origin: "inferred",
        source_session_id: "agent:" + feedback, excerpt: statement, confidence: 0.6,
      });
      return textResult({ status: item.status === "draft" && item.value === candidate.value ? "pending_review" : "skipped" });
    } catch {
      return toolError("PROFILE_WRITE_FAILED");
    }
  }

  async function proposeProfileDraft(
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const scope = stringArg(args, "scope", {
      required: true,
      min: 1,
      max: 128,
      pattern: SCOPE_PATTERN,
    });
    if (typeof scope !== "string") return toolError("INVALID_ARGUMENTS");
    // 公开作用域永远不能承载私人画像；越权作用域直接拒绝。
    if (scope === "blog-public") return toolError("ACTION_FORBIDDEN");
    if (role === "guest") return toolError("ACTION_FORBIDDEN");
    const isOwnerLogicalScope = scope === "global" || /^domain:[a-z0-9_-]{2,40}$/.test(scope);
    if (!allowedScopes.includes(scope) && !isOwnerLogicalScope) return toolError("SCOPE_FORBIDDEN");

    const categoryValue = args.category;
    if (typeof categoryValue !== "string" || !PROFILE_CATEGORIES.has(categoryValue as UserProfileCategory)) {
      return toolError("INVALID_ARGUMENTS");
    }
    const category = categoryValue as UserProfileCategory;

    const key = stringArg(args, "key", { required: true, min: 1, max: 200 });
    const value = stringArg(args, "value", { required: true, min: 1, max: 2000 });
    const sourceSessionId = stringArg(args, "source_session_id", {
      required: true,
      min: 1,
      max: 200,
    });
    const excerpt = stringArg(args, "excerpt", { required: true, min: 1, max: 1000 });
    if (
      typeof key !== "string" || isLesson(normalizeProfileKey(key)) ||
      typeof value !== "string" ||
      typeof sourceSessionId !== "string" || /^(?:agent:|mcp:project:|(?:knowledge_synthesis|conversation_synthesis|manual_webui)$)/i.test(sourceSessionId.trim()) ||
      typeof excerpt !== "string"
    ) {
      return toolError("INVALID_ARGUMENTS");
    }

    let confidence = 0.6;
    if (args.confidence !== undefined && args.confidence !== null) {
      if (
        typeof args.confidence !== "number" ||
        !Number.isFinite(args.confidence) ||
        args.confidence < 0 ||
        args.confidence > 1
      ) {
        return toolError("INVALID_ARGUMENTS");
      }
      confidence = args.confidence;
    }

    const service = options.profile_user;
    if (!service) return toolError("PROFILE_SERVICE_UNAVAILABLE");

    const ctx = contextFor(MCP_DRAFT_TOOL_NAME);
    const decision = policy(ctx, "profile.user.write", { scope });
    if (!decision.allowed) return toolError(decision.reason_code);

    try {
      const entry = await service.upsertEntry(ctx, {
        user_id: ctx.viewer.user_id,
        scope,
        category,
        key,
        value: textPrefix(redactText(value).trim(), 800),
        // 服务端强制 inferred：调用方无法伪造 explicit/active。
        origin: "inferred",
        source_session_id: sourceSessionId,
        excerpt: textPrefix(redactText(excerpt).trim(), 500),
        confidence,
      });
      return textResult({
        status: entry.status,
        pending_review: entry.status === "draft",
        entry_id: entry.entry_id,
        scope: entry.scope,
        key: entry.key,
        origin: "inferred",
        note:
          entry.status === "draft"
            ? "草稿已进入待审核队列；只有本地主人确认后才会生效。"
            : entry.status === "rejected"
              ? "该偏好建议已被本地主人永久忽略，不再重复写入待审队列。"
              : "同 key 的 active 画像已存在，隐式草稿不会覆盖或降级已确认偏好。",
      });
    } catch (error) {
      return toolError(profileWriteErrorCode(error));
    }
  }

  async function proposeAnnotation(
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpToolCallResult> {
    if (role === "guest") return toolError("ACTION_FORBIDDEN");

    const docId = stringArg(args, "doc_id", {
      required: true,
      min: 1,
      max: 128,
      pattern: DOC_ID_PATTERN,
    });
    const title = stringArg(args, "title", { required: true, min: 1, max: 160 });
    const body = stringArg(args, "body", { required: true, min: 1, max: 4000 });
    if (typeof docId !== "string" || typeof title !== "string" || typeof body !== "string") {
      return toolError("INVALID_ARGUMENTS");
    }

    const rawKind = args.kind;
    if (
      rawKind !== undefined &&
      rawKind !== null &&
      (typeof rawKind !== "string" || !(ANNOTATION_KINDS as readonly string[]).includes(rawKind))
    ) {
      return toolError("INVALID_ARGUMENTS");
    }
    const kind = (rawKind as AnnotationKind | undefined) ?? "insight";

    const startLine = integerArg(args, "anchor_start_line", 1, 1_000_000);
    const endLine = integerArg(args, "anchor_end_line", 1, 1_000_000);
    if (startLine === null || endLine === null) return toolError("INVALID_ARGUMENTS");
    if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
      return toolError("INVALID_ARGUMENTS");
    }

    const anchorHeading = stringArg(args, "anchor_heading", { max: 160 });
    if (anchorHeading === null) return toolError("INVALID_ARGUMENTS");
    const sourceAgent = stringArg(args, "source_agent", { max: 48 });
    if (sourceAgent === null) return toolError("INVALID_ARGUMENTS");

    let tags: string[] | undefined;
    if (args.tags !== undefined && args.tags !== null) {
      if (!Array.isArray(args.tags) || args.tags.length > 8) return toolError("INVALID_ARGUMENTS");
      tags = [];
      for (const t of args.tags) {
        if (typeof t !== "string" || t.trim().length === 0 || t.length > 32) {
          return toolError("INVALID_ARGUMENTS");
        }
        tags.push(t.trim());
      }
    }

    // 1) 通过 ipc 核实目标文档真实存在于当前允许作用域内，并读取其最新 content_hash 供漂移检测。
    let docScope = "";
    let workspaceId = "";
    let relPath = "";
    let contentHash = "";

    try {
      const sliced = await options.ipc.sliceDocument({
        visible_scopes: allowedScopes,
        doc_id: docId,
        start_line: 1,
        end_line: 1,
      });
      if (!isUsableEvidence(sliced?.evidence, allowedScopes) || sliced.evidence.doc_id !== docId) {
        return toolError("SCOPE_FORBIDDEN");
      }
      docScope = sliced.evidence.visibility;
      workspaceId = sliced.evidence.locator?.workspace_id ?? "unknown";
      relPath = sliced.evidence.locator?.path ?? docId;
      contentHash = sliced.evidence.content_version ?? "";
    } catch (error) {
      return documentError(error);
    }

    signal?.throwIfAborted();
    if (current && !current()) return toolError("MCP_RESTART_REQUIRED", "接入配置已变更，请重新连接后再提交。");
    const ctx = contextFor(MCP_ANNOTATION_TOOL_NAME);
    const decision = policy(ctx, "annotation.write", { scope: docScope });
    if (!decision.allowed) return toolError(decision.reason_code);
    const annotations = openForProposal ? openForProposal() : options.annotations;
    if (!annotations) return toolError("ANNOTATION_SERVICE_UNAVAILABLE");

    const autoApprove =
      role === "owner" &&
      (typeof options.auto_approve_annotations === "function"
        ? options.auto_approve_annotations() === true
        : options.auto_approve_annotations === true);

    try {
      const entry = annotations.propose(
        {
          doc_id: docId,
          workspace_id: workspaceId,
          rel_path: relPath,
          scope: docScope,
          source_content_hash: contentHash,
          kind,
          title,
          body,
          ...(tags ? { tags } : {}),
          ...(startLine !== undefined ? { anchor_start_line: startLine } : {}),
          ...(endLine !== undefined ? { anchor_end_line: endLine } : {}),
          ...(anchorHeading ? { anchor_heading: anchorHeading } : {}),
          source_agent: sourceAgent || "mcp-agent",
        },
        { auto_approve: autoApprove },
      );

      return textResult({
        annotation_id: entry.annotation_id,
        doc_id: entry.doc_id,
        rel_path: entry.rel_path,
        status: entry.status,
        origin: entry.origin,
        pending_review: entry.status === "draft",
        source_content_hash: entry.source_content_hash,
        note:
          entry.status === "draft"
            ? "批注草稿已保存至 Savalet 独立批注层（未改动原文件），待主人在 WebUI 确认后自动浮现于后续检索。"
            : "已按本机主人信任设置自动生效（仅写入 Savalet 独立批注层，未改动原文件，可在 WebUI 随时退回或归档）。",
      });
    } catch {
      return toolError("ANNOTATION_WRITE_FAILED");
    }
  }

  return async function callTool(name, args, signal) {
    if (!catalog.canCall(name)) return toolError("ACTION_FORBIDDEN");
    if (options.preferences_only && name === MCP_DRAFT_TOOL_NAME) return collectFeedback(args);
    switch (name) {
      case "savalet_brief":
        return brief(args, signal);
      case "savalet_get_outline":
        return getOutline(args, signal);
      case "savalet_get_user_profile":
        return getUserProfile(args, signal);
      case "savalet_search_evidence":
        return searchEvidence(args, signal);
      case "savalet_slice_evidence":
        return sliceEvidence(args, signal);
      case "savalet_propose_handoff":
      case "savalet_resume_task": {
        const workspace = args.workspace_id;
        const ctx = contextFor(name);
        const write = name === "savalet_propose_handoff";
        if (!write && workspace === undefined) {
          const scopes = allowedScopes.filter(scope => scope.startsWith("ws:") && policy(ctx, "profile.user.read", { scope }).allowed);
          if (!scopes.length) return toolError("SCOPE_FORBIDDEN");
          if (!options.profile_user) return toolError("PROFILE_SERVICE_UNAVAILABLE");
          try {
            return await discoverProjects(args.topic, ctx, scopes, options.profile_user, options.ipc, signal);
          } catch {
            signal?.throwIfAborted();
            return toolError("PROFILE_EXPORT_FAILED");
          }
        }
        if (typeof workspace !== "string" || !WORKSPACE_ID_PATTERN.test(workspace)) return toolError("INVALID_ARGUMENTS");
        const scopes = projectScopes(workspace, allowedScopes).filter(scope =>
          policy(ctx, "profile.user.read", { scope }).allowed && (!write || policy(ctx, "profile.user.write", { scope }).allowed));
        if (!scopes.length) return toolError("SCOPE_FORBIDDEN");
        if (!options.profile_user) return toolError("PROFILE_SERVICE_UNAVAILABLE");
        try {
          return await projectCall(args, write, ctx, options.profile_user, options.ipc, scopes, workspace, current, signal);
        } catch {
          signal?.throwIfAborted();
          return toolError(write ? "PROFILE_WRITE_FAILED" : "PROFILE_EXPORT_FAILED");
        }
      }
      case MCP_DRAFT_TOOL_NAME:
        return proposeProfileDraft(args);
      case MCP_ANNOTATION_TOOL_NAME:
        return proposeAnnotation(args, signal);
      default:
        // 白名单之外的工具不存在，包括 local_notes.write 等直接写盘能力。
        return toolError("ACTION_FORBIDDEN");
    }
  };
}

export { knowledgeFailureCode };

// 生产 stdio 进程仅在首个已获准的工具调用到达时才会走到这里。
export function openStdioTools(
  config: McpEnvOptions, catalog: McpToolCatalog, preferencesOnly: boolean,
  env: Record<string, string | undefined>,
  current?: () => boolean,
) {
  const dataDir = config.data_dir;
  const ipc = createLocalKnowledgeClient({
    env,
    deployment: config.deployment,
    ipc_endpoint: config.ipc_endpoint,
    sqlite_path: config.sqlite_path,
    get embedding() { return preferencesOnly ? null : config.embedding; },
  });
  let profile: UserProfileService | null | undefined;
  let store: AnnotationStore | null | undefined;
  const annotationPath = resolve(dataDir, "annotations.sqlite");
  function openAnnotations() {
    if (preferencesOnly) return undefined;
    if (store === undefined) {
      try {
        store = createAnnotationStore({ db_path: annotationPath });
      } catch {
        store = null;
      }
    }
    return store ?? undefined;
  }
  const execute = createExecutor({
    get retrieval() { return config.retrieval; },
    get profile_embedding() { return config.profile_embedding; },
    ipc, allowed_scopes: catalog.allowedScopes, user_id: config.user_id,
    preferences_only: preferencesOnly, sqlite_path: config.sqlite_path,
    get profile_user() {
      if (catalog.role === "guest") return undefined;
      if (profile === undefined && config.profile_storage_path) {
        try {
          profile = createUserProfileService({ storage_path: config.profile_storage_path });
        } catch {
          profile = null;
        }
      }
      return profile ?? undefined;
    },
    get annotations() {
      // 只读调用不新建批注库。首次提交须先通过文档校验和写入策略。
      return store ?? (existsSync(annotationPath) ? openAnnotations() : undefined);
    },
    auto_approve_annotations: () => readAutoApproveAnnotationsSetting(dataDir),
    audit: new AuditTrail({ max_entries: 1000 }),
  }, catalog, "stdio", openAnnotations, current);
  return { execute, close: () => store?.close() };
}
