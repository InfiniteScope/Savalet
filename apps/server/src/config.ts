import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { DeploymentMode, ProcessingDepth } from "@savalet/contracts";

/**
 * Savalet 运行时配置加载。
 *
 * 为避免引入 YAML 第三方依赖，这里实现一个只覆盖 `config/savalet.example.yaml`
 * 所用子集的缩进解析器：嵌套映射、映射数组、标量、内联数组与注释。
 * 不支持锚点、别名、多行折叠块等高级 YAML 特性；遇到结构错误会直接拒绝启动，
 * 不会带着半份配置运行。
 */

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface GuestRateLimitConfig {
  requests_per_minute: number;
  daily_token_budget: number;
}

export interface ServerConfig {
  host: string;
  port: number;
  guest_rate_limit: GuestRateLimitConfig;
  public_site_base_url: string;
}

export interface IpcConfig {
  transport: "loopback_http" | "named_pipe" | "unix_socket";
  endpoint: string;
}

export interface StorageConfig {
  data_dir: string;
  sqlite_path: string;
}

export const DEFAULT_NOTES_WORKSPACE_ID = "ws_local_notes";

export interface WorkspaceConfig {
  id: string;
  name: string;
  path: string;
  visibility: string;
  default_depth: ProcessingDepth;
  allow_owner_write: boolean;
  /** 可选的工作区级向量化开关：`false` 显式跳过向量生成，仅走 FTS5 词法索引。 */
  embed_enabled?: boolean;
  /** Original per-directory preference while a partition overrides embed_enabled for startup. */
  embed_default?: boolean;
}

export interface LlmConfig {
  base_url: string;
  api_key_env: string;
  fast_model: string;
  main_model: string;
  prompt_cache_stable_prefix: boolean;
}

export interface EmbeddingConfig {
  provider: "disabled" | "hashing" | "remote_openai_compat" | "loopback_http" | "bridge";
  model: string;
  base_url: string;
  api_key_env: string;
  dimensions: number;
  bridge_endpoint: string;
}

export type DocumentParserProvider = "builtin" | "mineru-local" | "mineru-cloud" | "disabled";

export interface DocumentParserConfig {
  provider: DocumentParserProvider;
  bridge_endpoint: string;
  timeout_ms: number;
  max_file_mb: number;
  mineru_local_url: string;
  mineru_api_host: string;
  mineru_api_key_env: string;
}

export interface ContextCompactionConfig {
  enabled: boolean;
  /** 默认自动触发压缩的上下文 Token 阈值（默认 64000，允许 16000–128000）。 */
  auto_compact_tokens: number;
  /** 压缩后保留最近原文尾窗的 Token 上限（默认 16000）。 */
  tail_budget_tokens: number;
  /** 压缩时至少保留的完整对话轮数（默认 4 轮，即 8 条消息）。 */
  min_tail_turns: number;
  /** 检查点结构化摘要的最大输出 Token 数（默认 2048）。 */
  max_summary_tokens: number;
}

export type WebSearchProviderConfig =
  | "auto"
  | "bing"
  | "duckduckgo"
  | "tavily"
  | "exa"
  | "brave"
  | "bocha"
  | "searxng";

export interface WebToolsConfig {
  enabled: boolean;
  timeout_ms: number;
  max_response_bytes: number;
  block_private_networks: boolean;
  search_provider?: WebSearchProviderConfig;
  search_api_key_env?: string;
  searxng_url?: string;
}

export interface PluginSwitch {
  enabled: boolean;
}

export interface LocalAdminConfig {
  enabled: boolean;
  owner_token_env: string;
  require_loopback: boolean;
  allow_loopback_without_token: boolean;
}

export interface WebConsoleConfig {
  enabled: boolean;
}

export interface McpConfig {
  allowed_scopes: string[];
}

export type CookieSecureMode = "auto" | "always" | "never";

export interface DeploymentConfig {
  mode: DeploymentMode;
  session_ttl_hours: number;
  cookie_secure: CookieSecureMode;
}

export interface SavaletAppConfig {
  deployment: DeploymentConfig;
  server: ServerConfig;
  ipc: IpcConfig;
  storage: StorageConfig;
  workspaces: WorkspaceConfig[];
  llm: LlmConfig;
  embedding: EmbeddingConfig;
  document_parser: DocumentParserConfig;
  context_compaction: ContextCompactionConfig;
  web_tools: WebToolsConfig;
  plugins: Record<string, PluginSwitch>;
  local_admin: LocalAdminConfig;
  web_console: WebConsoleConfig;
  mcp: McpConfig;
}

export interface LoadedAppConfig {
  config: SavaletAppConfig;
  source_path: string | null;
}

const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const ALLOWED_DEPTHS: readonly ProcessingDepth[] = [
  "catalog-only",
  "metadata",
  "deep-index",
  "code-aware",
  "manifest-only",
];

// ---------- YAML 子集解析 ----------

interface YamlLine {
  indent: number;
  content: string;
  number: number;
}

function stripComment(line: string): string {
  let quote: string | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === "\\" && quote === '"') {
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "#" && (index === 0 || /\s/.test(line[index - 1] ?? ""))) {
      return line.slice(0, index);
    }
  }
  return line;
}

function tokenizeYaml(text: string): YamlLine[] {
  const lines: YamlLine[] = [];
  const rawLines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  rawLines.forEach((rawLine, index) => {
    const withoutComment = stripComment(rawLine).replace(/\s+$/, "");
    if (withoutComment.trim().length === 0) return;
    if (withoutComment.trim() === "---") return;
    const indentMatch = /^[ ]*/.exec(withoutComment);
    const indent = indentMatch ? indentMatch[0].length : 0;
    if (/^[ ]*\t/.test(withoutComment)) {
      throw new ConfigError(`第 ${index + 1} 行缩进包含 Tab，请改用空格`);
    }
    lines.push({ indent, content: withoutComment.slice(indent), number: index + 1 });
  });
  return lines;
}

function findKeyColon(text: string): number {
  let quote: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === "\\" && quote === '"') {
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ":" && (index + 1 === text.length || /\s/.test(text[index + 1] ?? ""))) {
      return index;
    }
  }
  return -1;
}

function parseScalar(text: string): unknown {
  const value = text.trim();
  if (value.length === 0) return null;
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith("[") && value.endsWith("]")) {
    const inner = value.slice(1, -1).trim();
    if (inner.length === 0) return [];
    return splitInlineList(inner).map((item) => parseScalar(item));
  }
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === "true";
  if (/^(null|~)$/i.test(value)) return null;
  if (/^[-+]?\d+$/.test(value)) return Number.parseInt(value, 10);
  if (/^[-+]?\d*\.\d+$/.test(value)) return Number.parseFloat(value);
  return value;
}

function splitInlineList(text: string): string[] {
  const items: string[] = [];
  let quote: string | null = null;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === "\\" && quote === '"') {
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ",") {
      items.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  items.push(text.slice(start).trim());
  return items.filter((item) => item.length > 0);
}

function isSequenceLine(content: string): boolean {
  return content === "-" || content.startsWith("- ");
}

function parseMapping(
  lines: YamlLine[],
  start: number,
  indent: number,
): [Record<string, unknown>, number] {
  const result: Record<string, unknown> = {};
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    if (!line || line.indent < indent) break;
    if (line.indent > indent) {
      throw new ConfigError(`第 ${line.number} 行缩进不合法`);
    }
    if (isSequenceLine(line.content)) break;
    const colon = findKeyColon(line.content);
    if (colon <= 0) {
      throw new ConfigError(`第 ${line.number} 行缺少键值分隔符`);
    }
    const key = line.content.slice(0, colon).trim();
    const rest = line.content.slice(colon + 1).trim();
    if (rest.length === 0) {
      const next = lines[index + 1];
      if (next && next.indent > indent) {
        const [child, nextIndex] = parseBlock(lines, index + 1, next.indent);
        result[key] = child;
        index = nextIndex;
      } else {
        result[key] = null;
        index += 1;
      }
      continue;
    }
    result[key] = parseScalar(rest);
    index += 1;
  }
  return [result, index];
}

function parseSequence(
  lines: YamlLine[],
  start: number,
  indent: number,
): [unknown[], number] {
  const result: unknown[] = [];
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    if (!line || line.indent !== indent || !isSequenceLine(line.content)) break;
    const rest = line.content === "-" ? "" : line.content.slice(2).trim();

    if (rest.length === 0) {
      const next = lines[index + 1];
      if (next && next.indent > indent) {
        const [child, nextIndex] = parseBlock(lines, index + 1, next.indent);
        result.push(child);
        index = nextIndex;
      } else {
        result.push(null);
        index += 1;
      }
      continue;
    }

    const colon = findKeyColon(rest);
    if (colon <= 0) {
      result.push(parseScalar(rest));
      index += 1;
      continue;
    }

    const item: Record<string, unknown> = {};
    const key = rest.slice(0, colon).trim();
    const valueText = rest.slice(colon + 1).trim();
    if (valueText.length === 0) {
      const next = lines[index + 1];
      if (next && next.indent > indent) {
        const [child, nextIndex] = parseBlock(lines, index + 1, next.indent);
        item[key] = child;
        index = nextIndex;
      } else {
        item[key] = null;
        index += 1;
      }
    } else {
      item[key] = parseScalar(valueText);
      index += 1;
    }

    const nextLine = lines[index];
    if (nextLine && nextLine.indent > indent) {
      const [continuation, nextIndex] = parseMapping(lines, index, nextLine.indent);
      Object.assign(item, continuation);
      index = nextIndex;
    }
    result.push(item);
  }
  return [result, index];
}

function parseBlock(lines: YamlLine[], start: number, indent: number): [unknown, number] {
  const first = lines[start];
  if (!first) return [{}, start];
  if (isSequenceLine(first.content)) {
    return parseSequence(lines, start, indent);
  }
  return parseMapping(lines, start, indent);
}

/** 解析受支持的 YAML 子集。空文本返回空对象。 */
export function parseConfigYaml(text: string): Record<string, unknown> {
  const lines = tokenizeYaml(text);
  if (lines.length === 0) return {};
  const [value, next] = parseBlock(lines, 0, lines[0]?.indent ?? 0);
  if (next < lines.length) {
    throw new ConfigError(`第 ${lines[next]?.number ?? 0} 行无法解析`);
  }
  if (!isRecord(value)) {
    throw new ConfigError("配置文件根节点必须是映射");
  }
  return value;
}

// ---------- 归一化与默认值 ----------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordOf(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function stringOf(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

function integerOf(value: unknown, fallback: number, min: number, max: number): number {
  const parsed =
    typeof value === "number" && Number.isFinite(value)
      ? Math.floor(value)
      : typeof value === "string" && /^-?\d+$/.test(value.trim())
        ? Number.parseInt(value, 10)
        : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function booleanOf(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (/^(true|yes|1)$/i.test(value.trim())) return true;
    if (/^(false|no|0)$/i.test(value.trim())) return false;
  }
  return fallback;
}

function stringArrayOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim().length > 0) {
      result.push(item.trim());
    }
  }
  return [...new Set(result)];
}

function requireHttpUrl(value: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError(`${label} 必须是合法 URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(`${label} 只允许 http/https`);
  }
  return value.replace(/\/+$/, "");
}

function requireLoopbackHttpUrl(value: string, label: string): string {
  const normalized = requireHttpUrl(value, label);
  const parsed = new URL(normalized);
  if (parsed.protocol !== "http:") {
    throw new ConfigError(`${label} 只允许本机明文 http:// 回环地址`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback =
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  if (!isLoopback) {
    throw new ConfigError(`${label} 必须是本机回环地址`);
  }
  return normalized;
}

function normalizeEmbeddingProvider(
  value: unknown,
): EmbeddingConfig["provider"] {  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  switch (raw) {
    case "hashing":
    case "remote_openai_compat":
    case "loopback_http":
    case "bridge":
    case "disabled":
      return raw;
    default:
      return "disabled";
  }
}

function normalizeDocumentParserProvider(value: unknown): DocumentParserProvider {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  switch (raw) {
    case "builtin":
    case "mineru-local":
    case "mineru-cloud":
    case "disabled":
      return raw;
    default:
      return "builtin";
  }
}

function normalizeWebSearchProvider(value: unknown): WebSearchProviderConfig {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  switch (raw) {
    case "auto":
    case "bing":
    case "duckduckgo":
    case "tavily":
    case "exa":
    case "brave":
    case "bocha":
    case "searxng":
      return raw;
    default:
      return "auto";
  }
}

function normalizeDeploymentMode(value: unknown): DeploymentMode {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return raw === "server" ? "server" : "local";
}

function normalizeCookieSecure(value: unknown): CookieSecureMode {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (raw === "always" || raw === "never") return raw;
  return "auto";
}

function normalizeWorkspaces(value: unknown): WorkspaceConfig[] {
  if (!Array.isArray(value)) return [];
  const workspaces: WorkspaceConfig[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isRecord(item)) continue;
    const id = stringOf(item.id, "");
    if (!WORKSPACE_ID_PATTERN.test(id)) {
      throw new ConfigError(`工作区 id 不合法：${id || "(空)"}`);
    }
    if (seen.has(id)) throw new ConfigError(`工作区 id 重复：${id}`);
    seen.add(id);
    const workspacePath = stringOf(item.path, "");
    if (workspacePath.length === 0) {
      throw new ConfigError(`工作区 ${id} 缺少 path`);
    }
    const depth = stringOf(item.default_depth, "deep-index");
    const embedEnabled =
      typeof item.embed_enabled === "boolean" ? item.embed_enabled : undefined;
    workspaces.push({
      id,
      name: stringOf(item.name, id),
      path: workspacePath,
      visibility: stringOf(item.visibility, "owner-private"),
      default_depth: ALLOWED_DEPTHS.find(value => value === depth) ?? "deep-index",
      allow_owner_write: booleanOf(item.allow_owner_write, false),
      ...(embedEnabled !== undefined ? { embed_enabled: embedEnabled } : {}),
      ...(typeof item.embed_default === "boolean" ? { embed_default: item.embed_default } : {}),
    });
  }
  return workspaces;
}

export function supportsPublicArticles(mode: DeploymentMode, workspaces: readonly WorkspaceConfig[]): boolean {
  return mode === "server" || workspaces.some(w => isPublicWorkspace(w.visibility));
}

function normalizePlugins(value: unknown): Record<string, PluginSwitch> {
  const raw = recordOf(value);
  const result: Record<string, PluginSwitch> = {};
  for (const [pluginId, entry] of Object.entries(raw)) {
    if (!/^[a-z][a-z0-9-]{1,63}$/.test(pluginId)) {
      throw new ConfigError(`插件 id 不合法：${pluginId}`);
    }
    result[pluginId] = { enabled: booleanOf(recordOf(entry).enabled, false) };
  }
  if (Object.keys(result).length === 0) {
    return {
      "blog-public": { enabled: true },
      "local-notes": { enabled: true },
    };
  }
  return result;
}

function workspaceScopeAliases(workspace: WorkspaceConfig): string[] {
  const scopes = new Set<string>([workspace.visibility, `ws:${workspace.id}`]);
  if (workspace.id.startsWith("ws_")) {
    scopes.add(`ws:${workspace.id.slice(3)}`);
  }
  return [...scopes];
}

function derivedScopes(workspaces: readonly WorkspaceConfig[]): string[] {
  const scopes = new Set<string>();
  for (const workspace of workspaces) {
    for (const scope of workspaceScopeAliases(workspace)) {
      scopes.add(scope);
    }
  }
  scopes.add("global");
  scopes.add("blog-public");
  return [...scopes];
}

/**
 * 把原始配置对象归一化为强类型配置；所有越界值被夹紧或回退默认值。
 * 工作区 id、路径与 URL 属于安全敏感配置，非法时直接拒绝启动。
 */
export function normalizeAppConfig(
  raw: Record<string, unknown>,
  env: Record<string, string | undefined> = {},
): SavaletAppConfig {
  const serverRaw = recordOf(raw.server);
  const deploymentRaw = recordOf(raw.deployment);
  const ipcRaw = recordOf(raw.ipc);
  const storageRaw = recordOf(raw.storage);
  const llmRaw = recordOf(raw.llm);
  const embedRaw = recordOf(raw.embedding);
  const parserRaw = recordOf(raw.document_parser);
  const compactRaw = recordOf(raw.context_compaction);
  const webRaw = recordOf(raw.web_tools);
  const adminRaw = recordOf(raw.local_admin);
  const consoleRaw = recordOf(raw.web_console);
  const mcpRaw = recordOf(raw.mcp);
  const workspaces = normalizeWorkspaces(raw.workspaces);
  const pluginSwitches = normalizePlugins(raw.plugins);

  const port = integerOf(env.SAVALET_SERVER_PORT ?? serverRaw.port, 8787, 1, 65535);
  const host = stringOf(env.SAVALET_SERVER_HOST ?? serverRaw.host, "127.0.0.1");
  const endpoint = stringOf(env.SAVALET_IPC_ENDPOINT ?? ipcRaw.endpoint, "http://127.0.0.1:8788");
  requireHttpUrl(endpoint, "ipc.endpoint");
  const publicBase = stringOf(env.SAVALET_PUBLIC_BASE_URL ?? serverRaw.public_site_base_url, "");
  const llmBase = stringOf(env.SAVALET_LLM_BASE_URL ?? llmRaw.base_url, "");
  const singleModel = stringOf(env.SAVALET_LLM_MODEL, "");
  const fast = stringOf(env.SAVALET_LLM_FAST_MODEL, singleModel || stringOf(llmRaw.fast_model, ""));
  const main = stringOf(env.SAVALET_LLM_MAIN_MODEL, singleModel || stringOf(llmRaw.main_model, ""));
  const embedBase = stringOf(env.SAVALET_EMBED_BASE_URL ?? embedRaw.base_url, "");
  const guestRaw = recordOf(serverRaw.guest_rate_limit);

  const deploymentMode = normalizeDeploymentMode(
    env.SAVALET_DEPLOYMENT_MODE ?? deploymentRaw.mode,
  );
  if (!supportsPublicArticles(deploymentMode, workspaces)) {
    delete pluginSwitches["blog-public"];
  }
  const tokenEnv = stringOf(adminRaw.owner_token_env, "SAVALET_OWNER_TOKEN");
  const hasToken = typeof env[tokenEnv] === "string" && (env[tokenEnv] ?? "").length > 0;
  // 本地桌面/回环模式（deployment.mode === "local"）默认开启受回环保护的管理接口，
  // 以便 local-bootstrap 自动签发的 HttpOnly 会话可直接管理工作区/会话/监测/附件；
  // 服务器模式（deployment.mode === "server"）默认 fail-closed，必须配置主人 Token 或显式开启。
  const adminEnabled = booleanOf(
    env.SAVALET_LOCAL_ADMIN ?? adminRaw.enabled,
    deploymentMode === "local" || hasToken,
  );

  const allowedScopes = stringArrayOf(mcpRaw.allowed_scopes);
  const mcpScopes = allowedScopes.length > 0 ? allowedScopes : derivedScopes(workspaces);

  return {
    deployment: {
      mode: deploymentMode,
      session_ttl_hours: integerOf(
        env.SAVALET_SESSION_TTL_HOURS ?? deploymentRaw.session_ttl_hours,
        168,
        1,
        8760,
      ),
      cookie_secure: normalizeCookieSecure(
        env.SAVALET_COOKIE_SECURE ?? deploymentRaw.cookie_secure,
      ),
    },
    server: {
      host,
      port,
      guest_rate_limit: {
        requests_per_minute: integerOf(guestRaw.requests_per_minute, 20, 1, 10_000),
        daily_token_budget: integerOf(guestRaw.daily_token_budget, 200_000, 0, 2_000_000_000),
      },
      public_site_base_url: publicBase ? requireHttpUrl(publicBase, "server.public_site_base_url") : "",
    },
    ipc: {
      transport:
        ipcRaw.transport === "named_pipe" || ipcRaw.transport === "unix_socket"
          ? ipcRaw.transport
          : "loopback_http",
      endpoint,
    },
    storage: {
      data_dir: stringOf(storageRaw.data_dir, "./.savalet/data"),
      sqlite_path: stringOf(storageRaw.sqlite_path, "./.savalet/data/savalet.sqlite"),
    },
    workspaces,
    llm: {
      base_url: llmBase ? requireHttpUrl(llmBase, "llm.base_url") : "",
      api_key_env: stringOf(llmRaw.api_key_env, "SAVALET_LLM_API_KEY"),
      fast_model: fast || main,
      main_model: main || fast,
      prompt_cache_stable_prefix: booleanOf(llmRaw.prompt_cache_stable_prefix, true),
    },
    embedding: {
      provider: normalizeEmbeddingProvider(env.SAVALET_EMBED_PROVIDER ?? embedRaw.provider),
      model: stringOf(env.SAVALET_EMBED_MODEL ?? embedRaw.model, ""),
      base_url: embedBase ? requireHttpUrl(embedBase, "embedding.base_url") : "",
      api_key_env: stringOf(embedRaw.api_key_env, "SAVALET_EMBED_API_KEY"),
      dimensions: integerOf(embedRaw.dimensions, 1024, 1, 8192),
      bridge_endpoint: requireLoopbackHttpUrl(
        stringOf(
          env.SAVALET_EMBED_BRIDGE_ENDPOINT ?? embedRaw.bridge_endpoint,
          "http://127.0.0.1:8789/embeddings",
        ),
        "embedding.bridge_endpoint",
      ),
    },
    document_parser: {
      provider: normalizeDocumentParserProvider(
        env.SAVALET_DOCUMENT_PARSER_PROVIDER ?? parserRaw.provider,
      ),
      bridge_endpoint: requireLoopbackHttpUrl(
        stringOf(
          env.SAVALET_PARSE_BRIDGE_ENDPOINT ?? parserRaw.bridge_endpoint,
          "http://127.0.0.1:8789/parse",
        ),
        "document_parser.bridge_endpoint",
      ),
      timeout_ms: integerOf(
        env.SAVALET_DOCUMENT_PARSER_TIMEOUT_MS ?? parserRaw.timeout_ms,
        120_000,
        5_000,
        600_000,
      ),
      max_file_mb: integerOf(
        env.SAVALET_DOCUMENT_PARSER_MAX_FILE_MB ?? parserRaw.max_file_mb,
        64,
        4,
        256,
      ),
      mineru_local_url: (() => {
        const rawUrl = stringOf(env.SAVALET_MINERU_LOCAL_URL ?? parserRaw.mineru_local_url, "");
        return rawUrl ? requireHttpUrl(rawUrl, "document_parser.mineru_local_url") : "";
      })(),
      mineru_api_host: requireHttpUrl(
        stringOf(
          env.SAVALET_MINERU_API_HOST ?? parserRaw.mineru_api_host,
          "https://mineru.net",
        ),
        "document_parser.mineru_api_host",
      ),
      mineru_api_key_env: stringOf(parserRaw.mineru_api_key_env, "SAVALET_MINERU_API_KEY"),
    },
    context_compaction: {
      enabled: booleanOf(env.SAVALET_CONTEXT_COMPACTION ?? compactRaw.enabled, true),
      auto_compact_tokens: integerOf(
        env.SAVALET_AUTO_COMPACT_TOKENS ?? compactRaw.auto_compact_tokens,
        64_000,
        0,
        2_000_000,
      ),
      tail_budget_tokens: integerOf(
        env.SAVALET_COMPACT_TAIL_TOKENS ?? compactRaw.tail_budget_tokens,
        16_000,
        4_000,
        64_000,
      ),
      min_tail_turns: integerOf(compactRaw.min_tail_turns, 4, 1, 16),
      max_summary_tokens: integerOf(compactRaw.max_summary_tokens, 2048, 512, 8192),
    },
    web_tools: {
      enabled: booleanOf(webRaw.enabled, true),
      timeout_ms: integerOf(webRaw.timeout_ms, 10_000, 100, 120_000),
      max_response_bytes: integerOf(webRaw.max_response_bytes, 524_288, 1024, 20 * 1024 * 1024),
      block_private_networks: booleanOf(webRaw.block_private_networks, true),
      search_provider: normalizeWebSearchProvider(
        env.SAVALET_WEB_SEARCH_PROVIDER ?? webRaw.search_provider,
      ),
      ...(() => {
        const keyEnv = stringOf(env.SAVALET_WEB_SEARCH_API_KEY_ENV ?? webRaw.search_api_key_env, "");
        return keyEnv ? { search_api_key_env: keyEnv } : {};
      })(),
      ...(() => {
        const sxUrl = stringOf(env.SAVALET_SEARXNG_URL ?? webRaw.searxng_url, "");
        return sxUrl ? { searxng_url: requireHttpUrl(sxUrl, "web_tools.searxng_url") } : {};
      })(),
    },
    plugins: pluginSwitches,
    local_admin: {
      enabled: adminEnabled,
      owner_token_env: tokenEnv,
      require_loopback: booleanOf(adminRaw.require_loopback, true),
      allow_loopback_without_token: booleanOf(adminRaw.allow_loopback_without_token, false),
    },
    web_console: {
      enabled: booleanOf(consoleRaw.enabled, true),
    },
    mcp: {
      allowed_scopes: mcpScopes,
    },
  };
}

export interface LoadAppConfigOptions {
  config_path?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
}

export function findConfigPath(options: LoadAppConfigOptions = {}): string | null {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const explicit = options.config_path ?? env.SAVALET_CONFIG;
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    const absolute = resolve(cwd, explicit);
    if (!existsSync(absolute)) {
      throw new ConfigError(`找不到配置文件：${absolute}`);
    }
    return absolute;
  }
  const candidates = [
    resolve(cwd, "config/savalet.local.yaml"),
    resolve(cwd, "config/savalet.local.yml"),
    resolve(cwd, "config/savalet.example.yaml"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** 读取并归一化配置；没有配置文件时使用安全默认值。 */
export function loadAppConfig(options: LoadAppConfigOptions = {}): LoadedAppConfig {
  const env = options.env ?? process.env;
  const sourcePath = findConfigPath(options);
  if (!sourcePath) {
    return { config: normalizeAppConfig({}, env), source_path: null };
  }
  let text: string;
  try {
    text = readFileSync(sourcePath, "utf8");
  } catch {
    throw new ConfigError(`读取配置文件失败：${sourcePath}`);
  }
  const raw = parseConfigYaml(text);
  return { config: normalizeAppConfig(raw, env), source_path: sourcePath };
}

/** 主人 Token 只从环境变量读取，绝不写入配置文件或返回给客户端。 */
export function readOwnerToken(
  config: SavaletAppConfig,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const name = config.local_admin.owner_token_env;
  const value = env[name] ?? env.SAVALET_OWNER_TOKEN;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** 旧版环境配置与模型注册表共用同一启用条件，不根据密钥猜测服务商或模型。 */
export function configuredLlm(
  config: SavaletAppConfig,
  env: Record<string, string | undefined>,
) {
  const { api_key_env, base_url, fast_model, main_model } = config.llm;
  const apiKey = env[api_key_env]?.trim();
  if (!apiKey || !base_url || !(fast_model || main_model)) return null;
  return { baseUrl: base_url, apiKey, fastModel: fast_model || main_model, mainModel: main_model || fast_model };
}

/** Embedding API Key 只从环境变量读取，绝不写入配置文件或返回给客户端。 */
export function readEmbedApiKey(
  config: SavaletAppConfig,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const name = config.embedding.api_key_env;
  const value = env[name];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** 可选 MinerU Cloud API Key 只从环境变量读取，绝不写入配置文件或返回给客户端。 */
export function readMinerUApiKey(
  config: DocumentParserConfig,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const name = config.mineru_api_key_env || "SAVALET_MINERU_API_KEY";
  const value = env[name] ?? env.SAVALET_MINERU_API_KEY;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * 加载工作目录下的 `.env` 与 `.env.local`（`.env.local` 优先于 `.env`，但不覆盖外部已设置的环境变量）。
 * 仅用于本机/服务端启动入口读取密钥，不修改任何配置文件。
 */
export function loadDotEnvFiles(
  cwd: string = process.cwd(),
  env: Record<string, string | undefined> = process.env,
): string[] {
  const loadedFiles: string[] = [];
  const merged = new Map<string, string>();
  for (const filename of [".env", ".env.local"]) {
    const filePath = resolve(cwd, filename);
    if (!existsSync(filePath)) continue;
    let text: string;
    try {
      text = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    } catch {
      continue;
    }
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
      const line = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      let val = line.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      } else {
        const commentIdx = val.indexOf(" #");
        if (commentIdx >= 0) val = val.slice(0, commentIdx).trim();
      }
      merged.set(key, val);
    }
    loadedFiles.push(filePath);
  }
  for (const [key, value] of merged.entries()) {
    if (typeof env[key] !== "string" || env[key]!.length === 0) {
      env[key] = value;
    }
  }
  return loadedFiles;
}

export function workspaceRoot(
  workspace: WorkspaceConfig,
  cwd: string = process.cwd(),
): string {
  return resolve(cwd, workspace.path);
}

export function isPublicWorkspace(visibility: string): boolean {
  return visibility === "blog-public" || visibility.startsWith("blog-public:");
}

/**
 * 计算受控写入使用的作用域：优先 `ws:<id>`，否则使用工作区 visibility。
 * blog-public 工作区永远返回 null。
 */
export function noteScopeForWorkspace(
  config: SavaletAppConfig,
  workspaceId: string,
): string | null {
  const workspace = config.workspaces.find((item) => item.id === workspaceId);
  if (!workspace || !workspace.allow_owner_write) return null;
  if (isPublicWorkspace(workspace.visibility)) {
    return null;
  }
  if (workspace.visibility.startsWith("ws:")) return workspace.visibility;
  if (workspace.id.startsWith("ws_")) return `ws:${workspace.id.slice(3)}`;
  return `ws:${workspace.id}`;
}

export function ownerVisibleScopes(config: SavaletAppConfig): string[] {
  return derivedScopes(config.workspaces);
}
