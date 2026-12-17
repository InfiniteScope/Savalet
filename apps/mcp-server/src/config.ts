import { existsSync, readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SqliteEmbeddingEndpoint } from "@savalet/contracts";
import { isRecord } from "./protocol.ts";
import { SCOPE_PATTERN } from "./tool-catalog.ts";

export interface McpEnvOptions {
  ipc_endpoint: string;
  sqlite_path: string;
  embedding: SqliteEmbeddingEndpoint | null;
  allowed_scopes: string[];
  user_id: string;
  profile_storage_path: string | null;
}

/**
 * 推导 Savalet 仓库根目录：优先 `SAVALET_HOME` 或 `SAVALET_CONFIG` 所在仓库，
 * 其次按当前模块路径（`apps/mcp-server/src/config.ts` -> 上溯三级）定位，
 * 绝不把外部 Agent 的工作目录（`process.cwd()`）误当成 Savalet 数据目录。
 */
function resolveSavaletRootDir(env: Record<string, string | undefined>): string {
  const explicitHome = env.SAVALET_HOME?.trim();
  if (explicitHome) return resolve(explicitHome);
  const explicitConfig = env.SAVALET_CONFIG?.trim();
  if (explicitConfig) {
    const abs = resolve(explicitConfig);
    const parent = dirname(abs);
    if (parent.toLowerCase().endsWith("\\config") || parent.toLowerCase().endsWith("/config")) {
      return dirname(parent);
    }
    return parent;
  }
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  return resolve(moduleDir, "../../..");
}

interface DiscoveredLocalConfig {
  ipc_endpoint?: string;
  sqlite_path: string;
  data_dir: string;
  allowed_scopes: string[];
  profile_storage_path?: string;
}

/** 从本机 `<data_dir>/models.json` 读取回环 Ollama/OpenAI 兼容 Embedding 端点，绝不读取远端 API Key。 */
function discoverLoopbackEmbedding(dataDirPath: string): SqliteEmbeddingEndpoint | null {
  const modelsPath = resolve(dataDirPath, "models.json");
  if (!existsSync(modelsPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(modelsPath, "utf8")) as Record<string, unknown>;
    const emb = isRecord(raw.embedding) ? raw.embedding : null;
    if (!emb || emb.protocol !== "openai") return null;
    const baseUrl = typeof emb.base_url === "string" ? emb.base_url.trim() : "";
    const model = typeof emb.model_id === "string" ? emb.model_id.trim() : "";
    if (!baseUrl || !model) return null;
    const parsed = new URL(baseUrl);
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const isLoopback =
      host === "localhost" || host === "::1" || (isIPv4(host) && host.startsWith("127."));
    if (!isLoopback || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return null;
    const clean = baseUrl.replace(/\/+$/, "");
    const url = /\/(?:embeddings|api\/embed(?:dings)?)$/i.test(clean)
      ? clean
      : `${clean}/embeddings`;
    return { url, model, timeout_ms: 1500 };
  } catch {
    return null;
  }
}

/**
 * 轻量解析 Savalet 本地 YAML（仅抽取 ipc.endpoint、storage.data_dir/sqlite_path 与 workspaces 作用域，
 * 绝不读取密钥或依赖外部 YAML 库），让 stdio 模式在不同项目目录下、甚至未启动 savaletd 时也能开箱即用。
 */
function discoverLocalMcpConfig(
  savaletRoot: string,
  env: Record<string, string | undefined>,
): DiscoveredLocalConfig {
  const defaultDataDir = resolve(savaletRoot, ".savalet/data");
  const candidates: string[] = [];
  if (env.SAVALET_CONFIG?.trim()) {
    candidates.push(resolve(env.SAVALET_CONFIG.trim()));
  }
  candidates.push(
    resolve(savaletRoot, "config/savalet.local.yaml"),
    resolve(savaletRoot, "config/savalet.local.yml"),
    resolve(savaletRoot, "config/savalet.example.yaml"),
  );
  const configPath = candidates.find((candidate) => existsSync(candidate));
  if (!configPath) {
    return {
      sqlite_path: resolve(defaultDataDir, "savalet.sqlite"),
      data_dir: defaultDataDir,
      allowed_scopes: ["blog-public", "global"],
      profile_storage_path: resolve(defaultDataDir, "user-profile.json"),
    };
  }

  let text = "";
  try {
    text = readFileSync(configPath, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return {
      sqlite_path: resolve(defaultDataDir, "savalet.sqlite"),
      data_dir: defaultDataDir,
      allowed_scopes: ["blog-public", "global"],
      profile_storage_path: resolve(defaultDataDir, "user-profile.json"),
    };
  }

  const unquote = (raw: string): string => {
    const trimmed = raw.trim().replace(/\s+#.*$/, "").trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
    ) {
      return trimmed.slice(1, -1).trim();
    }
    return trimmed;
  };

  let section = "";
  let ipcEndpoint: string | undefined;
  let dataDir = "./.savalet/data";
  let sqlitePath: string | undefined;
  const scopes = new Set<string>(["blog-public", "global"]);

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent === 0) {
      const m = /^([A-Za-z0-9_-]+)\s*:/.exec(trimmed);
      section = m?.[1] ?? "";
      continue;
    }
    if (section === "ipc") {
      const m = /^endpoint\s*:\s*(.+)$/.exec(trimmed);
      if (m?.[1]) ipcEndpoint = unquote(m[1]);
    } else if (section === "storage") {
      const dirMatch = /^data_dir\s*:\s*(.+)$/.exec(trimmed);
      if (dirMatch?.[1]) dataDir = unquote(dirMatch[1]);
      const sqlMatch = /^sqlite_path\s*:\s*(.+)$/.exec(trimmed);
      if (sqlMatch?.[1]) sqlitePath = unquote(sqlMatch[1]);
    } else if (section === "workspaces") {
      const idMatch = /^(?:-\s*)?id\s*:\s*(.+)$/.exec(trimmed);
      if (idMatch?.[1]) {
        const wsId = unquote(idMatch[1]);
        if (wsId.length > 0) {
          scopes.add(`ws:${wsId}`);
          if (wsId.startsWith("ws_")) scopes.add(`ws:${wsId.slice(3)}`);
        }
      }
      const visMatch = /^(?:-\s*)?visibility\s*:\s*(.+)$/.exec(trimmed);
      if (visMatch?.[1]) {
        const vis = unquote(visMatch[1]);
        if (vis.length > 0 && SCOPE_PATTERN.test(vis)) scopes.add(vis);
      }
    }
  }

  const resolvedDataDir = resolve(savaletRoot, dataDir);
  return {
    ...(ipcEndpoint ? { ipc_endpoint: ipcEndpoint } : {}),
    sqlite_path: sqlitePath
      ? resolve(savaletRoot, sqlitePath)
      : resolve(resolvedDataDir, "savalet.sqlite"),
    data_dir: resolvedDataDir,
    allowed_scopes: [...scopes],
    profile_storage_path: resolve(resolvedDataDir, "user-profile.json"),
  };
}

export function loadMcpEnvOptions(
  env: Record<string, string | undefined> = process.env,
): McpEnvOptions {
  const savaletRoot = resolveSavaletRootDir(env);
  const discovered = discoverLocalMcpConfig(savaletRoot, env);

  const endpoint = env.SAVALET_IPC_ENDPOINT ?? discovered.ipc_endpoint ?? "http://127.0.0.1:8788";
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error("SAVALET_IPC_ENDPOINT 必须是合法 URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("SAVALET_IPC_ENDPOINT 只允许 http/https");
  }
  const scopes =
    typeof env.SAVALET_MCP_ALLOWED_SCOPES === "string" &&
    env.SAVALET_MCP_ALLOWED_SCOPES.trim().length > 0
      ? env.SAVALET_MCP_ALLOWED_SCOPES.split(",")
          .map((scope) => scope.trim())
          .filter((scope) => scope.length > 0)
      : discovered.allowed_scopes;
  return {
    ipc_endpoint: endpoint,
    sqlite_path: env.SAVALET_SQLITE_PATH?.trim()
      ? resolve(env.SAVALET_SQLITE_PATH.trim())
      : discovered.sqlite_path,
    get embedding() { return discoverLoopbackEmbedding(discovered.data_dir); },
    allowed_scopes: scopes.length > 0 ? scopes : ["blog-public"],
    user_id: env.SAVALET_MCP_USER_ID ?? "owner",
    profile_storage_path:
      env.SAVALET_PROFILE_USER_PATH ??
      discovered.profile_storage_path ??
      resolve(savaletRoot, ".savalet/data/user-profile.json"),
  };
}
