/** 同一工具集服务 HTTP 和 stdio。可执行入口直接从 stdio.ts 加载轻量协议层。 */
export {
  APP_MCP_SERVER_NAME, MCP_DEFAULT_PROTOCOL_VERSION, MCP_SERVER_VERSION, MCP_CURRENT_PROTOCOL_VERSION,
  MCP_CURRENT_PROTOCOL_VERSION as MCP_STDIO_PROTOCOL_VERSION,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  type JsonRpcErrorObject, type JsonRpcResponse, type McpServer, type McpStdioIo, type McpToolCallResult,
} from "./protocol.ts";
export {
  MCP_ANNOTATION_TOOL_NAME, MCP_DRAFT_TOOL_NAME, MCP_READ_ONLY_TOOL_NAMES, MCP_TOOL_NAMES,
  type McpReadOnlyToolName, type McpServerOptions, type McpToolDefinition, type McpToolName,
} from "./tool-catalog.ts";
export { loadMcpEnvOptions, type McpEnvOptions } from "./config.ts";
export { createMcpServer, runStdioServer } from "./tools.ts";
export { main } from "./stdio.ts";

export {
  buildContextBrief,
  ContextBriefError,
  CONTEXT_BRIEF_SCHEMA_VERSION,
  CONTEXT_BRIEF_DEFAULT_MAX_CHARS,
  CONTEXT_BRIEF_DEFAULT_MAX_EVIDENCE,
  CONTEXT_BRIEF_MAX_CHARS,
  CONTEXT_BRIEF_MAX_EVIDENCE,
  CONTEXT_BRIEF_MIN_CHARS,
  estimateBriefTokens,
} from "./brief.ts";
export type { ContextBriefErrorCode, ContextBriefOptions } from "./brief.ts";

export {
  CONTEXT_BRIEF_HTTP_DEFAULT_PATH,
  CONTEXT_BRIEF_HTTP_MAX_BODY_BYTES,
  MCP_HTTP_DEFAULT_MAX_BODY_BYTES,
  MCP_HTTP_DEFAULT_PATH,
  createContextBriefHttpHandler,
  createMcpHttpHandler,
} from "./http-handler.ts";
export type {
  ContextBriefHttpHandlerOptions,
  McpHttpAuthContext,
  McpHttpAuthenticator,
  McpHttpHandler,
  McpHttpHandlerOptions,
  McpHttpTelemetryRecord,
} from "./http-handler.ts";
