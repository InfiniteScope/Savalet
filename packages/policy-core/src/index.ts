import type { PolicyDecision, RequestContext } from "@savalet/contracts";

export const POLICY_VERSION = "savalet-policy-v1";

export type PolicyAction =
  | "catalog.read"
  | "knowledge.search"
  | "knowledge.slice"
  | "profile.corpus.read"
  | "profile.user.read"
  | "profile.user.write"
  | "note.write"
  | "file.delete"
  | "shell.exec"
  | "web.fetch";

export interface PolicyTarget {
  scope?: string;
  rel_path?: string;
}

/**
 * 核心确定性权限判定（D007 & D011）。
 * 任何插件均不可关闭或覆盖此模块；缺少关键输入时默认拒绝（POLICY_ERROR）。
 */
export function evaluatePolicy(
  ctx: RequestContext,
  action: PolicyAction,
  target: PolicyTarget = {},
): PolicyDecision {
  try {
    // 1. 首版绝对禁止删除文件与任意 Shell 执行
    if (action === "file.delete" || action === "shell.exec") {
      return {
        allowed: false,
        reason_code: "ACTION_FORBIDDEN",
        policy_version: POLICY_VERSION,
      };
    }

    // 2. 公开访客严格只读，且绝不可访问 user_profile 或写操作
    if (ctx.viewer.role === "guest") {
      if (action === "profile.user.read" || action === "profile.user.write" || action === "note.write") {
        return {
          allowed: false,
          reason_code: "ACTION_FORBIDDEN",
          policy_version: POLICY_VERSION,
        };
      }
      if (target.scope && !ctx.viewer.visible_scopes.includes(target.scope)) {
        return {
          allowed: false,
          reason_code: "SCOPE_FORBIDDEN",
          policy_version: POLICY_VERSION,
        };
      }
      return {
        allowed: true,
        reason_code: "ALLOWED",
        policy_version: POLICY_VERSION,
      };
    }

    // 3. 本地主人模式：检查作用域兼容性
    if (target.scope && !ctx.viewer.visible_scopes.includes(target.scope)) {
      return {
        allowed: false,
        reason_code: "SCOPE_FORBIDDEN",
        policy_version: POLICY_VERSION,
      };
    }

    // 4. 本地主人受控笔记/备注写入必须经逐次人工确认（D012）
    if (action === "note.write") {
      return {
        allowed: false,
        reason_code: "APPROVAL_REQUIRED",
        policy_version: POLICY_VERSION,
        approval_prompt: `确认写入受控笔记目标：${target.rel_path ?? "(未指定路径)"}？`,
      };
    }

    return {
      allowed: true,
      reason_code: "ALLOWED",
      policy_version: POLICY_VERSION,
    };
  } catch {
    return {
      allowed: false,
      reason_code: "POLICY_ERROR",
      policy_version: POLICY_VERSION,
    };
  }
}
