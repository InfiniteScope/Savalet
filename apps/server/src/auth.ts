import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { DeploymentMode } from "@savalet/contracts";

/**
 * 主人会话 Cookie 的签发与校验。
 *
 * 设计约束：
 * - 只使用 Node 原生 `node:crypto`，不引入第三方依赖；
 * - Cookie 使用 HMAC-SHA256 签名，浏览器 JS 无法读取（HttpOnly）；
 * - 服务端绝不把 Token、密钥或 Cookie 原文写进日志与响应。
 */

export const OWNER_SESSION_COOKIE = "savalet_owner_session";

export interface OwnerSessionPayload {
  sid: string;
  role: "owner";
  mode: DeploymentMode;
  /** 过期时间（Unix 秒）。 */
  exp: number;
}

export interface IssueSessionOptions {
  secret: string | Buffer;
  mode: DeploymentMode;
  ttl_hours?: number;
  now_ms?: number;
  /** 仅用于测试注入确定 sid。 */
  session_id?: string;
}

export interface IssuedSession {
  sid: string;
  payload: OwnerSessionPayload;
  token: string;
  expires_at: number;
  max_age_seconds: number;
}

function secretBuffer(secret: string | Buffer): Buffer {
  return Buffer.isBuffer(secret) ? secret : Buffer.from(secret, "utf8");
}

/**
 * 派生会话签名密钥：
 * 1. 显式 `SAVALET_SESSION_SECRET` 优先；
 * 2. 否则由主人 Token 做一次 SHA-256 派生（Token 本身不直接当作密钥）；
 * 3. 未配置 Token 时使用进程级随机密钥，重启即失效。
 */
export function sessionSigningKey(
  ownerToken: string | null,
  explicitSecret?: string | null,
): { key: Buffer; persistent: boolean } {
  if (typeof explicitSecret === "string" && explicitSecret.trim().length >= 16) {
    return { key: Buffer.from(explicitSecret.trim(), "utf8"), persistent: true };
  }
  if (typeof ownerToken === "string" && ownerToken.length > 0) {
    return { key: createHash("sha256").update(`savalet-session:${ownerToken}`).digest(), persistent: true };
  }
  return { key: randomBytes(32), persistent: false };
}

export function deriveSessionSecret(ownerToken: string | null, explicitSecret?: string | null): Buffer {
  return sessionSigningKey(ownerToken, explicitSecret).key;
}

function base64url(buffer: Buffer): string {
  return buffer.toString("base64url");
}

function sign(payloadSegment: string, secret: string | Buffer): string {
  return base64url(createHmac("sha256", secretBuffer(secret)).update(payloadSegment).digest());
}

function safeEqual(a: string, b: string): boolean {
  const bufferA = Buffer.from(a, "utf8");
  const bufferB = Buffer.from(b, "utf8");
  if (bufferA.length !== bufferB.length) {
    // 长度不同也执行一次比较，避免额外放大时序差异。
    timingSafeEqual(bufferA, bufferA);
    return false;
  }
  return timingSafeEqual(bufferA, bufferB);
}

/** 生成新的主人会话；`sid` 使用 192 位随机数，避免可预测。 */
export function issueSessionCookie(options: IssueSessionOptions): IssuedSession {
  const nowMs = typeof options.now_ms === "number" ? options.now_ms : Date.now();
  const ttlHours =
    typeof options.ttl_hours === "number" && Number.isFinite(options.ttl_hours)
      ? Math.max(1, Math.floor(options.ttl_hours))
      : 168;
  const maxAgeSeconds = ttlHours * 3600;
  const expiresAt = Math.floor(nowMs / 1000) + maxAgeSeconds;
  const sid = options.session_id ?? randomBytes(24).toString("base64url");
  const payload: OwnerSessionPayload = {
    sid,
    role: "owner",
    mode: options.mode,
    exp: expiresAt,
  };
  const payloadSegment = base64url(Buffer.from(JSON.stringify(payload), "utf8"));
  const token = `${payloadSegment}.${sign(payloadSegment, options.secret)}`;
  return { sid, payload, token, expires_at: expiresAt, max_age_seconds: maxAgeSeconds };
}

function parsePayload(value: string): OwnerSessionPayload | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.sid !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(record.sid)) {
      return null;
    }
    if (record.role !== "owner" || (record.mode !== "local" && record.mode !== "server")) {
      return null;
    }
    if (typeof record.exp !== "number" || !Number.isInteger(record.exp) || record.exp <= 0) {
      return null;
    }
    return { sid: record.sid, role: "owner", mode: record.mode, exp: record.exp };
  } catch {
    return null;
  }
}

/**
 * 校验会话 Token：签名、结构、过期时间与部署模式全部匹配才返回 payload。
 * 失效原因不区分返回，避免给攻击者额外信息。
 */
export function verifySessionCookie(
  token: string | null | undefined,
  secret: string | Buffer,
  expectedMode: DeploymentMode,
  nowMs: number = Date.now(),
): OwnerSessionPayload | null {
  if (typeof token !== "string" || token.length === 0 || token.length > 4096) return null;
  const separator = token.lastIndexOf(".");
  if (separator <= 0 || separator === token.length - 1) return null;
  const payloadSegment = token.slice(0, separator);
  const signatureSegment = token.slice(separator + 1);
  const expectedSignature = sign(payloadSegment, secret);
  if (!safeEqual(signatureSegment, expectedSignature)) return null;
  const payload = parsePayload(payloadSegment);
  if (!payload) return null;
  if (payload.mode !== expectedMode) return null;
  if (payload.exp <= Math.floor(nowMs / 1000)) return null;
  return payload;
}

/** 解析 `Cookie` 请求头；重复键取第一个，非法片段忽略。 */
export function parseCookieHeader(header: string | string[] | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  const raw = Array.isArray(header) ? header.join("; ") : header;
  if (typeof raw !== "string" || raw.length === 0) return result;
  for (const part of raw.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name.length === 0 || value.length === 0) continue;
    if (!(name in result)) result[name] = value;
  }
  return result;
}

export function readSessionToken(req: IncomingMessage): string | null {
  const cookies = parseCookieHeader(req.headers.cookie);
  return cookies[OWNER_SESSION_COOKIE] ?? null;
}

/** 服务端吊销表；登出后即使 Cookie 仍在有效期内也无法再次使用。 */
export function revokeSession(revoked: Set<string>, sid: string): void {
  if (typeof sid === "string" && sid.length > 0) revoked.add(sid);
}

export function isSessionRevoked(revoked: ReadonlySet<string>, sid: string): boolean {
  return revoked.has(sid);
}

export interface SessionCookieAttributes {
  secure: boolean;
  max_age_seconds: number;
}

export function buildSessionCookie(
  token: string,
  attributes: SessionCookieAttributes,
): string {
  const parts = [
    `${OWNER_SESSION_COOKIE}=${token}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${Math.max(0, Math.floor(attributes.max_age_seconds))}`,
  ];
  if (attributes.secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookie(secure: boolean): string {
  const parts = [
    `${OWNER_SESSION_COOKIE}=`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/** 是否处于 HTTPS（含反代 `X-Forwarded-Proto: https`），用于决定 Cookie 的 Secure 属性。 */
export function isHttpsRequest(req: IncomingMessage): boolean {
  if ((req.socket as { encrypted?: boolean } | undefined)?.encrypted === true) return true;
  const header = req.headers["x-forwarded-proto"];
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") return false;
  return raw.split(",")[0]?.trim().toLowerCase() === "https";
}

function sameOrigin(
  value: string,
  host: string | undefined,
  expectedProtocol: "http:" | "https:",
): boolean {
  if (typeof host !== "string" || host.length === 0) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== expectedProtocol) return false;
    return parsed.host.toLowerCase() === host.trim().toLowerCase();
  } catch {
    return false;
  }
}

const MUTATING_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * 防 CSRF：Cookie 鉴权下的所有状态变更请求（POST/PUT/PATCH/DELETE）必须同源（含协议与主机端口一致）。
 *
 * 优先校验 `Origin`，其次 `Referer`；两者均缺失时：
 * - `POST` 要求 `Content-Type: application/json`（跨站 HTML 表单无法直接携带该类型）；
 * - `PUT` / `PATCH` / `DELETE` 若携带 `Sec-Fetch-Site` 则必须为 `same-origin` 或 `none`。
 */
export function isSameOriginStateChange(req: IncomingMessage): boolean {
  const method = String(req.method ?? "GET").toUpperCase();
  if (!MUTATING_METHODS.has(method)) return true;
  return isSameOriginRequest(req);
}

/** Local-only reads must reject an explicit foreign browser origin too. */
export function isSameOriginRequest(req: IncomingMessage): boolean {
  const host = req.headers.host;
  const expectedProtocol: "http:" | "https:" = isHttpsRequest(req) ? "https:" : "http:";
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin.length > 0) {
    return sameOrigin(origin, host, expectedProtocol);
  }
  const referer = req.headers.referer;
  if (typeof referer === "string" && referer.length > 0) {
    return sameOrigin(referer, host, expectedProtocol);
  }
  const fetchSite = String(req.headers["sec-fetch-site"] ?? "").trim().toLowerCase();
  if (fetchSite.length > 0 && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }
  if (String(req.method).toUpperCase() === "POST") {
    const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
    return contentType.includes("application/json");
  }
  return true;
}
