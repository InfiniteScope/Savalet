import { randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import { IPC_PROTOCOL_VERSION } from "./types.ts";
import { sourceMatches, sourcePath } from "./source-reference.ts";
import type {
  CatalogListParams,
  CatalogListResult,
  CatalogOriginalParams,
  CatalogOriginalResult,
  CatalogSetExcludedResult,
  CatalogSummary,
  EmbeddingStatus,
  ChangesRecentParams,
  ChangesRecentResult,
  HealthResult,
  IndexActivity,
  IndexConfigureParams,
  IndexConfigureResult,
  IndexSearchParams,
  IndexSearchResult,
  IndexSliceParams,
  IndexSliceResult,
  PolicyReasonCode,
  SavaletdClient,
  SecurityCheckPathParams,
  SecurityCheckPathResult,
  WorkspaceListDirParams,
  WorkspaceListDirResult,
  WorkspaceActivity,
  WorkspaceActivityResult,
  WorkspaceRegisterParams,
  WorkspaceRegisterResult,
  WorkspaceScanParams,
  WorkspaceScanResult,
  WorkspaceUnregisterParams,
  WorkspaceUnregisterResult,
} from "./types.ts";

function validActivity(row: WorkspaceActivity, id?: string): boolean {
  return typeof row?.workspace_id === "string" && !!row.workspace_id.trim() &&
    (id === undefined || row.workspace_id === id) &&
    typeof row.frozen === "boolean" && typeof row.auto_update === "boolean";
}

/**
 * 本地 IPC 客户端错误。
 *
 * `code` 保留 savaletd 返回的业务错误码；`reason_code` 与 `PolicyReasonCode` 对齐，
 * 便于控制面直接映射权限拒绝原因，而不需要解析自然语言错误消息。
 */
export class IpcClientError extends Error {
  readonly code: string;
  readonly reason_code: PolicyReasonCode | undefined;
  readonly http_status: number | undefined;

  constructor(
    code: string,
    message: string,
    options: {
      reason_code?: PolicyReasonCode;
      http_status?: number;
      cause?: unknown;
    } = {},
  ) {
    super(message);
    this.name = "IpcClientError";
    this.code = code;
    this.reason_code = options.reason_code;
    this.http_status = options.http_status;
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

/** 仅转交稳定的授权错误码，调用方无需匹配或回显服务端的错误正文。 */
export function ipcDenialCode(error: unknown) {
  if (!(error instanceof IpcClientError)) return;
  if (error.http_status === 401) return "AUTH_REQUIRED";
  for (const code of [error.reason_code, error.code]) {
    if (code === "AUTH_REQUIRED" || code === "SCOPE_FORBIDDEN" ||
        code === "ACTION_FORBIDDEN" || code === "PATH_FORBIDDEN") return code;
  }
  if (error.http_status === 403) return "ACTION_FORBIDDEN";
}

export interface HttpSavaletdClientOptions {
  auth_token?: string;
  /** 单次常规 IPC 请求超时，默认 10 秒。 */
  timeout_ms?: number;
  /** 工作区注册/扫描专用超时，默认 120 秒，避免大目录编目阶段误超时。 */
  scan_timeout_ms?: number;
  /** 便于离线测试注入；默认使用 Node.js 原生 `fetch`。 */
  fetch_impl?: typeof fetch;
  /** 默认只允许本机回环地址，避免把私人数据误发到远端。 */
  allow_non_loopback?: boolean;
}

const POLICY_REASON_CODES: ReadonlySet<string> = new Set([
  "ALLOWED",
  "AUTH_REQUIRED",
  "SCOPE_FORBIDDEN",
  "ACTION_FORBIDDEN",
  "PATH_FORBIDDEN",
  "PATH_NOT_FOUND",
  "RATE_LIMITED",
  "APPROVAL_REQUIRED",
  "POLICY_ERROR",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asPolicyReasonCode(value: unknown): PolicyReasonCode | undefined {
  return typeof value === "string" && POLICY_REASON_CODES.has(value)
    ? (value as PolicyReasonCode)
    : undefined;
}

function reasonCodeForHttpStatus(status: number): PolicyReasonCode | undefined {
  if (status === 401) return "AUTH_REQUIRED";
  if (status === 403) return "ACTION_FORBIDDEN";
  if (status === 429) return "RATE_LIMITED";
  return undefined;
}

export function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" ||
    (isIPv4(hostname) && hostname.startsWith("127."));
}

function normalizeBaseUrl(baseUrl: string): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new IpcClientError("INVALID_BASE_URL", "savaletd IPC 地址不是合法 URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new IpcClientError(
      "INVALID_BASE_URL",
      `savaletd IPC 仅支持 http/https，收到：${url.protocol}`,
    );
  }
  if (url.username || url.password) {
    throw new IpcClientError("INVALID_BASE_URL", "savaletd IPC 地址不允许包含凭据");
  }
  url.hash = "";
  return url;
}

function filterByVisibleScopes<T extends { visibility: string }>(
  items: readonly T[],
  visibleScopes: readonly string[],
): T[] {
  const allowed = new Set(visibleScopes);
  return items.filter((item) => allowed.has(item.visibility));
}

function normalizeVisibleScopes(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((scope): scope is string => typeof scope === "string")
    : [];
}

/** 本地提前拒绝明显非法路径；最终判定仍以 Rust `savalet-security` 为准。 */
function isForbiddenRelPath(relPath: unknown): boolean {
  if (typeof relPath !== "string" || relPath.length === 0) return true;
  if (/[\u0000-\u001f\u007f]/.test(relPath)) return true;
  let decoded = relPath;
  try {
    decoded = decodeURIComponent(relPath);
  } catch {
    return true;
  }
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return true;
  const normalized = decoded.replace(/\\/g, "/");
  if (
    normalized.startsWith("/") ||
    normalized.startsWith("//") ||
    /^[A-Za-z]:\//.test(normalized)
  ) {
    return true;
  }
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0 || segments.includes("..")) return true;
  for (const segment of segments) {
    if (segment.includes(":")) return true;
    const lower = segment.toLowerCase();
    if (
      lower === ".env" ||
      lower.startsWith(".env.") ||
      lower === ".git" ||
      lower === ".savalet" ||
      lower === ".ssh" ||
      lower === ".aws" ||
      lower === ".kube" ||
      lower === ".gnupg" ||
      lower === "credentials.json" ||
      lower.startsWith("secrets.") ||
      lower.startsWith("id_rsa") ||
      lower.startsWith("id_ed25519") ||
      /\.(pem|key|p12|pfx|sqlite|sqlite3)$/.test(lower)
    ) {
      return true;
    }
  }
  return false;
}

interface IpcResponseEnvelope {
  protocol_version?: unknown;
  request_id?: unknown;
  ok?: unknown;
  result?: unknown;
  error?: unknown;
}

/**
 * 创建真实 `savaletd` 本地 IPC v1 HTTP 客户端。
 *
 * 传输格式与 `crates/savalet-protocol` 保持一致：
 * 请求 `{ protocol_version, request_id, method, params }`，
 * 响应 `{ protocol_version, request_id, ok, result, error }`。
 *
 * 客户端会再次按 `visible_scopes` 过滤读检索结果，作为对 Rust 数据面的纵深防御；
 * 它与 `createMockSavaletdClient` 保持相同的 `SavaletdClient` 接口语义。
 */
export function createHttpSavaletdClient(
  baseUrl: string,
  options: HttpSavaletdClientOptions = {},
): SavaletdClient {
  const endpoint = normalizeBaseUrl(baseUrl);
  if (!options.allow_non_loopback && !isLoopbackHost(endpoint.hostname)) {
    throw new IpcClientError(
      "INVALID_BASE_URL",
      `savaletd IPC 默认只允许本机回环地址，收到：${endpoint.hostname}`,
    );
  }

  const timeoutMs =
    typeof options.timeout_ms === "number" && Number.isFinite(options.timeout_ms) && options.timeout_ms > 0
      ? options.timeout_ms
      : 10_000;
  const scanTimeoutMs =
    typeof options.scan_timeout_ms === "number" &&
    Number.isFinite(options.scan_timeout_ms) &&
    options.scan_timeout_ms > 0
      ? options.scan_timeout_ms
      : Math.max(timeoutMs, 120_000);
  const fetchImpl = options.fetch_impl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new IpcClientError("IPC_HTTP_ERROR", "当前 Node.js 运行时不支持原生 fetch");
  }

  if (endpoint.pathname === "/") endpoint.pathname = "/ipc/v1";
  const href = endpoint.toString().replace(/\/+$/, "");
  const authToken = options.auth_token;

  async function request<T>(
    method: string,
    params: unknown,
    effectiveTimeoutMs: number = timeoutMs,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const requestId = `req_${randomUUID()}`;
    const controller = new AbortController();
    let timedOut = false;
    let interrupt!: (reason?: unknown) => void;
    const interrupted = new Promise<never>((_, reject) => { interrupt = reject; });
    // Only read methods accept a caller signal. Keep it out of the IPC
    // envelope and preserve cancellation even when fetch ignores abort.
    const onAbort = () => {
      controller.abort();
      interrupt(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      interrupt(
        new IpcClientError(
          "IPC_TIMEOUT",
          `savaletd IPC 请求超时（>${effectiveTimeoutMs}ms）：${method}`,
        ),
      );
    }, effectiveTimeoutMs);

    try {
      const response = await Promise.race([
        fetchImpl(href, {
          method: "POST",
          redirect: "error",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            ...(authToken !== undefined ? { authorization: `Bearer ${authToken}` } : {}),
          },
          body: JSON.stringify({
            protocol_version: IPC_PROTOCOL_VERSION,
            request_id: requestId,
            method,
            params,
          }),
          signal: controller.signal,
        }),
        interrupted,
      ]);

      let rawText: string;
      try {
        rawText = await Promise.race([response.text(), interrupted]);
      } catch (cause) {
        // A broken error body does not turn a received denial into an
        // unreachable daemon. Keep the status for the fallback decision.
        if (!response.ok) {
          throw new IpcClientError("IPC_HTTP_ERROR", `savaletd IPC 请求失败（HTTP ${response.status}）`, {
            http_status: response.status,
            reason_code: reasonCodeForHttpStatus(response.status),
            cause,
          });
        }
        throw cause;
      }
      let payload: unknown = null;
      if (rawText.length > 0) {
        try {
          payload = JSON.parse(rawText);
        } catch (cause) {
          if (!response.ok) {
            throw new IpcClientError(
              "IPC_HTTP_ERROR",
              `savaletd IPC 返回非 JSON 错误响应（HTTP ${response.status}）`,
              {
                http_status: response.status,
                reason_code: reasonCodeForHttpStatus(response.status),
                cause,
              },
            );
          }
          throw new IpcClientError("IPC_PROTOCOL_ERROR", "savaletd IPC 返回了非 JSON 响应", {
            http_status: response.status,
            cause,
          });
        }
      }

      if (!isRecord(payload)) {
        if (!response.ok) {
          throw new IpcClientError("IPC_HTTP_ERROR", `savaletd IPC 请求失败（HTTP ${response.status}）`, {
            http_status: response.status,
            reason_code: reasonCodeForHttpStatus(response.status),
          });
        }
        throw new IpcClientError("IPC_PROTOCOL_ERROR", "savaletd IPC 响应缺少 JSON 信封");
      }

      const envelope = payload as IpcResponseEnvelope;
      const looksLikeEnvelope = "protocol_version" in envelope || "ok" in envelope;
      if (!looksLikeEnvelope) {
        if (!response.ok) {
          throw new IpcClientError("IPC_HTTP_ERROR", `savaletd IPC 请求失败（HTTP ${response.status}）`, {
            http_status: response.status,
            reason_code: reasonCodeForHttpStatus(response.status),
          });
        }
        throw new IpcClientError("IPC_PROTOCOL_ERROR", "savaletd IPC 响应不是 v1 信封");
      }

      if (envelope.protocol_version !== IPC_PROTOCOL_VERSION) {
        throw new IpcClientError(
          "IPC_PROTOCOL_ERROR",
          `savaletd IPC 协议版本不匹配：期望 ${IPC_PROTOCOL_VERSION}，收到 ${String(envelope.protocol_version)}`,
          { http_status: response.status },
        );
      }
      if (envelope.request_id !== requestId) {
        throw new IpcClientError("IPC_PROTOCOL_ERROR", "savaletd IPC 响应 request_id 与请求不一致", {
          http_status: response.status,
        });
      }
      if (typeof envelope.ok !== "boolean") {
        throw new IpcClientError("IPC_PROTOCOL_ERROR", "savaletd IPC 响应缺少 ok 字段", {
          http_status: response.status,
        });
      }

      if (!response.ok || !envelope.ok || envelope.error != null) {
        const errorBody = isRecord(envelope.error) ? envelope.error : {};
        const errorCode =
          typeof errorBody.code === "string" && errorBody.code.length > 0
            ? errorBody.code
            : response.ok
              ? "IPC_ERROR"
              : "IPC_HTTP_ERROR";
        const errorMessage =
          typeof errorBody.message === "string" && errorBody.message.length > 0
            ? errorBody.message
            : `savaletd IPC 调用失败：${method}（HTTP ${response.status}）`;
        throw new IpcClientError(
          errorCode,
          errorMessage.slice(0, 500),
          {
            reason_code:
              asPolicyReasonCode(errorBody.reason_code) ?? reasonCodeForHttpStatus(response.status),
            http_status: response.status,
          },
        );
      }

      if (envelope.result === undefined || envelope.result === null) {
        throw new IpcClientError("IPC_PROTOCOL_ERROR", `savaletd IPC 成功响应缺少 result：${method}`, {
          http_status: response.status,
        });
      }
      return envelope.result as T;
    } catch (cause) {
      signal?.throwIfAborted();
      if (cause instanceof IpcClientError) throw cause;
      if (timedOut) {
        throw new IpcClientError(
          "IPC_TIMEOUT",
          `savaletd IPC 请求超时（>${effectiveTimeoutMs}ms）：${method}`,
          { cause },
        );
      }
      throw new IpcClientError("IPC_NETWORK_ERROR", `无法连接 savaletd IPC：${method}`, { cause });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  return {
    async health(): Promise<HealthResult> {
      return request<HealthResult>("system.health", {});
    },

    async indexActivity(): Promise<IndexActivity> {
      const snapshot = await request<IndexActivity>("index.activity", {}, Math.min(1_500, timeoutMs));
      const malformed = () => new IpcClientError("IPC_PROTOCOL_ERROR", "index.activity 返回的进度无效");
      if (!Array.isArray(snapshot?.jobs)) throw malformed();
      const ids = new Set<number>();
      const time = (value: string) => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)
        && Number.isFinite(Date.parse(value));
      return { jobs: snapshot.jobs.map(row => {
        if (!row || typeof row !== "object") throw malformed();
        const { id, started_at, finished_at, files_done, files_total, embedding, chunks_done, chunks_total, issue } = row;
        if (![id, files_done, files_total, chunks_done, chunks_total].every(n => Number.isSafeInteger(n) && n >= 0)
          || id === 0 || ids.has(id) || !time(started_at) || (finished_at !== undefined && !time(finished_at))
          || typeof embedding !== "boolean" || files_done > files_total || chunks_done > chunks_total
          || (!embedding && chunks_total > 0) || (issue !== undefined && issue !== "failed_files" && issue !== "incomplete_vectors")) {
          throw malformed();
        }
        ids.add(id);
        return { id, started_at, files_done, files_total, embedding, chunks_done, chunks_total,
          ...(finished_at && { finished_at }), ...(issue && { issue }) };
      }) };
    },

    async scanWorkspace(params: WorkspaceScanParams): Promise<WorkspaceScanResult> {
      return request<WorkspaceScanResult>("workspace.scan", params, scanTimeoutMs);
    },

    async workspaceActivity(params) {
      const result = await request<WorkspaceActivityResult>("workspace.activity", params);
      const ids = new Set<string>();
      if (!Array.isArray(result?.workspaces) || result.workspaces.some(row => {
        if (!validActivity(row, params.workspace_id) || ids.has(row.workspace_id)) return true;
        ids.add(row.workspace_id);
        return false;
      })) throw new IpcClientError("INVALID_RESPONSE", "目录状态无效");
      return result;
    },

    async setWorkspaceActivity(params) {
      const row = await request<WorkspaceActivity>("workspace.set_activity", params, scanTimeoutMs);
      if (!validActivity(row, params.workspace_id) ||
          (params.frozen !== undefined && params.frozen !== row.frozen) ||
          (params.auto_update !== undefined && params.auto_update !== row.auto_update)) {
        throw new IpcClientError("INVALID_RESPONSE", "目录状态保存结果不一致");
      }
      return row;
    },

    async listDir(params: WorkspaceListDirParams): Promise<WorkspaceListDirResult> {
      return request<WorkspaceListDirResult>("workspace.list_dir", params);
    },

    async catalogSummary(params) {
      const scopes = normalizeVisibleScopes(params.visible_scopes);
      if (!scopes.length) return { workspaces: [] };
      const result = await request<CatalogSummary>("catalog.summary", params);
      if (!Array.isArray(result.workspaces)) throw new IpcClientError("INVALID_RESPONSE", "缺少目录统计");
      const workspaces = filterByVisibleScopes(result.workspaces, scopes)
        .filter(item => params.workspace_id === undefined || item.workspace_id === params.workspace_id);
      // A digest over a wider scope cannot be used to validate a narrower profile.
      const valid = params.include_snapshot && workspaces.length === result.workspaces.length
        && /^sha256:[0-9a-f]{64}$/.test(result.source_snapshot ?? "");
      return { workspaces, ...(valid ? { source_snapshot: result.source_snapshot } : {}) };
    },

    setCatalogExcluded(params) {
      return request<CatalogSetExcludedResult>("catalog.set_excluded", params, scanTimeoutMs);
    },

    async readOriginal(params: CatalogOriginalParams, signal?: AbortSignal): Promise<CatalogOriginalResult> {
      const result = await request<CatalogOriginalResult>("catalog.original", params, scanTimeoutMs, signal);
      const file = result?.file;
      if (!file || file.workspace_id !== params.workspace_id || !file.doc_id || !file.content_hash ||
          typeof file.visibility !== "string" || file.visibility.startsWith("blog-public") ||
          file.index_state === "deleted" || !normalizeVisibleScopes(params.visible_scopes).includes(file.visibility) ||
          (params.doc_id !== undefined && params.doc_id !== file.doc_id) ||
          (params.path !== undefined && params.path !== file.rel_path) ||
          !Number.isSafeInteger(file.size_bytes) || file.size_bytes < 0 || file.size_bytes > 16 * 1024 * 1024 ||
          (params.verify_hash !== undefined
            ? params.verify_hash !== file.content_hash || result.bytes_base64 !== null
            : typeof result.bytes_base64 !== "string" || result.bytes_base64.length !== Math.ceil(file.size_bytes / 3) * 4)) {
        throw new IpcClientError("IPC_PROTOCOL_ERROR", "Invalid catalog.original response");
      }
      return result;
    },

    async listCatalog(params: CatalogListParams, signal?: AbortSignal): Promise<CatalogListResult> {
      const result = await request<CatalogListResult>("catalog.list", params, timeoutMs, signal);
      if (!Array.isArray(result?.files) || !result.files.every(file => isRecord(file) &&
        typeof file.visibility === "string" && typeof file.workspace_id === "string")) {
        throw new IpcClientError("IPC_PROTOCOL_ERROR", "catalog.list 响应中的 files 无效");
      }
      const files = result.files;
      const scopes = normalizeVisibleScopes(params.visible_scopes);
      const filtered = filterByVisibleScopes(files, scopes)
        .filter(file => params.workspace_id === undefined || file.workspace_id === params.workspace_id);
      const total =
        filtered.length === files.length
          ? typeof result.total === "number"
            ? result.total
            : filtered.length
          : filtered.length;
      return { files: filtered, total };
    },

    async recentChanges(params: ChangesRecentParams): Promise<ChangesRecentResult> {
      const result = await request<ChangesRecentResult>("changes.recent", params);
      if (!Array.isArray(result?.changes) || !result.changes.every(row => isRecord(row) &&
        typeof row.visibility === "string" && typeof row.workspace_id === "string")) {
        throw new IpcClientError("IPC_PROTOCOL_ERROR", "changes.recent 响应中的 changes 无效");
      }
      const changes = result.changes;
      const scoped = filterByVisibleScopes(changes, normalizeVisibleScopes(params.visible_scopes))
        .filter(c => !params.workspace_id || c.workspace_id === params.workspace_id);
      return {
        changes: scoped,
        ...(scoped.length === changes.length && typeof result.total === "number" && typeof result.file_count === "number"
          ? { total: result.total, file_count: result.file_count } : {}),
        pending_count: typeof result.pending_count === "number" ? result.pending_count : 0,
      };
    },

    async searchIndex(params: IndexSearchParams, signal?: AbortSignal): Promise<IndexSearchResult> {
      const source = params.source_path === undefined ? undefined : sourcePath(params.source_path);
      if (params.source_path !== undefined && !source) return { hits: [] };
      const result = await request<IndexSearchResult>("index.search", params, timeoutMs, signal);
      if (!Array.isArray(result?.hits) || !result.hits.every(hit => isRecord(hit) &&
        typeof hit.visibility === "string" && typeof hit.doc_id === "string" && typeof hit.evidence_id === "string"
        && typeof hit.text === "string" && isRecord(hit.locator))) {
        throw new IpcClientError("IPC_PROTOCOL_ERROR", "index.search 响应中的 hits 无效");
      }
      return {
        hits: filterByVisibleScopes(result.hits, normalizeVisibleScopes(params.visible_scopes))
          .filter(hit => params.workspace_id === undefined || hit.locator.workspace_id === params.workspace_id)
          .filter(hit => !source || sourceMatches(hit, source)),
        ...(result.diagnostics ? { diagnostics: result.diagnostics } : {}),
      };
    },

    async sliceDocument(params: IndexSliceParams, signal?: AbortSignal): Promise<IndexSliceResult> {
      const result = await request<IndexSliceResult>("index.slice", params, timeoutMs, signal);
      if (!isRecord(result) || !isRecord(result.evidence)) {
        throw new IpcClientError("IPC_PROTOCOL_ERROR", "index.slice 响应缺少 evidence");
      }
      if (!normalizeVisibleScopes(params.visible_scopes).includes(String(result.evidence.visibility)) ||
          result.evidence.doc_id !== params.doc_id ||
          (params.workspace_id && result.evidence.locator?.workspace_id !== params.workspace_id)) {
        throw new IpcClientError(
          "SCOPE_FORBIDDEN",
          `证据不属于当前可见范围：${params.doc_id}`,
          { reason_code: "SCOPE_FORBIDDEN" },
        );
      }
      return result;
    },

    async checkPath(params: SecurityCheckPathParams): Promise<SecurityCheckPathResult> {
      // 本地快速拒绝，减少把明显非法目标发送到数据面的机会；最终判定仍以 Rust 为准。
      if (normalizeVisibleScopes(params.visible_scopes).length === 0) {
        return { allowed: false, reason_code: "SCOPE_FORBIDDEN" };
      }
      if (isForbiddenRelPath(params.rel_path)) {
        return { allowed: false, reason_code: "PATH_FORBIDDEN" };
      }
      return request<SecurityCheckPathResult>("security.check_path", params);
    },

    async registerWorkspace(params: WorkspaceRegisterParams): Promise<WorkspaceRegisterResult> {
      return request<WorkspaceRegisterResult>("workspace.register", params, scanTimeoutMs);
    },

    async unregisterWorkspace(
      params: WorkspaceUnregisterParams,
    ): Promise<WorkspaceUnregisterResult> {
      return request<WorkspaceUnregisterResult>("workspace.unregister", params);
    },

    async embeddingStatus(params) {
      const scopes = normalizeVisibleScopes(params.visible_scopes);
      if (!scopes.length) return { workspaces: [] };
      const result = await request<EmbeddingStatus>("index.embedding_status", params);
      if (!Array.isArray(result.workspaces)) throw new IpcClientError("INVALID_RESPONSE", "缺少向量统计");
      const workspaces = filterByVisibleScopes(result.workspaces, scopes)
        .filter(w => params.workspace_id === undefined || w.workspace_id === params.workspace_id);
      if (!workspaces.every(w => [w.compatible, w.different, w.unmarked]
        .every(count => Number.isSafeInteger(count) && count >= 0))) {
        throw new IpcClientError("INVALID_RESPONSE", "向量统计无效");
      }
      return { ...result, workspaces };
    },

    async configureIndex(params: IndexConfigureParams): Promise<IndexConfigureResult> {
      return request<IndexConfigureResult>("index.configure", params);
    },
  };
}
