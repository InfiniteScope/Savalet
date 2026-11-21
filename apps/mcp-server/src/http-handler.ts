import type { IncomingMessage, ServerResponse } from "node:http";
import type { ContextBriefRequest, ViewerRole } from "@savalet/contracts";
import {
  buildContextBrief,
  ContextBriefError,
  type ContextBriefOptions,
} from "./brief.ts";
import { createMcpServer, type McpServerOptions } from "./index.ts";

/**
 * MCP Streamable HTTP 与轻量 Context API 的 `node:http` 处理器。
 *
 * 两者都由 `app-server` 在完成路由与鉴权后挂载，复用同一个常驻 `savaletd`，实现零冷启动：
 * - `createMcpHttpHandler`      -> `POST /mcp`（JSON-RPC 2.0，单条或批量）
 * - `createContextBriefHttpHandler` -> `POST /api/context/brief`（ContextBriefRequest/Response）
 *
 * 默认按公开访客（只读 `blog-public`）处理；宿主必须传入 `authenticate` 才能授予主人能力。
 */

export const MCP_HTTP_DEFAULT_PATH = "/mcp";
export const CONTEXT_BRIEF_HTTP_DEFAULT_PATH = "/api/context/brief";
export const MCP_HTTP_DEFAULT_MAX_BODY_BYTES = 256 * 1024;
export const CONTEXT_BRIEF_HTTP_MAX_BODY_BYTES = 64 * 1024;

/** 鉴权钩子的返回值；返回 null 表示拒绝。 */
export interface McpHttpAuthContext {
  role: ViewerRole;
  user_id?: string;
  /** 本次请求可用的作用域；缺省表示沿用宿主配置的 `allowed_scopes`。 */
  allowed_scopes?: readonly string[];
}

export type McpHttpAuthenticator = (
  req: IncomingMessage,
) => Promise<McpHttpAuthContext | null> | McpHttpAuthContext | null;

export interface McpHttpHandlerOptions extends McpServerOptions {
  /** 可选鉴权钩子；缺省时按公开访客处理。 */
  authenticate?: McpHttpAuthenticator;
  /** 只处理该 URL 路径；缺省为 `/mcp`。 */
  path?: string;
  /** 请求体上限，默认 256 KiB。 */
  max_body_bytes?: number;
}

export interface ContextBriefHttpHandlerOptions extends ContextBriefOptions {
  authenticate?: McpHttpAuthenticator;
  /** 只处理该 URL 路径；缺省为 `/api/context/brief`。 */
  path?: string;
  /** 请求体上限，默认 64 KiB。 */
  max_body_bytes?: number;
}

/** 返回 `true` 表示本处理器已写回响应；`false` 表示路径不匹配，交还宿主路由。 */
export type McpHttpHandler = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;

type HttpBodyErrorCode = "PAYLOAD_TOO_LARGE" | "INVALID_JSON";

class HttpBodyError extends Error {
  readonly code: HttpBodyErrorCode;

  constructor(code: HttpBodyErrorCode) {
    super(code);
    this.name = "HttpBodyError";
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requestPathname(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? "/", "http://localhost").pathname;
  } catch {
    return "";
  }
}

function matchesPath(req: IncomingMessage, expected: string): boolean {
  const pathname = requestPathname(req);
  if (pathname === expected) return true;
  // 兼容挂载在带尾斜杠前缀下的宿主。
  return pathname === `${expected}/`;
}

function setCommonHeaders(res: ServerResponse): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const body = JSON.stringify(payload);
  setCommonHeaders(res);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(body, "utf8"));
  for (const [name, value] of Object.entries(extraHeaders)) res.setHeader(name, value);
  res.end(body);
}

function sendEmpty(res: ServerResponse, status: number): void {
  setCommonHeaders(res);
  res.statusCode = status;
  res.end();
}

/** 读取并解析 JSON 请求体；超限与非法 JSON 都转成可映射为 4xx 的错误。 */
function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = (): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      // 继续排空剩余数据，避免客户端在收到 4xx 前被重置连接。
      req.resume();
      reject(error);
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > maxBytes) {
        fail(new HttpBodyError("PAYLOAD_TOO_LARGE"));
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (raw.length === 0) {
        reject(new HttpBodyError("INVALID_JSON"));
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpBodyError("INVALID_JSON"));
      }
    };
    const onError = (): void => fail(new HttpBodyError("INVALID_JSON"));
    const onAborted = (): void => fail(new HttpBodyError("INVALID_JSON"));

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

function resolveAuthScopes(
  baseScopes: readonly string[],
  auth: McpHttpAuthContext,
): string[] {
  const permitted =
    Array.isArray(auth.allowed_scopes) && auth.allowed_scopes.length > 0
      ? new Set(auth.allowed_scopes)
      : null;
  const scopes = baseScopes.filter(
    (scope) => typeof scope === "string" && (!permitted || permitted.has(scope)),
  );
  if (auth.role === "guest") {
    return scopes.filter((scope) => scope === "blog-public");
  }
  return [...new Set(scopes)];
}

async function resolveAuth(
  authenticate: McpHttpAuthenticator | undefined,
  req: IncomingMessage,
): Promise<McpHttpAuthContext | null> {
  if (!authenticate) return { role: "guest" };
  try {
    const result = await authenticate(req);
    if (!result || typeof result !== "object") return null;
    if (result.role !== "guest" && result.role !== "owner") return null;
    if (result.user_id !== undefined && typeof result.user_id !== "string") return null;
    if (
      result.allowed_scopes !== undefined &&
      (!Array.isArray(result.allowed_scopes) ||
        result.allowed_scopes.some((scope) => typeof scope !== "string"))
    ) {
      return null;
    }
    return result;
  } catch {
    return null;
  }
}

function bodyLimit(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function handleBodyError(res: ServerResponse, error: unknown): void {
  if (error instanceof HttpBodyError) {
    if (error.code === "PAYLOAD_TOO_LARGE") {
      sendJson(res, 413, { error: "PAYLOAD_TOO_LARGE" });
      return;
    }
    sendJson(res, 400, { error: "INVALID_JSON" });
    return;
  }
  sendJson(res, 400, { error: "INVALID_JSON" });
}

/**
 * 创建 `POST /mcp` 的 Streamable HTTP 处理器。
 *
 * 支持单条与批量 JSON-RPC 2.0 消息、`initialize` / `tools/list` / `tools/call` / `ping`，
 * 并按鉴权结果收窄作用域；错误响应只包含稳定错误码，不泄露内部堆栈或密钥。
 */
export function createMcpHttpHandler(options: McpHttpHandlerOptions): McpHttpHandler {
  if (!options || !options.ipc) {
    throw new Error("MCP HTTP 处理器需要 ipc 客户端");
  }
  const path = typeof options.path === "string" && options.path.length > 0
    ? options.path
    : MCP_HTTP_DEFAULT_PATH;
  const maxBody = bodyLimit(options.max_body_bytes, MCP_HTTP_DEFAULT_MAX_BODY_BYTES);
  const baseScopes = Array.isArray(options.allowed_scopes) ? options.allowed_scopes : [];

  return async function handleMcpHttp(req, res): Promise<boolean> {
    if (!matchesPath(req, path)) return false;
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "METHOD_NOT_ALLOWED" }, { Allow: "POST" });
      return true;
    }

    const auth = await resolveAuth(options.authenticate, req);
    if (!auth) {
      sendJson(res, 401, { error: "AUTH_REQUIRED" }, { "WWW-Authenticate": "Bearer" });
      return true;
    }
    const scopes = resolveAuthScopes(baseScopes, auth);
    if (scopes.length === 0) {
      sendJson(res, 403, { error: "SCOPE_FORBIDDEN" });
      return true;
    }

    let payload: unknown;
    try {
      payload = await readJsonBody(req, maxBody);
    } catch (error) {
      handleBodyError(res, error);
      return true;
    }

    const server = createMcpServer({
      ipc: options.ipc,
      allowed_scopes: scopes,
      role: auth.role,
      ...(auth.user_id ? { user_id: auth.user_id } : {}),
      ...(options.profile_user ? { profile_user: options.profile_user } : {}),
      ...(options.audit ? { audit: options.audit } : {}),
      ...(options.now ? { now: options.now } : {}),
    });

    try {
      if (Array.isArray(payload)) {
        if (payload.length === 0) {
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Invalid Request" },
          });
          return true;
        }
        const responses: unknown[] = [];
        for (const message of payload) {
          const response = await server.handleMessage(message);
          if (response) responses.push(response);
        }
        if (responses.length === 0) {
          sendEmpty(res, 202);
          return true;
        }
        sendJson(res, 200, responses);
        return true;
      }

      const response = await server.handleMessage(payload);
      if (!response) {
        sendEmpty(res, 202);
        return true;
      }
      sendJson(res, 200, response);
      return true;
    } catch {
      sendJson(res, 500, { error: "INTERNAL_ERROR" });
      return true;
    }
  };
}

/**
 * 创建 `POST /api/context/brief` 的轻量处理器。
 *
 * 鉴权结果决定角色与作用域：公开访客仅能读取 `blog-public`，且永远不会返回用户画像。
 */
export function createContextBriefHttpHandler(
  options: ContextBriefHttpHandlerOptions,
): McpHttpHandler {
  if (!options || !options.ipc) {
    throw new Error("Context Brief HTTP 处理器需要 ipc 客户端");
  }
  const path =
    typeof options.path === "string" && options.path.length > 0
      ? options.path
      : CONTEXT_BRIEF_HTTP_DEFAULT_PATH;
  const maxBody = bodyLimit(options.max_body_bytes, CONTEXT_BRIEF_HTTP_MAX_BODY_BYTES);
  const baseScopes = Array.isArray(options.allowed_scopes) ? options.allowed_scopes : [];

  return async function handleContextBriefHttp(req, res): Promise<boolean> {
    if (!matchesPath(req, path)) return false;
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "METHOD_NOT_ALLOWED" }, { Allow: "POST" });
      return true;
    }

    const auth = await resolveAuth(options.authenticate, req);
    if (!auth) {
      sendJson(res, 401, { error: "AUTH_REQUIRED" }, { "WWW-Authenticate": "Bearer" });
      return true;
    }
    const scopes = resolveAuthScopes(baseScopes, auth);
    if (scopes.length === 0) {
      sendJson(res, 403, { error: "SCOPE_FORBIDDEN" });
      return true;
    }

    let payload: unknown;
    try {
      payload = await readJsonBody(req, maxBody);
    } catch (error) {
      handleBodyError(res, error);
      return true;
    }
    if (!isRecord(payload)) {
      sendJson(res, 400, { error: "INVALID_ARGUMENTS" });
      return true;
    }

    try {
      const brief = await buildContextBrief(
        {
          ipc: options.ipc,
          allowed_scopes: scopes,
          role: auth.role,
          ...(auth.user_id ? { user_id: auth.user_id } : {}),
          ...(options.profile_user ? { profile_user: options.profile_user } : {}),
          ...(options.audit ? { audit: options.audit } : {}),
          ...(options.now ? { now: options.now } : {}),
        },
        payload as unknown as ContextBriefRequest,
      );
      sendJson(res, 200, brief);
      return true;
    } catch (error) {
      if (error instanceof ContextBriefError) {
        if (error.code === "INVALID_ARGUMENTS") {
          sendJson(res, 400, { error: "INVALID_ARGUMENTS" });
          return true;
        }
        if (error.code === "POLICY_DENIED") {
          sendJson(res, 403, { error: "SCOPE_FORBIDDEN" });
          return true;
        }
        sendJson(res, 502, { error: "TOOL_EXECUTION_FAILED" });
        return true;
      }
      sendJson(res, 500, { error: "INTERNAL_ERROR" });
      return true;
    }
  };
}
