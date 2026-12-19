import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { RequestContext, ViewerIdentity } from "@savalet/contracts";
import type { SavaletAppConfig } from "./config.ts";
import { ownerVisibleScopes } from "./config.ts";

/**
 * 入口身份构造。
 *
 * 最重要的约束：`viewer.role` 与 `visible_scopes` 只能由服务端生成。
 * 客户端请求体中的 `viewer` / `role` / `visible_scopes` / `workspace_id`
 * 对公开访客全部忽略；只有通过主人 Token 校验后才会生成 owner 身份。
 */

export const PUBLIC_GUEST_SCOPE = "blog-public";
export const PUBLIC_GUEST_SCOPES: readonly string[] = Object.freeze([PUBLIC_GUEST_SCOPE]);
export const OWNER_USER_ID = "owner";

const SESSION_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

export interface ChatInputLike {
  message?: unknown;
  session_id?: unknown;
  page_url?: unknown;
  workspace_id?: unknown;
  partition_id?: unknown;
  location?: unknown;
  viewer?: unknown;
  role?: unknown;
  visible_scopes?: unknown;
}

export function hashClientKey(value: string): string {
  return createHash("sha256").update(value || "unknown").digest("hex").slice(0, 16);
}

export function clientIp(req: IncomingMessage): string {
  const socketAddress =
    typeof req.socket?.remoteAddress === "string" ? req.socket.remoteAddress : "";
  return socketAddress
    .replace(/^::ffff:/, "")
    .replace(/^\[|\]$/g, "")
    .trim();
}

export function guestViewer(ip: string): ViewerIdentity {
  return {
    role: "guest",
    user_id: `guest_${hashClientKey(ip)}`,
    visible_scopes: [...PUBLIC_GUEST_SCOPES],
  };
}

export function ownerViewer(config: SavaletAppConfig): ViewerIdentity {
  return {
    role: "owner",
    user_id: OWNER_USER_ID,
    visible_scopes: ownerVisibleScopes(config),
  };
}

/** 只接受 http/https，去掉用户名密码、查询参数与 fragment；仅作上下文，不是权限凭证。 */
export function sanitizePageUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

export function normalizeSessionId(value: unknown, prefix: "guest" | "owner"): string {
  // API responses carry a role prefix. Accept the response verbatim on the
  // next request, but only for the role already established by the server.
  const raw = typeof value === "string" ? value.trim() : "";
  const id = raw.startsWith(prefix + ":") ? raw.slice(prefix.length + 1) : raw;
  if (SESSION_PATTERN.test(id)) return `${prefix}:${id}`;
  return `${prefix}:${randomUUID()}`;
}

export function readMessage(value: unknown, maxChars = 4000): string | null {
  if (typeof value !== "string") return null;
  const message = value.trim();
  if (message.length === 0 || message.length > maxChars) return null;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(message)) return null;
  return message;
}

function workspaceForRequest(
  config: SavaletAppConfig,
  requested: unknown,
): string | undefined {
  if (typeof requested !== "string") return undefined;
  return config.workspaces.some((workspace) => workspace.id === requested)
    ? requested
    : undefined;
}

/**
 * 公开访客上下文：严格锁定 `guest` + `["blog-public"]`，并丢弃任何工作区定位参数。
 * 即使请求体伪造 `viewer: { role: "owner", visible_scopes: ["ws:notes"] }` 也不生效。
 */
export function buildGuestContext(
  input: ChatInputLike,
  message: string,
  ip: string,
  now: Date = new Date(),
): RequestContext {
  const pageUrl = sanitizePageUrl(input?.page_url);
  return {
    request_id: `req_${randomUUID()}`,
    session_id: normalizeSessionId(input?.session_id, "guest"),
    message,
    received_at: now.toISOString(),
    viewer: guestViewer(ip),
    location: {
      kind: "web",
      ...(pageUrl ? { page_url: pageUrl } : {}),
    },
  };
}

/**
 * 本地主人上下文：只有服务端 Token 校验通过后才会调用。
 * 可见范围来自配置，客户端传入的 `visible_scopes` 被忽略。
 */
export function buildOwnerContext(
  input: ChatInputLike,
  message: string,
  config: SavaletAppConfig,
  now: Date = new Date(),
): RequestContext {
  const workspaceId = workspaceForRequest(config, input?.workspace_id);
  return {
    request_id: `req_${randomUUID()}`,
    session_id: normalizeSessionId(input?.session_id, "owner"),
    message,
    received_at: now.toISOString(),
    viewer: ownerViewer(config),
    location: {
      kind: "local",
      ...(workspaceId ? { workspace_id: workspaceId } : {}),
    },
  };
}

export function isLoopbackAddress(address: string): boolean {
  const value = address.replace(/^::ffff:/, "").trim();
  if (value === "::1" || value === "127.0.0.1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value);
}

export function socketIsLoopback(req: IncomingMessage): boolean {
  return isLoopbackAddress(clientIp(req));
}

function headerHasNonLoopbackProxyIp(value: string | string[] | undefined): boolean {
  if (!value) return false;
  const text = Array.isArray(value) ? value.join(",") : value;
  const tokens = text
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (tokens.length === 0) return false;
  return tokens.some((token) => !isLoopbackAddress(token));
}

/**
 * 判断请求是否直接来自本机回环连接，而不是经过反向代理转发的公网流量。
 * 若 Socket 为回环但携带了非回环的 `X-Forwarded-For` / `X-Real-IP` / `Forwarded`，
 * 说明经过了 Nginx/Caddy 等反代，一律拒绝作为本地主人接口放行。
 */
export function isDirectLoopback(req: IncomingMessage): boolean {
  if (!socketIsLoopback(req)) return false;
  if (headerHasNonLoopbackProxyIp(req.headers["x-forwarded-for"])) return false;
  if (headerHasNonLoopbackProxyIp(req.headers["x-real-ip"])) return false;
  if (typeof req.headers.forwarded === "string" && req.headers.forwarded.trim().length > 0) {
    return false;
  }
  return true;
}

/**
 * 计算本次请求的“主动作用域”，供插件 Hook matcher 使用。
 * 公开访客固定 `blog-public`；主人按当前工作区 visibility 判定；未知位置返回空串。
 */
export function activeScopeFor(
  config: SavaletAppConfig,
  role: "guest" | "owner",
  workspaceId: string | undefined,
): string {
  if (role === "guest") return PUBLIC_GUEST_SCOPE;
  if (typeof workspaceId !== "string" || workspaceId.length === 0) return "";
  return config.workspaces.find((workspace) => workspace.id === workspaceId)?.visibility ?? "";
}
