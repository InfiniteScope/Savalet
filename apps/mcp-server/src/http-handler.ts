import type { IncomingMessage, ServerResponse } from "node:http";
import type { ContextBriefRequest, ViewerRole } from "@savalet/contracts";
import {
  buildContextBrief,
  ContextBriefError,
  type ContextBriefOptions,
} from "./brief.ts";
import { createMcpServer } from "./tools.ts";
import { acceptsMcpOrigin, checkMcpBinding, mcpHttpStatus } from "./http-binding.ts";
import type { McpServerOptions } from "./tool-catalog.ts";
import { protocolJson } from "./text.ts";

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

export interface McpHttpTelemetryRecord {
  transport: "mcp_http" | "context_brief";
  client_name: string;
  tool_name: string;
  scope: string;
  role: ViewerRole;
  status: "allowed" | "draft" | "denied" | "error";
  duration_ms: number;
  estimated_tokens_saved: number;
  query?: string;
}

export interface McpHttpHandlerOptions extends Omit<McpServerOptions, "allowed_scopes"> {
  /** 允许的静态作用域列表，或按请求动态读取的回调（支持 WebUI 热挂载目录后立即生效）。 */
  allowed_scopes: readonly string[] | (() => readonly string[]);
  /** 可选鉴权钩子；缺省时按公开访客处理。 */
  authenticate?: McpHttpAuthenticator;
  /** 只处理该 URL 路径；缺省为 `/mcp`。 */
  path?: string;
  /** 请求体上限，默认 256 KiB。 */
  max_body_bytes?: number;
  /** 可选外部 Agent 调用监测钩子（不阻塞主调用）。 */
  on_telemetry?: (record: McpHttpTelemetryRecord) => void;
}

export interface ContextBriefHttpHandlerOptions extends Omit<ContextBriefOptions, "allowed_scopes"> {
  /** 允许的静态作用域列表，或按请求动态读取的回调。 */
  allowed_scopes: readonly string[] | (() => readonly string[]);
  authenticate?: McpHttpAuthenticator;
  /** 只处理该 URL 路径；缺省为 `/api/context/brief`。 */
  path?: string;
  /** 请求体上限，默认 64 KiB。 */
  max_body_bytes?: number;
  /** 可选外部 Agent 调用监测钩子（不阻塞主调用）。 */
  on_telemetry?: (record: McpHttpTelemetryRecord) => void;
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
  const body = protocolJson(payload);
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

function resolveBaseScopes(
  source: readonly string[] | (() => readonly string[]),
): readonly string[] {
  const raw = typeof source === "function" ? source() : source;
  return Array.isArray(raw) ? raw : [];
}

function resolveAuthScopes(
  baseScopes: readonly string[],
  auth: McpHttpAuthContext,
): string[] {
  const permitted =
    auth.allowed_scopes !== undefined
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

function resolveNowMs(nowFn: (() => Date | number) | undefined): number {
  if (typeof nowFn !== "function") return Date.now();
  const value = nowFn();
  if (value instanceof Date) return value.getTime();
  return typeof value === "number" && Number.isFinite(value) ? value : Date.now();
}

function extractClientName(req: IncomingMessage, fallback = "MCP Client"): string {
  const custom = req.headers["x-savalet-client"] ?? req.headers["x-client-name"];
  if (typeof custom === "string" && custom.trim().length > 0) return custom.trim().slice(0, 80);
  const ua = req.headers["user-agent"];
  if (typeof ua === "string" && ua.trim().length > 0) return ua.trim().slice(0, 80);
  return fallback;
}

function safeEmitTelemetry(
  cb: ((record: McpHttpTelemetryRecord) => void) | undefined,
  record: McpHttpTelemetryRecord,
): void {
  if (typeof cb !== "function") return;
  try {
    cb(record);
  } catch {
    // 监测回调异常不得影响 MCP / Context Brief 主调用。
  }
}

function estimateSavedTokensFromPayload(response: unknown): number {
  try {
    const serialized = JSON.stringify(response);
    // 估算通过 Savalet 打包证据相比外部 Agent 盲扫多份原文件所节省的保守 Token 数。
    const compactTokens = Math.ceil(serialized.length / 3);
    return Math.min(24000, Math.max(400, compactTokens * 3));
  } catch {
    return 600;
  }
}

function recordMcpMessageTelemetry(
  cb: ((record: McpHttpTelemetryRecord) => void) | undefined,
  message: unknown,
  response: unknown,
  clientName: string,
  scopes: readonly string[],
  role: ViewerRole,
  durationMs: number,
): void {
  if (!cb || !isRecord(message) || message.method !== "tools/call") return;
  const params = isRecord(message.params) ? message.params : {};
  const toolName =
    typeof params.name === "string" && params.name.trim().length > 0
      ? params.name.trim()
      : "unknown";
  const args = isRecord(params.arguments) ? params.arguments : {};
  const scope =
    typeof args.scope === "string" && args.scope.trim().length > 0
      ? args.scope.trim()
      : typeof args.workspace_id === "string" && args.workspace_id.trim().length > 0
        ? args.workspace_id.trim()
        : (scopes[0] ?? "blog-public");

  const resp = isRecord(response) ? response : {};
  const result = isRecord(resp.result) ? resp.result : {};
  const hasRpcError = isRecord(resp.error);
  const isToolError = result.isError === true;
  let status: McpHttpTelemetryRecord["status"] = "allowed";
  if (hasRpcError || isToolError) {
    const text = JSON.stringify(response ?? "");
    status = /FORBIDDEN|DENIED|AUTH_REQUIRED|SCOPE/i.test(text) ? "denied" : "error";
  } else if (
    toolName === "savalet_propose_profile_draft" ||
    ((toolName === "savalet_propose_annotation" || toolName === "savalet_propose_handoff") &&
      Array.isArray(result.content) && result.content.some(part => isRecord(part) &&
        typeof part.text === "string" && /"pending_review"\s*:\s*true/.test(part.text)))
  ) {
    status = "draft";
  }

  safeEmitTelemetry(cb, {
    transport: "mcp_http",
    client_name: clientName,
    tool_name: toolName,
    scope,
    role,
    status,
    duration_ms: durationMs,
    estimated_tokens_saved:
      status === "allowed" ? estimateSavedTokensFromPayload(result) : 0,
    ...(role === "owner" && status === "allowed" && typeof args.query === "string" &&
        (toolName === "savalet_brief" || toolName === "savalet_search_evidence") ? { query: args.query } : {}),
  });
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

  return async function handleMcpHttp(req, res): Promise<boolean> {
    if (!matchesPath(req, path)) return false;
    if (!acceptsMcpOrigin(req)) {
      sendJson(res, 403, { error: "ACTION_FORBIDDEN" });
      return true;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "METHOD_NOT_ALLOWED" }, { Allow: "POST" });
      return true;
    }

    const startedAt = resolveNowMs(options.now as (() => Date | number) | undefined);
    const clientName = extractClientName(req);

    const auth = await resolveAuth(options.authenticate, req);
    if (!auth) {
      safeEmitTelemetry(options.on_telemetry, {
        transport: "mcp_http",
        client_name: clientName,
        tool_name: "auth",
        scope: "denied",
        role: "guest",
        status: "denied",
        duration_ms: Math.max(0, resolveNowMs(options.now as (() => Date | number) | undefined) - startedAt),
        estimated_tokens_saved: 0,
      });
      sendJson(res, 401, { error: "AUTH_REQUIRED" }, { "WWW-Authenticate": "Bearer" });
      return true;
    }
    const scopes = resolveAuthScopes(resolveBaseScopes(options.allowed_scopes), auth);
    if (scopes.length === 0) {
      safeEmitTelemetry(options.on_telemetry, {
        transport: "mcp_http",
        client_name: clientName,
        tool_name: "scope_check",
        scope: "forbidden",
        role: auth.role,
        status: "denied",
        duration_ms: Math.max(0, resolveNowMs(options.now as (() => Date | number) | undefined) - startedAt),
        estimated_tokens_saved: 0,
      });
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

    const binding = checkMcpBinding(req, payload);
    if (binding.error) {
      sendJson(res, mcpHttpStatus(binding.error, binding), binding.error);
      return true;
    }
    const server = createMcpServer({
      retrieval: options.retrieval,
      get profile_embedding() { return options.profile_embedding; },
      preferenceReview: options.preferenceReview,
      ipc: options.ipc,
      preferences_only: options.preferences_only === true,
      allowed_scopes: scopes,
      role: auth.role,
      ...(auth.user_id ? { user_id: auth.user_id } : {}),
      ...(options.profile_user ? { profile_user: options.profile_user } : {}),
      ...(options.annotations ? { annotations: options.annotations } : {}),
      ...(options.sqlite_path ? { sqlite_path: options.sqlite_path } : {}),
      ...(options.outline_resolver ? { outline_resolver: options.outline_resolver } : {}),
      ...(options.auto_approve_annotations !== undefined
        ? { auto_approve_annotations: options.auto_approve_annotations }
        : {}),
      ...(options.audit ? { audit: options.audit } : {}),
      ...(options.now ? { now: options.now } : {}),
    }, "http");

    const controller = new AbortController();
    const disconnect = () => { if (!res.writableEnded) controller.abort(); };
    res.once("close", disconnect);
    try {
      if (res.destroyed) return true;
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
          const msgStart = resolveNowMs(options.now as (() => Date | number) | undefined);
          const response = await server.handleMessage(message, controller.signal);
          if (controller.signal.aborted) return true;
          const msgDur = Math.max(0, resolveNowMs(options.now as (() => Date | number) | undefined) - msgStart);
          recordMcpMessageTelemetry(
            options.on_telemetry,
            message,
            response,
            clientName,
            scopes,
            auth.role,
            msgDur,
          );
          if (response) responses.push(response);
        }
        if (responses.length === 0) {
          sendEmpty(res, 202);
          return true;
        }
        sendJson(res, 200, responses);
        return true;
      }

      const response = await server.handleMessage(payload, controller.signal);
      if (controller.signal.aborted) return true;
      const dur = Math.max(0, resolveNowMs(options.now as (() => Date | number) | undefined) - startedAt);
      recordMcpMessageTelemetry(
        options.on_telemetry,
        payload,
        response,
        clientName,
        scopes,
        auth.role,
        dur,
      );
      if (!response) {
        sendEmpty(res, 202);
        return true;
      }
      sendJson(res, mcpHttpStatus(response, binding), response);
      return true;
    } catch {
      sendJson(res, 500, { error: "INTERNAL_ERROR" });
      return true;
    } finally {
      res.off("close", disconnect);
    }
  };
}

// This is an upstream knowledge-service failure. Even an IPC 401 must not
// challenge the caller for a new owner token or trigger a change of identity.
function ownerBriefFailure(role: ViewerRole, cause: string | undefined) {
  if (role !== "owner") return undefined;
  switch (cause) {
    case "IPC_TIMEOUT":
    case "IPC_NETWORK_ERROR":
    case "SQLITE_BUSY":
    case "RATE_LIMITED":
      return { cause_code: cause, retryable: true };
    case "AUTH_REQUIRED":
    case "ACTION_FORBIDDEN":
    case "SCOPE_FORBIDDEN":
    case "PATH_FORBIDDEN":
    case "INVALID_BASE_URL":
    case "SQLITE_UNAVAILABLE":
    case "SQLITE_READ_ERROR":
    case "IPC_HTTP_ERROR":
    case "IPC_PROTOCOL_ERROR":
      return { cause_code: cause, retryable: false };
    default:
      return undefined;
  }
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

  return async function handleContextBriefHttp(req, res): Promise<boolean> {
    if (!matchesPath(req, path)) return false;
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "METHOD_NOT_ALLOWED" }, { Allow: "POST" });
      return true;
    }

    const startedAt = resolveNowMs(options.now as (() => Date | number) | undefined);
    const clientName = extractClientName(req, "Context Brief Client");

    const auth = await resolveAuth(options.authenticate, req);
    if (!auth) {
      safeEmitTelemetry(options.on_telemetry, {
        transport: "context_brief",
        client_name: clientName,
        tool_name: "savalet_brief",
        scope: "denied",
        role: "guest",
        status: "denied",
        duration_ms: Math.max(0, resolveNowMs(options.now as (() => Date | number) | undefined) - startedAt),
        estimated_tokens_saved: 0,
      });
      sendJson(res, 401, { error: "AUTH_REQUIRED" }, { "WWW-Authenticate": "Bearer" });
      return true;
    }
    const scopes = resolveAuthScopes(resolveBaseScopes(options.allowed_scopes), auth);
    if (scopes.length === 0) {
      safeEmitTelemetry(options.on_telemetry, {
        transport: "context_brief",
        client_name: clientName,
        tool_name: "savalet_brief",
        scope: "forbidden",
        role: auth.role,
        status: "denied",
        duration_ms: Math.max(0, resolveNowMs(options.now as (() => Date | number) | undefined) - startedAt),
        estimated_tokens_saved: 0,
      });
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

    const reqScope =
      typeof payload.scope === "string" && payload.scope.trim().length > 0
        ? payload.scope.trim()
        : typeof payload.workspace_id === "string" && payload.workspace_id.trim().length > 0
          ? payload.workspace_id.trim()
          : (scopes[0] ?? "blog-public");

    const controller = new AbortController();
    const disconnect = () => { if (!res.writableEnded) controller.abort(); };
    res.once("close", disconnect);
    try {
      if (res.destroyed) return true;
      const brief = await buildContextBrief(
        {
          retrieval: options.retrieval,
          get profile_embedding() { return options.profile_embedding; },
          preferenceReview: options.preferenceReview,
          ipc: options.ipc,
          allowed_scopes: scopes,
          role: auth.role,
          ...(auth.user_id ? { user_id: auth.user_id } : {}),
          ...(options.profile_user ? { profile_user: options.profile_user } : {}),
          ...(options.annotations ? { annotations: options.annotations } : {}),
          ...(options.sqlite_path ? { sqlite_path: options.sqlite_path } : {}),
          ...(options.audit ? { audit: options.audit } : {}),
          ...(options.now ? { now: options.now } : {}),
        },
        payload as unknown as ContextBriefRequest,
        controller.signal,
      );
      if (controller.signal.aborted) return true;
      safeEmitTelemetry(options.on_telemetry, {
        transport: "context_brief",
        client_name: clientName,
        tool_name: "savalet_brief",
        scope: reqScope,
        role: auth.role,
        status: "allowed",
        duration_ms: Math.max(0, resolveNowMs(options.now as (() => Date | number) | undefined) - startedAt),
        estimated_tokens_saved: estimateSavedTokensFromPayload(brief),
        ...(auth.role === "owner" ? { query: brief.query } : {}),
      });
      sendJson(res, 200, brief);
      return true;
    } catch (error) {
      if (controller.signal.aborted) return true;
      const dur = Math.max(0, resolveNowMs(options.now as (() => Date | number) | undefined) - startedAt);
      if (error instanceof ContextBriefError) {
        if (error.code === "INVALID_ARGUMENTS") {
          sendJson(res, 400, { error: "INVALID_ARGUMENTS" });
          return true;
        }
        const failure = ownerBriefFailure(auth.role, error.retrievalCode);
        if (error.code === "POLICY_DENIED") {
          safeEmitTelemetry(options.on_telemetry, {
            transport: "context_brief",
            client_name: clientName,
            tool_name: "savalet_brief",
            scope: reqScope,
            role: auth.role,
            status: "denied",
            duration_ms: dur,
            estimated_tokens_saved: 0,
          });
          const denied = failure && failure.cause_code !== "SCOPE_FORBIDDEN" ? "ACTION_FORBIDDEN" : "SCOPE_FORBIDDEN";
          sendJson(res, 403, { error: denied, ...failure });
          return true;
        }
        safeEmitTelemetry(options.on_telemetry, {
          transport: "context_brief",
          client_name: clientName,
          tool_name: "savalet_brief",
          scope: reqScope,
          role: auth.role,
          status: "error",
          duration_ms: dur,
          estimated_tokens_saved: 0,
        });
        if (failure?.cause_code === "RATE_LIMITED") {
          sendJson(res, 429, { error: "RATE_LIMITED", ...failure });
        } else {
          sendJson(res, 502, { error: "TOOL_EXECUTION_FAILED", ...failure });
        }
        return true;
      }
      safeEmitTelemetry(options.on_telemetry, {
        transport: "context_brief",
        client_name: clientName,
        tool_name: "savalet_brief",
        scope: reqScope,
        role: auth.role,
        status: "error",
        duration_ms: dur,
        estimated_tokens_saved: 0,
      });
      sendJson(res, 500, { error: "INTERNAL_ERROR" });
      return true;
    } finally {
      res.off("close", disconnect);
    }
  };
}
