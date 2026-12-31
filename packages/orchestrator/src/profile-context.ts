import { createHash } from "node:crypto";
import {
  USER_PROFILE_CATEGORIES,
  type RequestContext,
  type UserProfileCategory,
  type UserProfileEntry,
  type UserProfileEntryMeta,
} from "@savalet/contracts";
import { effectiveVisibleScopes, evaluatePolicy, redactText } from "@savalet/policy-core";
import { isSmallTalkMessage } from "@savalet/router";
import {
  classifyScenarioDomain,
  extractDomainContextCandidates,
  extractTerminologyCandidates,
  formatPromptProfileSnapshot,
  forProfileTask,
  declinesTaskProfile,
  selectTaskContext,
  taskSupplementScopes,
  isDomainScope,
  normalizeProfileScopeInput,
  parsePersonalStatement,
  projectStatement,
  type PromptProfileSnapshot,
} from "@savalet/profile-user";
import type { OrchestratorDeps, UpsertUserProfileInput } from "./types.ts";
import { traceStep } from "./shared.ts";

const VALID_CATEGORIES: ReadonlySet<string> = new Set<string>(USER_PROFILE_CATEGORIES);

const MAX_SESSION_SNAPSHOT_CACHE = 200;

interface CachedSessionCoreSnapshot {
  version_key: string;
  snapshot: PromptProfileSnapshot;
  core_block: string;
  domain_block: string;
}

const sessionCoreCache = new Map<string, CachedSessionCoreSnapshot>();

function sessionCacheKey(userId: string, sessionId: string): string {
  return `${userId}::${sessionId}`;
}

/** 清除指定会话（或整个用户）的提示词核心画像缓存，确保显式写入/编辑后下一轮立即生效。 */
export function invalidateSessionProfileCache(userId?: string, sessionId?: string): void {
  if (!userId) {
    sessionCoreCache.clear();
    return;
  }
  if (sessionId) {
    sessionCoreCache.delete(sessionCacheKey(userId, sessionId));
    return;
  }
  const prefix = `${userId}::`;
  for (const key of sessionCoreCache.keys()) {
    if (key.startsWith(prefix)) sessionCoreCache.delete(key);
  }
}

export interface LoadedOwnerProfileContext {
  /** 会话级稳定的核心画像前缀（钉选 + 术语简称 + 默认专业语境 + 全局风格与红线），放入 stable_prefix。 */
  core_prefix: string[];
  /** 按当轮话题动态匹配的场景专属增量，放入 dynamic_suffix。 */
  domain_suffix: string[];
  /** 全部生效的个人术语/简称映射，供主人检索前做零模型查询扩展。 */
  active_aliases: Array<{ from: string; to: string }>;
  /** 当轮识别到的细分场景领域（无匹配时为 null）。 */
  active_domain: string | null;
  /** 本次编译的完整预算快照。 */
  snapshot: PromptProfileSnapshot | null;
}

export const EMPTY_OWNER_PROFILE_CONTEXT: LoadedOwnerProfileContext = Object.freeze({
  core_prefix: [],
  domain_suffix: [],
  active_aliases: [],
  active_domain: null,
  snapshot: null,
});

/**
 * 把 `ws_savalet` 这类 workspace_id 映射回 `ws:savalet` / `blog-public` 等可见范围标签。
 *
 * `workspace_id` 只是位置上下文，绝不能扩大可见范围；最终仍以 `effectiveVisibleScopes` 为准。
 */
export function resolveWorkspaceScope(ctx: RequestContext): string | null {
  const workspaceId =
    typeof ctx?.location?.workspace_id === "string" ? ctx.location.workspace_id : "";
  if (workspaceId.length === 0) return null;
  const visibleScopes = effectiveVisibleScopes(ctx);
  const suffix = workspaceId.replace(/^ws[_-]/, "");
  const candidates = [
    `ws:${suffix}`,
    suffix,
    `ws:${workspaceId}`,
    workspaceId,
    workspaceId.replace(/_/g, "-"),
    suffix.replace(/_/g, "-"),
  ];
  for (const candidate of candidates) {
    if (candidate.length > 0 && visibleScopes.includes(candidate)) return candidate;
  }
  return null;
}

// Multi-root partitions have a scope but no single filesystem workspace.
// Project this only for profile calls. Do not change retrieval or tool targets.
export function profileContext(ctx: RequestContext, deps: OrchestratorDeps): RequestContext {
  const scope = deps.selectedProfileScope;
  if (ctx.viewer.role !== "owner" || !scope?.startsWith("ws:") ||
      !effectiveVisibleScopes(ctx).includes(scope)) return ctx;
  return { ...ctx, location: { ...ctx.location, workspace_id: scope } };
}

/** 导出/查询用户画像时使用的 `[global, ...具体工作区]` 作用域顺序。 */
export function resolveUserProfileScopeFilter(ctx: RequestContext): string[] {
  const current = resolveWorkspaceScope(ctx);
  if (current) return ["global", current];
  const visibleScopes = effectiveVisibleScopes(ctx).filter((scope) => scope.startsWith("ws:"));
  return ["global", ...visibleScopes];
}

/** 判断消息是否是“记住：/请记住：/记下：”类的显式用户画像写入指令。 */
export function explicitRememberValue(message: string): string | undefined {
  if (typeof message !== "string") return undefined;
  return /^(?:请|帮我)?(?:记住|记下)[：:，,\s]+(\S.*)$/s.exec(message.trim())?.[1];
}

export function isExplicitRememberMessage(message: string): boolean {
  return !!explicitRememberValue(message);
}

export function isOwnerPersonalStatement(ctx: RequestContext): boolean {
  return ctx.viewer.role === "owner" && !!parsePersonalStatement(ctx.message);
}

function defaultWriteScope(ctx: RequestContext): string {
  const current = resolveWorkspaceScope(ctx);
  if (current && current.startsWith("ws:")) return current;
  return "global";
}

function inferCategoryAndKey(valueText: string): {
  category: UserProfileCategory;
  key: string;
  label?: string;
  meta?: UserProfileEntryMeta;
  forceGlobal?: boolean;
} {
  const termCandidates = extractTerminologyCandidates(valueText);
  if (termCandidates[0]) {
    const t = termCandidates[0];
    return {
      category: "terminology",
      key: t.key,
      ...(t.label ? { label: t.label } : {}),
      ...(t.meta ? { meta: t.meta } : {}),
      forceGlobal: true,
    };
  }
  const domainCandidates = extractDomainContextCandidates(valueText);
  if (domainCandidates[0]) {
    const d = domainCandidates[0];
    return {
      category: "domain_context",
      key: d.key,
      ...(d.label ? { label: d.label } : {}),
      forceGlobal: true,
    };
  }
  if (/(Rust|TypeScript|Python|\bGo\b|Java|C\+\+|代码风格|示例代码|编程语言)/i.test(valueText)) {
    return { category: "coding_style", key: "preferred_language" };
  }
  if (/(先给结论|先说结论|先结论|用表格|分点)/.test(valueText)) {
    return { category: "communication", key: "response_structure" };
  }
  if (/(简洁|简短|精简|少废话|别啰嗦|回答.{0,6}详细|详细(?:回答|解释))/.test(valueText)) {
    return { category: "communication", key: "response_conciseness" };
  }
  if (/(像朋友|口语化|轻松一点|别太正式|语气正式|正式一点)/.test(valueText)) {
    return { category: "communication", key: "chat_tone" };
  }
  if (/(通俗|说人话|别.*列公式|先讲思路)/.test(valueText)) {
    return { category: "communication", key: "explanation_style" };
  }
  if (/(中文|英文|English)/i.test(valueText)) {
    return { category: "communication", key: "language_preference" };
  }
  if (/(标题|Markdown|列表|格式)/.test(valueText)) {
    return { category: "workflow", key: "note_heading_style" };
  }
  if (/(严禁|禁止|绝不|不要删除|不要编造)/.test(valueText)) {
    return { category: "constraint", key: "hard_constraints" };
  }
  const digest = createHash("sha256").update(valueText).digest("hex").slice(0, 10);
  return { category: "communication", key: `communication_${digest}` };
}

export interface ExplicitPreferenceOverrides {
  scope?: string;
  category?: UserProfileCategory;
  key?: string;
  label?: string;
  value?: string;
  pinned?: boolean;
  meta?: UserProfileEntryMeta;
}

/**
 * 解析并校验显式用户偏好写入参数：
 * - 允许 `global`、`domain:<slug>` 以及主人当前可见的 `ws:<id>` 作用域；
 * - 统一使用与 `conversation-analyzer` 对齐的规范键名；
 * - 绝不放行超出可见范围的工作区或 `blog-public`。
 */
export function buildExplicitPreferenceInput(
  ctx: RequestContext,
  overrides: ExplicitPreferenceOverrides = {},
): UpsertUserProfileInput | null {
  const extractedValue = (overrides.value ?? explicitRememberValue(ctx.message) ?? ctx.message).trim();
  if (extractedValue.length === 0) return null;

  const personal = parsePersonalStatement(extractedValue);
  const inferred: ReturnType<typeof inferCategoryAndKey> = personal ?? inferCategoryAndKey(extractedValue);
  const category: UserProfileCategory =
    overrides.category && VALID_CATEGORIES.has(overrides.category)
      ? overrides.category
      : inferred.category;

  const visibleScopes = effectiveVisibleScopes(ctx);
  let targetScope: string;
  if (typeof overrides.scope === "string" && overrides.scope.trim().length > 0) {
    const normalized = normalizeProfileScopeInput(overrides.scope);
    if (!normalized) return null;
    targetScope = normalized;
  } else if (
    inferred.forceGlobal ||
    category === "terminology" ||
    category === "domain_context"
  ) {
    targetScope = "global";
  } else {
    targetScope = defaultWriteScope(ctx);
    if (targetScope === "global" && personal) targetScope = personal.scope;
  }

  if (targetScope === "blog-public" || targetScope.startsWith("blog-public:")) {
    targetScope = "global";
  }
  if (
    targetScope !== "global" &&
    !isDomainScope(targetScope) &&
    !visibleScopes.includes(targetScope)
  ) {
    return null;
  }

  if (projectStatement(extractedValue) && (!targetScope.startsWith("ws:") || targetScope !== resolveWorkspaceScope(ctx))) return null;
  const label = overrides.label ?? inferred.label;
  const meta = overrides.meta ?? inferred.meta;
  return {
    user_id: ctx.viewer.user_id,
    scope: targetScope,
    category,
    key: overrides.key ?? inferred.key,
    ...(label ? { label } : {}),
    value: (personal?.value ?? extractedValue).slice(0, 400),
    origin: "explicit",
    source_session_id: ctx.session_id,
    excerpt: ctx.message.trim().slice(0, 240),
    confidence: 1.0,
    ...(overrides.pinned !== undefined ? { pinned: overrides.pinned } : {}),
    ...(meta ? { meta } : {}),
  };
}

/**
 * 生产显式用户画像写入：先经 `policy-core`（`profile.user.write`）鉴权并审计，
 * 再调用 `deps.userProfile.upsertEntry` 以 `origin: "explicit"` 写入为 `active`，
 * 并立即失效当前会话的核心画像缓存。
 */
export async function saveExplicitUserPreference(
  ctx: RequestContext,
  deps: OrchestratorDeps,
  overrides: ExplicitPreferenceOverrides = {},
): Promise<{ ok: true; entry: UserProfileEntry } | { ok: false; reason_code: string }> {
  if (!deps.userProfile?.upsertEntry) {
    return { ok: false, reason_code: "PROFILE_SERVICE_UNAVAILABLE" };
  }
  const input = buildExplicitPreferenceInput(profileContext(ctx, deps), overrides);
  if (!input) {
    return { ok: false, reason_code: "INVALID_ARGUMENTS" };
  }

  const decision = evaluatePolicy(ctx, "profile.user.write", { scope: input.scope });
  deps.audit?.record(ctx, "profile.user.write", { scope: input.scope }, decision);
  if (!decision.allowed) {
    return { ok: false, reason_code: decision.reason_code };
  }

  const entry = await deps.userProfile.upsertEntry(ctx, input);
  invalidateSessionProfileCache(ctx.viewer.user_id, ctx.session_id);
  return { ok: true, entry };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 零模型、主人专属检索词简称扩展：
 * 在调用 Rust `ipc.searchIndex` 前，将命中主人活跃术语表的简称自动补上全称（如 `"DSH 架构"` -> `"DSH DeepSeekHarness 架构"`），
 * 既不破坏原词匹配，又避免因个人简称导致知识库 0 命中。
 */
export function expandOwnerQueryWithAliases(
  query: string,
  activeAliases: readonly { from: string; to: string }[],
  maxLength = 180,
): string {
  if (typeof query !== "string" || query.trim().length === 0) return "";
  if (!Array.isArray(activeAliases) || activeAliases.length === 0) return query;

  let expanded = query;
  let expansionsApplied = 0;

  for (const alias of activeAliases) {
    if (expansionsApplied >= 3) break;
    const from = typeof alias?.from === "string" ? alias.from.trim() : "";
    const to = typeof alias?.to === "string" ? alias.to.trim() : "";
    if (from.length < 2 || to.length < 2) continue;
    if (from.toLowerCase() === to.toLowerCase()) continue;
    // 若查询里已包含全称，不再重复拼接
    if (expanded.toLowerCase().includes(to.toLowerCase())) continue;

    const isAsciiWord = /^[A-Za-z0-9_.-]+$/.test(from);
    const pattern = isAsciiWord
      ? new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(from)}(?![A-Za-z0-9_])`, "i")
      : new RegExp(escapeRegExp(from));

    const match = pattern.exec(expanded);
    if (!match) continue;
    const matchedText = match[0];
    const insert = `${matchedText} ${to}`;
    const candidate = `${expanded.slice(0, match.index)}${insert}${expanded.slice(match.index + matchedText.length)}`;
    if (candidate.length <= maxLength) {
      expanded = candidate;
      expansionsApplied += 1;
    }
  }

  return expanded.slice(0, maxLength).trim();
}

function buildProfileVersionKey(scopes: readonly string[], entries: readonly UserProfileEntry[]): string {
  // 只缓存定长摘要和有预算的渲染结果，不在每个会话重复存放整份画像或证据片段。
  const data = entries.map(e => [
    e.entry_id, e.scope, e.key, e.category, e.value, e.label, e.pinned, e.meta,
    e.origin, e.updated_at, e.last_seen_at, e.observation_count, e.confidence,
  ]);
  return createHash("sha256").update(JSON.stringify([scopes, data])).digest("hex");
}

/**
 * 读取主人已确认的 `user_profile` 并编译为 Hermes 风格的两段式提示词上下文：
 * - `core_prefix`：会话级缓存的核心基准（放入 `stable_prefix`，兼顾 KV 缓存与术语/默认语境强生效）；
 * - `domain_suffix`：按当轮话题匹配的细分场景增量（放入 `dynamic_suffix`）；
 * - `active_aliases`：全部生效的术语简称，供主人检索前做零模型查询扩展。
 *
 * 公开访客硬门禁：`ctx.viewer.role !== "owner"` 立即返回空结构，绝不触碰 `deps.userProfile`。
 */
export async function loadOwnerProfileContext(
  ctx: RequestContext,
  deps: OrchestratorDeps,
  warnings: string[],
  casual = false,
): Promise<LoadedOwnerProfileContext> {
  if (ctx?.viewer?.role !== "owner" || !deps.userProfile || deps.skipTaskProfile ||
      declinesTaskProfile(ctx.message) || !evaluatePolicy(ctx, "profile.user.read").allowed) {
    return EMPTY_OWNER_PROFILE_CONTEXT;
  }
  ctx = profileContext(ctx, deps);
  const smallTalk = casual || isSmallTalkMessage(ctx.message) || isOwnerPersonalStatement(ctx);
  // An accessible project is not necessarily the selected one. Never carry
  // a previous topic or an assistant's example into the next task.
  const workspace = smallTalk ? null : resolveWorkspaceScope(ctx);
  const baseFilter = workspace ? ["global", workspace] : ["global"];
  const current = smallTalk ? "domain:casual_chat" : classifyScenarioDomain(ctx.message);
  let activeDomain: string | null = current === "global" ? null : current;
  let scopeFilter =
    activeDomain && !baseFilter.includes(activeDomain)
      ? [...baseFilter, activeDomain]
      : baseFilter;
  if (!smallTalk) {
    for (const scope of taskSupplementScopes(ctx.message, activeDomain)) {
      if (!scopeFilter.includes(scope) && evaluatePolicy(ctx, "profile.user.read", { scope }).allowed) scopeFilter.push(scope);
    }
  }

  try {
    let labels: Record<string, string> | undefined;
    const { entries: visibleEntries, exampleHint } = await traceStep(
      deps,
      {
        tool_name: "userProfile",
        label: "读取局部画像",
        summary: "按当前问题和工作区匹配",
        result_summary: (value) =>
          `本轮选用 ${value.entries.length} 条偏好`,
        preview: (value) =>
          value.entries
            .slice(0, 3)
            .map((entry) => `[${entry.category}] ${entry.label ?? entry.key}`)
            .join("\n"),
      },
      async () => {
        const embedding = forProfileTask(smallTalk || deps.ragConfig?.preference_embedding_enabled === false ? null : deps.profile_embedding);
        const exported = await deps.userProfile!.exportProfile(ctx, {
          scope_filter: scopeFilter,
          scenario_query: { text: ctx.message, fallback: activeDomain, embedding },
          include_drafts: false,
          omit_markdown: true,
        });
        labels = exported.scenario_labels;
        if (exported.matched_scenario && isDomainScope(exported.matched_scenario)) activeDomain = exported.matched_scenario;
        scopeFilter = (exported.scope_filter ?? scopeFilter).filter(scope =>
          (scopeFilter.includes(scope) || scope === activeDomain) && evaluatePolicy(ctx, "profile.user.read", { scope }).allowed);
        return selectTaskContext(exported.entries, {
          preferenceReview: deps.preferenceReview, signal: deps.signal,
          activeChoices: () => deps.userProfile?.listEntries?.(ctx, { scope: "global", status: "active" }) ?? Promise.resolve([]),
          user_id: ctx.viewer.user_id, query: ctx.message, scopes: scopeFilter,
          matchedScenarioLabel: exported.matched_scenario ? labels?.[exported.matched_scenario] : undefined,
          domain: activeDomain, small_talk: smallTalk, workspaceScope: workspace, now: deps.now?.(),
          allowTaskContext: !smallTalk,
        }, embedding);
      },
    );
    if (visibleEntries.length === 0) {
      return { ...EMPTY_OWNER_PROFILE_CONTEXT, active_domain: activeDomain };
    }

    // 每轮先重做权限、有效期和相关性筛选，再复用同一组选中条目的渲染结果。
    const cacheKey = sessionCacheKey(ctx.viewer.user_id, ctx.session_id || "default");
    const versionKey = buildProfileVersionKey([...scopeFilter, JSON.stringify(labels ?? {}), smallTalk ? "chat" : "full"], visibleEntries);
    let cached = sessionCoreCache.get(cacheKey);
    if (!cached || cached.version_key !== versionKey) {
      const snapshot = formatPromptProfileSnapshot(visibleEntries, {
        max_chars: smallTalk ? 640 : 1600,
        active_domain: activeDomain,
        scenario_labels: labels,
        now: deps.now?.(),
      });
      const usageRule = "使用守则：仅作个人偏好参考，当前明确要求优先。严禁强行把无关项目或兴趣拿来做类比。";
      const core = snapshot.core_block.replace("主人个人画像与协作基准", "主人已确认的局部偏好与协作基准");
      cached = {
        version_key: versionKey,
        snapshot,
        core_block: core ? redactText(`${core}\n${usageRule}`) : "",
        domain_block: redactText(snapshot.domain_block),
      };
      sessionCoreCache.set(cacheKey, cached);
      if (sessionCoreCache.size > MAX_SESSION_SNAPSHOT_CACHE) {
        const oldestKey = sessionCoreCache.keys().next().value;
        if (typeof oldestKey === "string") sessionCoreCache.delete(oldestKey);
      }
    }
    const snapshot = { ...cached.snapshot, active_aliases: cached.snapshot.active_aliases.map(pair => ({ ...pair })) };
    return {
      core_prefix: cached.core_block ? [cached.core_block] : [],
      domain_suffix: [...(cached.domain_block ? [cached.domain_block] : []), ...(exampleHint ? [redactText(exampleHint)] : [])],
      active_aliases: snapshot.active_aliases,
      active_domain: activeDomain,
      snapshot,
    };
  } catch {
    warnings.push("USER_PROFILE_PREFIX_UNAVAILABLE");
    return EMPTY_OWNER_PROFILE_CONTEXT;
  }
}

/** 兼容旧调用方：返回仅包含核心稳定前缀的字符串数组。 */
export async function loadUserProfilePrefix(
  ctx: RequestContext,
  deps: OrchestratorDeps,
  warnings: string[],
): Promise<string[]> {
  const loaded = await loadOwnerProfileContext(ctx, deps, warnings);
  return loaded.core_prefix;
}
