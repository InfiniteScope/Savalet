import { createEvidenceWindows } from "./evidence-window.ts";
export { MAX_PROMPT_EVIDENCE_CHARS, topicTokens, focusExcerpt } from "./evidence-window.ts";
import type {
  PolicyDecision,
  PolicyReasonCode,
  RequestContext,
  ToolResult,
  ViewerRole,
} from "@savalet/contracts";

export const POLICY_VERSION = "savalet-policy-v1";

export type PolicyAction =
  | "request.admit"
  | "catalog.read"
  | "index.read"
  | "knowledge.search"
  | "knowledge.slice"
  | "profile.corpus.read"
  | "profile.user.read"
  | "profile.user.write"
  | "annotation.read"
  | "annotation.write"
  | "note.write"
  | "verifier.run"
  | "agent.delegate"
  | "skill.read"
  | "mcp.read"
  | "dsh.search"
  | "plugin.run"
  | "mcp.discover"
  | "extension.manage"
  | "file.delete"
  | "shell.exec"
  | "web.fetch";

export interface PolicyTarget {
  scope?: string;
  /** Server-owned opaque identifier for per-entry auditing. Never authorizes access. */
  entry_id?: string;
  /** Outbound arguments from an external extension with no user-supplied source. */
  untrusted_outbound?: boolean;
  rel_path?: string;
  /** Set by the registered tool for reads reserved for the owner. */
  owner_only?: boolean;
  /** Canonical scope from the workspace configuration, or null for an ineligible workspace. */
  workspace_scope?: string | null;
}

const KNOWN_ACTIONS: ReadonlySet<PolicyAction> = new Set<PolicyAction>([
  "request.admit",
  "catalog.read",
  "index.read",
  "knowledge.search",
  "knowledge.slice",
  "profile.corpus.read",
  "profile.user.read",
  "profile.user.write",
  "annotation.read",
  "annotation.write",
  "note.write",
  "verifier.run",
  "agent.delegate",
  "skill.read",
  "mcp.read",
  "dsh.search",
  "plugin.run",
  "mcp.discover",
  "extension.manage",
  "file.delete",
  "shell.exec",
  "web.fetch",
]);

const GUEST_ALLOWED_ACTIONS: ReadonlySet<PolicyAction> = new Set<PolicyAction>([
  "request.admit",
  "catalog.read",
  "index.read",
  "knowledge.search",
  "knowledge.slice",
  "profile.corpus.read",
  "annotation.read",
  "web.fetch",
]);

/** 公开访客唯一允许的可见作用域，即使入口错误地扩大了 `visible_scopes` 也不会生效。 */
export const GUEST_ALLOWED_SCOPES: ReadonlySet<string> = new Set(["blog-public"]);

/**
 * 计算当前请求真正有效的作用域。
 *
 * 身份与可见范围由入口生成，但 `policy-core` 仍按角色能力矩阵再收窄一次：
 * 公开访客永远只能保留 `blog-public`，因此不会因为上游配置错误而读取本地私人工作区。
 */
export function effectiveVisibleScopes(ctx: RequestContext): string[] {
  const scopes = Array.isArray(ctx?.viewer?.visible_scopes)
    ? ctx.viewer.visible_scopes.filter((scope): scope is string => typeof scope === "string")
    : [];
  if (ctx?.viewer?.role === "guest") {
    return scopes.filter((scope) => GUEST_ALLOWED_SCOPES.has(scope));
  }
  return [...scopes];
}

// ---------- 请求频率限流 ----------

export interface RateLimitOptions {
  /** 滑动窗口长度，默认 60 秒。 */
  window_ms?: number;
  /** 窗口内最大请求数，默认 60。 */
  max_requests?: number;
  /** 最多保留多少个限流键，默认 10_000，防止长时间运行内存膨胀。 */
  max_keys?: number;
  /** 便于单元测试注入确定时钟。 */
  now?: () => number;
}

export interface RateLimitStatus {
  allowed: boolean;
  remaining: number;
  retry_after_ms: number;
  limit: number;
  window_ms: number;
}

/** 按 `user_id` / IP 等键计数的进程内滑动窗口限流器。 */
export class SlidingWindowRateLimiter {
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly maxKeys: number;
  private readonly clock: () => number;
  private readonly hits = new Map<string, number[]>();

  constructor(options: RateLimitOptions = {}) {
    this.windowMs =
      typeof options.window_ms === "number" && options.window_ms > 0
        ? options.window_ms
        : 60_000;
    this.maxRequests =
      typeof options.max_requests === "number" && options.max_requests >= 0
        ? Math.floor(options.max_requests)
        : 60;
    this.maxKeys =
      typeof options.max_keys === "number" && options.max_keys > 0
        ? Math.floor(options.max_keys)
        : 10_000;
    this.clock = options.now ?? Date.now;
  }

  check(key: string, now: number = this.clock()): RateLimitStatus {
    const normalizedKey =
      typeof key === "string" && key.trim().length > 0 ? key.trim() : "anonymous";
    const cutoff = now - this.windowMs;
    const timestamps = (this.hits.get(normalizedKey) ?? []).filter(
      (timestamp) => timestamp > cutoff,
    );

    const allowed = timestamps.length < this.maxRequests;
    if (allowed) {
      timestamps.push(now);
    }
    this.hits.set(normalizedKey, timestamps);

    if (this.hits.size > this.maxKeys) {
      const oldestKey = this.hits.keys().next().value;
      if (typeof oldestKey === "string") this.hits.delete(oldestKey);
    }

    const oldest = timestamps[0] ?? now;
    return {
      allowed,
      remaining: Math.max(0, this.maxRequests - timestamps.length),
      retry_after_ms: allowed ? 0 : Math.max(0, oldest + this.windowMs - now),
      limit: this.maxRequests,
      window_ms: this.windowMs,
    };
  }

  reset(key?: string): void {
    if (typeof key === "string") {
      this.hits.delete(key);
      return;
    }
    this.hits.clear();
  }

  prune(now: number = this.clock()): void {
    const cutoff = now - this.windowMs;
    for (const [key, timestamps] of this.hits) {
      const active = timestamps.filter((timestamp) => timestamp > cutoff);
      if (active.length === 0) {
        this.hits.delete(key);
      } else {
        this.hits.set(key, active);
      }
    }
  }

  get size(): number {
    return this.hits.size;
  }
}

export interface PolicyEvaluationOptions {
  rate_limiter?: SlidingWindowRateLimiter;
  rate_limit_key?: string;
  now?: number;
}

function deny(
  reason_code: PolicyReasonCode,
  approval_prompt?: string,
): PolicyDecision {
  return {
    allowed: false,
    reason_code,
    policy_version: POLICY_VERSION,
    ...(approval_prompt ? { approval_prompt } : {}),
  };
}

function allow(): PolicyDecision {
  return {
    allowed: true,
    reason_code: "ALLOWED",
    policy_version: POLICY_VERSION,
  };
}

// ---------- 路径安全（纵深防御；最终硬校验在 Rust `savalet-security`） ----------

export interface PathSafetyResult {
  allowed: boolean;
  reason_code: PolicyReasonCode;
  normalized?: string;
}

export const SAFE_WRITABLE_TEXT_EXTENSIONS: readonly string[] = Object.freeze([
  ".md", ".markdown", ".txt", ".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".rs", ".go", ".c", ".h", ".cpp", ".hpp", ".java", ".json", ".yaml", ".yml",
  ".toml", ".csv", ".tsv", ".sql", ".html", ".css", ".scss", ".xml", ".svg", ".tex",
  ".ini", ".cfg", ".sh", ".ps1", ".bat",
]);

const SENSITIVE_DIRS: ReadonlySet<string> = new Set([
  ".git",
  ".savalet",
  ".ssh",
  ".aws",
  ".kube",
  ".gnupg",
  "node_modules",
]);

const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^credentials\.json$/i,
  /^secrets(\..*)?$/i,
  /id_rsa/i,
  /id_ed25519/i,
  /\.(pem|key|p12|pfx|sqlite|sqlite3)$/i,
];

function isSensitiveName(name: string): boolean {
  const lower = name.toLowerCase();
  if (SENSITIVE_DIRS.has(lower)) return true;
  return SENSITIVE_FILE_PATTERNS.some((pattern) => pattern.test(lower));
}

/**
 * 校验工具目标是否是可安全使用的相对路径。
 *
 * 拒绝绝对路径、`..` 穿越、URL 编码穿越、Windows 盘符 / ADS、控制字符与敏感文件名。
 * 该函数只做 TS 控制面的提前拦截，不能替代 Rust 的 `canonicalize` 与软链接检查。
 */
export function checkRelativePathSafety(relPath: string): PathSafetyResult {
  if (typeof relPath !== "string") {
    return { allowed: false, reason_code: "PATH_FORBIDDEN" };
  }
  let candidate = relPath.trim();
  if (candidate.length === 0 || candidate.length > 1024) {
    return { allowed: false, reason_code: "PATH_FORBIDDEN" };
  }
  if (/[\u0000-\u001f\u007f]/.test(candidate)) {
    return { allowed: false, reason_code: "PATH_FORBIDDEN" };
  }
  try {
    candidate = decodeURIComponent(candidate);
  } catch {
    return { allowed: false, reason_code: "PATH_FORBIDDEN" };
  }
  if (/[\u0000-\u001f\u007f]/.test(candidate)) {
    return { allowed: false, reason_code: "PATH_FORBIDDEN" };
  }
  if (
    /^[A-Za-z]:/.test(candidate) ||
    candidate.startsWith("\\\\") ||
    candidate.startsWith("//") ||
    candidate.startsWith("/") ||
    candidate.startsWith("\\")
  ) {
    return { allowed: false, reason_code: "PATH_FORBIDDEN" };
  }

  const rawSegments = candidate.replace(/\\/g, "/").split("/");
  if (rawSegments.some((segment) => segment === "..")) {
    return { allowed: false, reason_code: "PATH_FORBIDDEN" };
  }
  const segments = rawSegments.filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0) {
    return { allowed: false, reason_code: "PATH_FORBIDDEN" };
  }
  for (const segment of segments) {
    if (segment.includes(":")) return { allowed: false, reason_code: "PATH_FORBIDDEN" };
    if (/[. ]$/.test(segment)) return { allowed: false, reason_code: "PATH_FORBIDDEN" };
    const stem = segment.split(".", 1)[0]?.trimEnd();
    if (stem && /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)) {
      return { allowed: false, reason_code: "PATH_FORBIDDEN" };
    }
    if (isSensitiveName(segment)) return { allowed: false, reason_code: "PATH_FORBIDDEN" };
  }

  return {
    allowed: true,
    reason_code: "ALLOWED",
    normalized: segments.join("/"),
  };
}

// ---------- 核心权限判定 ----------

/**
 * 核心确定性权限判定（D007 & D011）。
 *
 * 任何插件均不可关闭或覆盖此模块；缺少关键输入、身份异常或未知动作时默认拒绝。
 */
export function evaluatePolicy(
  ctx: RequestContext,
  action: PolicyAction,
  target: PolicyTarget = {},
  options: PolicyEvaluationOptions = {},
): PolicyDecision {
  try {
    if (!ctx || typeof ctx !== "object" || !ctx.viewer) {
      return deny("POLICY_ERROR");
    }
    const role: unknown = ctx.viewer.role;
    if (role !== "guest" && role !== "owner") {
      return deny("POLICY_ERROR");
    }
    if (
      !Array.isArray(ctx.viewer.visible_scopes) ||
      ctx.viewer.visible_scopes.some((scope) => typeof scope !== "string")
    ) {
      return deny("POLICY_ERROR");
    }
    if (typeof ctx.viewer.user_id !== "string" || ctx.viewer.user_id.length === 0) {
      return deny("AUTH_REQUIRED");
    }
    if (target.owner_only === true && role !== "owner") {
      return deny("ACTION_FORBIDDEN");
    }
    if (action === "verifier.run" && role !== "owner") {
      return deny("ACTION_FORBIDDEN");
    }
    // Local owner HTTP routes create these targets after checking deployment,
    // origin and the request's mode. The model cannot opt itself in.
    if (action === "skill.read" || action === "mcp.read" || action === "dsh.search" || action === "plugin.run" || action === "mcp.discover" || action === "extension.manage") {
      if (role !== "owner" || !target.owner_only ||
          (ctx.strict_grounding && (action === "skill.read" || action === "mcp.read" || action === "dsh.search" || action === "plugin.run"))) {
        return deny("ACTION_FORBIDDEN");
      }
    }

    const effectiveScopes = effectiveVisibleScopes(ctx);
    if (effectiveScopes.length === 0) {
      return deny("AUTH_REQUIRED");
    }

    if (!KNOWN_ACTIONS.has(action)) {
      return deny("ACTION_FORBIDDEN");
    }

    // 1. 首版绝对禁止删除文件与任意 Shell 执行，不受角色、插件或模型影响。
    if (action === "file.delete" || action === "shell.exec" || (action === "web.fetch" && target.untrusted_outbound)) {
      return deny("ACTION_FORBIDDEN");
    }

    // 2. 目标路径提前做相对路径与敏感文件检查。
    if (target.scope !== undefined && typeof target.scope !== "string") {
      return deny("POLICY_ERROR");
    }
    let normalizedRelPath: string | undefined;
    if (target.rel_path !== undefined) {
      if (typeof target.rel_path !== "string") {
        return deny("PATH_FORBIDDEN");
      }
      const pathCheck = checkRelativePathSafety(target.rel_path);
      if (!pathCheck.allowed || !pathCheck.normalized) {
        return deny("PATH_FORBIDDEN");
      }
      normalizedRelPath = pathCheck.normalized;
    }

    // 3. 限流只统计通过身份与动作底线检查的请求。
    if (options.rate_limiter) {
      const key =
        options.rate_limit_key ??
        (typeof ctx.viewer.user_id === "string" ? ctx.viewer.user_id : "anonymous");
      const status = options.rate_limiter.check(key, options.now);
      if (!status.allowed) {
        return deny("RATE_LIMITED");
      }
    }

    // 4. 公开访客严格只读，且不可访问 user_profile、写笔记或未知动作。
    if (role === "guest") {
      if (!GUEST_ALLOWED_ACTIONS.has(action)) {
        return deny("ACTION_FORBIDDEN");
      }
      if (
        target.scope !== undefined &&
        (!GUEST_ALLOWED_SCOPES.has(target.scope) || !effectiveScopes.includes(target.scope))
      ) {
        return deny("SCOPE_FORBIDDEN");
      }
      return allow();
    }

    // 5. 本地主人模式：检查作用域兼容性。
    // global 与 domain:<slug> 属于主人私有的跨目录/场景级用户画像作用域（公开访客已在第 4 步被绝对拒绝）。
    const isOwnerProfileLogicalScope =
      (action === "profile.user.read" || action === "profile.user.write") &&
      (target.scope === "global" ||
        (typeof target.scope === "string" && /^domain:[a-z0-9_-]{2,40}$/.test(target.scope)));
    if (
      target.scope !== undefined &&
      !isOwnerProfileLogicalScope &&
      !effectiveScopes.includes(target.scope)
    ) {
      return deny("SCOPE_FORBIDDEN");
    }

    // 6. 受控笔记/备注写入必须逐次人工确认（D012）。
    if (action === "note.write") {
      if (!target.scope || (target.workspace_scope !== undefined && target.scope !== target.workspace_scope)) {
        return deny("SCOPE_FORBIDDEN");
      }
      if (!normalizedRelPath) {
        return deny("POLICY_ERROR");
      }
      return deny(
        "APPROVAL_REQUIRED",
        `确认将内容写入受控笔记 ${normalizedRelPath} 吗？`,
      );
    }

    if (action === "verifier.run") {
      return deny("APPROVAL_REQUIRED", "确认执行本次受控脚本验证吗？");
    }
    // The server constructs this target only on an explicit terminal turn.
    // Neither read-only access nor auto-write can authorize the transfer.
    if (action === "agent.delegate") {
      if (role !== "owner" || ctx.location?.kind !== "local" || ctx.interaction_mode !== "work" ||
          ctx.strict_grounding || !target.owner_only || target.untrusted_outbound ||
          (target.entry_id !== "pi" && target.entry_id !== "opencode")) {
        return deny("ACTION_FORBIDDEN");
      }
      return deny("APPROVAL_REQUIRED", "请核对本次外发文本、外部 Agent 和模型。调用可能产生费用。");
    }

    return allow();
  } catch {
    return deny("POLICY_ERROR");
  }
}

// ---------- 工具结果脱敏 ----------

export interface RedactionOptions {
  max_depth?: number;
  path_label?: string;
  secret_label?: string;
  preserve_line_breaks?: boolean;
}

const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi;
const OPENAI_KEY = /\bsk-[A-Za-z0-9_-]{12,}\b/g;
const AWS_ACCESS_KEY = /\bAKIA[0-9A-Z]{16}\b/g;
const BEARER_TOKEN = /\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/\-=]{8,}/gi;
const KEY_ASSIGNMENT =
  /\b(api[_-]?key|access[_-]?key|secret|password|passwd|token)\b(\s*[:=]\s*)([^\s,;"'<>]+)/gi;
const FILE_URL_PATH = /(^|[\s"'`=(:，。（）])file:\/\/\/?[^\s"'`<>)，。；;]*/gi;
const QUOTED_ABSOLUTE_PATH =
  /(["'`])((?:[A-Za-z]:[\\/]|\/(?:home|Users|root|var|etc|tmp|opt|mnt|srv|usr|private|Volumes|System|Library)\/|~[\\/])[^"'`]*)\1/g;
const WINDOWS_ABS_PATH_WITH_EXT =
  /(^|[\s"'`=(:，。（）])[A-Za-z]:[\\/][^\r\n"'<>|]*?\.(?:md|markdown|txt|json|ya?ml|toml|env|key|pem|p12|pfx|ts|tsx|js|jsx|rs|py|go|java|c|cpp|h|hpp|log|sqlite|sqlite3|db|csv|xml|html)\b/gi;
const POSIX_ABS_PATH_WITH_EXT =
  /(^|[\s"'`=(:，。（）])\/(?:home|Users|root|var|etc|tmp|opt|mnt|srv|usr|private|Volumes|System|Library)\/[^\r\n"'<>|]*?\.(?:md|markdown|txt|json|ya?ml|toml|env|key|pem|p12|pfx|ts|tsx|js|jsx|rs|py|go|java|c|cpp|h|hpp|log|sqlite|sqlite3|db|csv|xml|html)\b/gi;
const WINDOWS_SENSITIVE_PATH =
  /(^|[\s"'`=(:，。（）])[A-Za-z]:[\\/][^\r\n"'<>|]*?(?:id_rsa|id_ed25519|\.env|credentials\.json)/gi;
const POSIX_SENSITIVE_PATH =
  /(^|[\s"'`=(:，。（）])\/(?:home|Users|root|var|etc|tmp|opt|mnt|srv|usr|private|Volumes|System|Library)\/[^\r\n"'<>|]*?(?:id_rsa|id_ed25519|\.env|credentials\.json)/gi;
const UNC_PATH = /(^|[\s"'`=(:，。（）])\\\\[^\\\s"'`<>]+\\[^\s"'`<>)，。；;]*/g;
const WINDOWS_ABS_PATH = /(^|[\s"'`=(:，。（）])[A-Za-z]:[\\/][^\s"'`<>)，。；;]*/g;
const POSIX_ABS_PATH =
  /(^|[\s"'`=(:，。（）])\/(?:home|Users|root|var|etc|tmp|opt|mnt|srv|usr|private|Volumes|System|Library)\/[^\s"'`<>)，。；;]*/g;
const HOME_TILDE_PATH = /(^|[\s"'`=(:，。（）])~[\\/][^\s"'`<>)，。；;]*/g;

const SECRET_KEY_PATTERN =
  /(api[_-]?key|apikey|authorization|auth[_-]?token|access[_-]?token|refresh[_-]?token|secret|password|passwd|private[_-]?key|client[_-]?secret|cookie|set-cookie|session[_-]?key)/i;
const EXACT_SECRET_KEYS: ReadonlySet<string> = new Set([
  "token",
  "id_token",
  "auth",
  "credentials",
]);
const PATH_META_KEYS: ReadonlySet<string> = new Set([
  "workspace_path",
  "root_path",
  "absolute_path",
  "full_path",
  "real_path",
  "resolved_path",
  "resolved_abs_path",
  "server_path",
  "fs_path",
  "file_system_path",
  "home_dir",
  "root_dir",
  "cwd",
]);

function isSecretKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SECRET_KEY_PATTERN.test(key) || EXACT_SECRET_KEYS.has(lower);
}

function replacePathPattern(
  text: string,
  pattern: RegExp,
  label: string,
): string {
  return text.replace(pattern, (_match: string, prefix: string) => `${prefix}${label}`);
}

/** 对自由文本做路径、密钥与私钥块脱敏，不改变其余正文。 */
export function redactText(text: string, options: RedactionOptions = {}): string {
  if (typeof text !== "string" || text.length === 0) return "";
  const pathLabel = options.path_label ?? "<redacted-path>";
  const secretLabel = options.secret_label ?? "<redacted-secret>";
  const lineBreaks = (match: string) => options.preserve_line_breaks ? match.replace(/[^\r\n]/g, "") : "";

  let output = text
    .replace(PRIVATE_KEY_BLOCK, (match) => secretLabel + lineBreaks(match))
    .replace(OPENAI_KEY, secretLabel)
    .replace(/SVD1\.\d{4,5}\.[\w-]{43}/g, secretLabel)
    .replace(AWS_ACCESS_KEY, secretLabel)
    .replace(BEARER_TOKEN, (_match: string, scheme: string, spacing: string) =>
      `${scheme}${options.preserve_line_breaks ? spacing : " "}${secretLabel}`,
    )
    .replace(
      KEY_ASSIGNMENT,
      (_match: string, key: string, separator: string) => `${key}${separator}${secretLabel}`,
    );

  output = replacePathPattern(output, FILE_URL_PATH, pathLabel);
  output = output.replace(
    QUOTED_ABSOLUTE_PATH,
    (match: string, quote: string) => `${quote}${pathLabel}${lineBreaks(match)}${quote}`,
  );
  output = replacePathPattern(output, WINDOWS_ABS_PATH_WITH_EXT, pathLabel);
  output = replacePathPattern(output, POSIX_ABS_PATH_WITH_EXT, pathLabel);
  output = replacePathPattern(output, WINDOWS_SENSITIVE_PATH, pathLabel);
  output = replacePathPattern(output, POSIX_SENSITIVE_PATH, pathLabel);
  output = replacePathPattern(output, UNC_PATH, pathLabel);
  output = replacePathPattern(output, WINDOWS_ABS_PATH, pathLabel);
  output = replacePathPattern(output, POSIX_ABS_PATH, pathLabel);
  output = replacePathPattern(output, HOME_TILDE_PATH, pathLabel);
  return output;
}

/** 递归脱敏任意 JSON 值；敏感键与服务器绝对路径元数据会被直接移除。 */
export function redactValue(
  value: unknown,
  options: RedactionOptions = {},
  depth = 0,
): unknown {
  const maxDepth = options.max_depth ?? 8;
  if (typeof value === "string") return redactText(value, options);
  if (value === null || typeof value !== "object") return value;
  if (depth >= maxDepth) return "<redacted-depth>";
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, options, depth + 1));
  }
  if (value instanceof Date) return value.toISOString();

  const output: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
    const lowered = key.toLowerCase();
    if (
      lowered === "__proto__" ||
      lowered === "constructor" ||
      lowered === "prototype" ||
      isSecretKey(key) ||
      PATH_META_KEYS.has(lowered)
    ) {
      continue;
    }
    output[key] = redactValue(entryValue, options, depth + 1);
  }
  return output;
}

export function redactToolContent(
  content: Record<string, unknown>,
  options: RedactionOptions = {},
): Record<string, unknown> {
  if (!content || typeof content !== "object" || Array.isArray(content)) {
    return {};
  }
  return redactValue(content, options) as Record<string, unknown>;
}

/** 工具结果交付前统一脱敏；不改变状态、证据 ID、截断标记与续读游标。 */
export function redactToolResult(
  result: ToolResult,
  options: RedactionOptions = {},
): ToolResult {
  return {
    ...result,
    content: redactToolContent(result.content, options),
    evidence_ids: Array.isArray(result.evidence_ids)
      ? result.evidence_ids.map((evidenceId) => redactText(evidenceId, options))
      : [],
    ...(typeof result.next_cursor === "string"
      ? { next_cursor: redactText(result.next_cursor, options) }
      : {}),
  };
}

// ---------- 不可变审计日志 ----------

/** 已鉴权的管理端事件可记入审计，但不能注册成工具动作或参与授权。 */
export type AuditAction = PolicyAction
  | "catalog.exclude"
  | "catalog.restore"
  | "workspace.register"
  | "workspace.unregister"
  | "workspace.quick_attach"
  | "workspace.update_write_policy"
  | "workspace.set_activity"
  | "workspace.update_default_notes"
  | "workspace.scan"
  | "document.read"
  | "atlas.refresh"
  | "atlas.patch_node";

export interface AuditTarget {
  scope?: string;
  rel_path?: string;
  workspace_id?: string;
  partition_id?: string;
  doc_id?: string;
  node_id?: string;
  entry_id?: string;
  mode?: string;
  strategy?: string;
  action?: string;
  status?: string;
  target_status?: string;
  category?: string;
  count?: number;
  workspaces?: number;
  files?: number;
  sessions?: number;
  renamed?: boolean;
  pinned?: boolean;
}

export interface AuditEntry {
  timestamp: string;
  request_id: string;
  session_id: string;
  user_id: string;
  role: ViewerRole;
  action: AuditAction;
  target: Readonly<AuditTarget>;
  allowed: boolean;
  reason_code: PolicyReasonCode;
  policy_version: string;
}

export type AuditSink = (entry: Readonly<AuditEntry>) => void;

export interface AuditTrailOptions {
  sink?: AuditSink;
  max_entries?: number;
  now?: () => Date;
}

function shortText(value: unknown, maxLength = 128): string {
  if (typeof value !== "string") return "";
  return value.slice(0, maxLength);
}

/**
 * 进程内不可变审计日志。
 *
 * 只记录请求 ID、角色、动作、目标与策略原因，不记录用户消息全文、证据正文、密钥或绝对路径。
 */
export class AuditTrail {
  private readonly entries: AuditEntry[] = [];
  private readonly sink: AuditSink | undefined;
  private readonly maxEntries: number;
  private readonly clock: () => Date;

  constructor(options: AuditTrailOptions = {}) {
    this.sink = options.sink;
    this.maxEntries =
      typeof options.max_entries === "number" && options.max_entries > 0
        ? Math.floor(options.max_entries)
        : 1000;
    this.clock = options.now ?? (() => new Date());
  }

  record(
    ctx: RequestContext,
    action: AuditAction,
    target: AuditTarget,
    decision: PolicyDecision,
  ): Readonly<AuditEntry> {
    const safeTarget: AuditTarget = {};
    if (typeof target?.scope === "string") {
      safeTarget.scope = redactText(target.scope.slice(0, 128));
    }
    // 仅接受有界标识符、计数和开关。禁止展开调用方的对象或记录用户偏好正文。
    for (const key of ["workspace_id", "partition_id", "doc_id", "node_id", "entry_id",
      "mode", "strategy", "action", "status", "target_status", "category"] as const) {
      const value = target?.[key];
      if (typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value)) safeTarget[key] = redactText(value);
    }
    for (const key of ["count", "workspaces", "files", "sessions"] as const) {
      const value = target?.[key];
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) safeTarget[key] = value;
    }
    for (const key of ["renamed", "pinned"] as const) {
      if (typeof target?.[key] === "boolean") safeTarget[key] = target[key];
    }
    if (typeof target?.rel_path === "string") {
      const pathCheck = checkRelativePathSafety(target.rel_path);
      safeTarget.rel_path = pathCheck.allowed && pathCheck.normalized
        ? pathCheck.normalized
        : "<redacted-path>";
    }

    const entry: AuditEntry = Object.freeze({
      timestamp: this.clock().toISOString(),
      request_id: shortText(ctx?.request_id),
      session_id: shortText(ctx?.session_id),
      user_id: shortText(ctx?.viewer?.user_id),
      role: ctx?.viewer?.role === "owner" ? "owner" : "guest",
      action,
      target: Object.freeze(safeTarget),
      allowed: decision.allowed === true,
      reason_code: decision.reason_code,
      policy_version: decision.policy_version,
    });

    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.shift();
    }
    if (this.sink) {
      try {
        this.sink(entry);
      } catch {
        // 审计输出失败不改变已经做出的安全决策，也不能让请求因此获得更多权限。
      }
    }
    return entry;
  }

  snapshot(): readonly Readonly<AuditEntry>[] {
    return Object.freeze([...this.entries]);
  }

  clear(): void {
    this.entries.length = 0;
  }

  get size(): number {
    return this.entries.length;
  }
}



export const { distinctEvidenceWindows, evidenceWindow, redactedParts: redactedEvidenceParts } = createEvidenceWindows(redactText);
