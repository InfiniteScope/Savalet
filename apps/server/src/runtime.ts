import { hash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { RequestContext, RetrievalPreferences, SavaletdClient, ToolCall, ToolResult } from "@savalet/contracts";
import { createCoreClient, createHttpSavaletdClient, type CoreClient } from "@savalet/contracts";
import { AuditTrail, effectiveVisibleScopes } from "@savalet/policy-core";
import {
  createAnnotationStore,
  loadDocContentHashMapFromSqlite,
  type AnnotationStore,
} from "@savalet/annotations";
import {
  ToolRuntime,
  createCoreToolAdapters,
  createWebToolAdapters,
  type RegisteredTool,
  type ToolDescriptor,
} from "@savalet/tool-runtime";
import { PluginHost } from "@savalet/plugin-host";
import { createBlogPublicPlugin } from "@savalet/plugin-blog-public";
import { createDesktopVerifierPlugin, DESKTOP_VERIFIER_PLUGIN_ID, VERIFIER_RUN_TOOL } from "@savalet/plugin-desktop-verifier";
import { createLocalNotesPlugin, LOCAL_NOTES_TOOL_NAME, LOCAL_PATCH_TOOL } from "@savalet/plugin-local-notes";
import { createResearchAgentPlugin, createPatchTool, executeApprovedNotePatch, RESEARCH_PATCH_TOOL } from "@savalet/plugin-research-agent";
import { createOpenAiCompatibleGateway, type LlmGateway } from "@savalet/llm-gateway";
import type { CorpusProfileService } from "@savalet/profile-corpus";
import type { UserProfileService } from "@savalet/profile-user";
import type { WebToolsService } from "@savalet/web-tools";
import type { OrchestratorDeps } from "@savalet/orchestrator";
import { configuredLlm, isPublicWorkspace, noteScopeForWorkspace, supportsPublicArticles, workspaceRoot, type SavaletAppConfig, type WorkspaceConfig } from "./config.ts";
import { COMPANION_PLUGIN_ID, HARNESS_DOCK_PLUGIN_ID } from "./desktop-bridge.ts";
import { OFFICIAL_PLUGINS, canEnablePlugin, type PluginSettingsStore } from "./plugin-settings.ts";
import { createWorkspaceTools, guardFolderAccess } from "./workspace-tools.ts";
import { activityBlock, workspaceActivity } from "./workspace-activity.ts";
import type { OfficeCorrections } from "./work-journal.ts";

/**
 * 组装控制面运行时：核心只读工具 + 内置插件 + 策略审计。
 *
 * 插件工具和核心工具注册进同一个 `ToolRuntime`，因此每一次调用都会经过
 * `policy-core`；插件停用时由 `PluginHost` 完整注销其工具与 Hook。
 */

export interface PluginRuntimeOptions {
  retrieval?: () => RetrievalPreferences;
  cwd?: string;
  desktop_host?: boolean;
  plugin_settings?: PluginSettingsStore;
  audit?: AuditTrail;
  services?: Record<string, unknown>;
  now?: () => Date;
}

export interface PluginRuntime {
  tools: ToolRuntime;
  plugin_host: PluginHost;
  audit: AuditTrail;
}

export interface AppServices {
  annotations?: NonNullable<OrchestratorDeps["annotations"]>;
  profile_user?: UserProfileService;
  corpus_profile?: CorpusProfileService;
  web_tools?: WebToolsService;
}

/**
 * 使用第二波次服务工厂装配默认能力。
 *
 * 工作包 D 与 E 并行开发，因此这里使用动态导入：若当前检出尚未包含对应工厂，
 * 只让该项能力降级，不会让整个交付端启动失败。任一服务初始化失败同样只降级。
 * 用户画像存储固定放在私有数据目录，绝不混入公开博客索引。
 */
function isInsideDir(candidate: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/") && !/^[A-Za-z]:/.test(rel));
}

export async function createDefaultAppServices(
  config: SavaletAppConfig,
  ipc: SavaletdClient,
  llm: LlmGateway | undefined,
  cwd: string = process.cwd(),
  env: Record<string, string | undefined> = process.env,
  profileLlm: LlmGateway | undefined = llm,
): Promise<AppServices> {
  const services: AppServices = {};
  const rawDataDir = resolve(cwd, config.storage.data_dir);
  // 安全护栏：自动化测试未指向系统临时目录时，自动隔离默认画像落盘目录，严禁污染真实 `.savalet/data/`。
  const dataDir =
    process.env.NODE_TEST_CONTEXT && !isInsideDir(rawDataDir, tmpdir())
      ? join(tmpdir(), `savalet-test-services-${process.pid}-${randomUUID().slice(0, 8)}`)
      : rawDataDir;

  try {
    const module = (await import("@savalet/profile-corpus")) as Record<string, unknown>;
    const factory = module.createCorpusProfileService;
    if (typeof factory === "function") {
      services.corpus_profile = (
        factory as (deps: {
          ipc: SavaletdClient;
          llm?: LlmGateway;
          data_dir?: string;
        }) => CorpusProfileService
      )({
        ipc,
        ...(llm ? { llm } : {}),
        data_dir: dataDir,
      });
    }
  } catch {
    // 目录画像不可用时，CORPUS_PROFILE 路径会安全降级。
  }

  try {
    const module = (await import("@savalet/profile-user")) as Record<string, unknown>;
    const factory = module.createUserProfileService;
    if (typeof factory === "function") {
      const storagePath =
        typeof env.SAVALET_PROFILE_USER_PATH === "string" &&
        env.SAVALET_PROFILE_USER_PATH.length > 0
          ? resolve(cwd, env.SAVALET_PROFILE_USER_PATH)
          : resolve(dataDir, "user-profile.json");
      services.profile_user = (
        factory as (deps: {
          llm?: LlmGateway;
          storage_path?: string;
          core?: CoreClient;
        }) => UserProfileService
      )({
        ...(profileLlm ? { llm: profileLlm } : {}),
        storage_path: storagePath,
        ...(env.SAVALET_CORE_ATTACHED === "1"
          ? { core: createCoreClient(config.ipc.endpoint, env.SAVALET_IPC_TOKEN ?? "") }
          : {}),
      });
    }
  } catch {
    // 画像服务不可用时，主人管理接口返回明确的 503，而非暴露空数据。
  }

  const annotationsPath = join(dataDir, "annotations.sqlite");
  const sqlitePath = resolve(cwd, config.storage.sqlite_path);
  services.annotations = {
    listActiveForDocs(ctx, docIds, hashes) {
      if (!existsSync(annotationsPath)) return [];
      const store = createAnnotationStore({ db_path: annotationsPath });
      try {
        return createAnnotationLookup(store, sqlitePath).listActiveForDocs(ctx, docIds, hashes);
      } finally {
        store.close();
      }
    },
  };

  if (config.web_tools.enabled) {
    try {
      const module = (await import("@savalet/web-tools")) as Record<string, unknown>;
      const factory = module.createWebToolsService;
      if (typeof factory === "function") {
        services.web_tools = (
          factory as (
            webConfig: SavaletAppConfig["web_tools"],
            options?: Record<string, unknown>,
          ) => WebToolsService
        )(config.web_tools, {
          env,
          feed_search: async (topics: readonly string[]) =>
            (await import("./discovery.ts")).searchRecentPosts(config.web_tools, topics),
        });
      }
    } catch {
      // 联网工具不可用时，WEB_SEARCH 会安全降级。
    }
  }
  return services;
}

export { isPublicWorkspace };

export function isWorkspaceOwnerWritable(workspace: WorkspaceConfig): boolean {
  return workspace.allow_owner_write && !isPublicWorkspace(workspace.visibility);
}

function writableTarget(config: SavaletAppConfig, cwd: string | undefined, id: string) {
  const workspace = config.workspaces.find(item => item.id === id);
  const scope = noteScopeForWorkspace(config, id);
  if (!workspace || !scope || !isWorkspaceOwnerWritable(workspace)) return undefined;
  return { root: workspaceRoot(workspace, cwd), scope, visibility: workspace.visibility };
}

function isFilePatch(name: string): boolean {
  return name === RESEARCH_PATCH_TOOL || name === LOCAL_PATCH_TOOL;
}

// The CLI holds its own proposal object. Bind confirmation to the same plugin and file revision.
export async function confirmCliPatch(ctx: RequestContext, ipc: SavaletdClient, config: SavaletAppConfig,
  runtime: PluginRuntime, cwd: string, proposal: PendingApproval) {
  const { workspace_id, scope, rel_path, target_text, replacement_text } = proposal.arguments;
  const tool = proposal.tool_name;
  if (!isFilePatch(tool) || !proposal.expected_sha256 ||
      typeof workspace_id !== "string" || typeof scope !== "string" || typeof rel_path !== "string" ||
      typeof target_text !== "string" || typeof replacement_text !== "string") throw new Error("INVALID_ARGUMENTS");
  const blocked = activityBlock(await workspaceActivity(ipc, workspace_id), workspace_id);
  if (blocked) return { status: "denied" as const, reason_code: blocked, rel_path };
  return executeApprovedNotePatch(ctx, ipc, {
    workspace_id, scope, rel_path, target_text, replacement_text,
    expected_sha256: proposal.expected_sha256,
    confirmed_by: ctx.viewer.user_id,
  }, {
    deployment_mode: config.deployment.mode,
    still_enabled: () => runtime.tools.has(tool),
    resolve_workspace: id => writableTarget(config, cwd, id),
  });
}

export function resolveVerifierWorkspace(config: SavaletAppConfig, cwd: string | undefined, workspaceId: string) {
  const workspace = config.workspaces.find(({ id }) => id === workspaceId);
  if (!workspace || isPublicWorkspace(workspace.visibility)) return undefined;
  return { root: workspaceRoot(workspace, cwd), scope: workspace.visibility, visibility: workspace.visibility };
}

export async function createPluginRuntime(
  config: SavaletAppConfig,
  ipc: SavaletdClient,
  options: PluginRuntimeOptions = {},
): Promise<PluginRuntime> {
  const audit = options.audit ?? new AuditTrail({ max_entries: 2000 });
  // Plugins can be disabled and registered again. Check both preview and
  // execution on every registration, including the standalone CLI runtime.
  class FolderAwareRuntime extends ToolRuntime {
    override register(tool: RegisteredTool): this {
      return super.register(isFilePatch(tool.name) || tool.name === LOCAL_NOTES_TOOL_NAME || tool.name === VERIFIER_RUN_TOOL
        ? guardFolderAccess(config, ipc, tool) : tool);
    }
  }
  const tools = new FolderAwareRuntime({
    audit,
    max_content_chars: 2400,
    max_items: 20,
  });
  const coreTools = [
    ...createCoreToolAdapters(ipc, {
      evidence_text_chars: 1600,
      ...(options.retrieval ? { retrieval: options.retrieval } : {}),
    }),
    ...createWorkspaceTools(config, ipc, options.cwd),
  ];
  const reserved = new Set<string>();
  for (const tool of coreTools) {
    tools.register(tool);
    reserved.add(tool.name);
  }

  const pluginHost = new PluginHost({
    tool_runtime: tools,
    ipc,
    services: options.services ?? {},
    reserved_tool_names: [...reserved],
    ...(options.now ? { now: options.now } : {}),
  });
  if (!options.desktop_host && supportsPublicArticles(config.deployment.mode, config.workspaces)) {
    pluginHost.register(
      createBlogPublicPlugin({ public_site_base_url: config.server.public_site_base_url }),
    );
  }
  pluginHost.register(createLocalNotesPlugin({
    ...(config.deployment.mode === "local" ? {
      patch_tool: createPatchTool(ipc, config.deployment.mode, id => writableTarget(config, options.cwd, id)),
    } : {}),
    resolve_workspace_scope(workspaceId) {
      const workspace = config.workspaces.find((item) => item.id === workspaceId);
      return workspace && isWorkspaceOwnerWritable(workspace)
        ? noteScopeForWorkspace(config, workspaceId) ?? undefined
        : undefined;
    },
  }));
  pluginHost.register(createResearchAgentPlugin({ deployment_mode: config.deployment.mode }));
  if (config.deployment.mode === "local" && options.desktop_host === true) {
    pluginHost.register(createDesktopVerifierPlugin({
      deployment_mode: config.deployment.mode,
      desktop_host: true,
      resolve_workspace: (id) => resolveVerifierWorkspace(config, options.cwd, id),
      still_enabled: () => pluginHost.isEnabled(DESKTOP_VERIFIER_PLUGIN_ID),
    }));
    for (const id of [HARNESS_DOCK_PLUGIN_ID, COMPANION_PLUGIN_ID]) {
      pluginHost.register({
        manifest: {
          id, version: "0.1.0", provides: { routes: [], tools: [] },
          requires: { services: [] }, hooks: [],
        },
        createContributions: () => ({}),
      });
    }
  }
  await applyOfficialPluginSettings(pluginHost, config, options.plugin_settings, options.desktop_host);

  return { tools, plugin_host: pluginHost, audit };
}

export function registerWebToolsOnRuntime(
  tools: ToolRuntime,
  webTools: WebToolsService | undefined,
): void {
  if (!webTools || tools.has("web.search")) return;
  for (const tool of createWebToolAdapters(webTools)) {
    tools.register(tool);
  }
}

export async function applyOfficialPluginSettings(
  host: PluginHost,
  config: SavaletAppConfig,
  store?: PluginSettingsStore,
  desktopHost = false,
): Promise<void> {
  for (const { id } of OFFICIAL_PLUGINS) {
    if (store?.get(id)?.installed === false && host.has(id)) await host.uninstall(id);
  }
  const registered = new Set(host.list().map((plugin) => plugin.id));
  const useCatalogDefaults = Object.keys(config.plugins).length === 0;
  await host.applyConfig(Object.fromEntries(
    OFFICIAL_PLUGINS.filter(({ id }) => registered.has(id)).map((plugin) => [plugin.id, {
      enabled: canEnablePlugin(plugin, config.deployment.mode, desktopHost) &&
        (store?.get(plugin.id)?.enabled ?? config.plugins[plugin.id]?.enabled ??
          (useCatalogDefaults && plugin.defaultEnabled)),
    }]),
  ));
}

export function createIpcClient(
  config: SavaletAppConfig,
  env: Record<string, string | undefined> = process.env,
): SavaletdClient {
  const token = typeof env.SAVALET_IPC_TOKEN === "string" && env.SAVALET_IPC_TOKEN.trim().length > 0
    ? env.SAVALET_IPC_TOKEN.trim()
    : undefined;
  return createHttpSavaletdClient(config.ipc.endpoint, {
    timeout_ms: 10_000,
    ...(token ? { auth_token: token } : {}),
  });
}

export function createLlmGateway(
  config: SavaletAppConfig,
  env: Record<string, string | undefined> = process.env,
): LlmGateway | undefined {
  const target = configuredLlm(config, env);
  return target ? createOpenAiCompatibleGateway(target) : undefined;
}

export function createAnnotationLookup(store: AnnotationStore, sqlitePath: string) {
  return {
    listActiveForDocs(ctx: RequestContext, docIds: readonly string[], hashes: ReadonlyMap<string, string>) {
      const raw = store.list({
        viewer_role: ctx.viewer.role,
        visible_scopes: effectiveVisibleScopes(ctx),
        doc_ids: docIds,
        status: "active",
        limit: 12,
      });
      if (raw.length === 0) return [];
      const mergedHashes = new Map(hashes);
      const liveHashes = loadDocContentHashMapFromSqlite(sqlitePath, docIds);
      for (const [id, hash] of liveHashes) {
        if (!mergedHashes.has(id)) mergedHashes.set(id, hash);
      }
      return store.enrichWithDrift(raw, mergedHashes);
    },
  };
}

/**
 * 把可选服务适配成 orchestrator 的窄接口；具体服务按请求上下文检查权限。
 */
export function createOrchestratorDeps(
  ipc: SavaletdClient,
  runtime: PluginRuntime,
  services: AppServices = {},
  llm?: LlmGateway,
): OrchestratorDeps {
  return {
    ipc,
    tools: runtime.tools,
    audit: runtime.audit,
    async agentLoopNotes(ctx) {
      const result = await runtime.plugin_host.dispatchHook(
        "context.assemble", ctx, { route: "AGENT_LOOP" }, "AGENT_LOOP",
      );
      return result.notes;
    },
    ...(llm ? { llm } : {}),
    ...(services.profile_user ? { userProfile: services.profile_user } : {}),
    ...(services.annotations ? { annotations: services.annotations } : {}),
    ...(services.corpus_profile ? { corpusProfileService: services.corpus_profile } : {}),
    ...(services.web_tools ? { webTools: services.web_tools } : {}),
  };
}

export interface PendingApproval {
  call_id: string;
  tool_name: string;
  approval_id?: string;
  expected_sha256?: string;
  arguments: Record<string, unknown>;
  approval_kind?: "verifier_run";
  prompt?: string;
  command_preview?: string;
  script_preview?: string;
  script_preview_complete?: boolean;
}

/**
 * 单次请求级的工具运行时包装器。
 *
 * 它把底层共享 `ToolRuntime` 的调用结果原样返回，只额外记录
 * `pending_approval` 的工具调用，供 CLI / Web 控制台弹出人工确认。
 * 包装器不能改变策略结果、工具集合或执行逻辑。
 */
export class ApprovalCapturingRuntime extends ToolRuntime {
  private readonly delegate: ToolRuntime;
  private readonly resolveWorkspaceScope?: (workspaceId: string) => string | null;
  private pending: PendingApproval[] = [];

  constructor(
    delegate: ToolRuntime,
    resolveWorkspaceScope?: (workspaceId: string) => string | null,
  ) {
    super();
    this.delegate = delegate;
    this.resolveWorkspaceScope = resolveWorkspaceScope;
  }

  override has(toolName: string): boolean {
    return this.delegate.has(toolName);
  }

  override listTools(): ToolDescriptor[] {
    return this.delegate.listTools();
  }

  override async invoke(ctx: RequestContext, call: ToolCall): Promise<ToolResult> {
    const result = await this.delegate.invoke(ctx, call);
    if (result.status === "pending_approval") {
      const args = structuredClone(call.arguments ?? {});
      if (
        (call.tool_name === LOCAL_NOTES_TOOL_NAME ||
          isFilePatch(call.tool_name) ||
          call.tool_name === VERIFIER_RUN_TOOL) &&
        (args.scope === undefined || args.scope === "")
      ) {
        const scope =
          (typeof result.content.scope === "string" && result.content.scope.length > 0
            ? result.content.scope
            : undefined) ?? this.resolveWorkspaceScope?.(String(args.workspace_id ?? ""));
        if (scope) args.scope = scope;
      }
      const signature = `${call.tool_name}\u0000${JSON.stringify(args)}`;
      const exists = this.pending.some(
        (entry) => {
          const existingArgs = { ...entry.arguments };
          if (isFilePatch(entry.tool_name)) {
            delete existingArgs.mode;
            delete existingArgs.diff_preview;
          }
          return `${entry.tool_name}\u0000${JSON.stringify(existingArgs)}` === signature;
        },
      );
      if (!exists) {
        const { prompt, command_preview, script_preview, expected_sha256, target_sha256, script_sha256 } = result.content;
        const expectedSha =
          typeof expected_sha256 === "string" && expected_sha256.length > 0
            ? expected_sha256
            : typeof target_sha256 === "string" && target_sha256.length > 0
              ? target_sha256
              : typeof script_sha256 === "string" && script_sha256.length > 0
                ? script_sha256
                : undefined;
        this.pending.push({
          call_id: typeof call.call_id === "string" ? call.call_id : "",
          tool_name: call.tool_name,
          ...(expectedSha ? { expected_sha256: expectedSha } : {}),
          ...(call.tool_name === VERIFIER_RUN_TOOL &&
            typeof prompt === "string" && typeof command_preview === "string" && typeof script_preview === "string"
            ? {
              approval_kind: "verifier_run", prompt, command_preview, script_preview,
              // ToolRuntime also redacts results. Check the actual HTTP preview against the bound snapshot.
              script_preview_complete: result.content.script_preview_complete === true &&
                !result.truncated && hash("sha256", script_preview) === expectedSha,
            }
            : {}),
          arguments: {
            ...args,
            ...(isFilePatch(call.tool_name) && typeof result.content.diff_preview === "string"
              ? { mode: "patch", diff_preview: result.content.diff_preview }
              : {}),
          },
        });
      }
    }
    return result;
  }

  takePendingApprovals(): PendingApproval[] {
    const entries = this.pending;
    this.pending = [];
    return entries;
  }

  get pendingCount(): number {
    return this.pending.length;
  }
}

/** Applies request-scoped auto-approval only after the shared runtime requests approval. */
export class AutoWriteToolRuntime extends ToolRuntime {
  private readonly delegate: ToolRuntime;
  private readonly approveNote: (ctx: RequestContext, call: ToolCall, commit?:(path:string,bytes:Buffer)=>void) => Promise<ToolResult>;
  private readonly office?:()=>OfficeCorrections;

  constructor(
    delegate: ToolRuntime,
    approveNote: AutoWriteToolRuntime["approveNote"],
    office?:()=>OfficeCorrections,
  ) {
    super();
    this.delegate = delegate;
    this.approveNote = approveNote;
    this.office = office;
  }

  override has(toolName: string): boolean {
    return this.delegate.has(toolName);
  }

  override listTools(): ToolDescriptor[] {
    return this.delegate.listTools();
  }

  override async invoke(ctx: RequestContext, call: ToolCall): Promise<ToolResult> {
    const office=this.office?.();
    const correction=office?.prepare(ctx,call);
    const checked=correction?.call ?? call;
    let result = await this.delegate.invoke(ctx,checked);
    if (result.status === "pending_approval" &&
        (call.tool_name === LOCAL_NOTES_TOOL_NAME || isFilePatch(call.tool_name))) {
      result=await this.approveNote(ctx,checked,correction?.commit);
    }
    office?.observe(ctx,call,result);
    return result;
  }
}

export type ChatPermissionMode = "controlled_write" | "auto_write" | "read_only";
export type ChatModelOverride = "auto" | "fast" | "main";

function isWriteToolDescriptor(tool: ToolDescriptor | undefined, toolName: string): boolean {
  const action = typeof tool?.action === "string" ? tool.action.toLowerCase() : "";
  if (action === "verifier.run" || action.endsWith(".write") || action.includes("write") || action.includes("delete")) {
    return true;
  }
  const lower = toolName.toLowerCase();
  return (
    lower.includes("write") ||
    lower.includes("append") ||
    lower.includes("create_note") ||
    lower.includes("remember") ||
    lower.includes("delete")
  );
}

/**
 * 仅向只读收紧的请求级工具包装器（G4）。
 *
 * 绝不放宽权限；只用于在主人显式选择 `permission_mode: "read_only"` 时，
 * 移除一切写入工具并强制拒绝写入尝试。
 */
export class ReadOnlyToolRuntime extends ToolRuntime {
  private readonly delegate: ToolRuntime;

  constructor(delegate: ToolRuntime) {
    super();
    this.delegate = delegate;
  }

  override has(toolName: string): boolean {
    if (!this.delegate.has(toolName)) return false;
    const descriptor = this.delegate.listTools().find((t) => t.name === toolName);
    return !isWriteToolDescriptor(descriptor, toolName);
  }

  override listTools(): ToolDescriptor[] {
    return this.delegate
      .listTools()
      .filter((tool) => !isWriteToolDescriptor(tool, tool.name));
  }

  override async invoke(ctx: RequestContext, call: ToolCall): Promise<ToolResult> {
    const descriptor = this.delegate.listTools().find((t) => t.name === call.tool_name);
    if (isWriteToolDescriptor(descriptor, call.tool_name)) {
      return {
        call_id: typeof call.call_id === "string" ? call.call_id : "",
        status: "denied",
        content: {
          reason_code: "ACTION_FORBIDDEN",
          detail: "本轮已收紧为严格只读模式，禁止发起写入提案。",
        },
        evidence_ids: [],
        truncated: false,
      };
    }
    return this.delegate.invoke(ctx, call);
  }
}

/**
 * 受控白名单模型档位覆盖包装器（G3）。
 *
 * 仅对 `model_tier !== "none"` 的真实模型调用生效，绝不破坏零模型直出与 Token/超时预算红线。
 */
export function createModelOverrideGateway(
  delegate: LlmGateway,
  forcedTier: "fast" | "main",
): LlmGateway {
  return {
    generate(envelope, budget, options) {
      const effectiveBudget =
        budget.model_tier === "none" ? budget : { ...budget, model_tier: forcedTier };
      return delegate.generate(envelope, effectiveBudget, options);
    },
  };
}
