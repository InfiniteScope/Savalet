import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { embeddingSpaceId, prepareEmbeddingInput } from "@savalet/contracts/embedding";
import { listenHttp } from "@savalet/contracts/listen";
import type { DocumentParserConfig, SavaletAppConfig } from "./config.ts";
import { isDirectLoopback } from "./context.ts";
import { parseDocumentBuffer, parserFingerprint } from "./doc-parser.ts";
import { EmbeddingHttpError, PartialEmbeddingError, embedWithFallback } from "./embedding-upstream.ts";
import type { SavaletLogger } from "./logger.ts";
import { isLoopbackUrl } from "./rerank.ts";
import { configuredEmbeddingTarget, type ActiveEmbeddingTarget } from "./model-registry.ts";

/**
 * 本机回环代理桥（Embedding + 富文档多格式解析）。
 *
 * Rust 数据面（`savaletd` / `savalet-index`）只通过本机 `127.0.0.1` HTTP 接口
 * 请求向量（`/embeddings`）与富文档解析（`/parse`），不直接连接外部 HTTPS，
 * 也不持有智谱 GLM / OpenAI / MinerU API Key。
 * 所有外部 HTTPS 鉴权请求与重型文档解析均隔离在本 Node.js 控制面内完成。
 */

/** 允许单次批量（最多 64 个文本块）Embedding 请求。 */
const EMBED_BODY_LIMIT = 2 * 1024 * 1024;

/** 允许最多 64 MiB 原始文件经 Base64 编码后（约 85.4 MiB + JSON 封装）投递。 */
const PARSE_BODY_LIMIT = 96 * 1024 * 1024;
// Finish before the daemon's 30 s socket deadline.
const DEFAULT_TIMEOUT_MS = 28_000;
const HEALTH_WINDOW_MS = 10 * 60_000;
export type EmbeddingHealth = "ok" | "failed" | "quota" | "missing_key";
export interface EmbedBridgeOptions {
  config: SavaletAppConfig;
  env?: Record<string, string | undefined>;
  timeout_ms?: number;
  fetch_impl?: typeof fetch;
  savalet_logger?: SavaletLogger;
  /** 可选实时配置解析器（接入 ModelRegistryStore 后无需重启即可热切换 Embedding）。 */
  resolve_embedding?: () => ActiveEmbeddingTarget;
  /** Reject legacy or stale daemons before any document reaches the selected provider. */
  require_binding?: boolean;
  /** One-launch capability, shared only with the managed indexing child. */
  partial_batch_token?: string;
  /** 可选实时文档解析配置解析器（接入 RagSettingsStore 后无需重启即可热切换内置 / MinerU 解析器）。 */
  resolve_document_parser?: () => {
    config: DocumentParserConfig;
    env: Record<string, string | undefined>;
  };
}

export interface EmbedBridgeServer {
  server: Server;
  endpoint: string | null;
  parse_endpoint: string | null;
  /** Passive, process-local observation. Never probes the model or exposes provider data. */
  recentHealth(): EmbeddingHealth | undefined;
  listen(port?: number, host?: string): Promise<AddressInfo>;
  close(): Promise<void>;
}

function sanitizeSecretMessage(message: string): string {
  return message
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "<redacted-secret>")
    .replace(/\b[0-9a-f]{16,}\.[A-Za-z0-9_-]{8,}/gi, "<redacted-secret>")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/\-=]{8,}/gi, "$1 <redacted-secret>")
    .slice(0, 300);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body, "utf8")),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJson(
  req: IncomingMessage,
  limitBytes: number = EMBED_BODY_LIMIT,
): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > limitBytes) return null;
    chunks.push(buffer);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function createEmbeddingBridgeServer(
  options: EmbedBridgeOptions,
): EmbedBridgeServer {
  const { config } = options;
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch_impl ?? globalThis.fetch;
  const logger = options.savalet_logger;
  const timeoutMs = Math.max(500, options.timeout_ms ?? DEFAULT_TIMEOUT_MS);
  const resolveTarget = (): ActiveEmbeddingTarget => {
    if (options.resolve_embedding) return options.resolve_embedding();
    return configuredEmbeddingTarget(config, env);
  };
  const resolveParser = () =>
    options.resolve_document_parser
      ? options.resolve_document_parser()
      : { config: config.document_parser, env };
  const bridgeUrl = new URL(config.embedding.bridge_endpoint);
  const parseUrl = new URL(config.document_parser.bridge_endpoint);
  const defaultPort = Number(bridgeUrl.port || 8789);
  const defaultHost = bridgeUrl.hostname.replace(/^\[|\]$/g, "") || "127.0.0.1";
  const bridgePath = bridgeUrl.pathname || "/embeddings";
  const parsePath = parseUrl.pathname || "/parse";

  let currentEndpoint: string | null = null;
  let currentParseEndpoint: string | null = null;
  let quotaTrippedUntil = 0;
  let quotaTrippedFingerprint = "";
  let lastUpstreamWarnAt = 0;
  let generation: {
    fingerprint: string;
    submitted: number;
    completed: number;
    result?: { at: number; status: EmbeddingHealth };
  } | undefined;

  function observe(target: ActiveEmbeddingTarget) {
    // Distinct keys may share a suffix. Keep neither the key nor the input.
    const fingerprint = createHash("sha256").update(JSON.stringify([
      target.protocol, target.base_url, target.model_id, target.dimensions, target.weights_revision, target.api_key,
    ])).digest("hex");
    if (generation?.fingerprint !== fingerprint) generation = { fingerprint, submitted: 0, completed: 0 };
    return generation;
  }
  function recentHealth(): EmbeddingHealth | undefined {
    if (!generation) return;
    try {
      const service = observe(resolveTarget());
      if (!service.result) return;
      const age = Date.now() - service.result.at;
      if (age >= 0 && age < HEALTH_WINDOW_MS) return service.result.status;
      service.result = undefined;
    } catch {
      generation = undefined;
    }
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isDirectLoopback(req)) {
      sendJson(res, 403, { error: "LOOPBACK_REQUIRED" });
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      const active = resolveTarget();
      observe(active);
      const activeParser = resolveParser().config;
      sendJson(res, 200, {
        status: "ok",
        provider: active.protocol === "local_hash" || active.protocol === "disabled" ? active.protocol : config.embedding.provider,
        protocol: active.protocol,
        model: active.model_id,
        dimensions: active.dimensions,
        has_api_key: Boolean(active.api_key),
        document_parser: {
          provider: activeParser.provider,
          fingerprint: parserFingerprint(activeParser),
          max_file_mb: activeParser.max_file_mb,
        },
      });
      return;
    }

    if (req.method === "POST" && (url.pathname === parsePath || url.pathname === "/parse")) {
      const body = await readJson(req, PARSE_BODY_LIMIT);
      if (
        !body ||
        typeof body.file_name !== "string" ||
        body.file_name.trim().length === 0 ||
        typeof body.content_base64 !== "string"
      ) {
        sendJson(res, 400, { ok: false, error: "INVALID_PARSE_INPUT" });
        return;
      }

      const fileName = body.file_name.trim();
      const mime = typeof body.mime === "string" ? body.mime.trim() : "";
      const bytes = Buffer.from(body.content_base64, "base64");
      const startedAt = Date.now();
      const activeParser = resolveParser();
      try {
        const result = await parseDocumentBuffer(bytes, {
          fileName,
          mime,
          config: activeParser.config,
          allowLocalOcr: body.allow_local_ocr === true,
          env: activeParser.env,
          fetchImpl,
        });
        const durationMs = Date.now() - startedAt;
        if (result.skipped_reason) {
          logger?.warn("embed-bridge", "doc_parse_skipped", `富文档跳过：${fileName}`, {
            file_name: fileName,
            mime,
            bytes: bytes.byteLength,
            parser_used: result.parser_used,
            reason: result.skipped_reason,
            duration_ms: durationMs,
          });
        } else {
          logger?.info("embed-bridge", "doc_parse_ok", `富文档解析完成：${fileName}`, {
            file_name: fileName,
            mime,
            bytes: bytes.byteLength,
            chars: result.text.length,
            parser_used: result.parser_used,
            warnings: result.warnings,
            duration_ms: durationMs,
          });
        }
        sendJson(res, 200, {
          ok: true,
          text: result.text,
          parser_used: result.parser_used,
          warnings: result.warnings,
          ...(result.skipped_reason ? { skipped_reason: result.skipped_reason } : {}),
        });
      } catch (error) {
        const detail =
          error instanceof Error ? sanitizeSecretMessage(error.message) : "DOC_PARSE_ERROR";
        logger?.error("embed-bridge", "doc_parse_error", `富文档解析失败：${fileName}`, {
          file_name: fileName,
          mime,
          bytes: bytes.byteLength,
          detail,
          duration_ms: Date.now() - startedAt,
        });
        sendJson(res, 422, { ok: false, error: "DOC_PARSE_FAILED", detail });
      }
      return;
    }

    if (
      req.method === "POST" &&
      (url.pathname === bridgePath ||
        url.pathname === "/embeddings" ||
        url.pathname === "/v1/embeddings")
    ) {
      const body = await readJson(req, EMBED_BODY_LIMIT);
      const isSingle = typeof body?.input === "string" && body.input.trim().length > 0;
      const batchInputs =
        Array.isArray(body?.input) &&
        body.input.length > 0 &&
        body.input.length <= 64 &&
        body.input.every((item): item is string => typeof item === "string" && item.trim().length > 0)
          ? body.input
          : null;
      const purpose = body?.purpose === undefined ? "document" : body.purpose;
      if (!body || (!isSingle && !batchInputs) || (purpose !== "document" && purpose !== "query")) {
        sendJson(res, 400, { error: "INVALID_INPUT" });
        return;
      }
      const active = { ...resolveTarget() };
      const service = observe(active);
      if (active.protocol === "local_hash" || active.protocol === "disabled") {
        sendJson(res, 503, { error: active.protocol === "disabled" ? "EMBED_DISABLED" : "EMBED_LOCAL_HASH_ONLY" });
        return;
      }
      const space = embeddingSpaceId(active.protocol, active.base_url, active.model_id, active.weights_revision);
      const isLocalLoopbackUpstream = isLoopbackUrl(active.base_url);
      if ((options.require_binding || body.space_id !== undefined) &&
          (body.space_id !== space || body.dimensions !== active.dimensions ||
            ((options.require_binding || body.local !== undefined) && body.local !== isLocalLoopbackUpstream))) {
        sendJson(res, 409, { error: "EMBEDDING_MODEL_CHANGED" });
        return;
      }
      const activeFingerprint = service.fingerprint;
      const requestId = ++service.submitted;
      const record = (status: EmbeddingHealth) => {
        // A slow response must not override a newer completed request. A
        // cancelled request never takes precedence over a valid result.
        if (res.destroyed || service !== generation || requestId <= service.completed) return;
        service.completed = requestId;
        service.result = { at: Date.now(), status };
      };
      if (activeFingerprint !== quotaTrippedFingerprint) {
        quotaTrippedUntil = 0;
        quotaTrippedFingerprint = "";
      }
      if (quotaTrippedUntil > Date.now()) {
        record("quota");
        sendJson(res, 402, {
          error: "EMBED_QUOTA_EXHAUSTED",
          detail: "Embedding API 余额不足或触发限流，已临时熔断并自动降级为本地 FTS5 词法索引（更换密钥后自动恢复）",
        });
        return;
      }
      const apiKey = active.api_key;
      if (!apiKey && !isLocalLoopbackUpstream) {
        record("missing_key");
        sendJson(res, 503, { error: "EMBED_API_KEY_MISSING" });
        return;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const cancel = () => controller.abort();
      res.once("close", cancel);
      const preservePartial = Boolean(batchInputs && purpose === "document" && options.require_binding &&
        options.partial_batch_token && req.headers["x-savalet-partial-v1"] === options.partial_batch_token);
      const stillCurrent = () => service === observe(resolveTarget());
      try {
        const input = isSingle
          ? prepareEmbeddingInput(body.input as string, purpose, active.model_id)
          : batchInputs!.map(text => prepareEmbeddingInput(text, purpose, active.model_id));
        // A weight switch during a batch must also stop any not-yet-issued fallback calls.
        const boundFetch: typeof fetch = (url, init) => {
          if (!stillCurrent()) throw new Error("EMBEDDING_MODEL_CHANGED");
          return fetchImpl(url, init);
        };
        const vectors = await embedWithFallback(active, input, boundFetch, controller.signal, preservePartial);
        if (res.destroyed) return;
        controller.signal.throwIfAborted();
        if (!stillCurrent()) return sendJson(res, 409, { error: "EMBEDDING_MODEL_CHANGED" });
        const first = vectors[0]!;
        if (first.length !== active.dimensions) {
          throw new Error(`向量维度不匹配，当前配置 ${active.dimensions}，服务返回 ${first.length}。请重新测试并保存模型。`);
        }
        record("ok");
        sendJson(res, 200, {
          object: "list",
          space_id: space,
          model: active.model_id,
          dimensions: first.length,
          ...(isSingle ? { embedding: first } : {}),
          data: vectors.map((embedding, index) => ({ index, embedding })),
        });
      } catch (caught) {
        if (res.destroyed) return;
        if (!stillCurrent()) return sendJson(res, 409, { error: "EMBEDDING_MODEL_CHANGED" });
        const partial = preservePartial && caught instanceof PartialEmbeddingError ? caught : null;
        const error = partial ? partial.cause : caught;
        record(error instanceof EmbeddingHttpError && error.quota ? "quota" : "failed");
        const detail = controller.signal.aborted ? "向量服务请求超时" :
          error instanceof Error ? sanitizeSecretMessage(error.message) : "NETWORK_ERROR";
        if (error instanceof EmbeddingHttpError && error.quota) {
          quotaTrippedUntil = Date.now() + 5 * 60_000;
          quotaTrippedFingerprint = activeFingerprint;
          logger?.error(
            "embed-bridge",
            "embed_quota_exhausted",
            `Embedding API 余额不足或触发限流（${detail}），已自动熔断 5 分钟并降级为本地 FTS5 词法检索`,
            { model: active.model_id, protocol: active.protocol },
          );
          if (!partial) {
            sendJson(res, 402, { error: "EMBED_QUOTA_EXHAUSTED", detail });
            return;
          }
        }
        if (partial) {
          sendJson(res, 200, {
            object: "list", space_id: space, dimensions: active.dimensions,
            partial_v1: true, data: partial.rows, missing: partial.missing,
          });
          return;
        }
        const errCode = detail === "INVALID_EMBED_RESPONSE" ? "INVALID_EMBED_RESPONSE" : "UPSTREAM_EMBED_FAILED";
        const nowTs = Date.now();
        if (nowTs - lastUpstreamWarnAt >= 30_000) {
          lastUpstreamWarnAt = nowTs;
          logger?.warn(
            "embed-bridge",
            "embed_upstream_failed",
            `向量模型上游不可用（${active.model_id} @ ${active.base_url}：${detail}），本次已降级为纯 FTS5 词法索引/检索；若使用本机 Ollama 请确认服务已启动后重建分区索引`,
            { model: active.model_id, protocol: active.protocol, base_url: active.base_url },
          );
        }
        sendJson(res, 502, { error: errCode, detail });
      } finally {
        clearTimeout(timer);
        res.off("close", cancel);
        controller.abort();
      }
      return;
    }

    sendJson(res, 404, { error: "NOT_FOUND" });
  }

  const server = createServer((req, res) => {
    handleRequest(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: "INTERNAL_ERROR" });
      else if (!res.writableEnded) res.end();
    });
  });

  return {
    server,
    recentHealth,
    get endpoint() {
      return currentEndpoint;
    },
    get parse_endpoint() {
      return currentParseEndpoint;
    },
    async listen(port = defaultPort, host = defaultHost): Promise<AddressInfo> {
      const address = await listenHttp(server, port, host);
      const hostFormatted = address.address.includes(":")
        ? `[${address.address}]`
        : address.address;
      currentEndpoint = `http://${hostFormatted}:${address.port}${bridgePath}`;
      currentParseEndpoint = `http://${hostFormatted}:${address.port}${parsePath}`;
      return address;
    },
    async close(): Promise<void> {
      generation = undefined;
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
        server.closeAllConnections?.();
      });
      currentEndpoint = null;
      currentParseEndpoint = null;
    },
  };
}
