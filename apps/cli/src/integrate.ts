/**
 * `savalet integrate` 一键接入生成器（D019）。
 *
 * 只根据固定模板输出配置片段：
 * - 绝不读取 `.env.local`、配置 YAML 或任何真实密钥；
 * - HTTP 模式统一使用 `${SAVALET_OWNER_TOKEN}` 占位符或环境变量名；
 * - 输出可直接粘贴到对应 Harness 的配置文件。
 */

import { JSON_AGENT_CLIENTS, jsonAgentSnippet, type JsonAgentId } from "@savalet/contracts/agent-clients";

export const INTEGRATE_TARGETS = [
  "opencode",
  "claude-code",
  "kimi-code",
  "deepseek-harness",
  "codex",
  "antigravity",
  "hermes",
  ...JSON_AGENT_CLIENTS.map(([id]) => id),
  "marvis",
] as const;

export type IntegrateTarget = (typeof INTEGRATE_TARGETS)[number];
export type IntegrateCommandTarget = IntegrateTarget | "all";
export type IntegrateTransport = "cli-skill" | "stdio" | "http";
export type IntegrateFormat = "json" | "text";

export const INTEGRATE_SKILL_PATH = "skills/savalet-context/SKILL.md";
export const INTEGRATE_DEFAULT_SERVER_URL = "http://127.0.0.1:8787";
export const INTEGRATE_TOKEN_PLACEHOLDER = "${SAVALET_OWNER_TOKEN}";
export const INTEGRATE_STDIO_COMMAND = "savalet-mcp";
export const INTEGRATE_CLI_COMMAND = "savalet";

const TARGET_LABELS: Record<IntegrateTarget, string> = {
  opencode: "OpenCode",
  "claude-code": "Claude Code",
  "kimi-code": "Kimi Code",
  "deepseek-harness": "DeepSeek Harness",
  codex: "Codex",
  antigravity: "Antigravity",
  hermes: "Hermes",
  ...Object.fromEntries(JSON_AGENT_CLIENTS.map(([id, label]) => [id, label])) as Record<JsonAgentId, string>,
  marvis: "Marvis",
};

export interface IntegrateOptions {
  transport: IntegrateTransport;
  /** HTTP 模式的 app-server 基础地址；stdio 模式忽略。 */
  server_url?: string;
}

export interface IntegrateSnippet {
  target: IntegrateTarget;
  label: string;
  transport: IntegrateTransport;
  /** 建议写入的配置文件或技能路径。 */
  config_path: string;
  config_format: "json" | "toml" | "yaml" | "bash";
  config: string;
  notes: string[];
}

export interface IntegrateIo {
  out(line: string): void;
  err(line: string): void;
}

export class IntegrateError extends Error {
  readonly code = "INVALID_ARGUMENTS";
  readonly exit_code = 2;

  constructor(message: string) {
    super(message);
    this.name = "IntegrateError";
  }
}

/** 校验并规范化目标 Harness；缺省为 `all`。 */
export function resolveIntegrateTarget(value: string | undefined): IntegrateCommandTarget {
  const normalized = (value ?? "all").trim().toLowerCase();
  if (normalized === "all") return "all";
  if ((INTEGRATE_TARGETS as readonly string[]).includes(normalized)) {
    return normalized as IntegrateTarget;
  }
  throw new IntegrateError(
    `未知接入目标：${value}；可选 ${INTEGRATE_TARGETS.join("、")} 或 all`,
  );
}

export function resolveIntegrateTransport(value: string | undefined): IntegrateTransport {
  const normalized = (value ?? "stdio").trim().toLowerCase();
  if (normalized === "cli-skill" || normalized === "stdio" || normalized === "http") {
    return normalized;
  }
  throw new IntegrateError("--transport 只允许 cli-skill、stdio 或 http");
}

export function resolveIntegrateFormat(value: string | undefined): IntegrateFormat {
  const normalized = (value ?? "text").trim().toLowerCase();
  if (normalized === "json" || normalized === "text") return normalized;
  throw new IntegrateError("--format 只允许 json 或 text");
}

/**
 * 规范化 HTTP 端点：只允许 http/https、禁止内嵌凭据，并补全 `/mcp`。
 */
export function normalizeMcpHttpEndpoint(raw: string | undefined): string {
  const candidate = (raw ?? INTEGRATE_DEFAULT_SERVER_URL).trim();
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new IntegrateError(`--url 不是合法地址：${candidate}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new IntegrateError("--url 只允许 http/https");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new IntegrateError("--url 不能内嵌用户名或密码");
  }
  url.hash = "";
  url.search = "";
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/mcp") ? path : `${path}/mcp`.replace(/\/{2,}/g, "/");
  return url.toString();
}

function pretty(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function remoteHeaders(): Record<string, string> {
  return { Authorization: `Bearer ${INTEGRATE_TOKEN_PLACEHOLDER}` };
}

function cliSkillNotes(skillDir: string): string[] {
  return [
    "零后台服务、最低 Token 开销：无需提前启动 pnpm start 或购买在线服务器。",
    `将 ${INTEGRATE_SKILL_PATH} 复制到 ${skillDir}，Agent 按需调用 ${INTEGRATE_CLI_COMMAND} brief / slice 即可。`,
    "当 savaletd 未运行时，CLI 自动以只读模式直连本地 savalet.sqlite（毫秒级返回），守护进程运行时自动复用实时 IPC。",
  ];
}

function cliSkillConfig(skillDir: string): string {
  return [
    `# 1) 将通用技能复制到 ${skillDir}`,
    `#    源文件：${INTEGRATE_SKILL_PATH}`,
    "",
    "# 2) 无需启动任何后台服务，直接测试离线直读检索（支持按分区与场景分域过滤）：",
    `${INTEGRATE_CLI_COMMAND} brief "你的查询关键词" --domain ai_agent --top-k 5`,
    `${INTEGRATE_CLI_COMMAND} brief "论文核心架构" --partition Harness-Paper`,
    `${INTEGRATE_CLI_COMMAND} slice doc_xxx --start 1 --end 80`,
    "",
    "# Windows 若未将 bin/ 加入 PATH，可直接运行：",
    `# <Savalet仓库>\\bin\\savalet.cmd brief "你的查询关键词" --domain open_source`,
    "",
  ].join("\n");
}

function stdioNotes(): string[] {
  return [
    "确保 savalet-mcp（或 bin/savalet-mcp.cmd）在 PATH 中；也可把 command 改为 node 并指向 apps/mcp-server/src/main.ts。",
    "stdio 模式内置离线直读 SQLite 兜底：savaletd 开启时复用实时 IPC，未启动时自动只读直连 savalet.sqlite（无需手动常驻服务）。",
    `同时安装通用技能：${INTEGRATE_SKILL_PATH}，让 Agent 优先单次调用 savalet_brief。`,
  ];
}

function httpNotes(endpoint: string): string[] {
  return [
    `HTTP 模式连接 ${endpoint}，需要运行中的 Savalet 服务。`,
    "需要认证时，通过客户端的凭据设置或环境变量 SAVALET_OWNER_TOKEN 提供令牌。不要将真实令牌写进仓库。",
    `同时安装通用技能：${INTEGRATE_SKILL_PATH}，让 Agent 优先单次调用 savalet_brief。`,
  ];
}

function opencodeConfig(transport: IntegrateTransport, endpoint: string): string {
  const savalet = transport === "http"
    ? { type: "remote", url: endpoint, oauth: false, headers: { Authorization: "Bearer {env:SAVALET_OWNER_TOKEN}" } }
    : { type: "local", command: [INTEGRATE_STDIO_COMMAND] };
  return pretty({ $schema: "https://opencode.ai/config.json", mcp: { servers: { savalet } } });
}
function claudeCodeConfig(transport: IntegrateTransport, endpoint: string): string {
  if (transport === "http") {
    return pretty({
      mcpServers: {
        savalet: { type: "http", url: endpoint, headers: remoteHeaders() },
      },
    });
  }
  return pretty({
    mcpServers: {
      savalet: { command: INTEGRATE_STDIO_COMMAND, args: [] },
    },
  });
}

function codexConfig(transport: IntegrateTransport, endpoint: string): string {
  if (transport === "http") {
    return [
      "[mcp_servers.savalet]",
      `url = "${endpoint}"`,
      'bearer_token_env_var = "SAVALET_OWNER_TOKEN"',
      "",
    ].join("\n");
  }
  return [
    "[mcp_servers.savalet]",
    `command = "${INTEGRATE_STDIO_COMMAND}"`,
    "args = []",
    "",
  ].join("\n");
}

function antigravityConfig(transport: IntegrateTransport, endpoint: string): string {
  if (transport === "http") {
    return pretty({
      mcpServers: {
        savalet: { serverUrl: endpoint, headers: remoteHeaders() },
      },
    });
  }
  return pretty({
    mcpServers: {
      savalet: { command: INTEGRATE_STDIO_COMMAND, args: [] },
    },
  });
}

function hermesConfig(transport: IntegrateTransport, endpoint: string): string {
  if (transport === "http") {
    return [
      "mcp_servers:",
      "  savalet:",
      `    url: "${endpoint}"`,
      "    headers:",
      `      Authorization: "Bearer ${INTEGRATE_TOKEN_PLACEHOLDER}"`,
      "",
    ].join("\n");
  }
  return [
    "mcp_servers:",
    "  savalet:",
    `    command: ${INTEGRATE_STDIO_COMMAND}`,
    "    args: []",
    "",
  ].join("\n");
}

function standardJsonConfig(transport: IntegrateTransport, endpoint: string): string {
  if (transport === "http") {
    return pretty({
      mcpServers: {
        savalet: { url: endpoint, headers: remoteHeaders() },
      },
    });
  }
  return pretty({
    mcpServers: {
      savalet: { command: INTEGRATE_STDIO_COMMAND, args: [] },
    },
  });
}

function deepseekHarnessConfig(transport: IntegrateTransport, endpoint: string): string {
  if (transport === "cli-skill") return [
    "# 将 skills 的绝对路径追加到 customSkillDirs，保留原有的目录",
    "- id: skill-filesystem",
    "  config:",
    "    customSkillDirs:",
    '      - "<Savalet>/skills"',
  ].join("\n");
  return [
    "# 在 desktop 或 headless 的 cordis.patch.yml 顶层列表中追加，空列表 [] 则替换",
    "- insert:",
    "    - id: mcp-savalet",
    "      name: '@deepseek-ai/dsh-mcp-client'",
    "      config:",
    "        serverName: savalet",
    ...(transport === "http" ? [
      "        transport: streamable-http",
      "        url: " + JSON.stringify(endpoint),
      "        headers:",
      "          Authorization: !!js '\"Bearer \" + process.env.SAVALET_OWNER_TOKEN'",
    ] : [
      "        transport: stdio",
      "        command: savalet-mcp",
      "        args: []",
    ]),
  ].join("\n");
}
const TARGET_SKILL_DIRS: Record<IntegrateTarget, string> = {
  opencode: ".opencode/skills/savalet-context/SKILL.md",
  "claude-code": ".claude/skills/savalet-context/SKILL.md",
  "kimi-code": "~/.kimi-code/skills/savalet-context/SKILL.md",
  "deepseek-harness": "<Savalet仓库>/skills（通过 cordis.patch.yml customSkillDirs 挂载）",
  codex: "~/.agents/skills/savalet-context/SKILL.md",
  antigravity: ".agents/skills/savalet-context/SKILL.md（或 ~/.gemini/config/skills/savalet-context/SKILL.md）",
  hermes: "~/.hermes/skills/savalet-context/SKILL.md",
  ...Object.fromEntries(JSON_AGENT_CLIENTS.map(([id, , dir]) =>
    [id, "~/" + dir + "/skills/savalet-context/SKILL.md"])) as Record<JsonAgentId, string>,
  marvis: "Marvis 的自定义技能导入入口",
};

/** 生成单个 Harness 的接入片段；纯函数，不读取任何本地密钥。 */
export function buildIntegration(
  target: IntegrateTarget,
  options: IntegrateOptions,
): IntegrateSnippet {
  const transport: IntegrateTransport =
    options.transport === "http"
      ? "http"
      : options.transport === "cli-skill"
        ? "cli-skill"
        : "stdio";
  if (transport === "cli-skill" && target !== "deepseek-harness") {
    const skillDir = TARGET_SKILL_DIRS[target];
    return {
      target,
      label: TARGET_LABELS[target],
      transport,
      config_path: skillDir,
      config_format: "bash",
      config: cliSkillConfig(skillDir),
      notes: cliSkillNotes(skillDir),
    };
  }
  const endpoint = transport === "http" ? normalizeMcpHttpEndpoint(options.server_url) : "";
  const notes = transport === "http" ? httpNotes(endpoint) : stdioNotes();

  switch (target) {
    case "opencode":
      return {
        target,
        label: TARGET_LABELS[target],
        transport,
        config_path: "opencode.json",
        config_format: "json",
        config: opencodeConfig(transport, endpoint),
        notes,
      };
    case "claude-code":
      return {
        target,
        label: TARGET_LABELS[target],
        transport,
        config_path: ".mcp.json",
        config_format: "json",
        config: claudeCodeConfig(transport, endpoint),
        notes,
      };
    case "kimi-code":
      return {
        target,
        label: TARGET_LABELS[target],
        transport,
        config_path: "~/.kimi-code/mcp.json",
        config_format: "json",
        config: standardJsonConfig(transport, endpoint),
        notes: [
          ...notes,
          "项目级 .kimi-code/mcp.json 需先在目录内运行 kimi 信任工作区（或写入全局 ~/.kimi-code/mcp.json）。",
        ],
      };
    case "deepseek-harness":
      return {
        target,
        label: TARGET_LABELS[target],
        transport,
        config_path: "~/.dsh/profiles/desktop/cordis.patch.yml",
        config_format: "yaml",
        config: deepseekHarnessConfig(transport, endpoint),
        notes: [
          "选择对应的 DSH profile。命令行版使用 ~/.dsh/profiles/headless/cordis.patch.yml。",
          ...(transport === "cli-skill" ? ["将 <Savalet> 替换为仓库的绝对路径。"] : notes),
        ],
      };
    case "codex":
      return {
        target,
        label: TARGET_LABELS[target],
        transport,
        config_path: "~/.codex/config.toml",
        config_format: "toml",
        config: codexConfig(transport, endpoint),
        notes,
      };
    case "antigravity":
      return {
        target,
        label: TARGET_LABELS[target],
        transport,
        config_path: "mcp_config.json",
        config_format: "json",
        config: antigravityConfig(transport, endpoint),
        notes,
      };
    case "hermes":
      return {
        target,
        label: TARGET_LABELS[target],
        transport,
        config_path: "~/.hermes/config.yaml",
        config_format: "yaml",
        config: hermesConfig(transport, endpoint),
        notes,
      };
    case "marvis":
      return {
        target, label: TARGET_LABELS[target], transport,
        config_path: "Marvis 的自定义 MCP 设置",
        config_format: "json", config: standardJsonConfig(transport, endpoint),
        notes: [...notes, "在 Marvis 内导入。可从 Savalet 跨端接入页复制含本机路径的配置。"],
      };
    default: {
      const [, label, dir, file] = JSON_AGENT_CLIENTS.find(([id]) => id === target)!;
      const spec = transport === "http"
        ? { url: endpoint, headers: remoteHeaders() }
        : { command: INTEGRATE_STDIO_COMMAND, args: [] };
      return {
        target, label, transport, config_path: "~/" + dir + "/" + file,
        config_format: "json", config: pretty(jsonAgentSnippet(target, spec)), notes,
      };
    }
  }
}

export function buildAllIntegrations(options: IntegrateOptions): IntegrateSnippet[] {
  return INTEGRATE_TARGETS.map((target) => buildIntegration(target, options));
}

/** 统一入口：解析参数、生成片段并写到注入的 IO；返回进程退出码。 */
export function runIntegrate(
  request: {
    target?: string;
    transport?: string;
    url?: string;
    format?: string;
  },
  io: IntegrateIo,
): number {
  try {
    const target = resolveIntegrateTarget(request.target);
    const transport = resolveIntegrateTransport(request.transport);
    const format = resolveIntegrateFormat(request.format);
    if (transport === "http" && (!request.url || request.url.trim().length === 0)) {
      throw new IntegrateError("HTTP 模式需要 --url <serverUrl>（例如 http://127.0.0.1:8787）");
    }
    const snippets =
      target === "all"
        ? buildAllIntegrations({ transport, ...(request.url ? { server_url: request.url } : {}) })
        : [buildIntegration(target, { transport, ...(request.url ? { server_url: request.url } : {}) })];

    if (format === "json") {
      io.out(
        pretty({
          skill_path: INTEGRATE_SKILL_PATH,
          transport,
          snippets,
        }),
      );
      return 0;
    }

    const lines: string[] = [
      `Savalet（知侍）接入片段（${transport} 传输）`,
      `通用技能：${INTEGRATE_SKILL_PATH}（复制到对应 Harness 的 skills 目录）。`,
      "",
    ];
    for (const snippet of snippets) {
      lines.push(`## ${snippet.label} -> ${snippet.config_path}（${snippet.config_format}）`);
      lines.push("```" + snippet.config_format);
      lines.push(snippet.config.trimEnd());
      lines.push("```");
      for (const note of snippet.notes) lines.push(`- ${note}`);
      lines.push("");
    }
    lines.push("安全提示：以上片段只含 ${SAVALET_OWNER_TOKEN} 占位符，不会读取或打印真实密钥。");
    io.out(lines.join("\n"));
    return 0;
  } catch (error) {
    if (error instanceof IntegrateError) {
      io.err(error.message);
      return error.exit_code;
    }
    io.err("生成接入配置失败：内部错误。");
    return 1;
  }
}
