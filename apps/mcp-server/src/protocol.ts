import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { PolicyReasonCode } from "@savalet/contracts";
import { MCP_READ_ONLY_TOOL_NAMES, MCP_TOOL_NAMES, type McpToolCatalog, type McpToolDefinition } from "./tool-catalog.ts";
import { protocolJson } from "./text.ts";

export const APP_MCP_SERVER_NAME = "@savalet/app-mcp-server";
export const MCP_SERVER_VERSION = "0.3.0";
export const MCP_DEFAULT_PROTOCOL_VERSION = "2024-11-05";
export const MCP_CURRENT_PROTOCOL_VERSION = "2026-07-28";
export const PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const STDIO_MAX_LINE_BYTES = 256 * 1024;
const MAX_READ_REPLY_BYTES = 1024 * 1024;

/** 仍通过 initialize 协商的旧版协议，两个传输均可用。 */
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = [
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
] as const;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export interface McpToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  /** 可选的结构化结果（MCP 2025-06-18）；文本内容仍保留可直接注入的 Markdown。 */
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface McpServer {
  listTools(): McpToolDefinition[];
  handleLine(line: string): Promise<string | null>;
  handleMessage(message: unknown, signal?: AbortSignal): Promise<JsonRpcResponse | null>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isRequestId(value: unknown): value is string | number {
  return typeof value === "string" || Number.isSafeInteger(value);
}

export function errorResponse(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

function resultResponse(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

export function textResult(payload: unknown, isError = false): McpToolCallResult {
  return {
    content: [{ type: "text", text: protocolJson(payload) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function toolError(reason: PolicyReasonCode | string, message?: string): McpToolCallResult {
  return textResult(
    { error: reason, ...(message ? { message } : {}) },
    true,
  );
}

export type ToolExecutor = (
  name: string, args: Record<string, unknown>, signal?: AbortSignal,
) => Promise<McpToolCallResult>;

export function isModernRequest(request: unknown): boolean {
  if (!isRecord(request)) return false;
  const meta = isRecord(request.params) && isRecord(request.params._meta) ? request.params._meta : {};
  return request.method === "server/discover" || Object.hasOwn(meta, PROTOCOL_VERSION) ||
    Object.hasOwn(meta, CLIENT_CAPABILITIES) || Object.hasOwn(meta, "io.modelcontextprotocol/clientInfo");
}

export function unsupportedVersion(id: string | number | null, requested: string): JsonRpcResponse {
  return errorResponse(id, -32022, "Unsupported protocol version", {
    requested, supported: [MCP_CURRENT_PROTOCOL_VERSION, ...MCP_SUPPORTED_PROTOCOL_VERSIONS],
  });
}

export function createMcpEndpoint(
  catalog: McpToolCatalog, callTool: ToolExecutor,
  binding?: { current: () => boolean; reportReducedScope?: boolean },
): McpServer {
  const { instructions, listTools } = catalog;
  // Match the advertised fields. An unrecognized filter must never be
  // discarded, especially on the profile tool where {} means a full export.
  const readFields = new Map(listTools().filter(tool => tool.annotations.readOnlyHint)
    .map(tool => [tool.name as string, new Set(Object.keys(tool.inputSchema.properties as object))] as const));
  async function dispatch(message: unknown, signal?: AbortSignal): Promise<JsonRpcResponse | null> {
    if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return errorResponse(null, -32600, "Invalid Request");
    }
    if (!Object.hasOwn(message, "id")) return null;
    const { id, method } = message;
    if (!isRequestId(id)) return errorResponse(null, -32600, "Invalid Request");
    if (message.params !== undefined && !isRecord(message.params)) {
      return errorResponse(id, -32602, "Invalid params");
    }
    const params = message.params ?? {};
    const meta = isRecord(params._meta) ? params._meta : {};
    const modern = isModernRequest(message);
    if (modern) {
      const version = meta[PROTOCOL_VERSION];
      if (typeof version !== "string" || !isRecord(meta[CLIENT_CAPABILITIES])) {
        return errorResponse(id, -32602, "Missing or invalid request metadata");
      }
      if (version !== MCP_CURRENT_PROTOCOL_VERSION) return unsupportedVersion(id, version);
    }
    const describing = method === "server/discover" || method === "tools/list";
    if ((describing || (method === "initialize" && !modern)) && binding && !binding.current()) {
      return errorResponse(id, -32001, "Savalet access or installation changed. Reconnect Savalet MCP.",
        { code: "MCP_RESTART_REQUIRED" });
    }
    const serverInfo = { name: "savalet", version: MCP_SERVER_VERSION };
    const complete = (result: object) => resultResponse(id, modern
      ? {
        ...result, resultType: "complete", _meta: {
          [SERVER_INFO]: serverInfo,
          ...(method === "tools/list" && binding?.reportReducedScope ? { "savalet.infinitescope.site/scopeReduced": true } : {}),
        },
        // Long-lived stdio bindings can be revoked in place. Never invite a
        // client to cache their old catalog across a permission change.
        ...(describing && !binding
          ? { ttlMs: 60_000, cacheScope: "private" } : {}),
      } : result);
    if (method === "server/discover") {
      return complete({
        supportedVersions: [MCP_CURRENT_PROTOCOL_VERSION, ...MCP_SUPPORTED_PROTOCOL_VERSIONS],
        capabilities: { tools: {} }, instructions,
      });
    }
    if (method === "initialize" && !modern) {
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested : MCP_DEFAULT_PROTOCOL_VERSION;
      return complete({ protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo, instructions });
    }
    if (method === "ping") return complete({});
    if (method === "tools/list") return complete({ tools: listTools() });
    if (method === "tools/call") {
      const name = typeof params.name === "string" ? params.name : "";
      if (!(MCP_TOOL_NAMES as readonly string[]).includes(name)) {
        return errorResponse(id, -32602, "Unknown tool");
      }
      if (params.arguments !== undefined && !isRecord(params.arguments)) {
        return errorResponse(id, -32602, "Invalid tool arguments");
      }
      if (!catalog.canCall(name)) return complete(toolError("ACTION_FORBIDDEN"));
      const { name: _name, _meta, arguments: nested, ...flat } = params;
      const fields = readFields.get(name);
      if (Object.keys(flat).length && (!fields || nested !== undefined)) {
        return complete(toolError("INVALID_ARGUMENTS", "请把工具参数放在同一个 arguments 对象中。"));
      }
      if (!fields) return complete(await callTool(name, params.arguments ?? {}, signal));
      const args = params.arguments ?? flat;
      for (const [key, value] of Object.entries(args)) {
        // Legacy clients sent visible_scopes. It is ignored, never an authorization source.
        if (key === "visible_scopes" && (name === "savalet_brief" || name === "savalet_search_evidence")) continue;
        if (!fields.has(key) || value === null) {
          return complete(toolError("INVALID_ARGUMENTS", "请核对工具参数名称，省略不需要的字段。"));
        }
      }
      const result = await callTool(name, args, signal);
      if (Buffer.byteLength(JSON.stringify(result)) > MAX_READ_REPLY_BYTES) {
        return complete(toolError("MCP_RESULT_TOO_LARGE", "返回内容过大，请缩小查询范围或分段读取。"));
      }
      return complete(result);
    }
    return errorResponse(id, -32601, "Method not found");
  }

  const handleMessage = async (message: unknown, signal?: AbortSignal): Promise<JsonRpcResponse | null> => {
    if (signal?.aborted) return null;
    try {
      const response = await dispatch(message, signal);
      return signal?.aborted ? null : response;
    } catch {
      const id = isRecord(message) && isRequestId(message.id) ? message.id : null;
      return signal?.aborted ? null : errorResponse(id, -32603, "Internal error");
    }
  };

  return {
    listTools,
    handleMessage,
    async handleLine(line: string): Promise<string | null> {
      const parsed = parseStdioMessage(line);
      if (!parsed) return null;
      const response = "error" in parsed ? parsed.error : await handleMessage(parsed.message);
      return response ? protocolJson(response) : null;
    },
  };
}

function parseStdioMessage(line: string): { message: unknown } | { error: JsonRpcResponse } | null {
  if (typeof line === "string" && Buffer.byteLength(line) > STDIO_MAX_LINE_BYTES) {
    return { error: errorResponse(null, -32600, "Request too large") };
  }
  if (typeof line !== "string" || !line.trim()) return null;
  try {
    return { message: JSON.parse(line.charCodeAt(0) === 0xfeff ? line.slice(1) : line) };
  } catch {
    return { error: errorResponse(null, -32700, "Parse error") };
  }
}

export interface McpStdioIo {
  input: Readable;
  output: Writable;
}

/**
 * 标准 MCP stdio 运行器：逐行读取 JSON-RPC，逐行写回响应。
 * stdout 只用于协议消息；诊断信息必须写到 stderr。
 */
export async function serveStdio(
  server: McpServer,
  io: McpStdioIo = { input: process.stdin, output: process.stdout },
): Promise<void> {
  const reader = createInterface({ input: io.input, crlfDelay: Infinity });
  let chain = Promise.resolve();
  let control = Promise.resolve();
  const reads = new Set<Promise<void>>();
  const closed = new Promise<void>((resolve) => {
    reader.on("close", () => resolve());
  });
  const pending = new Map<string | number, AbortController>();
  reader.on("line", (line) => {
    // 收到时解析，取消通知不能排在它要取消的慢查询之后。
    const parsed = parseStdioMessage(line);
    if (!parsed) return;
    const msg = "message" in parsed && isRecord(parsed.message) ? parsed.message : undefined;
    if (msg?.jsonrpc === "2.0" && !Object.hasOwn(msg, "id") && typeof msg.method === "string") {
      if (msg.method === "notifications/cancelled" && isRecord(msg.params) && isRequestId(msg.params.requestId)) {
        pending.get(msg.params.requestId)?.abort();
      }
      return;
    }
    const id = msg?.id;
    const duplicate = isRequestId(id) && pending.has(id);
    const controller = isRequestId(id) && !duplicate ? new AbortController() : undefined;
    if (controller && isRequestId(id)) pending.set(id, controller);
    const reply = async () => {
      try {
        const response = "error" in parsed ? parsed.error
          : duplicate ? errorResponse(null, -32600, "Duplicate request ID")
          : await server.handleMessage(parsed.message, controller?.signal);
        if (response && !controller?.signal.aborted) {
          io.output.write(protocolJson(response) + "\n");
        }
      } finally {
        if (controller && isRequestId(id)) pending.delete(id);
      }
    };
    // Discovery and liveness do not touch the tool runtime. Keep them
    // responsive while the knowledge backend is waiting for a response.
    if (typeof msg?.method === "string" && ["initialize", "server/discover", "ping", "tools/list"].includes(msg.method)) {
      control = control.then(reply);
      return;
    }
    const readOnly = msg?.method === "tools/call" && isRecord(msg.params) &&
      typeof msg.params.name === "string" && (MCP_READ_ONLY_TOOL_NAMES as readonly string[]).includes(msg.params.name);
    chain = chain.then(async () => {
      if (!readOnly) {
        // Writes are ordered barriers. Never overlap or replay them.
        await Promise.all(reads);
        return reply();
      }
      // Give pending cancellations a chance to arrive before opening a
      // second read. A slow call may finish later, identified by its RPC id.
      if (reads.size) await nextTurn();
      if (reads.size >= 2) await Promise.race(reads);
      const reading = reply().finally(() => reads.delete(reading));
      reads.add(reading);
    });
  });
  await closed;
  await Promise.all([chain, control]);
  await Promise.all(reads);
}
