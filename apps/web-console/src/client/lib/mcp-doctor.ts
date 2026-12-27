const stages = {
  startup: ["启动", "Startup"],
  initialize: ["初始化", "Initialization"],
  ping: ["连通性检查", "Ping"],
  tools: ["工具发现", "Tool discovery"],
  brief: ["简报检索", "Brief retrieval"],
  search: ["证据检索", "Evidence search"],
  shutdown: ["关闭进程", "Shutdown"],
  request: ["自检请求", "Check request"],
} as const;

const advice = {
  launch: ["请检查本机 Savalet 安装和启动配置。", "Check the local Savalet installation and launch settings."],
  version: ["请确认客户端和服务端版本兼容。", "Check that the client and server versions are compatible."],
  index: ["请检查本机知识库是否已建立索引且可读取。", "Check that the local library is indexed and readable."],
  access: ["请核对本机知识库的访问授权。", "Check access to the local library."],
  owner: ["请使用本机主人账户重新登录。", "Sign in as the local owner."],
  service: ["请检查本机服务和连接设置。", "Check the local service and connection settings."],
  reconnect: ["请核对更新或配置变更，然后在外部客户端重新连接 Savalet MCP。",
    "Check for an update or configuration change, then reconnect Savalet MCP in the external client."],
  busy: ["索引正忙，请稍后重试。", "The index is busy. Try again shortly."],
  rate: ["请求过于频繁，请稍后重试。", "Too many requests. Try again shortly."],
  size: ["返回内容过大，请缩小查询范围。", "The result is too large. Narrow your query."],
  retry: ["请稍后重试。", "Try again shortly."],
} as const;

// Only known diagnostic codes may reach the page. Server details can contain
// paths, credentials or private tool output, even on a successful HTTP request.
const codes = {
  START_FAILED: "launch", EARLY_EXIT: "launch", TIMEOUT: "retry", PROTOCOL_ERROR: "version",
  MISSING_TOOL: "version", OUTPUT_LIMIT: "version", SHUTDOWN_FAILED: "retry",
  AUTH_REQUIRED: "access", ACTION_FORBIDDEN: "access", SCOPE_FORBIDDEN: "access", PATH_FORBIDDEN: "access",
  INVALID_BASE_URL: "service", SQLITE_UNAVAILABLE: "index", SQLITE_READ_ERROR: "index",
  IPC_TIMEOUT: "retry", IPC_NETWORK_ERROR: "service", IPC_HTTP_ERROR: "service", IPC_PROTOCOL_ERROR: "version",
  INVALID_ARGUMENTS: "version", TOOL_EXECUTION_FAILED: "retry",
  MCP_RESTART_REQUIRED: "reconnect", MCP_RUNTIME_UNAVAILABLE: "launch", MCP_RESULT_TOO_LARGE: "size",
  SQLITE_BUSY: "busy", RATE_LIMITED: "rate",
} as const;

type Failure = { ok: false; stage: keyof typeof stages; code: string; hint: keyof typeof advice };
export type McpCheck = { ok: true; duration: number } | Failure;

export function readMcpCheck(value: unknown): McpCheck {
  if (value && typeof value === "object") {
    const { ok, stage, code, duration_ms } = value as Record<string, unknown>;
    if (ok === true && stage === "ready" && code === "OK" &&
        typeof duration_ms === "number" && Number.isFinite(duration_ms) && duration_ms >= 0) {
      return { ok, duration: Math.round(duration_ms) };
    }
    if (ok === false && typeof stage === "string" && stage !== "request" && Object.hasOwn(stages, stage) &&
        typeof code === "string" && Object.hasOwn(codes, code)) {
      return { ok, stage: stage as keyof typeof stages, code, hint: codes[code as keyof typeof codes] };
    }
  }
  return { ok: false, stage: "request", code: "INVALID_RESPONSE", hint: "version" };
}

export function mcpCheckUnavailable(status: number): Failure {
  const stage = "request";
  if (status === 401 || status === 403) {
    return { ok: false, stage, code: status === 401 ? "AUTH_REQUIRED" : "ACTION_FORBIDDEN", hint: "owner" };
  }
  if (status === 404) return { ok: false, stage, code: "UNAVAILABLE", hint: "version" };
  if (status === 429) return { ok: false, stage, code: "RATE_LIMITED", hint: "rate" };
  if (status === 408 || status === 504) return { ok: false, stage, code: "TIMEOUT", hint: "retry" };
  return { ok: false, stage, code: status ? "REQUEST_FAILED" : "NETWORK_ERROR", hint: "service" };
}

export function mcpCheckText(result: McpCheck, en: boolean) {
  if (result.ok) return en
    ? `Local MCP check passed · ${result.duration} ms. This tests a new process. If your agent still fails, reconnect Savalet MCP there.`
    : `本机 MCP 自检通过 · ${result.duration} ms。仅检查新进程。若外部 Agent 仍报错，请在该客户端重新连接 Savalet MCP。`;
  const stage = stages[result.stage];
  const hint = advice[result.hint];
  return en ? `${stage[1]} failed (${result.code}). ${hint[1]}` : `${stage[0]}失败（${result.code}）。${hint[0]}`;
}
