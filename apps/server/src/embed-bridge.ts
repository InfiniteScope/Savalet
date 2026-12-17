import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { EmbeddingPurpose } from "@savalet/contracts";
import { listenHttp } from "@savalet/contracts/listen";
import { readEmbedApiKey, type DocumentParserConfig, type SavaletAppConfig } from "./config.ts";
import { isDirectLoopback } from "./context.ts";
import { parseDocumentBuffer, parserFingerprint } from "./doc-parser.ts";
import type { SavaletLogger } from "./logger.ts";
import { resolveGeminiEmbedUrl, type ActiveEmbeddingTarget } from "./model-registry.ts";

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
/** 单条向量化输入的最大字符数（约 600–900 Token），防止超长单行 PDF/CSV 撑爆本地模型上下文并拖慢批量推理。 */
const MAX_EMBED_INPUT_CHARS = 1800;
/** 允许最多 64 MiB 原始文件经 Base64 编码后（约 85.4 MiB + JSON 封装）投递。 */
const PARSE_BODY_LIMIT = 96 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

// Qwen3-Embedding uses asymmetric retrieval. Never infer purpose from a singleton:
// a one-paragraph note and a retried document chunk are singletons too.
const QWEN_QUERY_PREFIX = "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ";

function prepareInput(text: string, purpose: EmbeddingPurpose, model: string): string {
  const clipped = clipEmbedInput(text);
  if (purpose !== "query" || !/(?:^|\/)qwen3-embedding(?:$|[:-])/i.test(model.trim())) return clipped;
  return clipped.startsWith(QWEN_QUERY_PREFIX) ? clipped : QWEN_QUERY_PREFIX + clipped;
}

function clipEmbedInput(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > MAX_EMBED_INPUT_CHARS
    ? trimmed.slice(0, MAX_EMBED_INPUT_CHARS)
    : trimmed;
}

export interface EmbedBridgeOptions {
  config: SavaletAppConfig;
  env?: Record<string, string | undefined>;
  timeout_ms?: number;
  fetch_impl?: typeof fetch;
  savalet_logger?: SavaletLogger;
  /** 可选实时配置解析器（接入 ModelRegistryStore 后无需重启即可热切换 Embedding）。 */
  resolve_embedding?: () => ActiveEmbeddingTarget;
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
  listen(port?: number, host?: string): Promise<AddressInfo>;
  close(): Promise<void>;
}

function resolveEmbeddingsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  return trimmed.endsWith("/embeddings") ? trimmed : `${trimmed}/embeddings`;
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
    return {
      protocol: config.embedding.provider === "local_hash" ? "local_hash" : "openai",
      base_url: config.embedding.base_url,
      api_key: readEmbedApiKey(config, env) ?? "",
      model_id: config.embedding.model,
      dimensions: config.embedding.dimensions,
    };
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

  const isQuotaError = (status: number, message: string): boolean =>
    status === 402 ||
    status === 429 ||
    /(insufficient|quota|balance|credit|billing|欠费|余额|额度|rate.?limit)/i.test(message);

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isDirectLoopback(req)) {
      sendJson(res, 403, { error: "LOOPBACK_REQUIRED" });
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      const active = resolveTarget();
      const activeParser = resolveParser().config;
      sendJson(res, 200, {
        status: "ok",
        provider: active.protocol === "local_hash" ? "local_hash" : config.embedding.provider,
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
      const active = resolveTarget();
      if (active.protocol === "local_hash") {
        sendJson(res, 503, { error: "EMBED_LOCAL_HASH_ONLY" });
        return;
      }
      const activeFingerprint = `${active.protocol}|${active.base_url}|${active.model_id}|${active.api_key.slice(-6)}`;
      if (activeFingerprint !== quotaTrippedFingerprint) {
        quotaTrippedUntil = 0;
        quotaTrippedFingerprint = "";
      }
      if (quotaTrippedUntil > Date.now()) {
        sendJson(res, 402, {
          error: "EMBED_QUOTA_EXHAUSTED",
          detail: "Embedding API 余额不足或触发限流，已临时熔断并自动降级为本地 FTS5 词法索引（更换密钥后自动恢复）",
        });
        return;
      }
      const apiKey = active.api_key;
      const isLocalLoopbackUpstream = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/i.test(
        active.base_url,
      );
      if (!apiKey && !isLocalLoopbackUpstream) {
        sendJson(res, 503, { error: "EMBED_API_KEY_MISSING" });
        return;
      }
      const dimensions =
        typeof body.dimensions === "number" && Number.isFinite(body.dimensions) && body.dimensions > 0
          ? Math.floor(body.dimensions)
          : active.dimensions;

      const requestEmbeddings = async (inputPayload: string | string[]): Promise<number[][]> => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          if (active.protocol === "gemini") {
            const items = Array.isArray(inputPayload) ? inputPayload : [inputPayload];
            const cleanModel = active.model_id.trim().replace(/^models\//, "");
            const headers: Record<string, string> = {
              "Content-Type": "application/json",
              Accept: "application/json",
            };
            if (apiKey) headers["x-goog-api-key"] = apiKey;

            if (items.length === 1) {
              const url = resolveGeminiEmbedUrl(active.base_url, cleanModel, false);
              const payload: Record<string, unknown> = {
                content: { parts: [{ text: items[0] }] },
                ...(dimensions > 0 ? { outputDimensionality: dimensions } : {}),
              };
              const upstream = await fetchImpl(url, {
                method: "POST",
                headers,
                body: JSON.stringify(payload),
                signal: controller.signal,
              });
              const data = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;
              if (!upstream.ok || !data) {
                const msg =
                  data && typeof data.error === "object" && data.error !== null && "message" in data.error
                    ? sanitizeSecretMessage(String((data.error as Record<string, unknown>).message ?? ""))
                    : `HTTP ${upstream.status}`;
                throw new Error(msg);
              }
              const values = (data.embedding as Record<string, unknown> | undefined)?.values;
              if (!Array.isArray(values) || values.length === 0) {
                throw new Error("INVALID_EMBED_RESPONSE");
              }
              return [values as number[]];
            }

            const batchUrl = resolveGeminiEmbedUrl(active.base_url, cleanModel, true);
            const upstream = await fetchImpl(batchUrl, {
              method: "POST",
              headers,
              body: JSON.stringify({
                requests: items.map((text) => ({
                  model: `models/${cleanModel}`,
                  content: { parts: [{ text }] },
                  ...(dimensions > 0 ? { outputDimensionality: dimensions } : {}),
                })),
              }),
              signal: controller.signal,
            });
            const data = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;
            if (!upstream.ok || !data) {
              const msg =
                data && typeof data.error === "object" && data.error !== null && "message" in data.error
                  ? sanitizeSecretMessage(String((data.error as Record<string, unknown>).message ?? ""))
                  : `HTTP ${upstream.status}`;
              throw new Error(msg);
            }
            const embeddings = Array.isArray(data.embeddings) ? data.embeddings : [];
            const vectors = embeddings
              .map((row) => ((row as Record<string, unknown> | undefined)?.values as number[] | undefined))
              .filter((v): v is number[] => Array.isArray(v) && v.length > 0);
            if (vectors.length !== items.length) {
              throw new Error("INVALID_EMBED_RESPONSE");
            }
            return vectors;
          }

          const upstreamUrl = resolveEmbeddingsUrl(active.base_url);
          const headers: Record<string, string> = {
            "Content-Type": "application/json",
            Accept: "application/json",
          };
          if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

          const postOpenAiEmbed = async (includeDimensions: boolean): Promise<{
            res: Response;
            data: Record<string, unknown> | null;
          }> => {
            const payload: Record<string, unknown> = {
              model: active.model_id,
              input: inputPayload,
              ...(includeDimensions && dimensions > 0 ? { dimensions } : {}),
            };
            const res = await fetchImpl(upstreamUrl, {
              method: "POST",
              headers,
              body: JSON.stringify(payload),
              signal: controller.signal,
            });
            const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
            return { res, data: json };
          };

          let { res: upstream, data } = await postOpenAiEmbed(dimensions > 0);
          // 兼容部分本机 Ollama / OpenAI 兼容端点不接受 dimensions 参数的场景：自动降级重试一次。
          if (!upstream.ok && dimensions > 0 && (upstream.status === 400 || upstream.status === 422)) {
            const retry = await postOpenAiEmbed(false);
            if (retry.res.ok && retry.data) {
              upstream = retry.res;
              data = retry.data;
            }
          }
          if (!upstream.ok || !data) {
            const rawMsg =
              data && typeof data.error === "object" && data.error !== null && "message" in data.error
                ? sanitizeSecretMessage(String((data.error as Record<string, unknown>).message ?? ""))
                : "";
            throw new Error(rawMsg ? `HTTP ${upstream.status}: ${rawMsg}` : `HTTP ${upstream.status}`);
          }
          const rows = Array.isArray(data.data) ? data.data : [];
          const expectedCount = Array.isArray(inputPayload) ? inputPayload.length : 1;
          if (rows.length !== expectedCount) {
            throw new Error("INVALID_EMBED_RESPONSE");
          }
          const ordered = new Array<number[] | undefined>(expectedCount);
          let expectedDim: number | null = null;
          for (let fallbackIndex = 0; fallbackIndex < rows.length; fallbackIndex += 1) {
            const rec = rows[fallbackIndex] as Record<string, unknown> | undefined;
            const rawIdx = rec?.index;
            const idx = rawIdx === undefined ? fallbackIndex : rawIdx;
            if (
              typeof idx !== "number" ||
              !Number.isInteger(idx) ||
              idx < 0 ||
              idx >= expectedCount ||
              ordered[idx] !== undefined
            ) {
              throw new Error("INVALID_EMBED_RESPONSE");
            }
            const emb = Array.isArray(rec?.embedding) ? (rec.embedding as unknown[]) : null;
            if (
              !emb ||
              emb.length === 0 ||
              emb.some((v) => typeof v !== "number" || !Number.isFinite(v))
            ) {
              throw new Error("INVALID_EMBED_RESPONSE");
            }
            if (expectedDim === null) {
              expectedDim = emb.length;
            } else if (emb.length !== expectedDim) {
              throw new Error("INVALID_EMBED_RESPONSE");
            }
            ordered[idx] = emb as number[];
          }
          if (ordered.some((item) => item === undefined)) {
            throw new Error("INVALID_EMBED_RESPONSE");
          }
          return ordered as number[][];
        } finally {
          clearTimeout(timer);
        }
      };

      try {
        let vectors: number[][];
        if (isSingle) {
          vectors = await requestEmbeddings(prepareInput(body.input as string, purpose, active.model_id));
        } else {
          const clippedBatch = batchInputs!.map((text) => prepareInput(text, purpose, active.model_id));
          try {
            vectors = await requestEmbeddings(clippedBatch);
          } catch (batchErr) {
            const batchMsg = batchErr instanceof Error ? batchErr.message : String(batchErr);
            const batchStatusMatch = /HTTP\s+(402|429)\b/.exec(batchMsg);
            if (isQuotaError(batchStatusMatch ? Number(batchStatusMatch[1]) : 0, batchMsg)) {
              throw batchErr;
            }
            // 若部分第三方接口暂不支持数组批量 input，按 4 路并发平滑回退单条调用。
            vectors = new Array<number[]>(clippedBatch.length);
            let cursor = 0;
            const workers = Array.from({ length: Math.min(4, clippedBatch.length) }, async () => {
              while (cursor < clippedBatch.length) {
                const idx = cursor;
                cursor += 1;
                const [vec] = await requestEmbeddings(clippedBatch[idx]!);
                vectors[idx] = vec!;
              }
            });
            await Promise.all(workers);
          }
        }

        const first = vectors[0]!;
        sendJson(res, 200, {
          object: "list",
          model: active.model_id,
          dimensions: first.length,
          ...(isSingle ? { embedding: first } : {}),
          data: vectors.map((embedding, index) => ({ index, embedding })),
        });
      } catch (error) {
        const detail = error instanceof Error ? sanitizeSecretMessage(error.message) : "NETWORK_ERROR";
        const quotaHit = isQuotaError(
          /HTTP\s+(402|429)\b/.test(detail) ? Number(/HTTP\s+(402|429)\b/.exec(detail)![1]) : 0,
          detail,
        );
        if (quotaHit) {
          quotaTrippedUntil = Date.now() + 5 * 60_000;
          quotaTrippedFingerprint = activeFingerprint;
          logger?.error(
            "embed-bridge",
            "embed_quota_exhausted",
            `Embedding API 余额不足或触发限流（${detail}），已自动熔断 5 分钟并降级为本地 FTS5 词法检索`,
            { model: active.model_id, protocol: active.protocol },
          );
          sendJson(res, 402, { error: "EMBED_QUOTA_EXHAUSTED", detail });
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
