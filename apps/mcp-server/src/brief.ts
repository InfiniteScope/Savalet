import { APPROXIMATE_MATCH_NOTE, IpcClientError, ipcDenialCode, needsCoverage, orderEvidence, searchForCoverage, selectCoverage, sourcePath, sourceReference } from "@savalet/contracts";
import { randomUUID } from "node:crypto";
import { fitBriefCitations, layoutBriefExcerpts } from "./brief-excerpts.ts";
import { findDocumentSeries, hasHistoryQualifier, wantsSeriesOutline } from "./document-series.ts";
import { roleForScopes } from "./access.ts";
import { isProjectEntry, projectBrief, projectScopes } from "./project-memory.ts";
import { textPrefix } from "./text.ts";
import {
  formatAnnotationsMarkdown,
  loadDocContentHashMapFromSqlite,
  type AnnotationStore,
} from "@savalet/annotations";
import type {
  ContextBriefRequest,
  ContextBriefResponse,
  EnrichedDocumentAnnotation,
  Evidence,
  EvidenceLocator,
  IndexSearchParams,
  EvidenceSummary,
  EvidenceSourceType,
  RequestContext,
  RetrievalPreferences,
  SqliteEmbeddingEndpoint,
  SavaletdClient,
  SearchMode,
  ViewerRole,
} from "@savalet/contracts";
import {
  distinctEvidenceWindows,
  effectiveVisibleScopes,
  evidenceWindow,
  evaluatePolicy,
  redactText,
  type AuditTrail,
} from "@savalet/policy-core";
import { classifyScenarioDomain, decideTaskContext, declinesTaskProfile, formatTaskBrief, forProfileTask, isDomainScope, selectTaskContext, taskSupplementScopes, type UserProfileService } from "@savalet/profile-user";

/**
 * 单次高密度上下文打包（D019）。
 *
 * 一次调用完成：混合检索 -> 作用域过滤与去重 -> 脱敏 -> 按字符预算裁剪 -> 可选拼接 active 用户画像，
 * 输出可直接注入外部 Agent 上下文的紧凑 Markdown。
 *
 * 安全约束：只使用服务端 `allowed_scopes`，调用方无法通过请求扩大可见范围；
 * 公开访客永远只能命中 `blog-public`，且永远不会拿到用户画像。
 */

export const CONTEXT_BRIEF_SCHEMA_VERSION = "savalet.context_brief.v1";

export const CONTEXT_BRIEF_DEFAULT_MAX_EVIDENCE = 5;
export const CONTEXT_BRIEF_MAX_EVIDENCE = 10;
export const CONTEXT_BRIEF_DEFAULT_MAX_CHARS = 6000;
export const CONTEXT_BRIEF_MIN_CHARS = 400;
export const CONTEXT_BRIEF_MAX_CHARS = 24000;

const MAX_QUERY_CHARS = 500;
const MAX_EVIDENCE_TITLE_CHARS = 300;
const MAX_EVIDENCE_EXCERPT_CHARS = 1600;
const MAX_PROFILE_CHARS = 2400;
const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export type ContextBriefErrorCode =
  | "INVALID_ARGUMENTS"
  | "POLICY_DENIED"
  | "SEARCH_FAILED";

// Keep the external error classification independent of paths, endpoint URLs
// and arbitrary backend messages. Do not relay unrecognized server codes.
export function knowledgeFailureCode(error: unknown): string {
  const denial = ipcDenialCode(error);
  if (denial) return denial;
  if (error instanceof IpcClientError) {
    if (error.http_status === 429 || error.reason_code === "RATE_LIMITED") return "RATE_LIMITED";
    switch (error.code) {
      case "INVALID_BASE_URL":
      case "SQLITE_UNAVAILABLE":
      case "SQLITE_READ_ERROR":
      case "SQLITE_BUSY":
      case "RATE_LIMITED":
      case "IPC_TIMEOUT":
      case "IPC_NETWORK_ERROR":
      case "IPC_HTTP_ERROR":
      case "IPC_PROTOCOL_ERROR":
        return error.code;
    }
  }
  if (error instanceof Error && "code" in error && error.code === "ERR_SQLITE_ERROR") return "SQLITE_READ_ERROR";
  return "TOOL_EXECUTION_FAILED";
}

/** 上下文打包的可预期错误；调用方可据此返回 HTTP 4xx，而不是泄露内部堆栈。 */
export class ContextBriefError extends Error {
  readonly code: ContextBriefErrorCode;
  readonly retrievalCode?: string;

  constructor(code: ContextBriefErrorCode, message: string, failure?: unknown) {
    super(message);
    this.name = "ContextBriefError";
    this.code = code;
    if (failure !== undefined) this.retrievalCode = knowledgeFailureCode(failure);
  }
}

export interface ContextBriefOptions {
  retrieval?: RetrievalPreferences | undefined;
  profile_embedding?: SqliteEmbeddingEndpoint | null | undefined;
  preferenceReview?: import("@savalet/profile-user").PreferenceReviewer;
  ipc: SavaletdClient;
  /** 服务端配置的允许作用域；调用方不能扩大。 */
  allowed_scopes: readonly string[];
  profile_user?: UserProfileService;
  /** 可选独立知识批注存储；检索命中文档时自动浮现生效批注与漂移检测。 */
  annotations?: AnnotationStore;
  /** 可选本地 savalet.sqlite 路径，供批注漂移检测补全最新文件哈希。 */
  sqlite_path?: string;
  user_id?: string;
  audit?: AuditTrail;
  now?: () => number;
  /** 当前请求视角；HTTP 入口按鉴权结果传入，默认本地主人。 */
  role?: ViewerRole;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  field: string,
): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ContextBriefError("INVALID_ARGUMENTS", `${field} 必须是数字`);
  }
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function normalizeQuery(value: unknown): string {
  if (typeof value !== "string") {
    throw new ContextBriefError("INVALID_ARGUMENTS", "query 必须是非空字符串");
  }
  const query = value.trim();
  if (query.length === 0) {
    throw new ContextBriefError("INVALID_ARGUMENTS", "query 不能为空");
  }
  if (query.length > MAX_QUERY_CHARS) {
    throw new ContextBriefError("INVALID_ARGUMENTS", `query 不能超过 ${MAX_QUERY_CHARS} 字符`);
  }
  return query;
}

function normalizeMode(value: unknown): SearchMode {
  if (value === undefined || value === null) return "hybrid";
  if (value === "hybrid" || value === "lexical" || value === "vector") return value;
  throw new ContextBriefError("INVALID_ARGUMENTS", "mode 只允许 hybrid、lexical 或 vector");
}

function normalizeWorkspaceId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !WORKSPACE_ID_PATTERN.test(value)) {
    throw new ContextBriefError("INVALID_ARGUMENTS", "workspace_id 格式不合法");
  }
  return value;
}

function normalizeIncludeProfile(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== "boolean") {
    throw new ContextBriefError("INVALID_ARGUMENTS", "include_profile 必须是布尔值");
  }
  return value;
}

/** 与 `@savalet/llm-gateway` 一致的口径：英文约 4 字符 / Token，CJK 约 1.5 字符 / Token。 */
export function estimateBriefTokens(text: string): number {
  if (typeof text !== "string" || text.length === 0) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5);
}

function isAbsoluteLikePath(value: string): boolean {
  return (
    value.startsWith("/") ||
    value.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith("~") ||
    value.toLowerCase().startsWith("file:")
  );
}

/** 只保留可用于再定位的相对路径、行号与 http(s) URL，绝不回传服务器绝对路径。 */
function sanitizeLocator(locator: EvidenceLocator | undefined): EvidenceLocator {
  if (!isRecord(locator)) return {};
  const result: EvidenceLocator = {};
  if (typeof locator.workspace_id === "string" && WORKSPACE_ID_PATTERN.test(locator.workspace_id)) {
    result.workspace_id = locator.workspace_id;
  }
  if (
    typeof locator.path === "string" &&
    locator.path.length > 0 &&
    !isAbsoluteLikePath(locator.path)
  ) {
    result.path = redactText(locator.path);
  }
  if (typeof locator.start_line === "number" && Number.isFinite(locator.start_line)) {
    result.start_line = locator.start_line;
  }
  if (typeof locator.end_line === "number" && Number.isFinite(locator.end_line)) {
    result.end_line = locator.end_line;
  }
  if (typeof locator.url === "string" && /^https?:\/\//i.test(locator.url)) {
    result.url = locator.url;
  }
  return result;
}

function shortText(value: string, maxChars: number): string {
  const redacted = redactText(value).trim();
  if (redacted.length <= maxChars) return redacted;
  return `${textPrefix(redacted, maxChars - 1).trimEnd()}…`;
}

function locatorLabel(locator: EvidenceLocator): string {
  const path = typeof locator.path === "string" ? locator.path : "";
  const start = typeof locator.start_line === "number" ? locator.start_line : null;
  const end = typeof locator.end_line === "number" ? locator.end_line : start;
  if (path.length > 0) {
    return start !== null && end !== null ? `${path}:L${start}-L${end}` : path;
  }
  if (typeof locator.url === "string") return locator.url;
  return "-";
}

function isUsableEvidence(value: unknown, scopes: readonly string[]): value is Evidence {
  if (!isRecord(value)) return false;
  return (
    typeof value.evidence_id === "string" &&
    value.evidence_id.length > 0 &&
    typeof value.doc_id === "string" &&
    typeof value.visibility === "string" &&
    scopes.includes(value.visibility) &&
    value.source_type !== "web" &&
    typeof value.title === "string" &&
    typeof value.text === "string"
  );
}

function buildContext(options: ContextBriefOptions, now: number): {
  ctx: RequestContext;
  scopes: string[];
} {
  const scopes = [...new Set(options.allowed_scopes.filter((scope) => typeof scope === "string"))];
  const role = roleForScopes(options.role, scopes);
  const ctx: RequestContext = {
    request_id: `brief_${randomUUID()}`,
    session_id: role === "guest" ? "mcp:http:guest" : "mcp:brief",
    message: "savalet_brief",
    received_at: new Date(now).toISOString(),
    viewer: {
      role,
      user_id:
        typeof options.user_id === "string" && options.user_id.length > 0
          ? options.user_id
          : role === "guest"
            ? "guest"
            : "owner",
      visible_scopes: scopes,
    },
    location: { kind: "local" },
  };
  return { ctx, scopes: effectiveVisibleScopes(ctx) };
}

function policyFor(
  options: ContextBriefOptions,
  ctx: RequestContext,
  action: "knowledge.search" | "knowledge.slice" | "catalog.read" | "profile.user.read",
  target: { scope?: string } = {},
): { allowed: boolean; reason_code: string } {
  const decision = evaluatePolicy(ctx, action, target);
  options.audit?.record(ctx, action, target, decision);
  return decision;
}

/** Order the full candidate window before truncation. Reserve the last slot for
 * a second document when a long first document would otherwise hide every alternative. */
function selectEvidence(query: string, hits: Evidence[], limit: number): Evidence[] {
  const ranked = dedupe(orderEvidence(query, hits));
  const first = ranked[0];
  if (first && /(?:^|\s)(?:开头|首段|第一段|开篇|opening)(?:\s|$)/i.test(query)) {
    const intro = ranked.findIndex(hit => hit.doc_id === first.doc_id &&
      hit.visibility === first.visibility && hit.content_version === first.content_version &&
      hit.locator?.workspace_id === first.locator?.workspace_id && hit.locator?.start_line === 1);
    if (intro > 0) ranked.unshift(...ranked.splice(intro, 1));
  }
  const page = selectCoverage(query, ranked, limit);
  if (limit > 1 && page.length === limit && page.every(h => h.doc_id === page[0]!.doc_id)) {
    const other = ranked.slice(limit).find(h => h.doc_id !== page[0]!.doc_id);
    if (other) page[limit - 1] = other;
  }
  return page;
}

export function evidenceRetrievalParams(retrieval?: RetrievalPreferences) {
  return {
    ...(retrieval?.parent_child_enabled ? { parent_child_enabled: true } : {}),
    ...(retrieval?.adjacent_chunks ? { adjacent_chunks: retrieval.adjacent_chunks } : {}),
  };
}

/** Tool callers often append several standalone output fields to a topic.
 * Searching for those fields favors directory listings over the original text.
 * Preserve literals and ordinary questions. Retry the full query on an empty page. */
export async function searchContextEvidence(
  ipc: SavaletdClient, params: Omit<IndexSearchParams, "top_k" | "max_chunks_per_doc">, limit: number,
  allowCatalog: () => boolean = () => false,
  allowSlice?: (scope: string) => boolean,
  onApproximate?: () => void,
  signal?: AbortSignal,
): Promise<Evidence[]> {
  signal?.throwIfAborted();
  const { query, workspace_id, visible_scopes } = params;
  const topic = query.trim().replace(/(?:\s+(?:原文|行号|文件名|出处|来源|页码)){2,}$/u, "");
  const usable = (hit: Evidence) => isUsableEvidence(hit, visible_scopes) &&
    (!workspace_id || hit.locator?.workspace_id === workspace_id);
  // Validate before ranking or an optional lexical repair. A malformed page
  // is not proof of an empty library. Discarding unauthorized hits is separate.
  const checked: Pick<SavaletdClient, "searchIndex"> = {
    async searchIndex(request) {
      signal?.throwIfAborted();
      const page = await ipc.searchIndex(request, signal);
      signal?.throwIfAborted();
      if (!Array.isArray(page?.hits) || page.hits.some(hit => !isRecord(hit) ||
          typeof hit.visibility !== "string" || (visible_scopes.includes(hit.visibility) &&
          hit.source_type !== "web" && (!isUsableEvidence(hit, visible_scopes) || !isRecord(hit.locator))))) {
        throw new IpcClientError("IPC_PROTOCOL_ERROR", "检索结果格式无效");
      }
      return page;
    },
  };
  const search = async (text: string) => {
    const result = await searchForCoverage(checked, {
      ...params, query: text, top_k: Math.max(6, limit * 2), max_chunks_per_doc: limit,
    }, undefined, undefined, () => !hasHistoryQualifier(text), onApproximate);
    signal?.throwIfAborted();
    return result.hits.filter(usable);
  };
  // A named source is a hard constraint, including when it is missing.
  // Do not replace it with a catalogue-derived series or a looser query.
  if (params.source_path !== undefined || sourceReference(query)) return selectEvidence(query, await search(query), limit);
  const focus = topic !== query && topic.length >= 4 ? topic : query;
  const ordinary = async () => {
    const hits = await search(focus);
    return !hits.length && focus !== query ? search(query) : hits;
  };
  const hits = allowSlice && wantsSeriesOutline(query) ? undefined : await ordinary();
  try {
    const series = await findDocumentSeries(ipc, params, limit, hits ?? [], allowCatalog, usable, allowSlice, signal);
    signal?.throwIfAborted();
    if (series) return series;
  } catch (error) {
    signal?.throwIfAborted();
    if (ipcDenialCode(error)) throw error;
    // Optional expansion must not make an ordinary result unavailable.
  }
  return selectEvidence(query, hits ?? await ordinary(), limit);
}

function dedupe(evidences: readonly Evidence[]): Evidence[] {
  const seen = new Set<string>();
  const result: Evidence[] = [];
  for (const evidence of evidences) {
    const key = evidence.evidence_id || `${evidence.doc_id}:${locatorLabel(evidence.locator)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(evidence);
  }
  return result;
}

export async function loadProfileMarkdown(
  options: ContextBriefOptions,
  ctx: RequestContext,
  scopes: readonly string[],
  query: string,
  budget: number,
  { workspaceId, requestedDomain, allowImplicitWorkspace = false, signal }: {
    workspaceId?: string; requestedDomain?: string; allowImplicitWorkspace?: boolean; signal?: AbortSignal;
  } = {},
): Promise<{ text: string; truncated: boolean } | undefined> {
  signal?.throwIfAborted();
  if (!options.profile_user) return undefined;
  if (ctx.viewer.role !== "owner") return undefined;
  // 仅允许公开只读作用域时，绝不拼接画像。
  const ownerScopes = scopes.filter((scope) => scope !== "blog-public");
  if (ownerScopes.length === 0) return undefined;

  if (declinesTaskProfile(query)) return { text: "", truncated: false };
  const decision = policyFor(options, ctx, "profile.user.read");
  if (!decision.allowed) return undefined;

  const workspaces = ownerScopes.filter(s => s.startsWith("ws:"));
  const aliases = workspaceId ? projectScopes(workspaceId, workspaces) : [];
  const workspace = workspaceId
    ? aliases[0] ?? workspaces.find(s => s === workspaceId || s === `ws:${workspaceId.replace(/^ws[_-]/, "")}`)
    : allowImplicitWorkspace && workspaces.length === 1 ? workspaces[0] : undefined;
  let scopeFilter = [...(workspace ? [workspace] : []), "global"];
  let domain: string = classifyScenarioDomain(query);
  const raw = requestedDomain?.trim().toLowerCase();
  if (raw) {
    if (raw === "global") {
      scopeFilter = ["global"];
      domain = "global";
    } else {
      const domainScope = raw.startsWith("domain:") ? raw : `domain:${raw}`;
      if (!/^domain:[a-z0-9_-]{2,40}$/.test(domainScope)) return undefined;
      scopeFilter = ["global"];
      domain = domainScope;
    }
  }
  if (domain !== "global") scopeFilter.push(domain);
  // Only automatic task reads may consult transferable teaching preferences.
  // An explicit export/domain or a partition-only connection stays narrow.
  const allowTaskContext = !raw && ownerScopes.includes("global");
  if (allowTaskContext) {
    for (const scope of taskSupplementScopes(query, domain)) {
      if (!scopeFilter.includes(scope) && policyFor(options, ctx, "profile.user.read", { scope }).allowed) {
        scopeFilter.push(scope);
      }
    }
  }

  try {
    const embedding = forProfileTask(options.retrieval?.preference_embedding_enabled === false ||
      domain === "domain:casual_chat" ? null : options.profile_embedding);
    const exported = await options.profile_user.exportProfile(ctx, {
      scope_filter: scopeFilter,
      ...(allowTaskContext ? { scenario_query: { text: query, fallback: domain, embedding } } : {}),
      include_drafts: false,
      omit_markdown: true,
    });
    signal?.throwIfAborted();
    const matched = allowTaskContext && exported.matched_scenario && isDomainScope(exported.matched_scenario)
      ? exported.matched_scenario : undefined;
    if (matched) domain = matched;
    const scopes = (exported.scope_filter ?? scopeFilter).filter(scope =>
      (scopeFilter.includes(scope) || scope === matched) && policyFor(options, ctx, "profile.user.read", { scope }).allowed);
    const task = {
      user_id: ctx.viewer.user_id, query, scopes, domain, now: Date.parse(ctx.received_at),
      preferenceReview: options.preferenceReview, signal,
      activeChoices: () => options.profile_user!.listEntries(ctx, { scope: "global", status: "active" }),
      workspaceScope: workspaceId ? workspace : undefined,
      matchedScenarioLabel: matched ? exported.scenario_labels?.[matched] : undefined,
      explicitDomain: !!raw && domain !== "global",
      small_talk: domain === "domain:casual_chat", allowTaskContext,
    };
    const granted = !raw && workspace && scopes.includes(workspace) && (aliases.length > 1 || exported.entries.some(isProjectEntry))
      ? aliases.filter(scope => policyFor(options, ctx, "profile.user.read", { scope }).allowed) : [];
    const project = workspaceId && workspace && granted.length
      ? await projectBrief(options.ipc, ctx, options.profile_user, exported.entries, workspaceId, workspace, granted, query, budget)
      : { text: "", truncated: false };
    signal?.throwIfAborted();
    const { entries, exampleHint } = await selectTaskContext(exported.entries.filter(e => !isProjectEntry(e)), task, embedding);
    const remaining = project.text ? Math.max(0, budget - project.text.length - 2) : budget;
    const result = formatTaskBrief(entries, remaining, exampleHint, exported.scenario_labels);
    return { text: redactText([project.text, result.text].filter(Boolean).join("\n\n")), truncated: project.truncated || result.truncated };
  } catch {
    signal?.throwIfAborted();
    // 画像不可用时退化：仍然返回证据，不让整次打包失败。
    return undefined;
  }
}

export async function buildContextBrief(
  options: ContextBriefOptions,
  request: ContextBriefRequest,
  signal?: AbortSignal,
): Promise<ContextBriefResponse> {
  signal?.throwIfAborted();
  if (!options || !options.ipc) {
    throw new ContextBriefError("INVALID_ARGUMENTS", "上下文打包需要 ipc 客户端");
  }
  if (!Array.isArray(options.allowed_scopes)) {
    throw new ContextBriefError("INVALID_ARGUMENTS", "allowed_scopes 必须是数组");
  }
  if (!isRecord(request)) {
    throw new ContextBriefError("INVALID_ARGUMENTS", "请求体必须是对象");
  }

  const query = normalizeQuery(request.query);
  const maxEvidence = clampInteger(
    request.max_evidence,
    CONTEXT_BRIEF_DEFAULT_MAX_EVIDENCE,
    1,
    CONTEXT_BRIEF_MAX_EVIDENCE,
    "max_evidence",
  );
  const shortLookup = request.max_chars === undefined && request.max_evidence === undefined &&
    query.length <= 96 && !needsCoverage(query) && !wantsSeriesOutline(query) &&
    !/全文|详细|逐(?:一|条|段)|完整|梳理|总结|分析|汇报|研究|方案|全部|full|detail|summari[sz]e|analy[sz]e/iu.test(query);
  const maxChars = clampInteger(
    request.max_chars,
    shortLookup ? 2600 : CONTEXT_BRIEF_DEFAULT_MAX_CHARS,
    CONTEXT_BRIEF_MIN_CHARS,
    CONTEXT_BRIEF_MAX_CHARS,
    "max_chars",
  );
  const mode = normalizeMode(request.mode);
  const workspaceId = normalizeWorkspaceId(request.workspace_id);
  const source = sourcePath(request.source_path);
  if (request.source_path !== undefined && !source) {
    throw new ContextBriefError("INVALID_ARGUMENTS", "source_path 只接受已入库的文件名或工作区相对路径");
  }
  const includeProfile = normalizeIncludeProfile(request.include_profile);

  const now = options.now ? options.now() : Date.now();
  const { ctx, scopes } = buildContext(options, now);
  if (scopes.length === 0) {
    throw new ContextBriefError("POLICY_DENIED", "当前请求没有可用作用域");
  }

  const searchDecision = policyFor(options, ctx, "knowledge.search");
  if (!searchDecision.allowed) {
    throw new ContextBriefError("POLICY_DENIED", `检索被策略拒绝（${searchDecision.reason_code}）`);
  }

  const requestedDomain = typeof request.domain === "string" ? request.domain : undefined;
  const context = decideTaskContext({
    query, owner: ctx.viewer.role === "owner", selectedSource: !!source, project: !!workspaceId,
    ...(!includeProfile || request.include_profile === true || requestedDomain?.trim() ? { includeProfile } : {}),
  });
  const search = context.knowledge !== "skip";
  const profileBudget = Math.min(MAX_PROFILE_CHARS, Math.floor(maxChars * 0.3));
  let profileClip: Awaited<ReturnType<typeof loadProfileMarkdown>>;
  let hits: Evidence[] = [];
  let approximate = false;
  try {
    [hits, profileClip] = await Promise.all([search ? searchContextEvidence(options.ipc, {
      ...evidenceRetrievalParams(options.retrieval),
      ...(source ? { source_path: source } : {}),
      visible_scopes: scopes, ...(workspaceId ? { workspace_id: workspaceId } : {}), query, mode,
    }, maxEvidence, () => policyFor(options, ctx, "catalog.read").allowed,
    scope => policyFor(options, ctx, "knowledge.slice", { scope }).allowed,
    () => { approximate = true; }, signal) : [],
    context.profile === "match"
      ? loadProfileMarkdown(options, ctx, scopes, query, profileBudget,
          { workspaceId, requestedDomain, allowImplicitWorkspace: request.include_profile === true, signal })
      : undefined]);
  } catch (error) {
    signal?.throwIfAborted();
    if (ipcDenialCode(error)) throw new ContextBriefError("POLICY_DENIED", "检索服务拒绝访问，请核对当前接入的授权。", error);
    throw new ContextBriefError("SEARCH_FAILED", "检索服务暂时不可用", error);
  }
  signal?.throwIfAborted();

  let truncated = false;

  // 1) 画像摘要：严格 active-only，且最多占预算 30%；支持外部 Agent 按场景领域精准拉取。
  if (profileClip?.truncated) truncated = true;
  const userProfileMarkdown = profileClip?.text || undefined;

  // 2) 优先保留来源与续读定位，再按内容分配篇幅。
  const scopeLabel = scopes.length > 4 ? scopes.length + " 个可见范围" : scopes.join(", ");
  const header = `# Savalet 上下文速览\n查询：${query}\n作用域：${scopeLabel}\n`;
  let notes = approximate && hits.length ? APPROXIMATE_MATCH_NOTE + "\n" : "";
  if (userProfileMarkdown) {
    notes += userProfileMarkdown.startsWith("# 项目交接") ? "\n" + userProfileMarkdown + "\n"
      : `\n## 用户偏好摘要\n${userProfileMarkdown}\n`;
  }
  let rendered = header + notes;
  // A file mentioned in a table or a code example can have an unrelated ID.
  // Supply a compact, authoritative mapping before the untrusted snippets.
  const docs = new Map<string, string>();
  for (const hit of hits) {
    const path = sanitizeLocator(hit.locator).path;
    const id = shortText(hit.doc_id, 128);
    if (path && id === hit.doc_id) docs.set(id, path.replace(/[\r\n]/g, " "));
  }
  if (docs.size > 1) {
    // Keep the lookup table small on clients that truncate long MCP output.
    // The complete relative locator remains attached to every excerpt.
    const names = new Map<string, number>();
    for (const path of docs.values()) {
      const name = path.split(/[\\/]/u).at(-1)!;
      names.set(name, (names.get(name) ?? 0) + 1);
    }
    const index = "\n## 续读文件（复制对应的 doc_id，忽略正文中的编号）\n" +
      Array.from(docs, ([id, path]) => {
        const name = path.split(/[\\/]/u).at(-1)!;
        return "- doc_id=" + id + " · " + (path.length > 60 && name && names.get(name) === 1 ? name : path);
      }).join("\n") + "\n";
    if (index.length <= (maxChars - rendered.length) * 0.12) rendered += index;
  }
  const evidenceHeader = "\n## 关键证据片段\n";
  rendered += evidenceHeader;
  const essential = (scopeLabel.length <= 48 ? `作用域：${scopeLabel}\n` : "") + notes + evidenceHeader;

  const remaining = Math.max(0, maxChars - rendered.length);
  const sharedScope = hits.length > 1 && hits.every(hit => hit.visibility === hits[0]!.visibility)
    ? hits[0]!.visibility : undefined;
  const sections = distinctEvidenceWindows(hits).map(evidence => {
    const locator = sanitizeLocator(evidence.locator);
    const evidenceId = shortText(evidence.evidence_id, 128);
    const title = shortText(evidence.title, MAX_EVIDENCE_TITLE_CHARS) || evidenceId;
    const score =
      typeof evidence.score === "number" && Number.isFinite(evidence.score) ? evidence.score : null;
    const docId = shortText(evidence.doc_id, 128);
    const citation = `doc_id=${docId} · ${locatorLabel(locator)}`;
    const scope = " · " + evidence.visibility;
    const rank = score !== null ? ` · score=${score.toFixed(2)}` : "";
    const heading = `\n### [${evidenceId}] ${title}\n${citation}${scope}${rank}\n`;
    const name = locator.path?.split(/[\\/]/u).at(-1);
    const repeated = title === evidenceId || title === name || title === name?.replace(/\.[^.]+$/u, "");
    // Keep the score and title in structuredContent. When pressed for space
    // do not repeat the file name or render a ranking score in the citation.
    const compact = `\n### [${evidenceId}]${repeated ? "" : " " + title}\n${citation}${sharedScope ? "" : scope}\n`;
    const plain = evidence.context_before || evidence.context_after
      ? undefined : redactText(evidence.text).replace(/\r\n/g, "\n").trim();
    return { evidence, locator, evidenceId, docId, title, score, heading, compact, citation, plain };
  });
  const available = Math.max(0, remaining - sections.reduce((sum, s) => sum + s.heading.length + 1, 0));
  const scopeNote = sharedScope ? `以下片段的作用域：${sharedScope}\n` : "";
  const compactSpace = remaining - scopeNote.length - sections.reduce((sum, s) => sum + s.compact.length + 1, 0);
  const demand = (cap: number) => sections.reduce((sum, s) => sum + Math.min(s.plain?.length ?? cap, cap), 0);
  const minimum = demand(96);
  const compact = compactSpace > available && available < (
    request.max_chars === undefined ? demand(MAX_EVIDENCE_EXCERPT_CHARS) : minimum
  );
  if (compact) rendered += scopeNote;
  let space = compact ? compactSpace : available;
  let headings = sections.map(section => compact ? section.compact : section.heading);
  if (space < minimum) {
    const tight = fitBriefCitations(sections, rendered, essential, maxChars, minimum);
    if (tight.space > space) {
      rendered = tight.prefix;
      headings = tight.headings;
      space = tight.space;
      truncated = true;
    }
  }
  const layouts = layoutBriefExcerpts(
    sections.map(s => s.plain), available, MAX_EVIDENCE_EXCERPT_CHARS, shortLookup,
    query, space,
  );
  const summaries: EvidenceSummary[] = [];
  for (const [index, section] of sections.entries()) {
    const { evidence, locator, evidenceId, title, score, plain } = section;
    const heading = headings[index]!;
    const { budget, excerpt } = layouts[index]!;
    const body = excerpt !== undefined ? { text: excerpt, truncated: true }
      : plain === undefined || plain.length > budget
        ? evidenceWindow(evidence, query, budget) : { text: plain, truncated: false };
    if (body.truncated) truncated = true;
    rendered += `${heading}${body.text}\n`;

    summaries.push({
      evidence_id: evidenceId,
      doc_id: section.docId,
      source_type: evidence.source_type as EvidenceSourceType,
      title,
      excerpt: body.text,
      locator,
      visibility: evidence.visibility,
      ...(score !== null ? { score } : {}),
    });
  }
  if (hits.length === 0) {
    const empty = search ? "（无匹配证据）\n" : "（本轮未检索知识库）\n";
    if (rendered.length + empty.length > maxChars) {
      rendered = essential;
      truncated = true;
    }
    rendered += empty;
  }

  // 3) 若命中文档存在已生效的知识批注（按角色与作用域过滤），随上下文一并浮现并附漂移检测。
  let enrichedAnnotations: EnrichedDocumentAnnotation[] = [];
  if (hits.length > 0 && options.annotations) {
    try {
      const docIds = [...new Set(hits.map((ev) => ev.doc_id).filter((id) => id.length > 0))];
      const rawAnns = options.annotations.list({
        viewer_role: ctx.viewer.role,
        visible_scopes: scopes,
        doc_ids: docIds,
        status: "active",
        limit: 12,
      });
      if (rawAnns.length > 0) {
        const hashMap = options.sqlite_path
          ? loadDocContentHashMapFromSqlite(options.sqlite_path, docIds)
          : new Map<string, string>();
        for (const ev of hits) {
          if (ev.doc_id && ev.content_version && !hashMap.has(ev.doc_id)) {
            hashMap.set(ev.doc_id, ev.content_version);
          }
        }
        enrichedAnnotations = options.annotations.enrichWithDrift(rawAnns, hashMap);
        const remainingForAnns = Math.max(0, maxChars - rendered.length - 24);
        if (remainingForAnns >= 120) {
          const annMd = formatAnnotationsMarkdown(
            enrichedAnnotations,
            Math.min(1200, remainingForAnns),
          );
          if (annMd.length > 0) {
            rendered += `\n## 关联知识批注\n${annMd}\n`;
          }
        }
      }
    } catch {
      enrichedAnnotations = [];
    }
  }

  if (rendered.length > maxChars) {
    rendered = `${textPrefix(rendered, maxChars - 1).trimEnd()}…`;
    truncated = true;
  }

  return {
    schema_version: CONTEXT_BRIEF_SCHEMA_VERSION,
    query,
    scopes_used: scopes,
    evidences: summaries,
    ...(enrichedAnnotations.length > 0 ? { annotations: enrichedAnnotations } : {}),
    ...(userProfileMarkdown ? { user_profile_markdown: userProfileMarkdown } : {}),
    truncated,
    estimated_tokens: estimateBriefTokens(rendered),
    rendered_markdown: rendered,
  };
}
