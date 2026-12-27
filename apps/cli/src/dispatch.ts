import { parseArgs } from "node:util";
import manifest from "../package.json" with { type: "json" };
import type { McpCheck } from "@savalet/app-server/mcp-doctor";
import { optionValue, terminal, type Output } from "./output.ts";

export const APP_CLI_NAME = manifest.name;
export const CLI_VERSION = manifest.version;

export function formatMcpCheck(result: McpCheck, en: boolean) {
  const scope = en ? "Only a new MCP process is checked. Existing connections are unchanged."
    : "自检仅检查新进程，不会更新已有连接。";
  if (result.ok && result.warning === "SCOPE_REDUCED") return en
    ? `MCP · SCOPE_REDUCED · ${result.duration_ms} ms. Retrieval works, but some configured scopes are unavailable. Check workspace access and reconnect Savalet MCP. ${scope}`
    : `MCP · SCOPE_REDUCED · ${result.duration_ms} ms。检索可用，部分配置的范围已不可用。请核对工作区授权，再重新连接 Savalet MCP。${scope}`;
  if (result.ok) return en
    ? `Local MCP check passed · ${result.duration_ms} ms. ${scope} After an upgrade or permission change, reconnect Savalet MCP in each affected client. If needed, save your work and fully quit and reopen the client.`
    : `本机 MCP 自检通过 · ${result.duration_ms} ms。${scope}升级或更改授权后，请在各相关客户端重新连接 Savalet MCP。没有重连入口时，请保存工作，完全退出并重开客户端。`;
  const hint = result.code === "MCP_RESTART_REQUIRED"
    ? (en ? "Check the new configuration and retry. Reconnect Savalet MCP in each affected client."
      : "请核对变更后的配置并重试，在各相关客户端重新连接 Savalet MCP。")
    : result.code === "SQLITE_BUSY" || result.code === "RATE_LIMITED"
    ? (en ? "Wait a moment and retry." : "请稍后重试。")
    : result.code.startsWith("SQLITE_")
    ? (en ? "Check the data directory and index a workspace." : "请核对数据目录，并确认知识库已建立索引。")
    : result.code.startsWith("IPC_") || result.code === "INVALID_BASE_URL" || result.code === "AUTH_REQUIRED"
    ? (en ? "Check the local endpoint and its authorization." : "请核对本机服务地址及对应授权。")
    : ["ACTION_FORBIDDEN", "SCOPE_FORBIDDEN", "PATH_FORBIDDEN"].includes(result.code)
    ? (en ? "Verify that local access is allowed for this configuration." : "请核对此配置是否允许本机访问。")
    : (en ? "Check the installation and configuration, then retry." : "请核对本机安装及配置后重试。");
  return `MCP · ${result.stage} · ${result.code} · ${hint} ${scope}`;
}

export class CliError extends Error {
  readonly code: string;
  readonly exit_code: number;

  constructor(code: string, message: string, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exit_code = exitCode;
  }
}

export interface ParsedCliCommand {
  command: string;
  positionals: string[];
  values: Record<string, unknown>;
  config_path?: string;
  server_url?: string;
}

const CLI_OPTIONS = {
  config: { type: "string" as const },
  help: { type: "boolean" as const, short: "h" },
  lang: { type: "string" as const },
  version: { type: "boolean" as const, short: "v" },
  workspace: { type: "string" as const, short: "w" },
  partition: { type: "string" as const, short: "p" },
  domain: { type: "string" as const, short: "d" },
  mode: { type: "string" as const },
  "top-k": { type: "string" as const },
  "max-chars": { type: "string" as const },
  "source-path": { type: "string" as const },
  "max-depth": { type: "string" as const },
  "no-profile": { type: "boolean" as const },
  start: { type: "string" as const },
  end: { type: "string" as const },
  title: { type: "string" as const },
  body: { type: "string" as const },
  kind: { type: "string" as const },
  lines: { type: "string" as const },
  heading: { type: "string" as const },
  tags: { type: "string" as const },
  agent: { type: "string" as const },
  doc: { type: "string" as const },
  out: { type: "string" as const, short: "o" },
  full: { type: "boolean" as const },
  id: { type: "string" as const },
  scope: { type: "string" as const },
  status: { type: "string" as const },
  format: { type: "string" as const },
  server: { type: "string" as const },
  transport: { type: "string" as const },
  url: { type: "string" as const },
  "include-drafts": { type: "boolean" as const },
  "profile-only": { type: "boolean" as const },
  "exclude-drafts": { type: "boolean" as const },
};

export function parseCliArgs(argv: readonly string[]): ParsedCliCommand {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: CLI_OPTIONS,
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CliError("INVALID_ARGUMENTS", optionValue(argv, "--lang") === "en"
      ? `Invalid arguments. ${message}` : `参数不合法：${message}`, 2);
  }
  const positionals = parsed.positionals.map((value) => String(value));
  const command = positionals[0] ?? "";
  if (parsed.values["source-path"] !== undefined && command !== "brief") {
    throw new CliError("INVALID_ARGUMENTS", parsed.values.lang === "en"
      ? "--source-path is only available with savalet brief."
      : "--source-path 仅适用于 savalet brief。", 2);
  }
  return {
    command,
    positionals,
    values: parsed.values as Record<string, unknown>,
    ...(typeof parsed.values.config === "string" ? { config_path: parsed.values.config } : {}),
    ...(typeof parsed.values.server === "string" ? { server_url: parsed.values.server } : {}),
  };
}

function usage(en: boolean) {
  const t = (zh: string, english: string) => en ? english : zh;
  return [
    t("Savalet（知侍）本地 CLI", "Savalet local CLI"),
    "",
    t("本机 Work", "Local Work"),
    "  savalet status [--session ID] [--format json]    " + t("检查工作台与任务", "Check the workbench and tasks"),
    "  savalet tui [-w ID | -p ID] [--session ID]        " + t("交互、续做、逐项审批", "Chat, resume and review actions"),
    "  savalet run [" + t("任务", "TASK") + "|-] [--format text|json|jsonl]  " + t("只读调用，支持标准输入", "Read-only task or UTF-8 stdin"),
    "  savalet run --help                               " + t("查看本机连接与授权方式", "Connection and access options"),
    "  --lang zh|en                                     " + t("切换帮助和 Work 界面语言", "Help and Work interface language"),
    "",
    t("资料、批注与外部接入", "Knowledge, annotations and integrations"),
    "  savalet doctor [--config PATH] [--format text|json]  " + t("自检本地 MCP 与简报", "Check local MCP and brief retrieval"),
    '  savalet brief "' + t("查询", "query") + '" [--domain NAME] [--partition ID] [--workspace ID]',
    "      [--source-path RELATIVE_FILE] [--mode hybrid|lexical|vector] [--top-k N] [--max-chars N] [--no-profile] [--format md|json]",
    "  savalet outline DOC_ID [--max-depth 1-6] [--format md|json]",
    "  savalet slice DOC_ID [--start N] [--end N] [--format md|json]",
    "  savalet annotate DOC_ID --title TITLE --body TEXT [--kind insight|pitfall|summary|correction|todo]",
    "      [--lines N-M] [--heading NAME] [--tags t1,t2] [--agent NAME] [--format md|json]",
    "  savalet annotations [--status draft|active|all] [--doc DOC_ID] [--kind KIND] [--format md|json]",
    "  savalet export-pack [--out DIR] [--profile-only | --partition ID] [--domain NAME] [--include-drafts] [--format md|json]",
    "  savalet integrate [TARGET|all] [--transport cli-skill|stdio|http] [--url URL] [--format json|text]",
    "  savalet integrate --help                         " + t("列出支持的客户端", "List supported clients"),
    "",
    t("本机管理", "Local administration"),
    "  savalet scan [--workspace ID] [--full] [--config PATH]",
    '  savalet ask "' + t("问题", "question") + '" [--workspace ID] [--config PATH]',
    "  savalet profile list [--status draft|active|rejected] [--scope SCOPE]",
    "  savalet profile confirm --id ENTRY_ID",
    "  savalet profile reject --id ENTRY_ID",
    "  savalet profile export [--scope SCOPE1,SCOPE2] [--format json|md] [--exclude-drafts]",
    "  savalet serve [--config PATH]",
    "",
    "  --config PATH   " + t("本地配置文件", "Local configuration file"),
    "  --server URL    " + t("本机工作台或主人管理 API 地址", "Local workbench or owner API URL"),
    "  --help, -h      " + t("显示帮助", "Show help"),
    "  --version, -v   " + t("显示版本", "Show version"),
    "",
    t("brief、outline、slice 和 export-pack 默认只读本机索引。显式指定 IPC 端点时仅通过该端点读取索引。",
      "brief, outline, slice and export-pack read the local index in read-only mode by default. An explicit IPC endpoint is the sole source for index reads."),
    t("笔记写入须逐项确认并复核路径。主人管理命令需 SAVALET_OWNER_TOKEN。", "Note writes require individual approval and path checks. Owner administration requires SAVALET_OWNER_TOKEN."),
    t("请勿将主人凭据交给其他 Agent。本工具不提供文件删除或任意 Shell 执行。", "Keep owner credentials private. The CLI cannot delete files or run arbitrary shell commands."),
  ].join("\n");
}

// Both the executable and the library use this router. In the executable,
// only an actual offline/admin command crosses the lazy back-end boundary.
export async function dispatch(
  argv: readonly string[],
  io: Output = terminal,
  offline: (parsed: ParsedCliCommand) => Promise<number>,
): Promise<number> {
  const work = ["run", "tui", "status"];
  const help = argv[0] === "help" && work.includes(argv[1] ?? "");
  const prefix = argv[0] === "--lang" ? 2 : argv[0]?.startsWith("--lang=") ? 1 : 0;
  if (help || work.includes(argv[prefix] ?? "")) {
    const args = help ? [argv[1]!, "--help", ...argv.slice(2)]
      : prefix ? [argv[prefix]!, ...argv.slice(0, prefix), ...argv.slice(prefix + 1)] : argv;
    return (await import("./agent/command.ts")).agentCommand(args, io);
  }

  let parsed: ParsedCliCommand;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    io.err(error.message);
    return error.exit_code;
  }
  const { lang } = parsed.values;
  const en = lang === "en";
  if (lang !== undefined && !en && lang !== "zh") {
    io.err("--lang zh|en");
    return 2;
  }
  if (parsed.values.version === true) {
    io.out(`${APP_CLI_NAME} ${CLI_VERSION}`);
    return 0;
  }
  if (parsed.values.help === true || parsed.command === "help" || parsed.command === "") {
    io.out(usage(en));
    if (parsed.command === "integrate" || parsed.command === "help" && parsed.positionals[1] === "integrate") {
      const { INTEGRATE_TARGETS, INTEGRATE_SKILL_PATH } = await import("./integrate.ts");
      io.out("\nTARGET  " + INTEGRATE_TARGETS.join(" | ") + "\n" + INTEGRATE_SKILL_PATH);
    }
    return parsed.command === "" && parsed.values.help !== true ? 2 : 0;
  }

  if (parsed.command === "doctor") {
    const { format } = parsed.values;
    if (parsed.positionals.length !== 1 || (format !== undefined && format !== "text" && format !== "json") ||
        (parsed.config_path !== undefined && !parsed.config_path.trim()) ||
        Object.keys(parsed.values).some(key => !["config", "lang", "format"].includes(key))) {
      io.err("savalet doctor [--config PATH] [--format text|json] [--lang zh|en]");
      return 2;
    }
    const { checkMcp } = await import("@savalet/app-server/mcp-doctor");
    const result = await checkMcp(parsed.config_path ? { ...process.env, SAVALET_CONFIG: parsed.config_path } : process.env);
    if (format === "json") io.out(JSON.stringify(result));
    else if (result.ok) io.out(formatMcpCheck(result, en));
    else io.err(formatMcpCheck(result, en));
    return result.ok ? 0 : 1;
  }
  if (lang !== undefined) {
    io.err(en ? "--lang applies to help, doctor, run, status and tui." : "--lang 仅用于帮助、doctor、run、status 和 tui。");
    return 2;
  }
  // 接入配置生成完全离线，不需要启动服务或读取配置。
  if (parsed.command === "integrate") {
    const { runIntegrate } = await import("./integrate.ts");
    return runIntegrate(
      {
        ...(parsed.positionals[1] ? { target: parsed.positionals[1] } : {}),
        ...(typeof parsed.values.transport === "string"
          ? { transport: parsed.values.transport }
          : {}),
        ...(typeof parsed.values.url === "string" ? { url: parsed.values.url } : {}),
        ...(typeof parsed.values.format === "string" ? { format: parsed.values.format } : {}),
      },
      io,
    );
  }

  return offline(parsed);
}
