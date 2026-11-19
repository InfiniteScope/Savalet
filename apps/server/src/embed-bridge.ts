import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readEmbedApiKey, type SavaletAppConfig } from "./config.ts";
import { isDirectLoopback } from "./context.ts";

/**
 * 本机回环 Embedding 代理桥。
 *
 * Rust 数据面（`savaletd` / `savalet-index`）只通过本机 `127.0.0.1` HTTP 接口
 * 请求向量，不直接连接外部 HTTPS，也不持有智谱 GLM / OpenAI Embedding API Key。
 * 所有外部 HTTPS 鉴权请求与响应解析均留在本 Node.js 控制面内完成。
 */

const EMBED_BODY_LIMIT = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

export interface EmbedBridgeOptions {
  config: SavaletAppConfig;
  env?: Record<string, string | undefined>;
  timeout_ms?: number;
  fetch_impl?: typeof fetch;
}

export interface EmbedBridgeServer {
  server: Server;
  endpoint: string | null;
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

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > EMBED_BODY_LIMIT) return null;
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
  const timeoutMs = Math.max(500, options.timeout_ms ?? DEFAULT_TIMEOUT_MS);
  const upstreamUrl = resolveEmbeddingsUrl(config.embedding.base_url);
  const bridgeUrl = new URL(config.embedding.bridge_endpoint);
  const defaultPort = Number(bridgeUrl.port || 8789);
  const defaultHost = bridgeUrl.hostname.replace(/^\[|\]$/g, "") || "127.0.0.1";
  const bridgePath = bridgeUrl.pathname || "/embeddings";

  let currentEndpoint: string | null = null;

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isDirectLoopback(req)) {
      sendJson(res, 403, { error: "LOOPBACK_REQUIRED" });
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      const apiKey = readEmbedApiKey(config, env);
      sendJson(res, 200, {
        status: "ok",
        provider: config.embedding.provider,
        model: config.embedding.model,
        dimensions: config.embedding.dimensions,
        has_api_key: Boolean(apiKey),
      });
      return;
    }

    if (
      req.method === "POST" &&
      (url.pathname === bridgePath ||
        url.pathname === "/embeddings" ||
        url.pathname === "/v1/embeddings")
    ) {
      const body = await readJson(req);
      if (!body || typeof body.input !== "string" || body.input.trim().length === 0) {
        sendJson(res, 400, { error: "INVALID_INPUT" });
        return;
      }
      const apiKey = readEmbedApiKey(config, env);
      if (!apiKey) {
        sendJson(res, 503, { error: "EMBED_API_KEY_MISSING" });
        return;
      }
      const dimensions =
        typeof body.dimensions === "number" && Number.isFinite(body.dimensions) && body.dimensions > 0
          ? Math.floor(body.dimensions)
          : config.embedding.dimensions;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const upstream = await fetchImpl(upstreamUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: config.embedding.model,
            input: body.input,
            dimensions,
          }),
          signal: controller.signal,
        });
        const data = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;
        if (!upstream.ok || !data) {
          const msg =
            data && typeof data.error === "object" && data.error !== null && "message" in data.error
              ? sanitizeSecretMessage(String((data.error as Record<string, unknown>).message ?? ""))
              : `HTTP ${upstream.status}`;
          sendJson(res, 502, { error: "UPSTREAM_EMBED_FAILED", detail: msg });
          return;
        }
        const rows = Array.isArray(data.data) ? data.data : [];
        const first = rows[0] as Record<string, unknown> | undefined;
        const embedding = first && Array.isArray(first.embedding) ? first.embedding : null;
        if (!embedding || embedding.length === 0) {
          sendJson(res, 502, { error: "INVALID_EMBED_RESPONSE" });
          return;
        }
        sendJson(res, 200, {
          object: "list",
          model: config.embedding.model,
          dimensions: embedding.length,
          embedding,
          data: [{ index: 0, embedding }],
        });
      } catch (error) {
        const detail = error instanceof Error ? sanitizeSecretMessage(error.message) : "NETWORK_ERROR";
        sendJson(res, 502, { error: "UPSTREAM_EMBED_ERROR", detail });
      } finally {
        clearTimeout(timer);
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
    async listen(port = defaultPort, host = defaultHost): Promise<AddressInfo> {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.off("listening", onListen);
          reject(err);
        };
        const onListen = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListen);
        server.listen(port, host);
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Embedding bridge 未返回有效监听地址");
      }
      currentEndpoint = `http://${address.address.includes(":") ? `[${address.address}]` : address.address}:${address.port}${bridgePath}`;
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
    },
  };
}
