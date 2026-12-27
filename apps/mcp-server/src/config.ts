import { existsSync, readFileSync, statSync } from "node:fs";
import { ConfigError, parseConfigYaml } from "@savalet/contracts/config-yaml";
import {
  discoverLoopbackEmbeddingEndpoint, embeddingDefaults, embeddingSettingsPaths,
  readProfileEmbeddingEndpoint, readRetrievalPreferences,
} from "@savalet/contracts/embedding";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DeploymentMode, RetrievalPreferences, SqliteEmbeddingEndpoint } from "@savalet/contracts";

import { SCOPE_PATTERN } from "./tool-catalog.ts";

export interface McpEnvOptions {
  deployment: DeploymentMode;
  retrieval?: RetrievalPreferences;
  ipc_endpoint: string;
  data_dir: string;
  sqlite_path: string;
  embedding: SqliteEmbeddingEndpoint | null;
  profile_embedding?: SqliteEmbeddingEndpoint | null;
  allowed_scopes: string[];
  /** Diagnostic only. Never use this to infer or restore a permission. */
  scope_reduced?: true;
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

function section(value: unknown, name: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(name + " 必须是配置映射");
  }
  return value as Record<string, unknown>;
}

function setting(value: unknown, fallback: string, name: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !value.trim()) throw new ConfigError(name + " 配置无效");
  return value.trim();
}

function scopesOf(workspaces: unknown): Set<string> {
  const scopes = new Set(["blog-public", "global"]);
  if (workspaces === undefined) return scopes;
  if (!Array.isArray(workspaces)) throw new ConfigError("workspaces 必须是列表");
  const ids = new Set<string>();
  for (const entry of workspaces) {
    const ws = section(entry, "workspace");
    const id = setting(ws.id, "", "workspace.id");
    const visibility = setting(ws.visibility, "owner-private", "workspace.visibility");
    if (!SCOPE_PATTERN.test(id) || !SCOPE_PATTERN.test(visibility) || ids.has(id) ||
        typeof ws.path !== "string" || !ws.path.trim()) {
      throw new ConfigError("工作区配置无效，请核对 ID、目录和可见范围");
    }
    ids.add(id);
    scopes.add(visibility);
    scopes.add("ws:" + id);
    if (id.startsWith("ws_")) scopes.add("ws:" + id.slice(3));
  }
  return scopes;
}

export class McpScopeError extends ConfigError {
  constructor() {
    super("MCP 没有获准访问的范围");
  }
}

function restrictScopes(scopes: Set<string>, requested: unknown) {
  if (requested === undefined) return { scopes, reduced: false };
  if (!Array.isArray(requested) || requested.some(s => typeof s !== "string" || !SCOPE_PATTERN.test(s.trim()))) {
    throw new ConfigError("MCP 允许范围配置无效");
  }
  const requestedScopes = new Set(requested.map(s => s.trim()));
  const subset = new Set([...requestedScopes].filter(s => scopes.has(s)));
  if (!subset.size) throw new McpScopeError();
  return { scopes: subset, reduced: subset.size < requestedScopes.size };
}

function configSource(env: Record<string, string | undefined>, root: string) {
  const explicit = env.SAVALET_CONFIG?.trim();
  return explicit ? resolve(explicit) : [
    "config/savalet.local.yaml", "config/savalet.local.yml", "config/savalet.example.yaml",
  ].map(path => resolve(root, path)).find(path => existsSync(path));
}

function readConfig(configPath: string | undefined) {
  let raw: Record<string, unknown> = {};
  if (configPath) {
    try {
      raw = parseConfigYaml(readFileSync(configPath, "utf8"));
    } catch {
      throw new ConfigError("无法读取或解析 Savalet 配置，请核对配置文件。");
    }
  }

  return raw;
}

export function loadMcpEnvOptions(
  env: Record<string, string | undefined> = process.env,
): McpEnvOptions {
  const root = resolveSavaletRootDir(env);
  return parseOptions(root, readConfig(configSource(env, root)), env);
}

function parseOptions(root: string, raw: Record<string, unknown>, env: Record<string, string | undefined>): McpEnvOptions {
  const deployment = setting(env.SAVALET_DEPLOYMENT_MODE ?? section(raw.deployment, "deployment").mode,
    "local", "deployment.mode").toLowerCase();
  if (deployment !== "local" && deployment !== "server") throw new ConfigError("deployment.mode 配置无效");
  const endpoint = setting(env.SAVALET_IPC_ENDPOINT ?? section(raw.ipc, "ipc").endpoint,
    "http://127.0.0.1:8788", "ipc.endpoint");
  const parsed = URL.parse(endpoint);
  if (!parsed) throw new ConfigError("SAVALET_IPC_ENDPOINT 必须是合法 URL");
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError("SAVALET_IPC_ENDPOINT 只允许 http/https");
  }

  // 进程环境只能收窄安装时已授权的范围。任何一层没有交集时都不得补回公开或全局范围。
  const configured = restrictScopes(scopesOf(raw.workspaces), section(raw.mcp, "mcp").allowed_scopes);
  const effective = restrictScopes(configured.scopes, env.SAVALET_MCP_ALLOWED_SCOPES?.split(","));
  const storage = section(raw.storage, "storage");
  const dataDir = resolve(root, setting(storage.data_dir, ".savalet/data", "storage.data_dir"));
  const paths = embeddingSettingsPaths(root, dataDir, env);
  // A malformed optional model must not prevent lexical search or profile rules.
  const embedding = raw.embedding === undefined ||
    (raw.embedding && typeof raw.embedding === "object" && !Array.isArray(raw.embedding))
    ? embeddingDefaults(section(raw.embedding, "embedding"), env) : null;
  const sqlitePath = setting(storage.sqlite_path, ".savalet/data/savalet.sqlite", "storage.sqlite_path");
  return {
    deployment,
    ipc_endpoint: endpoint,
    data_dir: dataDir,
    sqlite_path: env.SAVALET_SQLITE_PATH?.trim()
      ? resolve(env.SAVALET_SQLITE_PATH.trim())
      : resolve(root, sqlitePath),
    get embedding() { return discoverLoopbackEmbeddingEndpoint(dataDir, paths.models_path); },
    get profile_embedding() { return embedding && readProfileEmbeddingEndpoint(paths.models_path, embedding); },
    get retrieval() { return readRetrievalPreferences(dataDir, paths.rag_settings_path); },
    allowed_scopes: [...effective.scopes],
    ...(configured.reduced || effective.reduced ? { scope_reduced: true as const } : {}),
    user_id: env.SAVALET_MCP_USER_ID ?? "owner",
    profile_storage_path: env.SAVALET_PROFILE_USER_PATH ?? resolve(dataDir, "user-profile.json"),
  };
}

/** Long-lived external clients do not reload the stdio child when the application
 * changes. Keep one grant for its lifetime. Never reload code or widen it in place. */
export function stdioBinding(env: Record<string, string | undefined>, entry?: URL) {
  const root = resolveSavaletRootDir(env);
  const stamp = (file: string | URL) => {
    const s = statSync(file, { bigint: true });
    return [s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
  };
  const files = entry ? [entry] : [];
  // In a packaged install the launcher imports versioned chunks. In development
  // the protocol version and the lazy executor live in separate source files.
  if (entry?.pathname.endsWith(".ts")) files.push(new URL("./protocol.ts", import.meta.url), new URL("./tools.ts", import.meta.url));
  const versions = files.map(stamp);
  const source = configSource(env, root);
  let revision = source && stamp(source);
  const raw = readConfig(source);
  const config = parseOptions(root, raw, env);
  const binding = (input: Record<string, unknown>) => JSON.stringify([
    input.deployment, input.storage, input.ipc, input.mcp, input.workspaces,
  ]);
  const initial = binding(raw);
  let invalidated = false;
  function current() {
    // Once a different binding was observed, a rollback cannot silently
    // reactivate the old runtime or its open database handles.
    if (invalidated) return false;
    try {
      if (files.some((file, i) => stamp(file) !== versions[i]) || source !== configSource(env, root)) {
        invalidated = true;
        return false;
      }
      if (!source) return true;
      const latest = stamp(source);
      if (latest === revision) return true;
      if (binding(readConfig(source)) !== initial) {
        invalidated = true;
        return false;
      }
      revision = latest;
      return true;
    } catch {
      return false;
    }
  }
  return { config, current };
}
