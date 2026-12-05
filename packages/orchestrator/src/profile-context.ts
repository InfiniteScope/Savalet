import { createHash } from "node:crypto";
import {
  USER_PROFILE_CATEGORIES,
  type RequestContext,
  type UserProfileCategory,
  type UserProfileEntry,
  type UserProfileEntryMeta,
} from "@savalet/contracts";
import { effectiveVisibleScopes, evaluatePolicy, redactText } from "@savalet/policy-core";
import {
  classifyScenarioDomain,
  extractDomainContextCandidates,
  extractTerminologyCandidates,
  formatPromptProfileSnapshot,
  isDomainScope,
  normalizeProfileScopeInput,
  type PromptProfileSnapshot,
} from "@savalet/profile-user";
import type { OrchestratorDeps, UpsertUserProfileInput } from "./types.ts";
import { traceStep } from "./shared.ts";

const VALID_CATEGORIES: ReadonlySet<string> = new Set<string>(USER_PROFILE_CATEGORIES);

const MAX_SESSION_SNAPSHOT_CACHE = 200;

interface CachedSessionCoreSnapshot {
  version_key: string;
  core_block: string;
  active_aliases: Array<{ from: string; to: string }>;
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

/** 导出/查询用户画像时使用的 `[global, ...具体工作区]` 作用域顺序。 */
export function resolveUserProfileScopeFilter(ctx: RequestContext): string[] {
  const current = resolveWorkspaceScope(ctx);
  if (current) return ["global", current];
  const visibleScopes = effectiveVisibleScopes(ctx).filter((scope) => scope.startsWith("ws:"));
  return ["global", ...visibleScopes];
}

/** 判断消息是否是“记住：/请记住：/记下：”类的显式用户画像写入指令。 */
export function isExplicitRememberMessage(message: string): boolean {
  if (typeof message !== "string") return false;
  return /(?:^|[\s，,])(?:请?记住|记下)[：:，,\s]+/.test(message.trim());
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
  if (/(Rust|TypeScript|Python|Go|Java|C\+\+|代码风格|示例代码|编程语言|优先用)/i.test(valueText)) {
    return { category: "coding_style", key: "preferred_language" };
  }
  if (/(先给结论|先说结论|先结论|用表格|分点)/.test(valueText)) {
    return { category: "communication", key: "response_structure" };
  }
  if (/(简洁|简短|精简|少废话|别啰嗦)/.test(valueText)) {
    return { category: "communication", key: "response_conciseness" };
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
  const rawMatch = /(?:请?记住|记下)[：:，,\s]+(.+)$/s.exec(ctx.message.trim());
  const extractedValue = (overrides.value ?? rawMatch?.[1] ?? ctx.message).trim();
  if (extractedValue.length === 0) return null;

  const inferred = inferCategoryAndKey(extractedValue);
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

  const label = overrides.label ?? inferred.label;
  const meta = overrides.meta ?? inferred.meta;
  return {
    user_id: ctx.viewer.user_id,
    scope: targetScope,
    category,
    key: overrides.key ?? inferred.key,
    ...(label ? { label } : {}),
    value: extractedValue.slice(0, 400),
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
  const input = buildExplicitPreferenceInput(ctx, overrides);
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

/** 复用 `@savalet/profile-user` 的统一场景领域分类器，消除重复正则漂移。 */
function inferActiveScenarioDomain(ctx: RequestContext): string | null {
  const recentText = Array.isArray(ctx.session_window?.recent_messages)
    ? ctx.session_window.recent_messages
        .slice(-3)
        .map((m) => (typeof m?.content === "string" ? m.content.slice(0, 200) : ""))
        .join(" ")
    : "";
  const classified = classifyScenarioDomain(ctx.message ?? "", recentText);
  return classified === "global" ? null : classified;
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

function buildCoreVersionKey(
  scopeFilter: readonly string[],
  entries: readonly UserProfileEntry[],
): string {
  const coreEntries = entries
    .filter(
      (e) =>
        e.pinned === true ||
        e.category === "terminology" ||
        e.category === "domain_context" ||
        !isDomainScope(e.scope),
    )
    .map(
      (e) =>
        `${e.entry_id}:${e.updated_at}:${e.pinned ? 1 : 0}:${e.category}:${e.label ?? ""}:${e.value}`,
    )
    .sort();
  return `${scopeFilter.join("|")}::${coreEntries.join("||")}`;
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
): Promise<LoadedOwnerProfileContext> {
  if (ctx?.viewer?.role !== "owner" || !deps.userProfile) {
    return EMPTY_OWNER_PROFILE_CONTEXT;
  }
  const baseFilter = resolveUserProfileScopeFilter(ctx);
  const activeDomain = inferActiveScenarioDomain(ctx);
  const scopeFilter =
    activeDomain && !baseFilter.includes(activeDomain)
      ? [...baseFilter, activeDomain]
      : baseFilter;

  try {
    const exported = await traceStep(
      deps,
      {
        tool_name: "userProfile",
        label: "读取局部画像",
        summary: `作用域：${scopeFilter.join(" + ")}`,
        result_summary: (value) =>
          `偏好 ${Array.isArray(value.entries) ? value.entries.length : 0} 条`,
        preview: (value) =>
          (Array.isArray(value.entries) ? value.entries : [])
            .slice(0, 3)
            .map((entry) => `[${entry.category}] ${entry.label ?? entry.key}`)
            .join("\n"),
      },
      () =>
        deps.userProfile!.exportProfile(ctx, {
          scope_filter: scopeFilter,
          include_drafts: false,
        }),
    );

    const entries = Array.isArray(exported?.entries) ? exported.entries : [];
    const visibleEntries = entries.filter(
      (entry) =>
        entry.user_id === ctx.viewer.user_id &&
        entry.visibility === "owner-private" &&
        entry.status === "active",
    );
    if (visibleEntries.length === 0) {
      return { ...EMPTY_OWNER_PROFILE_CONTEXT, active_domain: activeDomain };
    }

    const snapshot = formatPromptProfileSnapshot(visibleEntries, {
      max_chars: 1600,
      active_domain: activeDomain,
    });

    const usageRuleLine =
      "使用守则：主动识别个人简称并按默认专业语境理解；表达与工程风格默默生效，无需提及「根据你的画像」；无关项目或兴趣完全忽略，严禁强行把无关项目或兴趣拿来做类比。";

    const normalizeCoreBlock = (block: string): string => {
      const renamed = block.replace(
        "[主人个人画像与协作基准（仅主人可见，静默生效，不得扩大可见范围）]",
        "[主人已确认的局部偏好与协作基准（仅主人可见，静默生效，不得扩大可见范围）]",
      );
      return `${renamed}\n${usageRuleLine}`;
    };

    const rawCore = snapshot.core_block ? redactText(normalizeCoreBlock(snapshot.core_block)) : "";
    const rawDomain = snapshot.domain_block ? redactText(snapshot.domain_block) : "";

    // 会话级冻结核心块缓存：只要核心条目内容与作用域未变化，严格复用字节一致的 core_block 以命中前缀缓存
    const cacheKey = sessionCacheKey(ctx.viewer.user_id, ctx.session_id || "default");
    const versionKey = buildCoreVersionKey(baseFilter, visibleEntries);
    const cached = sessionCoreCache.get(cacheKey);
    let frozenCore = rawCore;
    let frozenAliases = snapshot.active_aliases;
    if (cached && cached.version_key === versionKey) {
      frozenCore = cached.core_block;
      frozenAliases = cached.active_aliases;
    } else {
      sessionCoreCache.set(cacheKey, {
        version_key: versionKey,
        core_block: rawCore,
        active_aliases: snapshot.active_aliases,
      });
      if (sessionCoreCache.size > MAX_SESSION_SNAPSHOT_CACHE) {
        const oldestKey = sessionCoreCache.keys().next().value;
        if (typeof oldestKey === "string") sessionCoreCache.delete(oldestKey);
      }
    }

    return {
      core_prefix: frozenCore.length > 0 ? [frozenCore] : [],
      domain_suffix: rawDomain.length > 0 ? [rawDomain] : [],
      active_aliases: frozenAliases,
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
