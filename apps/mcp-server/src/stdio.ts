import { McpScopeError, stdioBinding } from "./config.ts";
import { createMcpEndpoint, serveStdio, toolError, type McpStdioIo } from "./protocol.ts";
import { createToolCatalog, MCP_READ_ONLY_TOOL_NAMES, type McpServerOptions } from "./tool-catalog.ts";

/** 支持短命探测进程。初始化、发现和列工具都不打开 SQLite，也不读取偏好或模型配置。 */
export async function main(
  env: Record<string, string | undefined> = process.env,
  preferencesOnly = false,
  feedbackClient?: McpServerOptions["feedback_client"],
  io?: McpStdioIo,
  entry?: URL,
  checkAccess = false,
): Promise<void> {
  const { config, current } = stdioBinding(env, entry);
  const catalog = createToolCatalog({
    allowed_scopes: config.allowed_scopes,
    role: config.user_id === "owner" ? "owner" : "guest",
    preferences_only: preferencesOnly,
    feedback_client: feedbackClient,
  });
  // Only the self-check needs a distinct diagnosis for an empty effective
  // grant. Ordinary guest connections continue to advertise no private tools.
  if (checkAccess && catalog.allowedScopes.length === 0) throw new McpScopeError();
  let runtime: ReturnType<typeof import("./tools.ts").openStdioTools> | undefined;
  const reconnect = () => toolError("MCP_RESTART_REQUIRED",
    "Savalet 已更新或原接入配置不再有效。请核对配置，在外部客户端重新连接 Savalet MCP。");
  const endpoint = createMcpEndpoint(catalog, async (name, args, signal) => {
    if (!current()) return reconnect();
    if (!runtime) {
      const tools = await import("./tools.ts").catch(() => undefined);
      signal?.throwIfAborted();
      if (!current()) return reconnect();
      if (!tools) return toolError("MCP_RUNTIME_UNAVAILABLE", "请核对本机 Savalet 的安装和运行环境。");
      try {
        runtime ??= tools.openStdioTools(config, catalog, preferencesOnly, env, current);
      } catch (error) {
        return toolError(tools.knowledgeFailureCode(error));
      }
    }
    const result = await runtime.execute(name, args, signal);
    // A permission change while a slow read was in flight invalidates its
    // contents. Never replace a completed write acknowledgement this way.
    if ((MCP_READ_ONLY_TOOL_NAMES as readonly string[]).includes(name) && !current()) return reconnect();
    return result;
  }, { current, reportReducedScope: checkAccess && !!config.scope_reduced });
  try {
    await serveStdio(endpoint, io);
  } finally {
    runtime?.close();
  }
}
