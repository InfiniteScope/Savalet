import type { RequestContext } from "@savalet/contracts";
import { effectiveVisibleScopes, redactText } from "@savalet/policy-core";
import type { OrchestratorDeps } from "./types.ts";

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
    const exported = await deps.userProfile.exportProfile(ctx, {
      scope_filter: scopeFilter,
      include_drafts: false,
    });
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
