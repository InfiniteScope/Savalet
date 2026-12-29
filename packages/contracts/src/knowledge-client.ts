import { createHttpSavaletdClient, IpcClientError, isLoopbackHost } from "./http-client.ts";
import {
  createSqliteReadonlySavaletdClient,
  type ResilientSavaletdClient,
  type SqliteReadonlyClientOptions,
} from "./sqlite-client.ts";
import type { DeploymentMode } from "./types.ts";

interface KnowledgeClientOptions extends SqliteReadonlyClientOptions {
  deployment: DeploymentMode;
  ipc_endpoint: string;
  env: Readonly<Record<string, string | undefined>>;
}

/**
 * 仅供已获准的本机 CLI / stdio 调用。常规配置里的回环端口属于启动器，
 * 独立进程不探测它。显式 IPC 绑定从首次请求起只走该通道，失败不换数据源。
 */
export function createLocalKnowledgeClient(options: KnowledgeClientOptions): ResilientSavaletdClient {
  const { env } = options;
  if (options.deployment !== "local" || env.SAVALET_SERVER_URL !== undefined ||
      env.SAVALET_CORE_ENDPOINT !== undefined || env.SAVALET_CORE_TOKEN !== undefined ||
      env.SAVALET_CORE_SCOPES !== undefined) {
    throw new IpcClientError("ACTION_FORBIDDEN", "当前接入不允许本机独立读取，请使用已授权服务的 MCP 或 Context API。");
  }

  const explicit = env.SAVALET_IPC_ENDPOINT;
  const token = env.SAVALET_IPC_TOKEN?.trim();
  if (token !== undefined && (!token || !explicit)) {
    throw new IpcClientError("AUTH_REQUIRED", "IPC 凭据缺少明确绑定的本机端点，请核对当前进程的 IPC 配置。");
  }
  const address = explicit ?? options.ipc_endpoint;
  const url = URL.parse(address);
  if (!url || !["http:", "https:"].includes(url.protocol) || !isLoopbackHost(url.hostname) ||
      url.username || url.password || url.search || url.hash || !/^\/(?:ipc\/v1\/?)?$/.test(url.pathname)) {
    throw new IpcClientError("INVALID_BASE_URL", "知识库 IPC 只允许本机回环地址和 /ipc/v1 路径。");
  }
  if (explicit === undefined) {
    return { ...createSqliteReadonlySavaletdClient(options), lastMode: () => "sqlite_readonly" };
  }

  // 只用当前进程显式绑定的地址与 IPC 凭据。禁止使用配置文件地址承接环境中的密钥。
  const ipc = createHttpSavaletdClient(url.href, {
    timeout_ms: 2500,
    ...(token ? { auth_token: token } : {}),
    ...(options.fetch_impl ? { fetch_impl: options.fetch_impl } : {}),
  });
  return {
    lastMode: () => "daemon",
    health: ipc.health,
    listCatalog: ipc.listCatalog,
    ...(ipc.workspaceActivity ? { workspaceActivity: ipc.workspaceActivity } : {}),
    ...(ipc.catalogSummary ? { catalogSummary: ipc.catalogSummary } : {}),
    recentChanges: ipc.recentChanges,
    searchIndex: ipc.searchIndex,
    sliceDocument: ipc.sliceDocument,
    async scanWorkspace() { throw new IpcClientError("ACTION_FORBIDDEN", "知识库只读入口不允许扫描。"); },
    async checkPath() { return { allowed: false, reason_code: "ACTION_FORBIDDEN" }; },
  };
}
