import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type {
  Evidence,
  EvidenceLocator,
  PolicyDecision,
  PolicyReasonCode,
  RequestContext,
  SavaletdClient,
} from "@savalet/contracts";
import { createHttpSavaletdClient } from "@savalet/contracts";
import { AuditTrail, evaluatePolicy, redactText } from "@savalet/policy-core";
import type { UserProfileService } from "@savalet/profile-user";

/**
 * Savalet 只读 MCP（模型上下文协议）服务端。
 *
 * 传输：标准输入/输出、按换行分隔的 JSON-RPC 2.0。
 * 安全边界：首版只暴露 3 个只读工具；不存在写入、删除或 Shell 工具。
 * 所有检索都使用服务端配置的允许作用域，忽略调用方自行传入的 `visible_scopes`。
 */

export const APP_MCP_SERVER_NAME = "@savalet/app-mcp-server";
export const MCP_SERVER_VERSION = "0.1.0";
export const MCP_DEFAULT_PROTOCOL_VERSION = "2024-11-05";

export const MCP_SUPPORTED_PROTOCOL_VERSIONS = [
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
] as const;

export const MCP_READ_ONLY_TOOL_NAMES = [
  "savalet_get_user_profile",
  "savalet_search_evidence",
  "savalet_slice_evidence",
] as const;

export type McpReadOnlyToolName = (typeof MCP_READ_ONLY_TOOL_NAMES)[number];

export interface McpToolDefinition {
  name: McpReadOnlyToolName;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    openWorldHint: false;
    idempotentHint: boolean;
  };
}

export interface McpServerOptions {
  ipc: SavaletdClient;
  /** 可选的局部用户画像服务；未提供时画像工具返回明确错误，不影响其余只读能力。 */
  profile_user?: UserProfileService;
  /** 服务端配置的允许作用域，调用方不能扩大。 */
  allowed_scopes: readonly string[];
  user_id?: string;
  audit?: AuditTrail;
  now?: () => number;
}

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
  isError?: boolean;
}

export interface McpServer {
  listTools(): McpToolDefinition[];
  handleLine(line: string): Promise<string | null>;
  handleMessage(message: unknown): Promise<JsonRpcResponse | null>;
}

const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const DOC_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const SCOPE_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_EVIDENCE_CHARS = 4000;
const MAX_SLICE_LINES = 400;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorResponse(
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

function normalizeAllowedScopes(scopes: readonly string[]): string[] {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new Error("MCP 服务端至少需要一个允许作用域");
  }
  const result: string[] = [];
  for (const scope of scopes) {
    if (typeof scope !== "string" || !SCOPE_PATTERN.test(scope)) {
      throw new Error(`MCP 允许作用域不合法：${String(scope)}`);
    }
    if (!result.includes(scope)) result.push(scope);
  }
  return result;
}

function isAbsoluteLikePath(value: string): boolean {
  return (
    value.startsWith("/") ||
    value.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith("~") ||
    value.toLowerCase().startsWith("file:")
  );
}

function safeText(value: unknown, maxChars = MAX_EVIDENCE_CHARS): string {
  if (typeof value !== "string") return "";
  const limited = value.length > maxChars ? `${value.slice(0, maxChars)}\n…[truncated]` : value;
  return redactText(limited);
}

function safeLocator(locator: EvidenceLocator | undefined): Record<string, unknown> {
  if (!isRecord(locator)) return {};
  const result: Record<string, unknown> = {};
  if (typeof locator.workspace_id === "string" && WORKSPACE_ID_PATTERN.test(locator.workspace_id)) {
    result.workspace_id = locator.workspace_id;
  }
  if (typeof locator.path === "string" && !isAbsoluteLikePath(locator.path)) {
    result.path = redactText(locator.path);
  }
  if (typeof locator.start_line === "number") result.start_line = locator.start_line;
  if (typeof locator.end_line === "number") result.end_line = locator.end_line;
  if (typeof locator.url === "string" && /^https?:\/\//i.test(locator.url)) {
    result.url = locator.url;
  }
  return result;
}

function sanitizeEvidence(evidence: Evidence): Record<string, unknown> {
  return {
    evidence_id: evidence.evidence_id,
    doc_id: evidence.doc_id,
    source_type: evidence.source_type,
    source_id: typeof evidence.source_id === "string" ? safeText(evidence.source_id, 256) : "",
    title: safeText(evidence.title, 300),
    locator: safeLocator(evidence.locator),
    text: safeText(evidence.text),
    content_version:
      typeof evidence.content_version === "string" ? safeText(evidence.content_version, 128) : "",
    visibility: evidence.visibility,
    score: typeof evidence.score === "number" ? evidence.score : null,
  };
}

function isUsableEvidence(value: unknown, scopes: readonly string[]): value is Evidence {
  if (!isRecord(value)) return false;
  return (
    typeof value.evidence_id === "string" &&
    typeof value.doc_id === "string" &&
    typeof value.visibility === "string" &&
    scopes.includes(value.visibility) &&
    value.source_type !== "web"
  );
}

function textResult(payload: unknown, isError = false): McpToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  };
}

function toolError(reason: PolicyReasonCode | string, message?: string): McpToolCallResult {
  return textResult(
    { error: reason, ...(message ? { message } : {}) },
    true,
  );
}

function stringArg(
  args: Record<string, unknown>,
  field: string,
  options: { required?: boolean; min?: number; max?: number; pattern?: RegExp } = {},
): string | null | undefined {
  const value = args[field];
  if (value === undefined || value === null) {
    return options.required ? null : undefined;
  }
  if (typeof value !== "string") return null;
  const min = options.min ?? 0;
  const max = options.max ?? 4096;
  if (value.length < min || value.length > max) return null;
  if (/\u0000/.test(value)) return null;
  if (options.pattern && !options.pattern.test(value)) return null;
  return value;
}

function integerArg(
  args: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
): number | null | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return null;
  }
  return value;
}

function booleanArg(args: Record<string, unknown>, field: string): boolean {
  return args[field] === true;
}

const TOOL_DEFINITIONS: readonly McpToolDefinition[] = Object.freeze([
  Object.freeze({
    name: "savalet_get_user_profile",
    description:
      "读取或合并导出指定作用域的局部用户画像（只读）。公开访客数据永远不会通过本工具暴露。",
    inputSchema: {
      type: "object",
      properties: {
        scope_filter: {
          type: "array",
          items: { type: "string", maxLength: 128 },
          maxItems: 50,
        },
        include_drafts: { type: "boolean" },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true as const,
      destructiveHint: false as const,
      openWorldHint: false as const,
      idempotentHint: true,
    },
  }),
  Object.freeze({
    name: "savalet_search_evidence",
    description:
      "在服务端允许作用域内检索证据片段（只读）。调用方不能通过参数扩大可见范围。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: 500 },
        workspace_id: { type: "string", maxLength: 128 },
        mode: { type: "string", enum: ["hybrid", "lexical", "vector"] },
        top_k: { type: "integer", minimum: 1, maximum: 20 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true as const,
      destructiveHint: false as const,
      openWorldHint: false as const,
      idempotentHint: false,
    },
  }),
  Object.freeze({
    name: "savalet_slice_evidence",
    description:
      "按 doc_id 与行号范围读取证据原文片段（只读，保留行号定位，不返回服务器绝对路径）。",
    inputSchema: {
      type: "object",
      properties: {
        doc_id: { type: "string", minLength: 1, maxLength: 128 },
        start_line: { type: "integer", minimum: 1 },
        end_line: { type: "integer", minimum: 1 },
      },
      required: ["doc_id"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true as const,
      destructiveHint: false as const,
      openWorldHint: false as const,
      idempotentHint: false,
    },
  }),
]);

/**
 * 创建纯函数式 MCP 处理器，便于单元测试与 stdio 适配。
 */
export function createMcpServer(options: McpServerOptions): McpServer {
  if (!options || !options.ipc) {
    throw new Error("MCP 服务端需要 ipc 客户端");
  }
  const allowedScopes = normalizeAllowedScopes(options.allowed_scopes);
  const clock = options.now ?? Date.now;
  const audit = options.audit;
  const userId =
    typeof options.user_id === "string" && options.user_id.length > 0
      ? options.user_id
      : "owner";

  function contextFor(toolName: string): RequestContext {
    return {
      request_id: `mcp_${randomUUID()}`,
      session_id: "mcp:stdio",
      message: toolName,
      received_at: new Date(clock()).toISOString(),
      viewer: {
        role: "owner",
        user_id: userId,
        visible_scopes: [...allowedScopes],
      },
      location: { kind: "local" },
    };
  }

  function policy(
    ctx: RequestContext,
    action: Parameters<typeof evaluatePolicy>[1],
    target: Parameters<typeof evaluatePolicy>[2] = {},
  ): PolicyDecision {
    const decision = evaluatePolicy(ctx, action, target);
    audit?.record(ctx, action, target, decision);
    return decision;
  }

  function listTools(): McpToolDefinition[] {
    return TOOL_DEFINITIONS.map((tool) => ({
      ...tool,
      inputSchema: structuredClone(tool.inputSchema),
      annotations: { ...tool.annotations },
    }));
  }

  async function searchEvidence(
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const query = stringArg(args, "query", { required: true, min: 1, max: 500 });
    if (typeof query !== "string") return toolError("INVALID_ARGUMENTS");
    const workspaceId = stringArg(args, "workspace_id", {
      max: 128,
      pattern: WORKSPACE_ID_PATTERN,
    });
    if (workspaceId === null) return toolError("INVALID_ARGUMENTS");
    const topKValue = integerArg(args, "top_k", 1, 20);
    if (topKValue === null) return toolError("INVALID_ARGUMENTS");
    const topK = topKValue ?? 5;
    const mode =
      args.mode === "lexical" || args.mode === "vector" || args.mode === "hybrid"
        ? args.mode
        : args.mode === undefined
          ? "hybrid"
          : null;
    if (mode === null) return toolError("INVALID_ARGUMENTS");

    const ctx = contextFor("savalet_search_evidence");
    const decision = policy(ctx, "knowledge.search");
    if (!decision.allowed) return toolError(decision.reason_code);

    try {
      const result = await options.ipc.searchIndex({
        visible_scopes: allowedScopes,
        ...(workspaceId ? { workspace_id: workspaceId } : {}),
        query,
        mode,
        top_k: topK,
      });
      const hits = (Array.isArray(result.hits) ? result.hits : [])
        .filter((hit) => isUsableEvidence(hit, allowedScopes))
        .map((hit) => sanitizeEvidence(hit));
      return textResult({ hits, count: hits.length, visible_scopes: allowedScopes });
    } catch {
      return toolError("TOOL_EXECUTION_FAILED");
    }
  }

  async function sliceEvidence(
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const docId = stringArg(args, "doc_id", {
      required: true,
      min: 1,
      max: 128,
      pattern: DOC_ID_PATTERN,
    });
    if (typeof docId !== "string") return toolError("INVALID_ARGUMENTS");
    const startValue = integerArg(args, "start_line", 1, 1_000_000);
    const endValue = integerArg(args, "end_line", 1, 1_000_000);
    if (startValue === null || endValue === null) return toolError("INVALID_ARGUMENTS");
    const startLine = startValue ?? 1;
    const endLine = endValue ?? startLine + 79;
    if (endLine < startLine) return toolError("INVALID_ARGUMENTS");
    if (endLine - startLine + 1 > MAX_SLICE_LINES) {
      return toolError("INVALID_ARGUMENTS", `单次最多读取 ${MAX_SLICE_LINES} 行`);
    }

    const ctx = contextFor("savalet_slice_evidence");
    const decision = policy(ctx, "knowledge.slice");
    if (!decision.allowed) return toolError(decision.reason_code);

    try {
      const result = await options.ipc.sliceDocument({
        visible_scopes: allowedScopes,
        doc_id: docId,
        start_line: startLine,
        end_line: endLine,
      });
      if (!isUsableEvidence(result?.evidence, allowedScopes)) {
        return toolError("SCOPE_FORBIDDEN");
      }
      return textResult({
        evidence: sanitizeEvidence(result.evidence),
        truncated: result.truncated === true,
        ...(typeof result.next_cursor === "string" ? { next_cursor: result.next_cursor } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/SCOPE_FORBIDDEN/i.test(message)) return toolError("SCOPE_FORBIDDEN");
      if (/PATH_FORBIDDEN/i.test(message)) return toolError("PATH_FORBIDDEN");
      return toolError("TOOL_EXECUTION_FAILED");
    }
  }

  async function getUserProfile(
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const service = options.profile_user;
    if (!service) return toolError("PROFILE_SERVICE_UNAVAILABLE");

    let requested: string[] = [];
    if (args.scope_filter !== undefined) {
      if (!Array.isArray(args.scope_filter) || args.scope_filter.length > 50) {
        return toolError("INVALID_ARGUMENTS");
      }
      for (const scope of args.scope_filter) {
        if (
          typeof scope !== "string" ||
          !SCOPE_PATTERN.test(scope) ||
          !allowedScopes.includes(scope)
        ) {
          return toolError("SCOPE_FORBIDDEN");
        }
        if (!requested.includes(scope)) requested.push(scope);
      }
    }
    if (requested.length === 0) requested = [...allowedScopes];

    const ctx = contextFor("savalet_get_user_profile");
    for (const scope of requested) {
      const decision = policy(ctx, "profile.user.read", { scope });
      if (!decision.allowed) return toolError(decision.reason_code);
    }

    try {
      const exported = await service.exportProfile(ctx, {
        scope_filter: requested,
        include_drafts: booleanArg(args, "include_drafts"),
      });
      return textResult(exported);
    } catch {
      return toolError("PROFILE_EXPORT_FAILED");
    }
  }

  async function callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    switch (name) {
      case "savalet_get_user_profile":
        return getUserProfile(args);
      case "savalet_search_evidence":
        return searchEvidence(args);
      case "savalet_slice_evidence":
        return sliceEvidence(args);
      default:
        // 只读白名单之外的工具不存在，包括 local_notes.write 等写入能力。
        return toolError("ACTION_FORBIDDEN");
    }
  }

  async function dispatch(message: unknown): Promise<JsonRpcResponse | null> {
    if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return errorResponse(null, -32600, "Invalid Request");
    }
    const hasId = Object.prototype.hasOwnProperty.call(message, "id");
    if (!hasId) return null; // 通知不需要响应，也不产生副作用。
    const rawId = message.id;
    if (rawId !== null && typeof rawId !== "string" && typeof rawId !== "number") {
      return errorResponse(null, -32600, "Invalid Request");
    }
    const id = rawId as string | number | null;
    const method = message.method;
    const params = isRecord(message.params) ? message.params : {};

    if (method === "initialize") {
      const requested =
        typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(
        requested,
      )
        ? requested
        : MCP_DEFAULT_PROTOCOL_VERSION;
      return resultResponse(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "savalet", version: MCP_SERVER_VERSION },
        instructions:
          "Savalet 首版 MCP 严格只读：仅提供局部用户画像、证据检索与行号切片。不会暴露写入、删除或 Shell 工具。",
      });
    }

    if (method === "ping") {
      return resultResponse(id, {});
    }

    if (method === "tools/list") {
      return resultResponse(id, { tools: listTools() });
    }

    if (method === "tools/call") {
      const name = typeof params.name === "string" ? params.name : "";
      if (!(MCP_READ_ONLY_TOOL_NAMES as readonly string[]).includes(name)) {
        return errorResponse(id, -32602, "Unknown tool");
      }
      const args = isRecord(params.arguments) ? params.arguments : {};
      const result = await callTool(name, args);
      return resultResponse(id, result);
    }

    return errorResponse(id, -32601, "Method not found");
  }

  const handleMessage = async (message: unknown): Promise<JsonRpcResponse | null> => {
    try {
      return await dispatch(message);
    } catch {
      return errorResponse(null, -32603, "Internal error");
    }
  };

  return {
    listTools,
    handleMessage,
    async handleLine(line: string): Promise<string | null> {
      if (typeof line !== "string" || line.trim().length === 0) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return JSON.stringify(errorResponse(null, -32700, "Parse error"));
      }
      if (Array.isArray(parsed)) {
        return JSON.stringify(errorResponse(null, -32600, "Invalid Request"));
      }
      const response = await handleMessage(parsed);
      return response ? JSON.stringify(response) : null;
    },
  };
}

export interface McpStdioIo {
  input: Readable;
  output: Writable;
}

/**
 * 标准 MCP stdio 运行器：逐行读取 JSON-RPC，逐行写回响应。
 * stdout 只用于协议消息；诊断信息必须写到 stderr。
 */
export async function runStdioServer(
  options: McpServerOptions,
  io: McpStdioIo = { input: process.stdin, output: process.stdout },
): Promise<void> {
  const server = createMcpServer(options);
  const reader = createInterface({ input: io.input, crlfDelay: Infinity });
  let chain = Promise.resolve();
  const closed = new Promise<void>((resolve) => {
    reader.on("close", () => resolve());
  });
  reader.on("line", (line) => {
    chain = chain.then(async () => {
      const response = await server.handleLine(line);
      if (response) {
        io.output.write(`${response}\n`);
      }
    });
  });
  await closed;
  await chain;
}

export interface McpEnvOptions {
  ipc_endpoint: string;
  allowed_scopes: string[];
  user_id: string;
  profile_storage_path: string | null;
}

export function loadMcpEnvOptions(
  env: Record<string, string | undefined> = process.env,
): McpEnvOptions {
  const endpoint = env.SAVALET_IPC_ENDPOINT ?? "http://127.0.0.1:8788";
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error("SAVALET_IPC_ENDPOINT 必须是合法 URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("SAVALET_IPC_ENDPOINT 只允许 http/https");
  }
  const scopes = (env.SAVALET_MCP_ALLOWED_SCOPES ?? "blog-public,global")
    .split(",")
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);
  return {
    ipc_endpoint: endpoint,
    allowed_scopes: scopes.length > 0 ? scopes : ["blog-public"],
    user_id: env.SAVALET_MCP_USER_ID ?? "owner",
    profile_storage_path:
      env.SAVALET_PROFILE_USER_PATH ??
      resolve(process.cwd(), ".savalet/data/user-profile.json"),
  };
}

/**
 * 生产入口：从环境变量读取 IPC 地址与允许作用域，按需动态加载画像服务。
 * 若第二波次画像实现尚未提供工厂，画像工具会安全返回 PROFILE_SERVICE_UNAVAILABLE。
 */
export async function main(
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const config = loadMcpEnvOptions(env);
  const ipc = createHttpSavaletdClient(config.ipc_endpoint);
  let profileUser: UserProfileService | undefined;
  if (config.profile_storage_path) {
    try {
      const module = (await import("@savalet/profile-user")) as Record<string, unknown>;
      const factory = module.createUserProfileService;
      if (typeof factory === "function") {
        profileUser = (factory as (options: { storage_path: string }) => UserProfileService)({
          storage_path: config.profile_storage_path,
        });
      }
    } catch {
      profileUser = undefined;
    }
  }
  await runStdioServer({
    ipc,
    allowed_scopes: config.allowed_scopes,
    user_id: config.user_id,
    ...(profileUser ? { profile_user: profileUser } : {}),
    audit: new AuditTrail({ max_entries: 1000 }),
  });
}
