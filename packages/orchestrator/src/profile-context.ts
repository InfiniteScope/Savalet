import { createHash } from "node:crypto";
import type {
  RequestContext,
  UserProfileCategory,
  UserProfileEntry,
} from "@savalet/contracts";
import { effectiveVisibleScopes, evaluatePolicy, redactText } from "@savalet/policy-core";
import type { OrchestratorDeps, UpsertUserProfileInput } from "./types.ts";
import { traceStep } from "./shared.ts";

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
} {
  if (/(Rust|TypeScript|Python|Go|Java|C\+\+|代码风格|示例代码|编程语言|优先用)/i.test(valueText)) {
    return { category: "coding_style", key: "preferred_language" };
  }
  if (/(先给结论|先说结论|先结论)/.test(valueText)) {
    return { category: "communication", key: "answer_structure" };
  }
  if (/(简洁|简短|精简)/.test(valueText)) {
    return { category: "communication", key: "response_conciseness" };
  }
  if (/(中文|英文|English)/i.test(valueText)) {
    return { category: "communication", key: "response_language" };
  }
  if (/(标题|Markdown|列表|格式)/.test(valueText)) {
    return { category: "workflow", key: "note_format" };
  }
  const digest = createHash("sha256").update(valueText).digest("hex").slice(0, 10);
  return { category: "communication", key: `explicit_${digest}` };
}

export interface ExplicitPreferenceOverrides {
  scope?: string;
  category?: UserProfileCategory;
  key?: string;
  value?: string;
}

/**
 * 解析并校验显式用户偏好写入参数，确保作用域不超出当前可见范围。
 */
export function buildExplicitPreferenceInput(
  ctx: RequestContext,
  overrides: ExplicitPreferenceOverrides = {},
): UpsertUserProfileInput | null {
  const rawMatch = /(?:请?记住|记下)[：:，,\s]+(.+)$/s.exec(ctx.message.trim());
  const extractedValue = (overrides.value ?? rawMatch?.[1] ?? ctx.message).trim();
  if (extractedValue.length === 0) return null;

  const visibleScopes = effectiveVisibleScopes(ctx);
  let targetScope =
    typeof overrides.scope === "string" && overrides.scope.trim().length > 0
      ? overrides.scope.trim()
      : defaultWriteScope(ctx);
  if (targetScope !== "global" && !visibleScopes.includes(targetScope)) {
    return null;
  }
  if (targetScope === "blog-public") {
    targetScope = "global";
  }

  const inferred = inferCategoryAndKey(extractedValue);
  return {
    user_id: ctx.viewer.user_id,
    scope: targetScope,
    category: overrides.category ?? inferred.category,
    key: overrides.key ?? inferred.key,
    value: extractedValue.slice(0, 400),
    origin: "explicit",
    source_session_id: ctx.session_id,
    excerpt: ctx.message.trim().slice(0, 240),
    confidence: 1.0,
  };
}

/**
 * 生产显式用户画像写入：先经 `policy-core`（`profile.user.write`）鉴权并审计，
 * 再调用 `deps.userProfile.upsertEntry` 以 `origin: "explicit"` 写入为 `active`。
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
  return { ok: true, entry };
}

/**
 * 读取主人已确认的 user_profile 并格式化为提示词前缀。
 *
 * 公开访客、禁止的作用域或服务异常时一律返回空数组，避免任何画像内容进入模型上下文。
 */
export async function loadUserProfilePrefix(
  ctx: RequestContext,
  deps: OrchestratorDeps,
  warnings: string[],
): Promise<string[]> {
  if (ctx?.viewer?.role !== "owner" || !deps.userProfile) return [];
  const scopeFilter = resolveUserProfileScopeFilter(ctx);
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
            .map((entry) => `[${entry.category}] ${entry.key}`)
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
    if (visibleEntries.length === 0) return [];
    const lines = visibleEntries.slice(0, 20).map((entry) => {
      const value = redactText(typeof entry.value === "string" ? entry.value : "").slice(0, 200);
      return `- [${entry.category}] ${entry.key}: ${value}`;
    });
    return [
      `主人已确认的局部偏好（作用域：${exported.scope_filter.join(" + ")}；仅用于回答风格，不得扩大可见范围）：\n${lines.join("\n")}`,
    ];
  } catch {
    warnings.push("USER_PROFILE_PREFIX_UNAVAILABLE");
    return [];
  }
}
