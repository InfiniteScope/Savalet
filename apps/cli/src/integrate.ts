/**
 * `savalet integrate` 一键接入生成器（D019）。
 *
 * 只根据固定模板输出配置片段：
 * - 绝不读取 `.env.local`、配置 YAML 或任何真实密钥；
 * - HTTP 模式统一使用 `${SAVALET_OWNER_TOKEN}` 占位符或环境变量名；
 * - 输出可直接粘贴到对应 Harness 的配置文件。
 */

export const INTEGRATE_TARGETS = [
  "opencode",
  "claude-code",
  "codex",
  "antigravity",
  "hermes",
  "zcode",
] as const;

export type IntegrateTarget = (typeof INTEGRATE_TARGETS)[number];
export type IntegrateCommandTarget = IntegrateTarget | "all";
export type IntegrateTransport = "stdio" | "http";
export type IntegrateFormat = "json" | "text";

export const INTEGRATE_SKILL_PATH = "skills/savalet-context/SKILL.md";
export const INTEGRATE_DEFAULT_SERVER_URL = "http://127.0.0.1:8787";
export const INTEGRATE_TOKEN_PLACEHOLDER = "${SAVALET_OWNER_TOKEN}";
export const INTEGRATE_STDIO_COMMAND = "savalet-mcp";

const TARGET_LABELS: Record<IntegrateTarget, string> = {
  opencode: "OpenCode",
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  hermes: "Hermes",
  zcode: "ZCode",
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
  /** 建议写入的配置文件。 */
  config_path: string;
  config_format: "json" | "toml" | "yaml";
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
  if (normalized === "stdio" || normalized === "http") return normalized;
  throw new IntegrateError("--transport 只允许 stdio 或 http");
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

function stdioNotes(): string[] {
  return [
    "确保 savalet-mcp 在 PATH 中；也可把 command 改为 node 并指向 apps/mcp-server/src/main.ts。",
    "stdio 传输复用同一常驻 savaletd；stdin/stdout 专用于 JSON-RPC，请勿混入日志。",
    `同时安装通用技能：${INTEGRATE_SKILL_PATH}，让 Agent 优先单次调用 savalet_brief。`,
  ];
}

function httpNotes(endpoint: string): string[] {
  return [
    `HTTP 模式连接 ${endpoint}，复用常驻 app-server 与 savaletd，零冷启动。`,
    "配置中的 ${SAVALET_OWNER_TOKEN} 是占位符：运行时请通过环境变量注入真实 Token，切勿写进仓库。",
    `同时安装通用技能：${INTEGRATE_SKILL_PATH}，让 Agent 优先单次调用 savalet_brief。`,
  ];
}

function opencodeConfig(transport: IntegrateTransport, endpoint: string): string {
  if (transport === "http") {
    return pretty({
      $schema: "https://opencode.ai/config.json",
      mcp: {
        savalet: {
          type: "remote",
          url: endpoint,
          enabled: true,
          headers: remoteHeaders(),
        },
      },
    });
  }
  return pretty({
    $schema: "https://opencode.ai/config.json",
    mcp: {
      savalet: {
        type: "local",
        command: [INTEGRATE_STDIO_COMMAND],
        enabled: true,
      },
    },
  });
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

function zcodeConfig(transport: IntegrateTransport, endpoint: string): string {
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

/** 生成单个 Harness 的接入片段；纯函数，不读取任何本地密钥。 */
export function buildIntegration(
  target: IntegrateTarget,
  options: IntegrateOptions,
): IntegrateSnippet {
  const transport = options.transport === "http" ? "http" : "stdio";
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
    case "zcode":
      return {
        target,
        label: TARGET_LABELS[target],
        transport,
        config_path: ".zcode/mcp.json",
        config_format: "json",
        config: zcodeConfig(transport, endpoint),
        notes,
      };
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
