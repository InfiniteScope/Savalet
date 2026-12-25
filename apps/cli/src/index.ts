import { existsSync } from "node:fs";
import { readRetrievalPreferences } from "@savalet/contracts/embedding";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  ANNOTATION_KINDS,
  ANNOTATION_KIND_LABELS,
  createAnnotationStore,
  formatAnnotationsMarkdown,
  loadDocContentHashMapFromSqlite,
  readAutoApproveAnnotationsSetting,
} from "@savalet/annotations";
import type {
  AnnotationKind,
  Answer,
  EnrichedDocumentAnnotation,
  RequestContext,
  SavaletdClient,
  SearchMode,
  UserProfileEntry,
  UserProfileExport,
  UserProfileStatus,
} from "@savalet/contracts";
import {
  createResilientSavaletdClient,
  formatOutlineMarkdown,
  resolveDocumentOutline,
} from "@savalet/contracts";
import type { OrchestratorDeps } from "@savalet/orchestrator";
import { handleRequest } from "@savalet/orchestrator";
import { executeApprovedNoteWrite } from "@savalet/plugin-local-notes";
import {
  ApprovalCapturingRuntime,
  ConfigError,
  ContextBriefError,
  ContextPackError,
  buildContextBrief,
  buildOwnerContext,
  compileContextPack,
  createCorpusProfileService,
  createDefaultAppServices,
  createIpcClient,
  createKnowledgeOrgStore,
  createLlmGateway,
  createOrchestratorDeps,
  createPluginRuntime,
  createRagSettingsStore,
  confirmCliPatch,
  createSavaletServer,
  createUserProfileService,
  discoverLoopbackEmbeddingEndpoint,
  loadAppConfig,
  noteScopeForWorkspace,
  ownerVisibleScopes,
  readOwnerToken,
  redactText,
  workspaceRoot,
  writeContextPackToDir,
  type AppRequestHandler,
  type PluginRuntime,
  type SavaletAppConfig,
} from "@savalet/app-server";
import {
  INTEGRATE_CLI_COMMAND,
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
export const CLI_VERSION = "0.2.4";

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
  const dataDir = resolve(cwd, config.storage.data_dir);
  const ragConfig = createRagSettingsStore({ config, env, file_path: join(dataDir, "rag-settings.json") }).resolveRetrieval();
  const pluginRuntime = await createPluginRuntime(config, ipc, {
    cwd, retrieval: () => ragConfig,
  });
  const services = await createDefaultAppServices(config, ipc, llm, cwd, env);
  const deps = {
    ...createOrchestratorDeps(config, ipc, pluginRuntime, services, llm), ragConfig,
    profile_embedding: ragConfig.preference_embedding_enabled ? discoverLoopbackEmbeddingEndpoint(dataDir) : null,
  };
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
      annotations_db_path: resolve(cwd, config.storage.data_dir, "annotations.sqlite"),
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
  partition: { type: "string" as const, short: "p" },
  domain: { type: "string" as const, short: "d" },
  mode: { type: "string" as const },
  "top-k": { type: "string" as const },
  "max-chars": { type: "string" as const },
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
  savalet brief "<查询>" [--domain <场景>] [--partition <分区>] [--workspace <id>] [--mode hybrid|lexical|vector] [--top-k <n>] [--max-chars <n>] [--no-profile] [--format md|json]
  savalet outline <doc_id> [--max-depth <1-6>] [--format md|json]
  savalet slice <doc_id> [--start <行号>] [--end <行号>] [--format md|json]
  savalet annotate <doc_id> --title "<标题>" --body "<批注内容>" [--kind insight|pitfall|summary|correction|todo] [--lines <起始-结束>] [--heading "<章节>"] [--tags "t1,t2"] [--agent <名称>] [--format md|json]
  savalet annotations [--status draft|active|all] [--doc <doc_id>] [--kind <类型>] [--format md|json]
  savalet export-pack [--out <目录>] [--profile-only | --partition <分区>] [--domain <场景>] [--include-drafts] [--format md|json]
  savalet scan [--workspace <id>] [--full] [--config <path>]
  savalet ask "<问题>" [--workspace <id>] [--config <path>]
  savalet profile list [--status draft|active|rejected] [--scope <scope>]
  savalet profile confirm --id <entry_id>
  savalet profile reject --id <entry_id>
  savalet profile export [--scope <scope1,scope2>] [--format json|md] [--exclude-drafts]
  savalet integrate [${INTEGRATE_TARGETS.join("|")}|all] [--transport cli-skill|stdio|http] [--url <serverUrl>] [--format json|text]
  savalet serve [--config <path>]

全局选项：
  --config <path>   指定配置文件（默认 config/savalet.local.yaml 或 config/savalet.example.yaml）
  --server <url>    主人管理 API 地址（默认 http://127.0.0.1:<server.port>）
  --help, -h        显示帮助
  --version, -v     显示版本

无服务离线直读说明：
  - savalet brief / slice / export-pack 优先连接常驻 savaletd；若未启动后台服务，
    会自动以只读模式直连本地 savalet.sqlite 与用户画像（毫秒级响应，无需开守护进程）；
  - savalet integrate 支持 cli-skill（免服务最低 Token）、stdio（离线直读兜底）与 http 三种模式；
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
    const patch = approval.tool_name === "local_notes.patch" || approval.tool_name === "research.patch_note";
    if (!patch && approval.tool_name !== "local_notes.write") {
      runtime.io.err(`未知的待确认工具：${approval.tool_name}`);
      allSucceeded = false;
      continue;
    }
    const args = approval.arguments;
    const workspaceId = typeof args.workspace_id === "string" ? args.workspace_id : "";
    const relPath = typeof args.rel_path === "string" ? args.rel_path : "";
    const content = patch ? String(args.diff_preview ?? "") : typeof args.content === "string" ? args.content : "";
    if (patch && (!content || !approval.expected_sha256)) {
      runtime.io.err("未获得完整的修订预览或原文件版本。");
      allSucceeded = false;
      continue;
    }
    const workspace = runtime.config.workspaces.find((item) => item.id === workspaceId);
    const scope = noteScopeForWorkspace(runtime.config, workspaceId);
    if (!workspace || !scope) {
      runtime.io.err(`写入被拒绝：工作区 ${workspaceId || "(未知)"} 不允许主人写入。`);
      allSucceeded = false;
      continue;
    }
    runtime.io.out(`\n待确认写入：${workspaceId}/${relPath}（${Buffer.byteLength(content, "utf8")} 字节）`);
    const preview = !patch && content.length > 800 ? `${content.slice(0, 800)}\n…[已截断]` : content;
    runtime.io.out(preview.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""));
    const confirmed = await runtime.io.confirm(patch ? "确认修订并备份原文件吗？" : "确认写入这个文件吗？");
    if (!confirmed) {
      runtime.io.out("已取消写入，未落盘。");
      continue;
    }
    const result = patch
      ? await confirmCliPatch(ctx, runtime.ipc, runtime.config, runtime.plugin_runtime, runtime.cwd, approval)
      : await runtime.note_writer(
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
  const capturing = new ApprovalCapturingRuntime(runtime.plugin_runtime.tools, id => noteScopeForWorkspace(runtime.config, id));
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

// ---------- 方案一 / 方案三：无守护进程直读命令（brief / slice / export-pack） ----------

function resolveCliSavaletRoot(cwd: string, env: Record<string, string | undefined>): string {
  const explicitHome = env.SAVALET_HOME?.trim();
  if (explicitHome) return resolve(explicitHome);
  if (
    existsSync(resolve(cwd, "config/savalet.local.yaml")) ||
    existsSync(resolve(cwd, "config/savalet.local.yml"))
  ) {
    return cwd;
  }
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(moduleDir, "../../..");
  if (
    existsSync(resolve(repoRoot, "config/savalet.local.yaml")) ||
    existsSync(resolve(repoRoot, "config/savalet.local.yml")) ||
    existsSync(resolve(repoRoot, "config/savalet.example.yaml"))
  ) {
    return repoRoot;
  }
  return cwd;
}

interface LightweightOfflineContext {
  config: SavaletAppConfig;
  root_dir: string;
  data_dir: string;
  sqlite_path: string;
  ipc: SavaletdClient & { lastMode?: () => "daemon" | "sqlite_readonly" | "none" };
  allowed_scopes: string[];
  knowledge_org: ReturnType<typeof createKnowledgeOrgStore>;
  profile_user: ReturnType<typeof createUserProfileService>;
  profile_corpus: ReturnType<typeof createCorpusProfileService>;
}

function createLightweightContext(
  parsed: ParsedCliCommand,
  providedRuntime?: CliRuntime,
): LightweightOfflineContext {
  const env = process.env;
  if (providedRuntime) {
    const dataDir = resolve(providedRuntime.cwd, providedRuntime.config.storage.data_dir);
    const sqlitePath = resolve(providedRuntime.cwd, providedRuntime.config.storage.sqlite_path);
    const knowledgeOrg = createKnowledgeOrgStore({
      file_path: join(dataDir, "knowledge-org.json"),
      persist: false,
    });
    knowledgeOrg.syncWithWorkspaces(providedRuntime.config.workspaces, { persist: false });
    return {
      config: providedRuntime.config,
      root_dir: providedRuntime.cwd,
      data_dir: dataDir,
      sqlite_path: sqlitePath,
      ipc: providedRuntime.ipc,
      allowed_scopes: ownerVisibleScopes(providedRuntime.config),
      knowledge_org: knowledgeOrg,
      profile_user: createUserProfileService({
        storage_path: join(dataDir, "user-profile.json"),
      }),
      profile_corpus: createCorpusProfileService({
        data_dir: dataDir,
        ipc: providedRuntime.ipc,
      }),
    };
  }

  const rootDir = resolveCliSavaletRoot(process.cwd(), env);
  const loaded = loadAppConfig({
    ...(parsed.config_path ? { config_path: parsed.config_path } : {}),
    cwd: rootDir,
    env,
  });
  const config = loaded.config;
  const dataDir = resolve(rootDir, config.storage.data_dir);
  const sqlitePath = env.SAVALET_SQLITE_PATH?.trim()
    ? resolve(env.SAVALET_SQLITE_PATH.trim())
    : resolve(rootDir, config.storage.sqlite_path);
  const embedding = discoverLoopbackEmbeddingEndpoint(dataDir);
  const ipc = createResilientSavaletdClient({
    ipc_endpoint: config.ipc.endpoint,
    sqlite_path: sqlitePath,
    embedding,
  });
  const knowledgeOrg = createKnowledgeOrgStore({
    file_path: join(dataDir, "knowledge-org.json"),
    persist: false,
  });
  knowledgeOrg.syncWithWorkspaces(config.workspaces, { persist: false });

  return {
    config,
    root_dir: rootDir,
    data_dir: dataDir,
    sqlite_path: sqlitePath,
    ipc,
    allowed_scopes: ownerVisibleScopes(config),
    knowledge_org: knowledgeOrg,
    profile_user: createUserProfileService({
      storage_path: join(dataDir, "user-profile.json"),
    }),
    profile_corpus: createCorpusProfileService({
      data_dir: dataDir,
      ipc,
    }),
  };
}

function parsePositiveIntOption(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  flag: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) {
    throw new CliError("INVALID_ARGUMENTS", `${flag} 必须是正整数`, 2);
  }
  const n = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new CliError("INVALID_ARGUMENTS", `${flag} 必须在 ${min} 到 ${max} 之间`, 2);
  }
  return n;
}

async function commandBrief(
  parsed: ParsedCliCommand,
  io: CliIo,
  providedRuntime?: CliRuntime,
): Promise<number> {
  const query = parsed.positionals.slice(1).join(" ").trim();
  if (query.length === 0) {
    io.err('用法：savalet brief "<查询>" [--domain <场景>] [--partition <分区>] [--top-k <n>] [--format md|json]');
    return 2;
  }
  const formatRaw = typeof parsed.values.format === "string" ? parsed.values.format.trim().toLowerCase() : "md";
  if (formatRaw !== "md" && formatRaw !== "markdown" && formatRaw !== "json") {
    io.err("--format 只允许 md 或 json。");
    return 2;
  }
  const modeRaw = typeof parsed.values.mode === "string" ? parsed.values.mode.trim().toLowerCase() : "hybrid";
  if (modeRaw !== "hybrid" && modeRaw !== "lexical" && modeRaw !== "vector") {
    io.err("--mode 只允许 hybrid、lexical 或 vector。");
    return 2;
  }
  const topK = parsePositiveIntOption(parsed.values["top-k"], 5, 1, 10, "--top-k");
  const maxChars = parsePositiveIntOption(parsed.values["max-chars"], 6000, 400, 24000, "--max-chars");
  const includeProfile = parsed.values["no-profile"] !== true;
  const domain = typeof parsed.values.domain === "string" ? parsed.values.domain.trim() : undefined;

  const ctx = createLightweightContext(parsed, providedRuntime);
  let allowedScopes = [...ctx.allowed_scopes];
  let workspaceId = typeof parsed.values.workspace === "string" ? parsed.values.workspace.trim() : undefined;

  if (typeof parsed.values.scope === "string" && parsed.values.scope.trim().length > 0) {
    const requested = parseScopeFilter(parsed.values.scope) ?? [];
    const filtered = requested.filter((s) => allowedScopes.includes(s));
    if (filtered.length === 0) {
      io.err(`指定的作用域不在允许范围内：${parsed.values.scope}`);
      return 2;
    }
    allowedScopes = filtered;
  }

  if (typeof parsed.values.partition === "string" && parsed.values.partition.trim().length > 0) {
    const needle = parsed.values.partition.trim().toLowerCase();
    const partitions = ctx.knowledge_org.list().partitions;
    const match = partitions.find(
      (p) =>
        p.id.toLowerCase() === needle ||
        p.name.toLowerCase() === needle ||
        p.scope.toLowerCase() === needle ||
        p.scope.replace(/^ws:/, "").toLowerCase() === needle,
    );
    if (!match) {
      const names = partitions.map((p) => p.name).join("、");
      io.err(`未找到知识库分区：${parsed.values.partition}${names ? `（可选：${names}）` : ""}`);
      return 2;
    }
    if (!allowedScopes.includes(match.scope)) {
      io.err(`分区 ${match.name} 所属作用域 ${match.scope} 不在允许范围内`);
      return 2;
    }
    allowedScopes = [match.scope];
    if (!workspaceId && match.roots.length === 1) {
      workspaceId = match.roots[0]!.workspace_id;
    }
  }

  const annDbPath = join(ctx.data_dir, "annotations.sqlite");
  const annotations = existsSync(annDbPath) ? createAnnotationStore({ db_path: annDbPath }) : undefined;
  try {
    const response = await buildContextBrief(
      {
        retrieval: readRetrievalPreferences(ctx.data_dir),
        get profile_embedding() { return discoverLoopbackEmbeddingEndpoint(ctx.data_dir); },
        ipc: ctx.ipc,
        allowed_scopes: allowedScopes,
        profile_user: ctx.profile_user,
        ...(annotations ? { annotations } : {}),
        sqlite_path: ctx.sqlite_path,
        role: "owner",
        user_id: "owner",
      },
      {
        query,
        ...(workspaceId ? { workspace_id: workspaceId } : {}),
        ...(domain ? { domain } : {}),
        include_profile: includeProfile,
        max_evidence: topK,
        max_chars: maxChars,
        mode: modeRaw as SearchMode,
      } as Parameters<typeof buildContextBrief>[1],
    );
    const backendMode = typeof ctx.ipc.lastMode === "function" ? ctx.ipc.lastMode() : "daemon";
    if (formatRaw === "json") {
      io.out(JSON.stringify({ ...response, backend_mode: backendMode }, null, 2));
    } else {
      io.out(response.rendered_markdown.trimEnd());
    }
    return 0;
  } catch (error) {
    if (error instanceof ContextBriefError) {
      io.err(error.message);
      return error.code === "INVALID_ARGUMENTS" ? 2 : 1;
    }
    io.err(error instanceof Error ? error.message : "上下文简报检索失败");
    return 1;
  } finally {
    annotations?.close();
  }
}

async function commandOutline(
  parsed: ParsedCliCommand,
  io: CliIo,
  providedRuntime?: CliRuntime,
): Promise<number> {
  const docId = (parsed.positionals[1] ?? "").trim();
  if (!docId) {
    io.err("用法：savalet outline <doc_id> [--max-depth <1-6>] [--format md|json]");
    return 2;
  }
  const formatRaw =
    typeof parsed.values.format === "string" ? parsed.values.format.trim().toLowerCase() : "md";
  if (formatRaw !== "md" && formatRaw !== "markdown" && formatRaw !== "json") {
    io.err("--format 只允许 md 或 json。");
    return 2;
  }
  const maxDepth = parsePositiveIntOption(parsed.values["max-depth"], 4, 1, 6, "--max-depth");

  const ctx = createLightweightContext(parsed, providedRuntime);
  const annDbPath = join(ctx.data_dir, "annotations.sqlite");
  const annotations = existsSync(annDbPath) ? createAnnotationStore({ db_path: annDbPath }) : undefined;
  try {
    const { outline } = await resolveDocumentOutline(ctx.ipc, {
      visible_scopes: ctx.allowed_scopes,
      doc_id: docId,
      max_depth: maxDepth,
    });
    let docAnns: EnrichedDocumentAnnotation[] = [];
    if (annotations) {
      const raw = annotations.list({
        viewer_role: "owner",
        visible_scopes: ctx.allowed_scopes,
        doc_id: docId,
        status: "active",
        limit: 12,
      });
      const hashMap = new Map<string, string>();
      if (outline.content_hash) hashMap.set(docId, outline.content_hash);
      docAnns = annotations.enrichWithDrift(raw, hashMap);
    }
    const backendMode = typeof ctx.ipc.lastMode === "function" ? ctx.ipc.lastMode() : "daemon";
    if (formatRaw === "json") {
      io.out(
        JSON.stringify(
          {
            outline,
            ...(docAnns.length > 0 ? { annotations: docAnns } : {}),
            backend_mode: backendMode,
          },
          null,
          2,
        ),
      );
    } else {
      let md = formatOutlineMarkdown(outline, { max_depth: maxDepth });
      if (docAnns.length > 0) {
        const annMd = formatAnnotationsMarkdown(docAnns, 1400);
        if (annMd.length > 0) md += `\n\n## 关联知识批注\n${annMd}`;
      }
      io.out(md);
    }
    return 0;
  } catch (error) {
    io.err(error instanceof Error ? error.message : "获取文档章节大纲失败");
    return 1;
  } finally {
    annotations?.close();
  }
}

async function commandAnnotate(
  parsed: ParsedCliCommand,
  io: CliIo,
  providedRuntime?: CliRuntime,
): Promise<number> {
  const docId = (parsed.positionals[1] ?? "").trim();
  const title = typeof parsed.values.title === "string" ? parsed.values.title.trim() : "";
  const body = typeof parsed.values.body === "string" ? parsed.values.body.trim() : "";
  if (!docId || !title || !body) {
    io.err(
      '用法：savalet annotate <doc_id> --title "<标题>" --body "<批注内容>" [--kind insight|pitfall|summary|correction|todo] [--lines 10-40] [--heading "<章节>"] [--tags "a,b"] [--agent cli]',
    );
    return 2;
  }
  const formatRaw =
    typeof parsed.values.format === "string" ? parsed.values.format.trim().toLowerCase() : "md";
  if (formatRaw !== "md" && formatRaw !== "markdown" && formatRaw !== "json") {
    io.err("--format 只允许 md 或 json。");
    return 2;
  }
  const kindRaw = typeof parsed.values.kind === "string" ? parsed.values.kind.trim() : "insight";
  if (!(ANNOTATION_KINDS as readonly string[]).includes(kindRaw)) {
    io.err(`--kind 只允许：${ANNOTATION_KINDS.join(" | ")}`);
    return 2;
  }

  let startLine: number | undefined;
  let endLine: number | undefined;
  if (typeof parsed.values.lines === "string" && parsed.values.lines.trim().length > 0) {
    const m = /^(\d+)(?:\s*[-–:]\s*(\d+))?$/.exec(parsed.values.lines.trim());
    if (!m) {
      io.err("--lines 格式应为 起始行 或 起始行-结束行（例如 10-45）。");
      return 2;
    }
    startLine = Number.parseInt(m[1]!, 10);
    endLine = m[2] ? Number.parseInt(m[2], 10) : startLine;
    if (startLine < 1 || endLine < startLine) {
      io.err("--lines 行号必须为正整数且结束行大于等于起始行。");
      return 2;
    }
  }
  const heading = typeof parsed.values.heading === "string" ? parsed.values.heading.trim() : undefined;
  const agent = typeof parsed.values.agent === "string" && parsed.values.agent.trim().length > 0
    ? parsed.values.agent.trim()
    : "cli-agent";
  const tags =
    typeof parsed.values.tags === "string" && parsed.values.tags.trim().length > 0
      ? parsed.values.tags
          .split(/[,，\s]+/)
          .map((t) => t.trim())
          .filter((t) => t.length > 0)
      : undefined;

  const ctx = createLightweightContext(parsed, providedRuntime);
  const store = createAnnotationStore({ db_path: join(ctx.data_dir, "annotations.sqlite") });
  try {
    const sliced = await ctx.ipc.sliceDocument({
      visible_scopes: ctx.allowed_scopes,
      doc_id: docId,
      start_line: 1,
      end_line: 1,
    });
    const ev = sliced.evidence;
    const autoApprove = readAutoApproveAnnotationsSetting(ctx.data_dir);
    const entry = store.propose(
      {
        doc_id: ev.doc_id,
        workspace_id: ev.locator.workspace_id ?? "unknown",
        rel_path: ev.locator.path ?? docId,
        scope: ev.visibility,
        source_content_hash: ev.content_version ?? "",
        kind: kindRaw as AnnotationKind,
        title,
        body,
        ...(tags ? { tags } : {}),
        ...(startLine !== undefined ? { anchor_start_line: startLine } : {}),
        ...(endLine !== undefined ? { anchor_end_line: endLine } : {}),
        ...(heading ? { anchor_heading: heading } : {}),
        source_agent: agent,
      },
      { auto_approve: autoApprove },
    );

    if (formatRaw === "json") {
      io.out(JSON.stringify(entry, null, 2));
    } else {
      const stateLabel =
        entry.status === "draft"
          ? "待审草稿（draft，请在 WebUI 批注中心确认后生效）"
          : "已自动生效（active · 本机信任免审，绝未修改原文件）";
      io.out(
        `已记录知识批注 ${entry.annotation_id}\n` +
          `- 目标文档：${entry.rel_path} (${entry.doc_id})\n` +
          `- 类型/标题：[${ANNOTATION_KIND_LABELS[entry.kind]}] ${entry.title}\n` +
          `- 状态：${stateLabel}`,
      );
    }
    return 0;
  } catch (error) {
    io.err(error instanceof Error ? error.message : "提交知识批注失败");
    return 1;
  } finally {
    store.close();
  }
}

async function commandListAnnotations(
  parsed: ParsedCliCommand,
  io: CliIo,
  providedRuntime?: CliRuntime,
): Promise<number> {
  const formatRaw =
    typeof parsed.values.format === "string" ? parsed.values.format.trim().toLowerCase() : "md";
  if (formatRaw !== "md" && formatRaw !== "markdown" && formatRaw !== "json") {
    io.err("--format 只允许 md 或 json。");
    return 2;
  }
  const statusRaw = typeof parsed.values.status === "string" ? parsed.values.status.trim() : "active";
  if (!["draft", "active", "rejected", "archived", "all"].includes(statusRaw)) {
    io.err("--status 只允许 draft、active、rejected、archived 或 all。");
    return 2;
  }
  const docId = typeof parsed.values.doc === "string" ? parsed.values.doc.trim() : undefined;
  const kindRaw = typeof parsed.values.kind === "string" ? parsed.values.kind.trim() : undefined;
  if (kindRaw && !(ANNOTATION_KINDS as readonly string[]).includes(kindRaw)) {
    io.err(`--kind 只允许：${ANNOTATION_KINDS.join(" | ")}`);
    return 2;
  }

  const ctx = createLightweightContext(parsed, providedRuntime);
  const store = createAnnotationStore({ db_path: join(ctx.data_dir, "annotations.sqlite") });
  try {
    const raw = store.list({
      viewer_role: "owner",
      visible_scopes: ctx.allowed_scopes,
      status: statusRaw as "draft" | "active" | "rejected" | "archived" | "all",
      ...(docId ? { doc_id: docId } : {}),
      ...(kindRaw ? { kind: kindRaw as AnnotationKind } : {}),
      limit: 100,
    });
    const hashMap = loadDocContentHashMapFromSqlite(
      ctx.sqlite_path,
      raw.map((item) => item.doc_id),
    );
    const enriched = store.enrichWithDrift(raw, hashMap);
    if (formatRaw === "json") {
      io.out(JSON.stringify({ annotations: enriched, total: enriched.length }, null, 2));
    } else if (enriched.length === 0) {
      io.out(`当前条件下暂无知识批注（status=${statusRaw}）。`);
    } else {
      io.out(`# 知识批注清单（status=${statusRaw}，共 ${enriched.length} 条）\n\n${formatAnnotationsMarkdown(enriched, 16000)}`);
    }
    return 0;
  } finally {
    store.close();
  }
}

async function commandSlice(
  parsed: ParsedCliCommand,
  io: CliIo,
  providedRuntime?: CliRuntime,
): Promise<number> {
  const docId = (parsed.positionals[1] ?? "").trim();
  if (!docId) {
    io.err("用法：savalet slice <doc_id> [--start <行号>] [--end <行号>] [--format md|json]");
    return 2;
  }
  const formatRaw = typeof parsed.values.format === "string" ? parsed.values.format.trim().toLowerCase() : "md";
  if (formatRaw !== "md" && formatRaw !== "markdown" && formatRaw !== "json") {
    io.err("--format 只允许 md 或 json。");
    return 2;
  }
  const startLine = parsePositiveIntOption(parsed.values.start, 1, 1, 1_000_000, "--start");
  const endLine = parsePositiveIntOption(parsed.values.end, startLine + 79, startLine, startLine + 399, "--end");

  const ctx = createLightweightContext(parsed, providedRuntime);
  try {
    const result = await ctx.ipc.sliceDocument({
      visible_scopes: ctx.allowed_scopes,
      doc_id: docId,
      start_line: startLine,
      end_line: endLine,
    });
    const ev = result.evidence;
    const safePath = ev.locator.path ? redactText(ev.locator.path) : "-";
    const safeText = redactText(ev.text);
    if (formatRaw === "json") {
      io.out(
        JSON.stringify(
          {
            evidence_id: ev.evidence_id,
            doc_id: ev.doc_id,
            title: redactText(ev.title),
            path: safePath,
            start_line: ev.locator.start_line ?? startLine,
            end_line: ev.locator.end_line ?? endLine,
            visibility: ev.visibility,
            text: safeText,
            truncated: result.truncated,
            ...(result.next_cursor ? { next_cursor: result.next_cursor } : {}),
            backend_mode: typeof ctx.ipc.lastMode === "function" ? ctx.ipc.lastMode() : "daemon",
          },
          null,
          2,
        ),
      );
    } else {
      const header = `# [${ev.evidence_id}] ${redactText(ev.title)}\n位置：${safePath}:L${ev.locator.start_line ?? startLine}-L${ev.locator.end_line ?? endLine} · doc_id=${ev.doc_id} · ${ev.visibility}`;
      const tail = result.next_cursor ? `\n\n> 续读游标：\`${result.next_cursor}\`` : "";
      io.out(`${header}\n\n${safeText}${tail}`);
    }
    return 0;
  } catch (error) {
    io.err(error instanceof Error ? error.message : "文档切片失败");
    return 1;
  }
}

async function commandExportPack(
  parsed: ParsedCliCommand,
  io: CliIo,
  providedRuntime?: CliRuntime,
): Promise<number> {
  const formatRaw = typeof parsed.values.format === "string" ? parsed.values.format.trim().toLowerCase() : "md";
  if (formatRaw !== "md" && formatRaw !== "markdown" && formatRaw !== "json") {
    io.err("--format 只允许 md 或 json。");
    return 2;
  }
  const domain = typeof parsed.values.domain === "string" ? parsed.values.domain.trim() : undefined;
  const includeDrafts = parsed.values["include-drafts"] === true;
  const outDir = typeof parsed.values.out === "string" ? parsed.values.out.trim() : "";

  const ctx = createLightweightContext(parsed, providedRuntime);
  const org = ctx.knowledge_org.list();
  try {
    const selector = typeof parsed.values.partition === "string" ? parsed.values.partition.trim() : undefined;
    const profileOnly = parsed.values["profile-only"] === true;
    let partitionId: string | undefined;
    if (selector !== undefined) {
      const needle = selector.toLowerCase();
      const available = org.partitions.filter(p => ctx.allowed_scopes.includes(p.scope));
      const exact = available.find(p => p.id === selector);
      const matches = exact ? [exact] : available.filter(p =>
        [p.name, p.scope, p.scope.replace(/^ws:/, "")].some(value => value.toLowerCase() === needle));
      if (!needle || matches.length !== 1) {
        io.err("分区不存在或名称不唯一，请指定可见分区的 ID。");
        return 2;
      }
      partitionId = matches[0]!.id;
    }
    const rawMode = typeof ctx.ipc.lastMode === "function" ? ctx.ipc.lastMode() : "unknown";
    const pack = await compileContextPack({
      profile_only: profileOnly, partition_id: partitionId,
      ipc: ctx.ipc,
      allowed_scopes: ctx.allowed_scopes,
      groups: org.groups,
      partitions: org.partitions,
      profile_user: ctx.profile_user,
      profile_corpus: ctx.profile_corpus,
      user_id: "owner",
      ...(domain ? { domain } : {}),
      include_drafts: includeDrafts,
      source_mode: rawMode === "daemon" || rawMode === "sqlite_readonly" ? rawMode : "unknown",
    });

    if (outDir.length > 0) {
      const written = writeContextPackToDir(pack, outDir, { workspaces: ctx.config.workspaces, cwd: ctx.root_dir });
      if (formatRaw === "json") {
        io.out(JSON.stringify({ stats: pack.stats, ...written }, null, 2));
      } else {
        io.out(
          `已导出静态上下文镜像至：${written.target_dir}\n` +
            `包含 ${written.written_files.length} 个文件（${pack.stats.partitions_count} 个分区，${pack.stats.documents_count} 篇编目文档，${pack.stats.profile_entries_count} 条画像偏好，共 ${written.total_bytes} 字节）：\n` +
            written.written_files.map((f) => `  - ${f.rel_path} (${f.bytes} B)`).join("\n"),
        );
      }
      return 0;
    }

    if (formatRaw === "json") {
      io.out(JSON.stringify(pack, null, 2));
    } else {
      io.out(pack.combined_markdown.trimEnd());
    }
    return 0;
  } catch (error) {
    if (error instanceof ContextPackError) {
      io.err(error.message);
      return 2;
    }
    io.err(error instanceof Error ? error.message : "导出静态上下文镜像失败");
    return 1;
  }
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

  // 方案一 / 方案三 / 分层大纲 / 独立批注：无守护进程轻量命令，跳过 LLM Gateway / 插件装配，毫秒级直读 SQLite 或常驻 IPC。
  if (
    parsed.command === "brief" ||
    parsed.command === "outline" ||
    parsed.command === "slice" ||
    parsed.command === "annotate" ||
    parsed.command === "annotations" ||
    parsed.command === "export-pack"
  ) {
    try {
      if (parsed.command === "brief") return await commandBrief(parsed, io, providedRuntime);
      if (parsed.command === "outline") return await commandOutline(parsed, io, providedRuntime);
      if (parsed.command === "slice") return await commandSlice(parsed, io, providedRuntime);
      if (parsed.command === "annotate") return await commandAnnotate(parsed, io, providedRuntime);
      if (parsed.command === "annotations") {
        return await commandListAnnotations(parsed, io, providedRuntime);
      }
      return await commandExportPack(parsed, io, providedRuntime);
    } catch (error) {
      if (error instanceof CliError) {
        io.err(error.message);
        return error.exit_code;
      }
      if (error instanceof ConfigError) {
        io.err(error.message);
        return 2;
      }
      io.err(error instanceof Error ? error.message : "命令执行失败");
      return 1;
    }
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
  INTEGRATE_CLI_COMMAND,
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
