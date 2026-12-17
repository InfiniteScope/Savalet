import { loadMcpEnvOptions } from "./config.ts";
import { createMcpEndpoint, serveStdio, type McpStdioIo } from "./protocol.ts";
import { createToolCatalog, type McpServerOptions } from "./tool-catalog.ts";

/** 支持短命探测进程。初始化、发现和列工具都不打开 SQLite，也不读取偏好或模型配置。 */
export async function main(
  env: Record<string, string | undefined> = process.env,
  preferencesOnly = false,
  feedbackClient?: McpServerOptions["feedback_client"],
  io?: McpStdioIo,
): Promise<void> {
  const config = loadMcpEnvOptions(env);
  const catalog = createToolCatalog({
    allowed_scopes: config.allowed_scopes,
    preferences_only: preferencesOnly,
    feedback_client: feedbackClient,
  });
  let runtime: ReturnType<typeof import("./tools.ts").openStdioTools> | undefined;
  const endpoint = createMcpEndpoint(catalog, async (name, args, signal) => {
    if (!runtime) {
      const { openStdioTools } = await import("./tools.ts");
      signal?.throwIfAborted();
      runtime = openStdioTools(config, catalog, preferencesOnly);
    }
    return runtime.execute(name, args, signal);
  });
  try {
    await serveStdio(endpoint, io);
  } finally {
    runtime?.close();
  }
}
