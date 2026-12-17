import type { IncomingMessage } from "node:http";
import {
  errorResponse, isModernRequest, isRecord, isRequestId, MCP_CURRENT_PROTOCOL_VERSION,
  MCP_SUPPORTED_PROTOCOL_VERSIONS, PROTOCOL_VERSION, unsupportedVersion, type JsonRpcResponse,
} from "./protocol.ts";

// CLI clients omit Origin. A browser request must match the endpoint exactly,
// including scheme and port. A URL in the payload never supplies this identity.
export function acceptsMcpOrigin(req: IncomingMessage): boolean {
  const { origin, host } = req.headers;
  if (origin === undefined) return req.headers["sec-fetch-site"] !== "cross-site";
  if (!host || !origin || origin === "null" || /[\\/@?#,\s]/.test(host)) return false;
  const tls = (req.socket as { encrypted?: boolean }).encrypted ||
    req.headers["x-forwarded-proto"]?.toString().split(",")[0]?.trim().toLowerCase() === "https";
  try {
    const expected = new URL((tls ? "https://" : "http://") + host).origin;
    return origin.toLowerCase() === expected;
  } catch {
    return false;
  }
}

// Only Mcp-Name permits the Base64 sentinel. Never accept Buffer's permissive
// decoding of truncated, non-canonical or malformed header values.
function nameMatches(header: string | undefined, value: unknown): boolean {
  if (!header || typeof value !== "string" || !value) return false;
  if (!header.startsWith("=?base64?") || !header.endsWith("?=")) {
    return /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(header) && header === value;
  }
  return header.slice(9, -2) === Buffer.from(value, "utf8").toString("base64");
}

type Binding = { modern: boolean; error?: JsonRpcResponse };

/** Validate the entire POST before any batch member can call a tool. */
export function checkMcpBinding(req: IncomingMessage, body: unknown): Binding {
  const version = req.headers["mcp-protocol-version"];
  const method = req.headers["mcp-method"];
  const name = req.headers["mcp-name"];
  const legacyVersion = typeof version === "string" && (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(version);
  const modernBody = Array.isArray(body) ? body.some(isModernRequest) : isModernRequest(body);
  if (!modernBody && method === undefined && name === undefined && (version === undefined || legacyVersion)) {
    return { modern: false };
  }

  const id = isRecord(body) && isRequestId(body.id) ? body.id : null;
  const mismatch = (): Binding => ({ modern: true, error: errorResponse(id, -32020, "Header mismatch") });
  if (!isRecord(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string" || id === null) {
    return { modern: true, error: errorResponse(id, -32600, "Invalid Request") };
  }
  if (typeof version !== "string" || !version || Array.isArray(name) || Array.isArray(method) ||
      !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(version)) return mismatch();
  if (version !== MCP_CURRENT_PROTOCOL_VERSION && !legacyVersion) {
    return { modern: true, error: unsupportedVersion(id, version) };
  }
  if (method !== body.method || !method || !/^[\x21-\x7e]+$/.test(method)) return mismatch();
  const params = isRecord(body.params) ? body.params : {};
  const meta = isRecord(params._meta) ? params._meta : {};
  if (typeof meta[PROTOCOL_VERSION] !== "string") {
    return { modern: true, error: errorResponse(id, -32602, "Missing request metadata") };
  }
  if (version !== meta[PROTOCOL_VERSION]) return mismatch();
  if (method === "tools/call" || method === "prompts/get" || method === "resources/read") {
    if (!nameMatches(name, method === "resources/read" ? params.uri : params.name)) return mismatch();
  } else if (name !== undefined) {
    return mismatch();
  }
  return { modern: true };
}

export function mcpHttpStatus(response: JsonRpcResponse, binding: Binding): number {
  if (!binding.modern || !response.error) return 200;
  if (response.error.code === -32601) return 404;
  return response.error.code === -32603 ? 500 : 400;
}
