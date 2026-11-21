import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import type {
  Answer,
  RequestContext,
  SavaletdClient,
  UserProfileEntry,
  UserProfileExport,
  UserProfileStatus,
} from "@savalet/contracts";
import type { OrchestratorDeps } from "@savalet/orchestrator";
import { handleRequest } from "@savalet/orchestrator";
import { executeApprovedNoteWrite, type LocalNoteWriteResult } from "@savalet/plugin-local-notes";
import {
  ApprovalCapturingRuntime,
  ConfigError,
  buildOwnerContext,
  createDefaultAppServices,
  createIpcClient,
  createLlmGateway,
  createOrchestratorDeps,
  createPluginRuntime,
  createSavaletServer,
  loadAppConfig,
  noteScopeForWorkspace,
  ownerVisibleScopes,
  readOwnerToken,
  workspaceRoot,
  type AppRequestHandler,
  type PluginRuntime,
  type SavaletAppConfig,
} from "@savalet/app-server";
import {
  INTEGRATE_SKILL_PATH,
  INTEGRATE_TARGETS,
  runIntegrate,
} from "./integrate.ts";

/**
 * Savalet 本地 CLI。
 *
 * 只负责参数解析、交互确认与终端展示；检索走 Local IPC，问答走 orchestrator，
 * 受控写入必须先经终端人工确认，再由 `executeApprovedNoteWrite` 复核路径与作用域。
 */

export const APP_CLI_NAME = "@savalet/app-cli";
export const CLI_VERSION = "0.1.0";

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
  confirm(question: string): Promise<boolean>;
}

export interface AdminProfileClient {
  list(filter: { status?: UserProfileStatus; scope?: string }): Promise<UserProfileEntry[]>;
  confirm(entryId: string): Promise<UserProfileEntry>;
  reject(entryId: string): Promise<UserProfileEntry>;
  exportProfile(options: {
    scope_filter?: string[];
    include_drafts: boolean;
  }): Promise<UserProfileExport>;
}

export interface CliRuntime {
  config: SavaletAppConfig;
  ipc: SavaletdClient;
  plugin_runtime: PluginRuntime;
  deps: OrchestratorDeps;
  admin: AdminProfileClient;
  io: CliIo;
  handle: AppRequestHandler;
  note_writer: typeof executeApprovedNoteWrite;
  serve: () => Promise<void>;
  cwd: string;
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

// ---------- 默认 IO ----------

export function createNodeCliIo(): CliIo {
  return {
    out(line: string) {
      process.stdout.write(`${line}\n`);
    },
    err(line: string) {
      process.stderr.write(`${line}\n`);
    },
    async confirm(question: string): Promise<boolean> {
      const reader = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const answer = await reader.question(`${question} [y/N] `);
        return /^y(es)?$/i.test(answer.trim());
      } finally {
        reader.close();
      }
    },
  };
}

// ---------- 主人管理 HTTP 客户端 ----------

interface AdminClientOptions {
  base_url: string;
  token: string | null;
  fetch_impl?: typeof fetch;
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]" ||
    hostname === "localhost"
  );
}

/**
 * 只允许通过本机回环地址访问管理 API，避免把主人 Token 发送到远端。
 */
export function createHttpAdminProfileClient(
  options: AdminClientOptions,
): AdminProfileClient {
  let base: URL;
  try {
    base = new URL(options.base_url);
  } catch {
    throw new CliError("INVALID_SERVER_URL", "管理 API 地址不是合法 URL", 2);
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new CliError("INVALID_SERVER_URL", "管理 API 只允许 http/https", 2);
  }
  if (!isLoopbackHost(base.hostname)) {
    throw new CliError(
      "INVALID_SERVER_URL",
      "主人 Token 只能发往本机回环地址；请使用 ssh 隧道或本地部署",
      2,
    );
  }
  const fetchImpl = options.fetch_impl ?? globalThis.fetch;
  const token = options.token;

  async function request(path: string, init: RequestInit = {}): Promise<unknown> {
    if (!token) {
      throw new CliError(
        "AUTH_REQUIRED",
        "缺少主人 Token：请设置环境变量 SAVALET_OWNER_TOKEN",
        1,
      );
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    };
    let response: Response;
    try {
      response = await fetchImpl(new URL(path, base).toString(), { ...init, headers });
    } catch {
      throw new CliError("SERVER_UNAVAILABLE", "无法连接本地 Savalet 服务（先运行 savalet serve）", 1);
    }
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (!response.ok) {
      const errorCode =
        body && typeof body === "object" && "error" in body
          ? String((body as { error?: unknown }).error)
          : `HTTP_${response.status}`;
      throw new CliError(errorCode, `管理接口拒绝请求：${errorCode}`, 1);
    }
    return body;
  }

  return {
    async list(filter) {
      const query = new URLSearchParams();
      if (filter.status) query.set("status", filter.status);
      if (filter.scope) query.set("scope", filter.scope);
      const body = (await request(`/api/admin/profile?${query.toString()}`)) as {
        entries?: unknown;
      };
      return Array.isArray(body?.entries) ? (body.entries as UserProfileEntry[]) : [];
    },
    async confirm(entryId) {
      const body = (await request("/api/admin/profile/confirm", {
        method: "POST",
        body: JSON.stringify({ entry_id: entryId }),
      })) as { entry: UserProfileEntry };
      return body.entry;
    },
    async reject(entryId) {
      const body = (await request("/api/admin/profile/reject", {
        method: "POST",
        body: JSON.stringify({ entry_id: entryId }),
      })) as { entry: UserProfileEntry };
      return body.entry;
    },
    async exportProfile(options) {
      const query = new URLSearchParams();
      if (options.scope_filter && options.scope_filter.length > 0) {
        query.set("scope", options.scope_filter.join(","));
      }
      query.set("include_drafts", options.include_drafts ? "true" : "false");
      return (await request(`/api/admin/profile/export?${query.toString()}`)) as UserProfileExport;
    },
  };
}

/** 无 Token 时的占位客户端：所有命令给出明确提示，而不是静默失败。 */
function createUnavailableAdminClient(): AdminProfileClient {
  const fail = (): never => {
    throw new CliError(
      "AUTH_REQUIRED",
      "缺少主人 Token：请设置环境变量 SAVALET_OWNER_TOKEN",
      1,
    );
  };
  return {
    async list() {
      return fail();
    },
    async confirm() {
      return fail();
    },
    async reject() {
      return fail();
    },
    async exportProfile() {
      return fail();
    },
  };
}

// ---------- 默认运行时 ----------

export interface CreateCliRuntimeOptions {
  config_path?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  io?: CliIo;
  server_url?: string;
}

function defaultServerUrl(config: SavaletAppConfig): string {
  const host =
    config.server.host === "0.0.0.0" || config.server.host === "::" ? "127.0.0.1" : config.server.host;
  return `http://${host}:${config.server.port}`;
}

function waitForSignal(): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      process.off("SIGINT", done);
      process.off("SIGTERM", done);
      resolve();
    };
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
}

export async function createDefaultCliRuntime(
  options: CreateCliRuntimeOptions = {},
): Promise<CliRuntime> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const io = options.io ?? createNodeCliIo();
  let loaded;
  try {
    loaded = loadAppConfig({
      ...(options.config_path ? { config_path: options.config_path } : {}),
      cwd,
      env,
    });
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new CliError("CONFIG_ERROR", error.message, 2);
    }
    throw error;
  }
  const config = loaded.config;
  const ipc = createIpcClient(config);
  const llm = createLlmGateway(config, env);
  const pluginRuntime = await createPluginRuntime(config, ipc, {});
  const services = await createDefaultAppServices(config, ipc, llm, cwd, env);
  const deps = createOrchestratorDeps(config, ipc, pluginRuntime, services, llm);
  const token = readOwnerToken(config, env);
  const adminBase = options.server_url ?? env.SAVALET_SERVER_URL ?? defaultServerUrl(config);
  const admin = token
    ? createHttpAdminProfileClient({ base_url: adminBase, token })
    : createUnavailableAdminClient();

  const serve = async (): Promise<void> => {
    const server = await createSavaletServer({
      config,
      ipc,
      env,
      cwd,
      runtime: pluginRuntime,
      services,
      ...(llm ? { llm } : {}),
    });
    await server.listen();
    io.out(`Savalet 本地服务已启动：${server.url ?? adminBase}`);
    io.out("管理接口需要 SAVALET_OWNER_TOKEN；按 Ctrl+C 停止。");
    await waitForSignal();
    await server.close();
    io.out("Savalet 本地服务已停止。");
  };

  return {
    config,
    ipc,
    plugin_runtime: pluginRuntime,
    deps,
    admin,
    io,
    handle: handleRequest,
    note_writer: executeApprovedNoteWrite,
    serve,
    cwd,
  };
}

// ---------- 参数解析 ----------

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
  version: { type: "boolean" as const, short: "v" },
  workspace: { type: "string" as const, short: "w" },
  full: { type: "boolean" as const },
  id: { type: "string" as const },
  scope: { type: "string" as const },
  status: { type: "string" as const },
  format: { type: "string" as const },
  server: { type: "string" as const },
  transport: { type: "string" as const },
  url: { type: "string" as const },
  "include-drafts": { type: "boolean" as const },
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
    throw new CliError("INVALID_ARGUMENTS", `参数不合法：${message}`, 2);
  }
  const positionals = parsed.positionals.map((value) => String(value));
  const command = positionals[0] ?? "";
  return {
    command,
    positionals,
    values: parsed.values as Record<string, unknown>,
    ...(typeof parsed.values.config === "string" ? { config_path: parsed.values.config } : {}),
    ...(typeof parsed.values.server === "string" ? { server_url: parsed.values.server } : {}),
  };
}

const USAGE = `Savalet（知侍）本地 CLI

用法：
  savalet scan [--workspace <id>] [--full] [--config <path>]
  savalet ask "<问题>" [--workspace <id>] [--config <path>]
  savalet profile list [--status draft|active|rejected] [--scope <scope>]
  savalet profile confirm --id <entry_id>
  savalet profile reject --id <entry_id>
  savalet profile export [--scope <scope1,scope2>] [--format json|md] [--exclude-drafts]
  savalet integrate [${INTEGRATE_TARGETS.join("|")}|all] [--transport stdio|http] [--url <serverUrl>] [--format json|text]
  savalet serve [--config <path>]

全局选项：
  --config <path>   指定配置文件（默认 config/savalet.local.yaml 或 config/savalet.example.yaml）
  --server <url>    主人管理 API 地址（默认 http://127.0.0.1:<server.port>）
  --help, -h        显示帮助
  --version, -v     显示版本

接入说明：
  - savalet integrate 只输出 MCP 配置模板，HTTP 模式使用 \${SAVALET_OWNER_TOKEN} 占位符；
  - 通用技能文件：${INTEGRATE_SKILL_PATH}。

安全说明：
  - 笔记写入必须先交互确认，再由服务端执行 checkPath(write_note) 校验；
  - 主人管理命令需要环境变量 SAVALET_OWNER_TOKEN；
  - 本工具不提供文件删除或任意 Shell 执行。`;

// ---------- 命令实现 ----------

function validateWorkspace(runtime: CliRuntime, workspaceId: string | undefined): string | undefined {
  if (workspaceId === undefined) return undefined;
  if (!runtime.config.workspaces.some((workspace) => workspace.id === workspaceId)) {
    throw new CliError("INVALID_WORKSPACE", `未知工作区：${workspaceId}`, 2);
  }
  return workspaceId;
}

function answerSummary(answer: Answer): string[] {
  return [
    `路由：${answer.route}`,
    `模型调用：${answer.usage.model_calls} 次（${answer.usage.model_tier}）`,
    `Token：输入 ${answer.usage.input_tokens} / 输出 ${answer.usage.output_tokens}`,
    `耗时：${answer.usage.latency_ms} ms`,
    ...(answer.warnings.length > 0 ? [`提示：${answer.warnings.join("，")}`] : []),
  ];
}

async function commandScan(runtime: CliRuntime, parsed: ParsedCliCommand): Promise<number> {
  const requested = validateWorkspace(
    runtime,
    typeof parsed.values.workspace === "string" ? parsed.values.workspace : undefined,
  );
  const targets = requested
    ? runtime.config.workspaces.filter((workspace) => workspace.id === requested)
    : runtime.config.workspaces;
  if (targets.length === 0) {
    runtime.io.err("没有已配置的工作区；请在配置文件中登记受控目录。");
    return 2;
  }
  let failed = 0;
  for (const workspace of targets) {
    try {
      const result = await runtime.ipc.scanWorkspace({
        workspace_id: workspace.id,
        mode: parsed.values.full === true ? "full" : "incremental",
      });
      runtime.io.out(
        `已扫描 ${workspace.id}：${result.scanned_files} 个文件，${result.changes_count} 个变更，${result.dirty_dirs.length} 个脏目录。`,
      );
    } catch (error) {
      failed += 1;
      const code = error instanceof Error ? error.message.slice(0, 160) : "SCAN_FAILED";
      runtime.io.err(`扫描失败 ${workspace.id}：${code}`);
    }
  }
  return failed === 0 ? 0 : 1;
}

async function writeApprovedNotes(
  runtime: CliRuntime,
  ctx: RequestContext,
  approvals: ReturnType<ApprovalCapturingRuntime["takePendingApprovals"]>,
): Promise<boolean> {
  let allSucceeded = true;
  for (const approval of approvals) {
    if (approval.tool_name !== "local_notes.write") {
      runtime.io.err(`未知的待确认工具：${approval.tool_name}`);
      allSucceeded = false;
      continue;
    }
    const args = approval.arguments;
    const workspaceId = typeof args.workspace_id === "string" ? args.workspace_id : "";
    const relPath = typeof args.rel_path === "string" ? args.rel_path : "";
    const content = typeof args.content === "string" ? args.content : "";
    const workspace = runtime.config.workspaces.find((item) => item.id === workspaceId);
    const scope = noteScopeForWorkspace(runtime.config, workspaceId);
    if (!workspace || !scope) {
      runtime.io.err(`写入被拒绝：工作区 ${workspaceId || "(未知)"} 不允许主人写入。`);
      allSucceeded = false;
      continue;
    }
    runtime.io.out(`\n待确认写入：${workspaceId}/${relPath}（${Buffer.byteLength(content, "utf8")} 字节）`);
    const preview = content.length > 800 ? `${content.slice(0, 800)}\n…[已截断]` : content;
    runtime.io.out(preview);
    const confirmed = await runtime.io.confirm("确认写入这条笔记吗？");
    if (!confirmed) {
      runtime.io.out("已取消写入，未落盘。");
      continue;
    }
    const result: LocalNoteWriteResult = await runtime.note_writer(
      ctx,
      runtime.ipc,
      {
        workspace_id: workspaceId,
        scope,
        rel_path: relPath,
        content,
        mode: args.mode === "append" ? "append" : "create",
        confirmed_by: ctx.viewer.user_id,
        confirmed_at: new Date().toISOString(),
      },
      {
        workspace_root: workspaceRoot(workspace, runtime.cwd),
        workspace_visibility: workspace.visibility,
        now: () => new Date(),
      },
    );
    if (result.status === "success") {
      runtime.io.out(
        `已写入 ${result.rel_path}（${result.bytes_written} 字节，审计 ${result.audit.audit_id}）。`,
      );
    } else {
      allSucceeded = false;
      runtime.io.err(`写入失败：${result.reason_code}（${result.rel_path}）`);
    }
  }
  return allSucceeded;
}

async function commandAsk(runtime: CliRuntime, parsed: ParsedCliCommand): Promise<number> {
  const question = parsed.positionals.slice(1).join(" ").trim();
  if (question.length === 0) {
    runtime.io.err('用法：savalet ask "<问题>" [--workspace <id>]');
    return 2;
  }
  const workspaceId = validateWorkspace(
    runtime,
    typeof parsed.values.workspace === "string" ? parsed.values.workspace : undefined,
  );
  const ctx = buildOwnerContext(
    { workspace_id: workspaceId },
    question,
    runtime.config,
  );
  const capturing = new ApprovalCapturingRuntime(runtime.plugin_runtime.tools);
  const deps: OrchestratorDeps = { ...runtime.deps, tools: capturing };

  let answer: Answer;
  try {
    answer = await runtime.handle(ctx, deps);
  } catch {
    runtime.io.err("问答失败：内部错误。");
    return 1;
  }
  for (const line of answerSummary(answer)) runtime.io.out(line);
  runtime.io.out("");
  runtime.io.out(answer.text);
  if (answer.evidence_ids.length > 0) {
    runtime.io.out("");
    runtime.io.out(`证据：${answer.evidence_ids.join(", ")}`);
  }

  const approvals = capturing.takePendingApprovals();
  if (approvals.length === 0) return 0;
  const ok = await writeApprovedNotes(runtime, ctx, approvals);
  return ok ? 0 : 1;
}

function parseScopeFilter(value: unknown): string[] | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  return value
    .split(",")
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);
}

function printProfileEntry(io: CliIo, entry: UserProfileEntry): void {
  io.out(`[${entry.status}] ${entry.scope} · ${entry.category}/${entry.key}`);
  io.out(`  ${entry.value}`);
  io.out(
    `  id=${entry.entry_id} · 来源=${entry.evidence.source_session_id || "-"} · 摘录=${entry.evidence.excerpt || "-"}`,
  );
}

async function commandProfile(runtime: CliRuntime, parsed: ParsedCliCommand): Promise<number> {
  const subcommand = parsed.positionals[1] ?? "list";
  if (subcommand === "list") {
    const statusValue = parsed.values.status;
    const status =
      statusValue === "draft" || statusValue === "active" || statusValue === "rejected"
        ? statusValue
        : undefined;
    if (statusValue !== undefined && !status) {
      runtime.io.err("--status 只允许 draft、active 或 rejected。");
      return 2;
    }
    const scope = typeof parsed.values.scope === "string" ? parsed.values.scope : undefined;
    const entries = await runtime.admin.list({
      ...(status ? { status } : {}),
      ...(scope ? { scope } : {}),
    });
    if (entries.length === 0) {
      runtime.io.out("没有匹配的画像条目。");
      return 0;
    }
    for (const entry of entries) printProfileEntry(runtime.io, entry);
    return 0;
  }

  if (subcommand === "confirm" || subcommand === "reject") {
    const entryId = typeof parsed.values.id === "string" ? parsed.values.id : "";
    if (!entryId) {
      runtime.io.err(`用法：savalet profile ${subcommand} --id <entry_id>`);
      return 2;
    }
    const entry =
      subcommand === "confirm"
        ? await runtime.admin.confirm(entryId)
        : await runtime.admin.reject(entryId);
    runtime.io.out(
      `${subcommand === "confirm" ? "已确认" : "已驳回"} ${entry.entry_id}（当前状态：${entry.status}）。`,
    );
    return 0;
  }

  if (subcommand === "export") {
    const format = parsed.values.format === "md" ? "md" : parsed.values.format === "json" || parsed.values.format === undefined ? "json" : null;
    if (format === null) {
      runtime.io.err("--format 只允许 json 或 md。");
      return 2;
    }
    const scopeFilter = parseScopeFilter(parsed.values.scope);
    const allowed = ownerVisibleScopes(runtime.config);
    if (scopeFilter?.some((scope) => !allowed.includes(scope))) {
      runtime.io.err("导出作用域超出当前主人可见范围。");
      return 2;
    }
    const includeDrafts =
      parsed.values["exclude-drafts"] === true
        ? false
        : parsed.values["include-drafts"] === true
          ? true
          : true;
    const exported = await runtime.admin.exportProfile({
      ...(scopeFilter ? { scope_filter: scopeFilter } : {}),
      include_drafts: includeDrafts,
    });
    runtime.io.out(format === "md" ? exported.markdown_snippet : JSON.stringify(exported, null, 2));
    return 0;
  }

  runtime.io.err("用法：savalet profile list|confirm|reject|export ...");
  return 2;
}

export async function runCli(
  argv: readonly string[],
  providedRuntime?: CliRuntime,
): Promise<number> {
  let parsed: ParsedCliCommand;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    if (error instanceof CliError) {
      (providedRuntime?.io ?? createNodeCliIo()).err(error.message);
      return error.exit_code;
    }
    throw error;
  }

  const io = providedRuntime?.io ?? createNodeCliIo();
  if (parsed.values.version === true) {
    io.out(`${APP_CLI_NAME} ${CLI_VERSION}`);
    return 0;
  }
  if (parsed.values.help === true || parsed.command === "help" || parsed.command === "") {
    io.out(USAGE);
    return parsed.command === "" && parsed.values.help !== true ? 2 : 0;
  }

  // 接入配置生成完全离线，不需要启动服务或读取配置。
  if (parsed.command === "integrate") {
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

  let runtime: CliRuntime;
  try {
    runtime =
      providedRuntime ??
      (await createDefaultCliRuntime({
        ...(parsed.config_path ? { config_path: parsed.config_path } : {}),
        ...(parsed.server_url ? { server_url: parsed.server_url } : {}),
        io,
      }));
  } catch (error) {
    if (error instanceof CliError) {
      io.err(error.message);
      return error.exit_code;
    }
    if (error instanceof ConfigError) {
      io.err(error.message);
      return 2;
    }
    io.err("初始化 CLI 失败。");
    return 1;
  }

  try {
    switch (parsed.command) {
      case "scan":
        return await commandScan(runtime, parsed);
      case "ask":
        return await commandAsk(runtime, parsed);
      case "profile":
        return await commandProfile(runtime, parsed);
      case "serve":
        await runtime.serve();
        return 0;
      default:
        runtime.io.err(`未知命令：${parsed.command}\n\n${USAGE}`);
        return 2;
    }
  } catch (error) {
    if (error instanceof CliError) {
      runtime.io.err(error.message);
      return error.exit_code;
    }
    if (error instanceof ConfigError) {
      runtime.io.err(error.message);
      return 2;
    }
    runtime.io.err("命令执行失败：内部错误。");
    return 1;
  }
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
  process.exitCode = await runCli(argv);
}

// ---------- 第三波次：一键接入生成器对外导出 ----------

export {
  INTEGRATE_DEFAULT_SERVER_URL,
  INTEGRATE_SKILL_PATH,
  INTEGRATE_STDIO_COMMAND,
  INTEGRATE_TARGETS,
  INTEGRATE_TOKEN_PLACEHOLDER,
  IntegrateError,
  buildAllIntegrations,
  buildIntegration,
  normalizeMcpHttpEndpoint,
  resolveIntegrateFormat,
  resolveIntegrateTarget,
  resolveIntegrateTransport,
  runIntegrate,
} from "./integrate.ts";
export type {
  IntegrateCommandTarget,
  IntegrateFormat,
  IntegrateOptions,
  IntegrateSnippet,
  IntegrateTarget,
  IntegrateTransport,
} from "./integrate.ts";
