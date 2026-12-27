import type { AgentInstallApplyResponse } from "./types.ts";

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
  reconnect: ["请核对变更后的配置并重试，在相关客户端重新连接 Savalet MCP。",
    "Check the new configuration and retry, then reconnect Savalet MCP in the affected clients."],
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
export type McpCheck = { ok: true; duration: number; reduced?: true } | Failure;

export function readMcpCheck(value: unknown): McpCheck {
  if (value && typeof value === "object") {
    const { ok, stage, code, duration_ms, warning } = value as Record<string, unknown>;
    if (ok === true && stage === "ready" && code === "OK" &&
        (warning === undefined || warning === "SCOPE_REDUCED") &&
        typeof duration_ms === "number" && Number.isFinite(duration_ms) && duration_ms >= 0) {
      return { ok, duration: Math.round(duration_ms), ...(warning ? { reduced: true } : {}) };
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
  if (result.ok && result.reduced) return en
    ? `New process · ${result.duration} ms. Retrieval works, but some configured scopes are unavailable. Check workspace access and reconnect Savalet MCP.`
    : `新进程检索可用 · ${result.duration} ms。部分配置的范围不可用。请核对工作区授权，再重新连接 Savalet MCP。`;
  if (result.ok) return en
    ? `Local MCP check passed · ${result.duration} ms. Only a new process was tested. After updates, permission changes or persistent errors, reconnect Savalet MCP in the affected clients.`
    : `本机 MCP 自检通过 · ${result.duration} ms。仅检查新进程。升级、更改授权后或仍有报错时，请在相关客户端重新连接 Savalet MCP。`;
  const stage = stages[result.stage];
  const hint = advice[result.hint];
  const scope = result.stage === "request" ? "" : en ? " This check only tests a new process." : "仅检查新进程。";
  return (en ? `${stage[1]} failed (${result.code}). ${hint[1]}` : `${stage[0]}失败（${result.code}）。${hint[0]}`) + scope;
}

// A DSH patch can carry only a skill. Check the requested components as
// well as the files actually changed, including partial success.
export function changedMcp(result: AgentInstallApplyResponse, requested: boolean) {
  return result.applied.some(item => item.action !== "unchanged" && item.action !== "error" &&
    (item.component === "mcp" || item.component === "prefs" || (item.component === "patch" && requested)));
}

export function connectionNextStep(removing: boolean, en: boolean) {
  if (removing) return en
    ? "Close any old Savalet MCP connections in the updated clients. Fully quit and reopen those clients if needed, then verify the removed services are gone."
    : "请在配置已更新的客户端断开旧的 Savalet MCP 连接。必要时完全退出并重开客户端，确认已移除的服务不再可用。";
  return en
    ? "Reconnect Savalet MCP in each updated client to load the new permissions. If needed, save your work and fully quit and reopen the client."
    : "请在配置已更新的客户端重新连接 Savalet MCP，让新授权生效。没有重连入口时，请保存工作，完全退出并重开客户端。";
}
