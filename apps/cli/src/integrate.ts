/**
 * `savalet integrate` 一键接入生成器（D019）。
 *
 * 只根据固定模板输出配置片段：
 * - 绝不读取 `.env.local`、配置 YAML 或任何真实密钥；
 * - HTTP 模式统一使用 `${SAVALET_OWNER_TOKEN}` 占位符或环境变量名；
 * - 输出可直接粘贴到对应 Harness 的配置文件。
 */

import { statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
export const INTEGRATE_STDIO_COMMAND = process.execPath;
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
  config_format: "json" | "toml" | "yaml" | "bash" | "powershell";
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

// Same layout as the MCP doctor. esbuild puts shared desktop modules in
// runtime/scripts. Source modules and standalone entries live in apps/cli/src.
// Never resolve executable code from an agent's cwd or its data directory.
export function integrationPaths(moduleUrl: string) {
  const file = fileURLToPath(moduleUrl);
  const folder = dirname(file);
  const root = resolve(folder, basename(folder) === "scripts" ? ".." : "../../..");
  const entry = file.endsWith(".ts") ? "main.ts" : "main.mjs";
  return {
    mcp: join(root, "apps", "mcp-server", "src", entry),
    cli: join(root, "apps", "cli", "src", entry),
    skill: join(root, INTEGRATE_SKILL_PATH),
    skillsDir: join(root, "skills"),
  };
}

const paths = integrationPaths(import.meta.url);
const stdio = { command: INTEGRATE_STDIO_COMMAND, args: [paths.mcp] };

function available(file: string) {
  try { return !/[\x00-\x1f\x7f]/.test(file) && statSync(file).isFile(); }
  catch { return false; }
}

export function checkIntegrationFiles(transport: IntegrateTransport, local = paths) {
  if (transport === "http") return;
  const required = transport === "stdio" ? [local.mcp] : [local.cli, local.skill];
  if (![INTEGRATE_STDIO_COMMAND, ...required].every(available)) {
    const label = transport === "stdio" ? "MCP 文件" : "CLI 或技能文件";
    throw new IntegrateError(`当前安装的 ${label}不可用。请检查安装是否完整，修复后重新运行 savalet integrate。`);
  }
}

export function cliInvocation(command: string, entry: string, platform = process.platform) {
  const windows = platform === "win32";
  const quote = (value: string) => "'" + value.replaceAll("'", windows ? "''" : "'\"'\"'") + "'";
  return (windows ? "& " : "") + quote(command) + " " + quote(entry);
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
    throw new IntegrateError("--url 不是合法地址");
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

const knowledgeNote = "本机独立模式直接只读查询已授权的本地索引。显式绑定 IPC 后只使用该服务，连接或授权失败时不会改读本地索引。";

function cliSkillNotes(skillDir: string): string[] {
  return [
    `将 ${paths.skill} 复制到 ${skillDir}，Agent 可按需调用 ${INTEGRATE_CLI_COMMAND} brief / slice。`,
    knowledgeNote,
  ];
}

function cliSkillConfig(skillDir: string): string {
  const cli = cliInvocation(process.execPath, paths.cli);
  return [
    `# 1) 将通用技能复制到 ${skillDir}`,
    `#    源文件：${paths.skill}`,
    "",
    "# 2) 先搜索你的资料。可选填分区名称，再用结果里的文档 ID 读取原文。",
    `${cli} brief "你的查询关键词" --top-k 5`,
    `${cli} brief "你的查询关键词" --partition "你的分区名称"`,
    `${cli} slice doc_xxx --start 1 --end 80`,
    "",
  ].join("\n");
}

function stdioNotes(): string[] {
  return [
    "使用本机 Node 和 MCP 入口的绝对路径。移动安装目录后，请重新生成配置并在客户端重新连接。",
    knowledgeNote,
    "可用 savalet integrate all --transport cli-skill 查看技能位置和示例命令。",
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
    : { type: "local", command: [stdio.command, ...stdio.args] };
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
      savalet: stdio,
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
    `command = ${JSON.stringify(stdio.command)}`,
    `args = ${JSON.stringify(stdio.args)}`,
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
      savalet: stdio,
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
    `    command: ${JSON.stringify(stdio.command)}`,
    `    args: ${JSON.stringify(stdio.args)}`,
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
      savalet: stdio,
    },
  });
}

function deepseekHarnessConfig(transport: IntegrateTransport, endpoint: string): string {
  if (transport === "cli-skill") return [
    "# 将 skills 的绝对路径追加到 customSkillDirs，保留原有的目录",
    "- id: skill-filesystem",
    "  config:",
    "    customSkillDirs:",
    "      - " + JSON.stringify(paths.skillsDir),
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
      "        command: " + JSON.stringify(stdio.command),
      "        args: " + JSON.stringify(stdio.args),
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
      config_format: process.platform === "win32" ? "powershell" : "bash",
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
          ...(transport === "cli-skill" ? ["请保留已挂载的技能目录，变更后重启 DSH。", knowledgeNote] : notes),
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
        : stdio;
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
    checkIntegrationFiles(transport);
    const skillPath = transport === "http" ? INTEGRATE_SKILL_PATH : available(paths.skill) ? paths.skill : null;
    const snippets =
      target === "all"
        ? buildAllIntegrations({ transport, ...(request.url ? { server_url: request.url } : {}) })
        : [buildIntegration(target, { transport, ...(request.url ? { server_url: request.url } : {}) })];

    if (format === "json") {
      io.out(
        pretty({
          skill_path: skillPath,
          transport,
          snippets,
        }),
      );
      return 0;
    }

    const lines: string[] = [
      `Savalet（知侍）接入片段（${transport} 传输）`,
      skillPath ? `通用技能：${skillPath}（复制到对应 Harness 的 skills 目录）。` : "未找到可选技能文件。仍可使用 MCP。",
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
    lines.push(transport === "http" ? "安全提示：令牌仅用占位符或变量名表示，不会读取或打印真实密钥。"
      : "以上片段含本机安装路径，请只提供给可信客户端。");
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
