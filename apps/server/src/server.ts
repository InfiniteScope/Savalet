import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  Answer,
  PolicyDecision,
  PolicyReasonCode,
  RequestContext,
  SavaletdClient,
} from "@savalet/contracts";
import { POLICY_VERSION, SlidingWindowRateLimiter, type AuditTrail } from "@savalet/policy-core";
import { LlmGatewayError, type LlmGateway } from "@savalet/llm-gateway";
import { handleRequest, type OrchestratorDeps } from "@savalet/orchestrator";
import { executeApprovedNoteWrite } from "@savalet/plugin-local-notes";
import { getWebConsoleAsset } from "@savalet/app-web-console";
import {
  noteScopeForWorkspace,
  ownerVisibleScopes,
  readOwnerToken,
  workspaceRoot,
  type SavaletAppConfig,
  type WorkspaceConfig,
} from "./config.ts";
import {
  activeScopeFor,
  buildGuestContext,
  buildOwnerContext,
  clientIp,
  hashClientKey,
  isDirectLoopback,
  readMessage,
  socketIsLoopback,
  type ChatInputLike,
} from "./context.ts";
import {
  ApprovalCapturingRuntime,
  createDefaultAppServices,
  createPluginRuntime,
  createLlmGateway,
  createOrchestratorDeps,
  type AppServices,
  type PendingApproval,
  type PluginRuntime,
} from "./runtime.ts";

/**
 * 统一 HTTP + SSE 网关。
 *
 * 入口安全规则：
 * - `/api/chat` 与 `/api/chat/stream` 在未通过主人 Token 校验时，永远按
 *   `guest` + `["blog-public"]` 构造身份，请求体里的 viewer/role/scopes 全部忽略；
 * - 主人管理接口同时要求本地回环地址与 `SAVALET_OWNER_TOKEN`；
 * - 公开访客按 IP 走滑动窗口限流，并统计每日 Token 预算。
 */

export const APP_SERVER_NAME = "@savalet/app-server";
export const APP_SERVER_VERSION = "0.1.0";

const CHAT_BODY_LIMIT = 64 * 1024;
const ADMIN_BODY_LIMIT = 512 * 1024;
const SSE_CHUNK_CHARS = 72;

export type AppRequestHandler = (
  ctx: RequestContext,
  deps: OrchestratorDeps,
) => Promise<Answer>;

export interface SavaletServerOptions {
  config: SavaletAppConfig;
  ipc: SavaletdClient;
  env?: Record<string, string | undefined>;
  cwd?: string;
  llm?: LlmGateway;
  runtime?: PluginRuntime;
  services?: AppServices;
  audit?: AuditTrail;
  /** 便于集成测试注入只做协议解析的 handler；默认使用完整 orchestrator。 */
  handler?: AppRequestHandler;
  now?: () => number;
  logger?: (event: Readonly<Record<string, unknown>>) => void;
}

export interface SavaletServer {
  server: Server;
  config: SavaletAppConfig;
  runtime: PluginRuntime;
  rate_limiter: SlidingWindowRateLimiter;
  listen(port?: number, host?: string): Promise<AddressInfo>;
  close(): Promise<void>;
  readonly url: string | null;
}

interface GuestBudgetState {
  day: string;
  used: number;
}

function logEvent(
  logger: SavaletServerOptions["logger"],
  event: Record<string, unknown>,
): void {
  if (!logger) return;
  try {
    logger(Object.freeze({ ...event }));
  } catch {
    // 日志失败不得影响请求处理。
  }
}

// ---------- HTTP 基础工具 ----------

function securityHeaders(headers: Record<string, string> = {}): Record<string, string> {
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    ...headers,
  };
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const body = JSON.stringify(payload);
  res.writeHead(
    status,
    securityHeaders({
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(body, "utf8")),
      "Cache-Control": "no-store",
      ...extraHeaders,
    }),
  );
  res.end(body);
}

function sendFailure(
  res: ServerResponse,
  status: number,
  error: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): void {
  sendJson(res, status, { error, ...extra }, headers);
}

function sendMethodNotAllowed(res: ServerResponse, allow: string): void {
  sendFailure(res, 405, "METHOD_NOT_ALLOWED", { allow }, { Allow: allow });
}

interface JsonBodyResult {
  ok: boolean;
  status: number;
  value?: Record<string, unknown>;
  error?: string;
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<JsonBodyResult> {
  const contentType = String(req.headers["content-type"] ?? "");
  if (!contentType.toLowerCase().includes("application/json")) {
    return { ok: false, status: 415, error: "UNSUPPORTED_MEDIA_TYPE" };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  let tooLarge = false;
  try {
    for await (const chunk of req) {
      if (tooLarge) continue;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        continue;
      }
      chunks.push(buffer);
    }
  } catch {
    return { ok: false, status: 400, error: "INVALID_BODY" };
  }
  if (tooLarge) return { ok: false, status: 413, error: "PAYLOAD_TOO_LARGE" };
  if (total === 0) return { ok: false, status: 400, error: "EMPTY_BODY" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return { ok: false, status: 400, error: "INVALID_JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: "INVALID_JSON" };
  }
  return { ok: true, status: 200, value: parsed as Record<string, unknown> };
}

function parseBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(\S+)$/.exec(header.trim());
  return match?.[1] ?? null;
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufferA = Buffer.from(a, "utf8");
  const bufferB = Buffer.from(b, "utf8");
  if (bufferA.length !== bufferB.length) {
    // 仍执行一次比较，避免长度差异之外再放大时序信号。
    timingSafeEqual(bufferA, bufferA);
    return false;
  }
  return timingSafeEqual(bufferA, bufferB);
}

// ---------- 画像与审计辅助 ----------

function policyReason(value: string): PolicyReasonCode {
  switch (value) {
    case "ALLOWED":
    case "AUTH_REQUIRED":
    case "SCOPE_FORBIDDEN":
    case "ACTION_FORBIDDEN":
    case "PATH_FORBIDDEN":
    case "RATE_LIMITED":
    case "APPROVAL_REQUIRED":
    case "POLICY_ERROR":
      return value;
    case "CONFIRMATION_REQUIRED":
      return "AUTH_REQUIRED";
    case "TARGET_EXISTS":
    case "WORKSPACE_UNAVAILABLE":
    case "WRITE_FAILED":
    case "INVALID_ARGUMENTS":
    default:
      return "POLICY_ERROR";
  }
}

function decisionOf(allowed: boolean, reason: PolicyReasonCode): PolicyDecision {
  return { allowed, reason_code: reason, policy_version: POLICY_VERSION };
}

function isWorkspaceOwnerWritable(workspace: WorkspaceConfig): boolean {
  return (
    workspace.allow_owner_write &&
    workspace.visibility !== "blog-public" &&
    !workspace.visibility.startsWith("blog-public:")
  );
}

/**
 * 创建可测试的 HTTP 服务实例。调用方必须显式传入配置与 IPC 客户端。
 */
export async function createSavaletServer(
  options: SavaletServerOptions,
): Promise<SavaletServer> {
  const config = options.config;
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const clock = () => new Date(now());
  const runtime =
    options.runtime ??
    (await createPluginRuntime(config, options.ipc, {
      ...(options.audit ? { audit: options.audit } : {}),
      now: clock,
    }));
  const activeAudit = options.audit ?? runtime.audit;
  const llm = options.llm ?? createLlmGateway(config, env);
  const cwd = options.cwd ?? process.cwd();
  const services: AppServices = {
    ...(await createDefaultAppServices(config, options.ipc, llm, cwd, env)),
    ...(options.services ?? {}),
  };
  const baseDeps = createOrchestratorDeps(config, options.ipc, runtime, services, llm);
  const handler = options.handler ?? handleRequest;
  const ownerToken = readOwnerToken(config, env);
  const rateLimiter = new SlidingWindowRateLimiter({
    window_ms: 60_000,
    max_requests: config.server.guest_rate_limit.requests_per_minute,
  });
  const budget: GuestBudgetState = {
    day: new Date(now()).toISOString().slice(0, 10),
    used: 0,
  };
  let serverUrl: string | null = null;

  function authenticateOwner(req: IncomingMessage): boolean {
    if (!config.local_admin.enabled) return false;
    const loopback = isDirectLoopback(req);
    if (config.local_admin.require_loopback && !loopback) return false;
    const token = parseBearerToken(req);
    if (config.local_admin.allow_loopback_without_token && loopback) {
      return true;
    }
    if (!ownerToken || !token) return false;
    return constantTimeEqual(token, ownerToken);
  }

  function currentGuestBudget(): { allowed: boolean; used: number } {
    const today = new Date(now()).toISOString().slice(0, 10);
    if (budget.day !== today) {
      budget.day = today;
      budget.used = 0;
    }
    const limit = config.server.guest_rate_limit.daily_token_budget;
    return { allowed: limit === 0 || budget.used < limit, used: budget.used };
  }

  function addGuestTokens(tokens: number): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    budget.used += Math.floor(tokens);
  }

  function ownerContext(input: ChatInputLike, message: string): RequestContext {
    return buildOwnerContext(input, message, config, clock());
  }

  async function handleHealth(res: ServerResponse): Promise<void> {
    let ipcStatus: { ok: boolean; version?: string } = { ok: false };
    try {
      const health = await options.ipc.health();
      ipcStatus = {
        ok: true,
        ...(typeof health?.version === "string" ? { version: health.version } : {}),
      };
    } catch {
      ipcStatus = { ok: false };
    }
    sendJson(res, 200, {
      status: ipcStatus.ok ? "ok" : "degraded",
      service: APP_SERVER_NAME,
      version: APP_SERVER_VERSION,
      time: clock().toISOString(),
      ipc: ipcStatus,
      llm: {
        configured: Boolean(llm),
        fast_model: config.llm.fast_model,
        main_model: config.llm.main_model,
      },
      embedding: {
        provider: config.embedding.provider,
        model: config.embedding.model,
        dimensions: config.embedding.dimensions,
      },
      workspaces_count: config.workspaces.length,
      plugins: runtime.plugin_host.list().map((plugin) => ({
        id: plugin.id,
        enabled: plugin.enabled,
      })),
    });
  }

  async function handleChat(
    req: IncomingMessage,
    res: ServerResponse,
    stream: boolean,
  ): Promise<void> {
    const owner = authenticateOwner(req);
    const ip = clientIp(req);
    if (!owner) {
      const limit = rateLimiter.check(ip, now());
      if (!limit.allowed) {
        sendFailure(
          res,
          429,
          "RATE_LIMITED",
          { retry_after_ms: limit.retry_after_ms },
          { "Retry-After": String(Math.ceil(limit.retry_after_ms / 1000)) },
        );
        logEvent(options.logger, {
          event: "guest_rate_limited",
          ip_hash: hashClientKey(ip),
          retry_after_ms: limit.retry_after_ms,
        });
        return;
      }
      const guestBudget = currentGuestBudget();
      if (!guestBudget.allowed) {
        sendFailure(res, 429, "RATE_LIMITED", { reason: "DAILY_TOKEN_BUDGET_EXHAUSTED" });
        return;
      }
    }

    const body = await readJsonBody(req, CHAT_BODY_LIMIT);
    if (!body.ok || !body.value) {
      sendFailure(res, body.status, body.error ?? "INVALID_BODY");
      return;
    }
    const message = readMessage(body.value.message);
    if (!message) {
      sendFailure(res, 400, "INVALID_MESSAGE");
      return;
    }

    // 身份只能由服务端构造；客户端 JSON 中的 viewer/role/visible_scopes 一律忽略。
    const ctx = owner
      ? ownerContext(body.value as ChatInputLike, message)
      : buildGuestContext(body.value as ChatInputLike, message, ip, clock());

    // 插件 Hook 只贡献提示文字，不改变身份、作用域或权限判定。
    try {
      const hookResult = await runtime.plugin_host.dispatchHook(
        "context.assemble",
        ctx,
        {
          scope: activeScopeFor(config, ctx.viewer.role, ctx.location.workspace_id),
        },
      );
      if (hookResult.notes.length > 0) {
        const existing = ctx.session_window?.summary;
        ctx.session_window = {
          recent_turns: ctx.session_window?.recent_turns ?? 0,
          summary: [...(existing ? [existing] : []), ...hookResult.notes].join("\n"),
        };
      }
    } catch {
      // Hook 失败不影响主流程，也不能让请求因此获得额外权限。
    }

    const capturing = new ApprovalCapturingRuntime(runtime.tools);
    const deps: OrchestratorDeps = { ...baseDeps, tools: capturing };

    let answer: Answer;
    try {
      answer = await handler(ctx, deps);
    } catch (error) {
      const reasonCode =
        error instanceof LlmGatewayError ? error.code : "INTERNAL_ERROR";
      logEvent(options.logger, {
        event: "chat_failed",
        request_id: ctx.request_id,
        role: ctx.viewer.role,
        reason_code: reasonCode,
      });
      if (stream) {
        startSse(res);
        writeSseEvent(res, "error", { reason_code: reasonCode });
        res.end();
      } else {
        sendFailure(res, reasonCode === "TIMEOUT" ? 504 : 500, reasonCode);
      }
      return;
    }

    const approvals: PendingApproval[] = owner ? capturing.takePendingApprovals() : [];
    if (!owner) capturing.takePendingApprovals();
    if (!owner) {
      addGuestTokens(answer.usage.input_tokens + answer.usage.output_tokens);
    }

    if (!stream) {
      sendJson(res, 200, {
        request_id: ctx.request_id,
        session_id: ctx.session_id,
        role: ctx.viewer.role,
        answer,
        approvals,
      });
      return;
    }

    res.writeHead(
      200,
      securityHeaders({
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      }),
    );
    res.write("retry: 3000\n\n");
    writeSseEvent(res, "start", {
      request_id: ctx.request_id,
      session_id: ctx.session_id,
      role: ctx.viewer.role,
    });
    for (const chunk of splitChunks(answer.text, SSE_CHUNK_CHARS)) {
      if (res.writableEnded || res.destroyed) return;
      writeSseEvent(res, "delta", { text: chunk });
    }
    for (const approval of approvals) {
      writeSseEvent(res, "approval", approval);
    }
    writeSseEvent(res, "done", { answer, approvals });
    res.end();
  }

  function requireOwner(
    req: IncomingMessage,
    res: ServerResponse,
  ): boolean {
    if (authenticateOwner(req)) return true;
    sendFailure(res, 403, "AUTH_REQUIRED");
    logEvent(options.logger, {
      event: "admin_denied",
      ip_hash: hashClientKey(clientIp(req)),
      path: new URL(req.url ?? "/", "http://localhost").pathname,
    });
    return false;
  }

  async function handleAdmin(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    if (!requireOwner(req, res)) return;
    const path = url.pathname;

    if (path === "/api/admin/workspaces") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      sendJson(res, 200, {
        workspaces: config.workspaces.map((workspace) => ({
          id: workspace.id,
          name: workspace.name,
          visibility: workspace.visibility,
          default_depth: workspace.default_depth,
          allow_owner_write: workspace.allow_owner_write,
        })),
      });
      return;
    }

    if (path === "/api/admin/plugins") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      sendJson(res, 200, { plugins: runtime.plugin_host.list() });
      return;
    }

    if (path === "/api/admin/scan") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const body = await readJsonBody(req, CHAT_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const requestedWorkspaceId =
        typeof body.value.workspace_id === "string" && body.value.workspace_id.trim().length > 0
          ? body.value.workspace_id.trim()
          : null;
      const mode = body.value.mode === "full" ? "full" : "incremental";
      if (
        requestedWorkspaceId &&
        !config.workspaces.some((workspace) => workspace.id === requestedWorkspaceId)
      ) {
        sendFailure(res, 403, "SCOPE_FORBIDDEN");
        return;
      }
      const targets = requestedWorkspaceId
        ? [requestedWorkspaceId]
        : config.workspaces.map((workspace) => workspace.id);
      const ctx = ownerContext(
        requestedWorkspaceId ? { workspace_id: requestedWorkspaceId } : {},
        "",
      );
      activeAudit.record(
        ctx,
        "workspace.scan",
        { workspace_id: requestedWorkspaceId ?? "all", mode },
        decisionOf(true, "ALLOWED"),
      );
      try {
        const results = [];
        for (const workspaceId of targets) {
          const result = await options.ipc.scanWorkspace({ workspace_id: workspaceId, mode });
          results.push({ workspace_id: workspaceId, ...result });
        }
        sendJson(res, 200, { results });
      } catch {
        sendFailure(res, 502, "SCAN_FAILED");
      }
      return;
    }

    if (path === "/api/admin/profile") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      const service = services.profile_user;
      if (!service) {
        sendFailure(res, 503, "PROFILE_SERVICE_UNAVAILABLE");
        return;
      }
      const status = url.searchParams.get("status");
      const scope = url.searchParams.get("scope");
      if (
        status !== null &&
        status !== "draft" &&
        status !== "active" &&
        status !== "rejected"
      ) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      const ctx = ownerContext({}, "");
      activeAudit.record(
        ctx,
        "profile.user.read",
        scope ? { scope } : {},
        decisionOf(true, "ALLOWED"),
      );
      try {
        const entries = await service.listEntries(ctx, {
          ...(status ? { status } : {}),
          ...(scope ? { scope } : {}),
        });
        sendJson(res, 200, { entries });
      } catch {
        sendFailure(res, 400, "PROFILE_READ_FAILED");
      }
      return;
    }

    const review = /^\/api\/admin\/profile\/(confirm|reject)$/.exec(path);
    if (review) {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      const service = services.profile_user;
      if (!service) {
        sendFailure(res, 503, "PROFILE_SERVICE_UNAVAILABLE");
        return;
      }
      const body = await readJsonBody(req, CHAT_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const entryId = body.value.entry_id;
      if (typeof entryId !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(entryId)) {
        sendFailure(res, 400, "INVALID_ARGUMENTS");
        return;
      }
      const ctx = ownerContext({}, "");
      activeAudit.record(
        ctx,
        "profile.user.write",
        {},
        decisionOf(true, "ALLOWED"),
      );
      try {
        const entry = await service.reviewDraft(
          ctx,
          entryId,
          review[1] === "confirm" ? "active" : "rejected",
        );
        sendJson(res, 200, { entry });
      } catch {
        sendFailure(res, 400, "PROFILE_REVIEW_FAILED");
      }
      return;
    }

    if (path === "/api/admin/profile/export") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      const service = services.profile_user;
      if (!service) {
        sendFailure(res, 503, "PROFILE_SERVICE_UNAVAILABLE");
        return;
      }
      const allowed = ownerVisibleScopes(config);
      const requested = (url.searchParams.get("scope") ?? "")
        .split(",")
        .map((scope) => scope.trim())
        .filter((scope) => scope.length > 0);
      const scopeFilter = requested.length > 0 ? requested : allowed;
      if (scopeFilter.some((scope) => !allowed.includes(scope))) {
        sendFailure(res, 403, "SCOPE_FORBIDDEN");
        return;
      }
      // 遵循 interface-contracts.md 第 7 节：未传 include_drafts 时默认仅导出 active 条目。
      const includeDrafts = url.searchParams.get("include_drafts") === "true";
      const ctx = ownerContext({}, "");
      activeAudit.record(
        ctx,
        "profile.user.read",
        {},
        decisionOf(true, "ALLOWED"),
      );
      try {
        const exported = await service.exportProfile(ctx, {
          scope_filter: scopeFilter,
          include_drafts: includeDrafts,
        });
        sendJson(res, 200, exported);
      } catch {
        sendFailure(res, 400, "PROFILE_EXPORT_FAILED");
      }
      return;
    }

    if (path === "/api/admin/notes/confirm") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      if (!runtime.plugin_host.isEnabled("local-notes")) {
        sendFailure(res, 403, "ACTION_FORBIDDEN");
        return;
      }
      const body = await readJsonBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok || !body.value) {
        sendFailure(res, body.status, body.error ?? "INVALID_BODY");
        return;
      }
      const workspaceId =
        typeof body.value.workspace_id === "string" ? body.value.workspace_id : "";
      const workspace = config.workspaces.find((item) => item.id === workspaceId);
      const scope = noteScopeForWorkspace(config, workspaceId);
      if (!workspace || !scope || !isWorkspaceOwnerWritable(workspace)) {
        sendFailure(res, 403, "ACTION_FORBIDDEN");
        return;
      }
      const ctx = ownerContext({ workspace_id: workspaceId }, "");
      const result = await executeApprovedNoteWrite(
        ctx,
        options.ipc,
        {
          workspace_id: workspaceId,
          scope,
          rel_path: typeof body.value.rel_path === "string" ? body.value.rel_path : "",
          content: typeof body.value.content === "string" ? body.value.content : "",
          mode: body.value.mode === "append" ? "append" : "create",
          confirmed_by: ctx.viewer.user_id,
          confirmed_at: clock().toISOString(),
        },
        {
          workspace_root: workspaceRoot(workspace, options.cwd),
          workspace_visibility: workspace.visibility,
          forbidden_workspace_ids: config.workspaces
            .filter(
              (item) =>
                item.visibility === "blog-public" ||
                item.visibility.startsWith("blog-public:"),
            )
            .map((item) => item.id),
          now: clock,
          audit: (entry) => {
            activeAudit.record(
              ctx,
              "note.write",
              { scope, rel_path: entry.rel_path },
              decisionOf(entry.allowed, policyReason(entry.reason_code)),
            );
          },
        },
      );

      if (result.status === "success") {
        sendJson(res, 200, {
          status: result.status,
          rel_path: result.rel_path,
          bytes_written: result.bytes_written,
        });
        return;
      }
      if (result.reason_code === "TARGET_EXISTS") {
        sendFailure(res, 409, "TARGET_EXISTS", { reason_code: result.reason_code });
        return;
      }
      if (result.status === "denied") {
        sendFailure(res, 403, result.reason_code);
        return;
      }
      sendFailure(res, 500, result.reason_code);
      return;
    }

    sendFailure(res, 404, "NOT_FOUND");
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    if (!path.startsWith("/")) {
      sendFailure(res, 404, "NOT_FOUND");
      return;
    }

    if (path === "/health") {
      if (req.method !== "GET") return sendMethodNotAllowed(res, "GET");
      await handleHealth(res);
      return;
    }

    if (path === "/api/chat") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      await handleChat(req, res, false);
      return;
    }

    if (path === "/api/chat/stream") {
      if (req.method !== "POST") return sendMethodNotAllowed(res, "POST");
      await handleChat(req, res, true);
      return;
    }

    if (path.startsWith("/api/admin/")) {
      await handleAdmin(req, res, url);
      return;
    }

    if (path.startsWith("/api/")) {
      sendFailure(res, 404, "NOT_FOUND");
      return;
    }

    if (config.web_console.enabled) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        return sendMethodNotAllowed(res, "GET, HEAD");
      }
      const asset = getWebConsoleAsset(path);
      if (!asset) {
        sendFailure(res, 404, "NOT_FOUND");
        return;
      }
      const body = Buffer.from(asset.body, "utf8");
      res.writeHead(
        200,
        securityHeaders({
          "Content-Type": asset.content_type,
          "Content-Length": String(body.length),
          "Cache-Control": path === "/" || path === "/index.html" ? "no-store" : "public, max-age=300",
          "Content-Security-Policy":
            "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        }),
      );
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }

    sendFailure(res, 404, "NOT_FOUND");
  }

  const server = createServer((req, res) => {
    route(req, res).catch(() => {
      if (!res.headersSent) {
        sendFailure(res, 500, "INTERNAL_ERROR");
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });
  server.requestTimeout = 180_000;
  server.headersTimeout = 20_000;

  const instance: SavaletServer = {
    server,
    config,
    runtime,
    rate_limiter: rateLimiter,
    get url() {
      return serverUrl;
    },
    async listen(port = config.server.port, host = config.server.host): Promise<AddressInfo> {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("HTTP 服务未返回有效监听地址");
      }
      serverUrl = `http://${address.address.includes(":") ? `[${address.address}]` : address.address}:${address.port}`;
      logEvent(options.logger, {
        event: "server_listening",
        url: serverUrl,
        local_admin: config.local_admin.enabled,
        plugins: runtime.plugin_host.list().map((plugin) => ({
          id: plugin.id,
          enabled: plugin.enabled,
        })),
      });
      return address;
    },
    async close(): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
        server.closeAllConnections?.();
      });
      serverUrl = null;
    },
  };
  return instance;
}

function writeSseEvent(res: ServerResponse, event: string, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function startSse(res: ServerResponse): void {
  if (res.headersSent) return;
  res.writeHead(
    200,
    securityHeaders({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    }),
  );
  res.write("retry: 3000\n\n");
}

function splitChunks(text: string, size: number): string[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const characters = Array.from(text);
  const chunks: string[] = [];
  for (let index = 0; index < characters.length; index += size) {
    chunks.push(characters.slice(index, index + size).join(""));
  }
  return chunks;
}
