import type {
  FilesystemErrorDetail,
  PluginHookSpec,
  PluginManifest,
  RequestContext,
  SavaletdClient,
} from "@savalet/contracts";
import { effectiveVisibleScopes } from "@savalet/policy-core";
import type { RegisteredTool, ToolRuntime } from "@savalet/tool-runtime";

/**
 * 内置插件宿主（第二波次工作包 E）。
 *
 * 设计要点：
 * - 插件只能通过本模块声明的工具与 Hook 接口贡献能力，拿不到 `policy-core`、
 *   `ToolRuntime` 实例或审计日志的可写句柄；
 * - 插件停用或启用失败时，向 `ToolRuntime` 注册的工具与全部 Hook 会被完整撤销；
 * - Hook 只允许返回附加提示（notes），不能修改身份、可见范围、权限判定或预算。
 */

export const PLUGIN_HOST_MODULE = "@savalet/plugin-host";
export const PLUGIN_MANIFEST_VERSION = "1" as const;

/** 插件工具定义沿用 `ToolRuntime` 的只读注册契约。 */
export type PluginToolDefinition = RegisteredTool;

/**
 * Hook 事件白名单。插件不能监听 `policy.*` / `audit.*` / `security.*` 等安全阶段，
 * 更不能注册同名事件来覆盖核心行为。
 */
export const PLUGIN_HOOK_EVENTS = [
  "request.received",
  "context.assemble",
  "tool.before",
  "tool.after",
  "answer.review",
  "profile.updated",
] as const;

export type PluginHookEvent = (typeof PLUGIN_HOOK_EVENTS)[number];

const ALLOWED_HOOK_EVENTS: ReadonlySet<string> = new Set(PLUGIN_HOOK_EVENTS);
const FORBIDDEN_TOOL_ACTIONS: ReadonlySet<string> = new Set([
  "file.delete", "shell.exec", "agent.delegate", "mcp.read", "mcp.discover", "skill.read", "extension.manage",
]);
const FORBIDDEN_TOOL_PREFIXES: readonly string[] = ["policy.", "audit.", "security.", "core.", "mcp.", "skill.", "agent."];

/** 核心始终提供的服务名。插件只能读取，不可能关闭。 */
const CORE_SERVICE_NAMES: ReadonlySet<string> = new Set(["policy_core", "audit_log"]);

const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;
const TOOL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{1,80}$/;
const HOOK_MATCHER_PATTERN = /^[A-Za-z0-9_.:*<>-]{1,160}$/;

export interface PluginHostServices {
  /** 本地 Rust 数据面客户端；只读接口集合由 `SavaletdClient` 冻结。 */
  ipc?: SavaletdClient;
  /** 宿主显式注入的额外服务（如只读画像服务），插件只能读取。 */
  services?: Record<string, unknown>;
  /** 便于单元测试注入确定时钟。 */
  now?: () => Date;
}

export interface PluginActivationContext {
  readonly plugin_id: string;
  readonly ipc?: SavaletdClient;
  readonly services: Readonly<Record<string, unknown>>;
  readonly now: () => Date;
}

export interface PluginHookContext {
  readonly event: string;
  readonly matcher: string;
  readonly plugin_id: string;
  readonly ctx: RequestContext;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly now: Date;
}

export interface PluginHookResult {
  /** 表示该 Hook 已处理本次事件；不会阻断其他 Hook。 */
  handled?: boolean;
  /** 附加到上下文或回答的提示文字；不允许覆盖安全规则。 */
  notes?: string[];
}

export type PluginHookHandler = (
  context: PluginHookContext,
) => PluginHookResult | void | Promise<PluginHookResult | void>;

export interface PluginHookBinding {
  event: string;
  matcher: string;
  priority: number;
  handler: PluginHookHandler;
}

export interface PluginContributions {
  tools?: PluginToolDefinition[];
  hooks?: PluginHookBinding[];
}

/**
 * 内置插件契约。
 *
 * `createContributions` 只在宿主启用插件时调用一次；返回值中的工具与 Hook
 * 由宿主统一安装和撤销，插件自身不能直接接触 `ToolRuntime`。
 */
export interface SavaletPlugin {
  manifest: PluginManifest;
  createContributions(
    context: PluginActivationContext,
  ): PluginContributions | Promise<PluginContributions>;
}

export type PluginHostEventKind = "registered" | "enabled" | "disabled" | "error";

export interface PluginHostEvent {
  timestamp: string;
  plugin_id: string;
  event: PluginHostEventKind;
  message: string;
}

export interface PluginStatus {
  id: string;
  version: string;
  enabled: boolean;
  tools: string[];
  hooks: PluginHookSpec[];
  requires: string[];
  error: string | null;
}

export interface PluginHostOptions {
  tool_runtime: ToolRuntime;
  ipc?: SavaletdClient;
  services?: Record<string, unknown>;
  /** 额外保留的工具名（如核心只读工具），插件不得覆盖。 */
  reserved_tool_names?: readonly string[];
  max_plugins?: number;
  max_tools_per_plugin?: number;
  now?: () => Date;
  /** 只接收脱敏后的生命周期事件，不包含用户消息或文件正文。 */
  on_event?: (event: Readonly<PluginHostEvent>) => void;
}

export interface PluginHookDispatchResult {
  notes: string[];
  warnings: string[];
  handlers: number;
}

export type PluginEnablementConfig = Record<string, { enabled?: boolean } | undefined>;

interface PluginRecord {
  plugin: SavaletPlugin;
  enabled: boolean;
  tools: PluginToolDefinition[];
  hooks: PluginHookBinding[];
  registered_tool_names: string[];
  error: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function sanitizeEventMessage(message: string): string {
  return message.replace(/[\r\n\t]+/g, " ").slice(0, 300);
}

function copyArray<T>(items: readonly T[]): T[] {
  return [...items];
}

/**
 * 解析 Hook matcher。未知语法一律不匹配，避免插件通过拼写错误获得额外调用。
 * 支持：`*`、`scope:<scope>`、`workspace:<id>`、`role:<guest|owner>`。
 */
export function matchesHookMatcher(
  matcher: string,
  ctx: RequestContext,
  payload: Readonly<Record<string, unknown>> = {},
): boolean {
  const value = typeof matcher === "string" ? matcher.trim() : "";
  if (value.length === 0 || value === "*") return true;
  if (value === "AGENT_LOOP") return payload.route === value;
  const separator = value.indexOf(":");
  if (separator <= 0) return false;
  const kind = value.slice(0, separator);
  const expected = value.slice(separator + 1);
  if (expected.length === 0) return false;

  if (kind === "scope") {
    if (Object.prototype.hasOwnProperty.call(payload, "scope")) {
      return typeof payload.scope === "string" && payload.scope === expected;
    }
    return effectiveVisibleScopes(ctx).includes(expected);
  }
  if (kind === "workspace") {
    return ctx?.location?.workspace_id === expected;
  }
  if (kind === "role") {
    return ctx?.viewer?.role === expected;
  }
  if (kind === "payload") {
    const actual = payload[expected];
    return typeof actual === "string" || typeof actual === "number" || typeof actual === "boolean";
  }
  return false;
}

function validateHookSpec(spec: PluginHookSpec): string | null {
  if (!isRecord(spec)) return "Hook 声明必须是对象";
  if (typeof spec.event !== "string" || !ALLOWED_HOOK_EVENTS.has(spec.event)) {
    return `不允许的 Hook 事件：${String(spec.event)}`;
  }
  if (typeof spec.matcher !== "string" || !HOOK_MATCHER_PATTERN.test(spec.matcher)) {
    return "Hook matcher 不合法";
  }
  if (typeof spec.priority !== "number" || !Number.isInteger(spec.priority) || spec.priority < 0) {
    return "Hook priority 必须是非负整数";
  }
  return null;
}

function validateManifest(manifest: PluginManifest): string | null {
  if (!isRecord(manifest)) return "插件清单必须是对象";
  if (typeof manifest.id !== "string" || !PLUGIN_ID_PATTERN.test(manifest.id)) {
    return "插件 id 不合法（只允许小写字母、数字与连字符）";
  }
  if (typeof manifest.version !== "string" || manifest.version.length === 0) {
    return "插件 version 不能为空";
  }
  if (!isRecord(manifest.provides)) return "插件 provides 缺失";
  if (!Array.isArray(manifest.provides.routes)) return "插件 provides.routes 必须是数组";
  if (!Array.isArray(manifest.provides.tools)) return "插件 provides.tools 必须是数组";
  const names = new Set<string>();
  for (const name of manifest.provides.tools) {
    if (typeof name !== "string" || !TOOL_NAME_PATTERN.test(name)) {
      return `插件声明的工具名不合法：${String(name)}`;
    }
    if (names.has(name)) return `插件重复声明工具：${name}`;
    names.add(name);
    if (FORBIDDEN_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      return `插件不得占用核心工具名前缀：${name}`;
    }
  }
  if (!isRecord(manifest.requires)) return "插件 requires 缺失";
  if (!Array.isArray(manifest.requires.services)) return "插件 requires.services 必须是数组";
  for (const service of manifest.requires.services) {
    if (typeof service !== "string" || service.length === 0) {
      return "插件 requires.services 包含非法服务名";
    }
  }
  if (!Array.isArray(manifest.hooks)) return "插件 hooks 必须是数组";
  for (const spec of manifest.hooks) {
    const issue = validateHookSpec(spec);
    if (issue) return issue;
  }
  return null;
}

function declaredHookKey(spec: PluginHookSpec): string {
  return `${spec.event}\u0000${spec.matcher}`;
}

function isDeclaredHook(manifest: PluginManifest, binding: PluginHookBinding): boolean {
  const key = `${binding.event}\u0000${binding.matcher}`;
  return manifest.hooks.some((spec) => declaredHookKey(spec) === key);
}

/**
 * 进程内插件宿主。
 *
 * 插件启用/停用是异步操作，内部按到达顺序串行执行，避免并发启停导致
 * “工具已注册但清单仍显示停用”的半成品状态。
 */
export class PluginHost {
  private readonly runtime: ToolRuntime;
  private readonly ipc?: SavaletdClient;
  private readonly services: Readonly<Record<string, unknown>>;
  private readonly reservedToolNames: ReadonlySet<string>;
  private readonly maxPlugins: number;
  private readonly maxToolsPerPlugin: number;
  private readonly clock: () => Date;
  private readonly onEvent?: (event: Readonly<PluginHostEvent>) => void;
  private readonly records = new Map<string, PluginRecord>();
  // Keep only the shipped definition for offline reinstall. Removed plugins
  // have no runtime record, hooks, routes, tools or enabled state.
  private readonly removed = new Map<string, SavaletPlugin>();
  private readonly hookOrder = new Map<string, number>();
  private readonly history: PluginHostEvent[] = [];
  private pending: Promise<void> = Promise.resolve();
  private hookSequence = 0;

  constructor(options: PluginHostOptions) {
    if (!options || !options.tool_runtime) {
      throw new Error("PluginHost 需要显式传入 tool_runtime");
    }
    this.runtime = options.tool_runtime;
    this.ipc = options.ipc;
    this.services = Object.freeze({ ...(options.services ?? {}) });
    this.reservedToolNames = new Set(options.reserved_tool_names ?? []);
    this.maxPlugins =
      typeof options.max_plugins === "number" && options.max_plugins > 0
        ? Math.floor(options.max_plugins)
        : 32;
    this.maxToolsPerPlugin =
      typeof options.max_tools_per_plugin === "number" && options.max_tools_per_plugin > 0
        ? Math.floor(options.max_tools_per_plugin)
        : 32;
    this.clock = options.now ?? (() => new Date());
    this.onEvent = options.on_event;
  }

  get tool_runtime(): ToolRuntime {
    return this.runtime;
  }

  /** 注册插件清单；注册本身不会启用插件。 */
  register(plugin: SavaletPlugin): this {
    if (!plugin || typeof plugin.createContributions !== "function") {
      throw new Error("插件必须实现 createContributions");
    }
    const issue = validateManifest(plugin.manifest);
    if (issue) throw new Error(issue);
    const id = plugin.manifest.id;
    if (this.records.has(id)) {
      throw new Error(`插件已注册：${id}`);
    }
    if (this.records.size >= this.maxPlugins) {
      throw new Error("插件数量超过宿主上限");
    }
    this.records.set(id, {
      plugin,
      enabled: false,
      tools: [],
      hooks: [],
      registered_tool_names: [],
      error: null,
    });
    this.recordEvent(id, "registered", "插件已注册，等待配置启用");
    this.removed.delete(id);
    return this;
  }

  canReinstall(id: string): boolean {
    return this.removed.has(id);
  }

  async uninstall(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      const record = this.records.get(id);
      if (!record) return false;
      if (record.enabled) this.disableInternal(id);
      this.records.delete(id);
      this.removed.set(id, record.plugin);
      return true;
    });
  }

  async reinstall(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      const definition = this.removed.get(id);
      if (!definition) return false;
      this.register(definition);
      return true;
    });
  }

  has(pluginId: string): boolean {
    return this.records.has(pluginId);
  }

  isEnabled(pluginId: string): boolean {
    return this.records.get(pluginId)?.enabled === true;
  }

  list(): PluginStatus[] {
    return [...this.records.values()].map((record) => {
      const manifest = record.plugin.manifest;
      return {
        id: manifest.id,
        version: manifest.version,
        enabled: record.enabled,
        tools: record.tools.map((tool) => tool.name).sort(),
        hooks: manifest.hooks.map((spec) => ({ ...spec })),
        requires: [...manifest.requires.services],
        error: record.error,
      };
    });
  }

  snapshotHistory(): readonly Readonly<PluginHostEvent>[] {
    return Object.freeze(this.history.map((event) => Object.freeze({ ...event })));
  }

  /** 按 `plugins.<id>.enabled` 配置启用或停用；未列出的插件默认停用。 */
  async applyConfig(config: PluginEnablementConfig | undefined): Promise<PluginStatus[]> {
    return this.enqueue(async () => {
      const desired = isRecord(config) ? config : {};
      const known = new Set<string>();
      for (const [pluginId, value] of Object.entries(desired)) {
        known.add(pluginId);
        if (!this.records.has(pluginId)) {
          this.recordEvent(pluginId, "error", "配置引用了未注册的插件，已忽略");
          continue;
        }
        const enabled = isRecord(value) && value.enabled === true;
        if (enabled) {
          await this.enableInternal(pluginId);
        } else {
          this.disableInternal(pluginId);
        }
      }
      for (const pluginId of this.records.keys()) {
        if (!known.has(pluginId)) {
          this.disableInternal(pluginId);
        }
      }
      return this.list();
    });
  }

  async enable(pluginId: string): Promise<boolean> {
    return this.enqueue(async () => {
      const ok = await this.enableInternal(pluginId);
      return ok;
    });
  }

  async disable(pluginId: string): Promise<boolean> {
    return this.enqueue(async () => this.disableInternal(pluginId));
  }

  /**
   * 分发 Hook。只调用当前已启用的插件，按 priority 升序执行；
   * 单个 Hook 抛错只产生 warning，不影响其他 Hook 或权限判定。
   */
  async dispatchHook(
    event: string,
    ctx: RequestContext,
    payload: Readonly<Record<string, unknown>> = {},
    onlyMatcher?: string,
  ): Promise<PluginHookDispatchResult> {
    if (!ALLOWED_HOOK_EVENTS.has(event)) {
      return { notes: [], warnings: [], handlers: 0 };
    }
    const bindings: Array<{ plugin_id: string; binding: PluginHookBinding; order: number }> = [];
    for (const [pluginId, record] of this.records) {
      if (!record.enabled) continue;
      for (const binding of record.hooks) {
        if (binding.event !== event || (onlyMatcher && binding.matcher !== onlyMatcher)) continue;
        if (!matchesHookMatcher(binding.matcher, ctx, payload)) continue;
        bindings.push({
          plugin_id: pluginId,
          binding,
          order: this.hookOrder.get(`${pluginId}\u0000${binding.event}\u0000${binding.matcher}`) ?? 0,
        });
      }
    }
    bindings.sort(
      (a, b) => a.binding.priority - b.binding.priority || a.order - b.order,
    );

    const notes: string[] = [];
    const warnings: string[] = [];
    const now = this.clock();
    for (const entry of bindings) {
      try {
        const result = await entry.binding.handler({
          event,
          matcher: entry.binding.matcher,
          plugin_id: entry.plugin_id,
          ctx,
          payload: Object.freeze({ ...payload }),
          now,
        });
        if (isRecord(result) && Array.isArray(result.notes)) {
          for (const note of result.notes) {
            if (typeof note === "string" && note.trim().length > 0) {
              notes.push(note.trim().slice(0, 500));
            }
          }
        }
      } catch (error) {
        warnings.push(
          `PLUGIN_HOOK_FAILED:${entry.plugin_id}:${sanitizeEventMessage(errorMessage(error))}`,
        );
      }
    }
    return { notes, warnings, handlers: bindings.length };
  }

  private async enableInternal(pluginId: string): Promise<boolean> {
    const record = this.records.get(pluginId);
    if (!record) return false;
    if (record.enabled) return true;

    const manifest = record.plugin.manifest;
    const serviceIssue = this.checkRequiredServices(manifest);
    if (serviceIssue) {
      this.fail(pluginId, record, serviceIssue);
      return false;
    }

    let contributions: PluginContributions;
    try {
      contributions = await record.plugin.createContributions({
        plugin_id: manifest.id,
        ...(this.ipc ? { ipc: this.ipc } : {}),
        services: this.services,
        now: this.clock,
      });
    } catch (error) {
      this.fail(
        pluginId,
        record,
        `插件初始化失败：${sanitizeEventMessage(errorMessage(error))}`,
      );
      return false;
    }
    try {
      contributions = validateContributions(manifest, contributions, this.maxToolsPerPlugin, {
        reserved: this.reservedToolNames,
        runtime: this.runtime,
      });
    } catch (error) {
      this.fail(pluginId, record, sanitizeEventMessage(errorMessage(error)));
      return false;
    }

    const installedTools: string[] = [];
    try {
      for (const tool of contributions.tools ?? []) {
        this.runtime.register(tool);
        installedTools.push(tool.name);
      }
    } catch (error) {
      for (const name of installedTools) {
        try {
          this.runtime.unregister(name);
        } catch {
          // 回滚失败时也绝不能把半成品工具留在运行时。
        }
      }
      this.fail(
        pluginId,
        record,
        `工具注册失败：${sanitizeEventMessage(errorMessage(error))}`,
      );
      return false;
    }

    record.tools = [...(contributions.tools ?? [])];
    record.hooks = [...(contributions.hooks ?? [])];
    record.registered_tool_names = installedTools;
    record.enabled = true;
    record.error = null;
    for (const binding of record.hooks) {
      this.hookOrder.set(
        `${pluginId}\u0000${binding.event}\u0000${binding.matcher}`,
        this.hookSequence,
      );
      this.hookSequence += 1;
    }
    this.recordEvent(
      pluginId,
      "enabled",
      `插件已启用（${installedTools.length} 个工具，${record.hooks.length} 个 Hook）`,
    );
    return true;
  }

  private disableInternal(pluginId: string): boolean {
    const record = this.records.get(pluginId);
    if (!record) return false;
    const wasEnabled = record.enabled;
    const toolNames = new Set<string>([
      ...record.registered_tool_names,
      ...record.tools.map((tool) => tool.name),
    ]);
    for (const name of toolNames) {
      try {
        this.runtime.unregister(name);
      } catch {
        // 继续撤销其余工具与 Hook。
      }
    }
    for (const key of [...this.hookOrder.keys()]) {
      if (key.startsWith(`${pluginId}\u0000`)) {
        this.hookOrder.delete(key);
      }
    }
    record.tools = [];
    record.hooks = [];
    record.registered_tool_names = [];
    record.enabled = false;
    if (wasEnabled) {
      this.recordEvent(pluginId, "disabled", "插件已停用，工具与 Hook 已完整注销");
    }
    return wasEnabled;
  }

  private checkRequiredServices(manifest: PluginManifest): string | null {
    for (const service of manifest.requires.services) {
      if (CORE_SERVICE_NAMES.has(service)) continue;
      if (service === "ipc_client") {
        if (!this.ipc) return "插件需要 ipc_client，但宿主未提供 IPC 客户端";
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(this.services, service)) {
        return `插件依赖的服务不可用：${service}`;
      }
    }
    return null;
  }

  private fail(pluginId: string, record: PluginRecord, message: string): void {
    record.enabled = false;
    record.tools = [];
    record.hooks = [];
    record.registered_tool_names = [];
    record.error = sanitizeEventMessage(message);
    this.recordEvent(pluginId, "error", record.error);
  }

  private recordEvent(
    pluginId: string,
    kind: PluginHostEventKind,
    message: string,
  ): void {
    const event: PluginHostEvent = Object.freeze({
      timestamp: this.clock().toISOString(),
      plugin_id: pluginId,
      event: kind,
      message: sanitizeEventMessage(message),
    });
    this.history.push(event);
    if (this.history.length > 200) this.history.shift();
    if (this.onEvent) {
      try {
        this.onEvent(event);
      } catch {
        // 生命周期日志失败不得改变插件启停结果，也不得让插件获得额外能力。
      }
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.pending.then(operation, operation);
    this.pending = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

interface ContributionValidationOptions {
  reserved: ReadonlySet<string>;
  runtime: ToolRuntime;
}

function validateContributions(
  manifest: PluginManifest,
  contributions: PluginContributions,
  maxTools: number,
  options: ContributionValidationOptions,
): PluginContributions {
  if (!isRecord(contributions)) {
    throw new Error("插件 contributions 必须是对象");
  }
  const tools = contributions.tools ?? [];
  const hooks = contributions.hooks ?? [];
  if (!Array.isArray(tools)) throw new Error("插件 tools 必须是数组");
  if (!Array.isArray(hooks)) throw new Error("插件 hooks 必须是数组");
  if (tools.length > maxTools) throw new Error("插件注册工具数量超过上限");

  const declaredTools = new Set(manifest.provides.tools);
  const seenTools = new Set<string>();
  for (const tool of tools) {
    if (!isRecord(tool) || typeof tool.name !== "string" || !TOOL_NAME_PATTERN.test(tool.name)) {
      throw new Error("插件注册了非法工具");
    }
    if (!declaredTools.has(tool.name)) {
      throw new Error(`工具 ${tool.name} 未在插件清单中声明`);
    }
    if (seenTools.has(tool.name)) throw new Error(`插件重复注册工具：${tool.name}`);
    seenTools.add(tool.name);
    if (FORBIDDEN_TOOL_ACTIONS.has(String(tool.action))) {
      throw new Error(`插件不得注册危险动作：${String(tool.action)}`);
    }
    const toolName = tool.name;
    if (FORBIDDEN_TOOL_PREFIXES.some((prefix) => toolName.startsWith(prefix))) {
      throw new Error(`插件不得占用核心工具名前缀：${tool.name}`);
    }
    if (options.reserved.has(tool.name) || options.runtime.has(tool.name)) {
      throw new Error(`工具名已被核心或其他插件占用：${tool.name}`);
    }
    if (typeof tool.resolveTarget !== "function" || typeof tool.execute !== "function") {
      throw new Error(`工具 ${tool.name} 缺少 resolveTarget 或 execute`);
    }
  }

  const declaredHooks = new Set(manifest.hooks.map(declaredHookKey));
  for (const binding of hooks) {
    if (!isRecord(binding) || typeof binding.handler !== "function") {
      throw new Error("插件 Hook 必须提供 handler");
    }
    if (typeof binding.event !== "string" || !ALLOWED_HOOK_EVENTS.has(binding.event)) {
      throw new Error(`插件不得监听事件：${String(binding.event)}`);
    }
    if (typeof binding.matcher !== "string" || !HOOK_MATCHER_PATTERN.test(binding.matcher)) {
      throw new Error("插件 Hook matcher 不合法");
    }
    if (
      typeof binding.priority !== "number" ||
      !Number.isInteger(binding.priority) ||
      binding.priority < 0
    ) {
      throw new Error("插件 Hook priority 必须是非负整数");
    }
    if (!declaredHooks.has(`${binding.event}\u0000${binding.matcher}`)) {
      throw new Error(`Hook 未在插件清单中声明：${binding.event}/${binding.matcher}`);
    }
  }

  return {
    tools: copyArray(tools),
    hooks: copyArray(hooks),
  };
}

// 统一向插件暴露只读辅助实现，避免插件直接依赖 `policy-core` 或 `tool-runtime`。
export {
  effectiveVisibleScopes, redactText, checkRelativePathSafety, SAFE_WRITABLE_TEXT_EXTENSIONS,
} from "@savalet/policy-core";
export type { ArgumentIssue, RegisteredTool } from "@savalet/tool-runtime";
export type { AuditTrail } from "@savalet/policy-core";

export function describeFilesystemError(stage: string, error: unknown): FilesystemErrorDetail {
  const os = isRecord(error) ? error : {};
  const code = typeof os.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(os.code) ? os.code : undefined;
  const syscall = typeof os.syscall === "string" && /^[a-z][a-z0-9_]*$/.test(os.syscall) ? os.syscall : undefined;
  // Node's error message, path and dest can all contain absolute host paths.
  return {
    stage,
    ...(syscall ? { syscall } : {}),
    ...(code ? { code } : {}),
    ...(typeof os.errno === "number" && Number.isInteger(os.errno) ? { errno: os.errno } : {}),
    message: code ? `Filesystem operation failed (${code})` : "Filesystem operation failed",
  };
}
