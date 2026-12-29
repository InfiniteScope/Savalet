import { documentFailure, hasDocumentText, readDocumentPage } from "./document-read.ts";
export { documentFailure, hasDocumentText, readDocumentPage } from "./document-read.ts";
export { ToolIndex, rankTools, type ToolLabel, type ToolMatch } from "./tool-ranking.ts";
export { ToolDiscovery, ToolVectorCache, toolAspects, type ToolDiscoveryOptions } from "./tool-semantics.ts";
export { textPage, tailPage } from "@savalet/contracts";
import {
  formatOutlineMarkdown,
  APPROXIMATE_MATCH_NOTE, searchCandidateCount, orderEvidence, searchForCoverage, selectCoverage,
  sourcePath,
  resolveDocumentOutline,
  type Evidence,
  type FileRecord,
  type RequestContext,
  type RetrievalPreferences,
  type SavaletdClient,
  type ToolCall,
  type ToolResult,
} from "@savalet/contracts";
import {
  distinctEvidenceWindows,
  effectiveVisibleScopes,
  evaluatePolicy,
  evidenceWindow,
  redactText,
  redactToolResult,
  type AuditTrail,
  type PolicyAction,
  type PolicyTarget,
  type RedactionOptions,
} from "@savalet/policy-core";

export interface ToolArgumentSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ArgumentIssue {
  field: string;
  message: string;
}

export interface RegisteredTool {
  name: string;
  action: PolicyAction;
  description?: string;
  parameters?: ToolArgumentSchema;
  /** 返回非空问题列表时，工具不会执行。 */
  validate?: (args: Record<string, unknown>) => ArgumentIssue[];
  resolveTarget(args: Record<string, unknown>): PolicyTarget;
  /** Read-only proposal preparation after policy requires human approval. */
  prepareApproval?(ctx: RequestContext, args: Record<string, unknown>): Promise<ToolResult>;
  execute(ctx: RequestContext, args: Record<string, unknown>, limits?: ToolPageLimits): Promise<ToolResult>;
}

export interface ToolDescriptor {
  name: string;
  action: PolicyAction;
  description: string;
  parameters: ToolArgumentSchema;
}

// Local identity only. No handles, policy state or executable callbacks
// travel through the model schema. Filtered views keep the original object.
const registered = new WeakMap<ToolDescriptor, () => boolean>();
export function registrationCurrent(descriptor: ToolDescriptor): boolean {
  // Virtual descriptors (e.g. request-scoped skill catalogs) have their
  // own live grant checks on every call.
  return registered.get(descriptor)?.() ?? true;
}

const EMPTY_SCHEMA: ToolArgumentSchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

// ---------- 参数基础校验 ----------

/** 身份、会话与作用域参数只能由运行时注入，禁止模型或工具调用方覆盖。 */
export function rejectRuntimeControlledArguments(
  args: Record<string, unknown>,
): ArgumentIssue[] {
  const controlled = [
    "visible_scopes",
    "viewer",
    "role",
    "user_id",
    "request_id",
    "session_id",
  ];
  return controlled
    .filter((field) => Object.prototype.hasOwnProperty.call(args ?? {}, field))
    .map((field) => ({
      field,
      message: "该参数由运行时控制，禁止由工具调用方提供",
    }));
}

export interface StringArgumentOptions {
  required?: boolean;
  min_length?: number;
  max_length?: number;
  pattern?: RegExp;
}

export function validateStringArgument(
  args: Record<string, unknown>,
  field: string,
  options: StringArgumentOptions = {},
): ArgumentIssue[] {
  const value = args?.[field];
  if (value === undefined || value === null) {
    return options.required ? [{ field, message: "缺少必填字符串参数" }] : [];
  }
  if (typeof value !== "string") {
    return [{ field, message: "参数必须是字符串" }];
  }
  const minLength = options.min_length ?? 0;
  const maxLength = options.max_length ?? 4096;
  if (value.length < minLength) {
    return [{ field, message: `字符串长度不能小于 ${minLength}` }];
  }
  if (value.length > maxLength) {
    return [{ field, message: `字符串长度不能大于 ${maxLength}` }];
  }
  if (options.pattern && !options.pattern.test(value)) {
    return [{ field, message: "字符串格式不合法" }];
  }
  return [];
}

export interface IntegerArgumentOptions {
  required?: boolean;
  min?: number;
  max?: number;
}

export function validateIntegerArgument(
  args: Record<string, unknown>,
  field: string,
  options: IntegerArgumentOptions = {},
): ArgumentIssue[] {
  const value = args?.[field];
  if (value === undefined || value === null) {
    return options.required ? [{ field, message: "缺少必填整数参数" }] : [];
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return [{ field, message: "参数必须是整数" }];
  }
  if (options.min !== undefined && value < options.min) {
    return [{ field, message: `整数不能小于 ${options.min}` }];
  }
  if (options.max !== undefined && value > options.max) {
    return [{ field, message: `整数不能大于 ${options.max}` }];
  }
  return [];
}

export function validateEnumArgument(
  args: Record<string, unknown>,
  field: string,
  allowed: readonly string[],
  options: { required?: boolean } = {},
): ArgumentIssue[] {
  const value = args?.[field];
  if (value === undefined || value === null) {
    return options.required ? [{ field, message: "缺少必填枚举参数" }] : [];
  }
  if (typeof value !== "string" || !allowed.includes(value)) {
    return [{ field, message: `参数必须是以下值之一：${allowed.join(" | ")}` }];
  }
  return [];
}

function hasControlCharacters(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

// ---------- 工具结果截断与交付前清洗 ----------

export interface ToolResultLimits {
  call_id?: string;
  redaction?: RedactionOptions;
  max_content_chars?: number;
  max_items?: number;
}

interface ToolPageLimits {
  max_content_chars: number;
  max_items: number;
}

function pageLimits(limits: ToolResultLimits): ToolPageLimits {
  return {
    max_content_chars: typeof limits.max_content_chars === "number" && limits.max_content_chars >= 1
      ? Math.floor(limits.max_content_chars) : 4000,
    max_items: typeof limits.max_items === "number" && limits.max_items >= 1 ? Math.floor(limits.max_items) : 20,
  };
}

const TRUNCATION_MARKER = "\n…[truncated]";
const RESULT_ARRAY_FIELDS = ["hits", "files", "changes", "evidences", "results"] as const;

function truncateText(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (maxChars <= 0 || text.length <= maxChars) {
    return { text, truncated: false };
  }
  return { text: `${text.slice(0, maxChars)}${TRUNCATION_MARKER}`, truncated: true };
}

/**
 * 对工具结果做统一脱敏与体积限制。
 *
 * - 绝对本地路径、密钥与敏感元数据被剥离；
 * - 超长正文截断并保留 `next_cursor`；
 * - 顶层数组（命中、文件、变更、证据）按 `max_items` 截断。
 */
export function sanitizeToolResult(
  result: ToolResult,
  limits: ToolResultLimits = {},
): ToolResult {
  const redacted = redactToolResult(result, limits.redaction);
  const { max_content_chars: maxChars, max_items: maxItems } = pageLimits(limits);

  let content: Record<string, unknown> = isRecord(redacted.content)
    ? { ...redacted.content }
    : {};
  let truncated = redacted.truncated === true;
  let nextCursor =
    typeof redacted.next_cursor === "string" && redacted.next_cursor.length > 0
      ? redacted.next_cursor
      : undefined;

  if (typeof content.text === "string") {
    const limited = truncateText(content.text, maxChars);
    if (limited.truncated) {
      content.text = limited.text;
      truncated = true;
      if (!nextCursor) nextCursor = `chars:${maxChars}`;
    }
  }

  for (const field of ["evidences", "hits"] as const) {
    const value = content[field];
    if (!Array.isArray(value)) continue;
    if (value.length > maxItems) {
      content[field] = value.slice(0, maxItems);
      truncated = true;
    }
    content[field] = (content[field] as unknown[]).map((item) => {
      if (!isRecord(item) || typeof item.text !== "string") return item;
      const limited = truncateText(item.text, maxChars);
      if (!limited.truncated) return item;
      truncated = true;
      return { ...item, text: limited.text };
    });
  }

  for (const field of RESULT_ARRAY_FIELDS) {
    if (field === "evidences" || field === "hits") continue;
    const value = content[field];
    if (Array.isArray(value) && value.length > maxItems) {
      content[field] = value.slice(0, maxItems);
      truncated = true;
    }
  }

  const evidenceIds = Array.isArray(redacted.evidence_ids)
    ? [...new Set(redacted.evidence_ids.filter((id): id is string => typeof id === "string"))]
    : [];
  const limitedEvidenceIds = evidenceIds.slice(0, maxItems * 2);
  if (limitedEvidenceIds.length < evidenceIds.length) {
    truncated = true;
  }

  return {
    call_id:
      typeof limits.call_id === "string" && limits.call_id.length > 0
        ? limits.call_id
        : redacted.call_id,
    status: redacted.status,
    content,
    evidence_ids: limitedEvidenceIds,
    truncated,
    ...(nextCursor ? { next_cursor: nextCursor } : {}),
  };
}

// ---------- 统一工具执行运行时 ----------

export interface ToolRuntimeOptions {
  audit?: AuditTrail;
  redaction?: RedactionOptions;
  max_content_chars?: number;
  max_items?: number;
}

export class ToolRuntime {
  /** Optional, per-turn ranking of private child catalogs. This cannot add a grant. */
  prepareDiscovery?: (discovery: import("./tool-semantics.ts").ToolDiscovery) => Promise<void>;
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly lifetimes = new Map<string, () => boolean>();
  private readonly options: ToolRuntimeOptions;

  constructor(options: ToolRuntimeOptions = {}) {
    this.options = options;
  }

  register(tool: RegisteredTool): this {
    if (!tool || typeof tool.name !== "string" || !/^[A-Za-z][A-Za-z0-9_.-]{1,80}$/.test(tool.name)) {
      throw new Error("工具名称不合法");
    }
    if (typeof tool.action !== "string" || tool.action.length === 0) {
      throw new Error(`工具 ${tool.name} 缺少策略动作`);
    }
    if (typeof tool.resolveTarget !== "function" || typeof tool.execute !== "function") {
      throw new Error(`工具 ${tool.name} 缺少 resolveTarget 或 execute`);
    }
    const name = tool.name;
    const current = (): boolean => this.lifetimes.get(name) === current;
    this.lifetimes.set(name, current);
    this.tools.set(name, tool);
    return this;
  }

  unregister(toolName: string): void {
    this.lifetimes.delete(toolName);
    this.tools.delete(toolName);
  }

  has(toolName: string): boolean {
    return this.tools.has(toolName);
  }

  listTools(): ToolDescriptor[] {
    return Array.from(this.tools, ([name, tool]) => {
      const descriptor = { name, action: tool.action, description: tool.description ?? "",
        parameters: structuredClone(tool.parameters ?? EMPTY_SCHEMA) };
      registered.set(descriptor, this.lifetimes.get(name)!);
      return descriptor;
    });
  }

  /**
   * 所有工具调用执行前必须经过 `policy-core`；未知工具默认拒绝，不允许绕过。
   */
  async invoke(ctx: RequestContext, call: ToolCall): Promise<ToolResult> {
    const callId =
      typeof call?.call_id === "string" && call.call_id.length > 0
        ? call.call_id
        : "call_unknown";
    const toolName = typeof call?.tool_name === "string" ? call.tool_name : "";
    const args = isRecord(call?.arguments) ? call.arguments : {};
    const tool = this.tools.get(toolName);

    if (!tool) {
      return {
        call_id: callId,
        status: "denied",
        content: {
          reason_code: "ACTION_FORBIDDEN",
          message: `Unknown tool: ${redactText(toolName).slice(0, 120)}`,
        },
        evidence_ids: [],
        truncated: false,
      };
    }

    let target: PolicyTarget = {};
    let targetError: unknown;
    try {
      const resolved = tool.resolveTarget(args);
      target = isRecord(resolved) ? (resolved as PolicyTarget) : {};
    } catch (error) {
      targetError = error;
    }

    const decision = evaluatePolicy(ctx, tool.action, target);
    this.options.audit?.record(ctx, tool.action, target, decision);

    const prepareApproval = !decision.allowed && decision.reason_code === "APPROVAL_REQUIRED"
      ? tool.prepareApproval
      : undefined;
    if (!decision.allowed && !prepareApproval) {
      const approval =
        decision.reason_code === "APPROVAL_REQUIRED" ? decision.approval_prompt : undefined;
      return {
        call_id: callId,
        status: decision.reason_code === "APPROVAL_REQUIRED" ? "pending_approval" : "denied",
        content: {
          reason_code: decision.reason_code,
          policy_version: decision.policy_version,
          ...(approval ? { approval_prompt: approval } : {}),
        },
        evidence_ids: [],
        truncated: false,
      };
    }

    if (call.arguments_parse_error !== undefined) {
      return {
        call_id: callId,
        status: "failed",
        content: { reason_code: "INVALID_ARGUMENTS" },
        evidence_ids: [],
        truncated: false,
      };
    }

    if (targetError !== undefined) {
      return {
        call_id: callId,
        status: "failed",
        content: {
          reason_code: "INVALID_ARGUMENTS",
          issues: [
            {
              field: "arguments",
              message: redactText(errorMessage(targetError)).slice(0, 300),
            },
          ],
        },
        evidence_ids: [],
        truncated: false,
      };
    }

    const controlledIssues = rejectRuntimeControlledArguments(args);
    let toolIssues: ArgumentIssue[] = [];
    try {
      toolIssues = typeof tool.validate === "function" ? tool.validate(args) : [];
    } catch (error) {
      return {
        call_id: callId,
        status: "failed",
        content: {
          reason_code: "INVALID_ARGUMENTS",
          issues: [
            {
              field: "arguments",
              message: redactText(errorMessage(error)).slice(0, 300),
            },
          ],
        },
        evidence_ids: [],
        truncated: false,
      };
    }
    const issues = [...controlledIssues, ...(Array.isArray(toolIssues) ? toolIssues : [])];
    if (issues.length > 0) {
      return {
        call_id: callId,
        status: "failed",
        content: {
          reason_code: "INVALID_ARGUMENTS",
          issues: issues.slice(0, 20),
        },
        evidence_ids: [],
        truncated: false,
      };
    }

    let result: ToolResult;
    try {
      result = prepareApproval
        ? await prepareApproval.call(tool, ctx, args)
        : await tool.execute(ctx, args, pageLimits(this.options));
    } catch (error) {
      return {
        call_id: callId,
        status: "failed",
        content: {
          reason_code: "TOOL_EXECUTION_FAILED",
          message: redactText(errorMessage(error)).slice(0, 300),
        },
        evidence_ids: [],
        truncated: false,
      };
    }
    if (!result || typeof result !== "object" || typeof result.status !== "string") {
      return {
        call_id: callId,
        status: "failed",
        content: { reason_code: "INVALID_TOOL_RESULT" },
        evidence_ids: [],
        truncated: false,
      };
    }
    if (
      !(prepareApproval
        ? ["denied", "failed", "cancelled", "pending_approval"]
        : ["success", "denied", "failed", "cancelled", "pending_approval"]).includes(result.status)
    ) {
      return {
        call_id: callId,
        status: "failed",
        content: { reason_code: "INVALID_TOOL_RESULT" },
        evidence_ids: [],
        truncated: false,
      };
    }

    return sanitizeToolResult(result, {
      call_id: callId,
      redaction: this.options.redaction,
      max_content_chars: this.options.max_content_chars,
      max_items: this.options.max_items,
    });
  }
}

// ---------- 内置核心只读工具适配器 ----------

export interface CoreToolOptions {
  retrieval?: () => RetrievalPreferences;
  /** 单条证据正文返回给模型前的最大字符数。 */
  evidence_text_chars?: number;
  catalog_page_size?: number;
  changes_page_size?: number;
  default_slice_lines?: number;
  max_slice_lines?: number;
}

interface CompactEvidenceResult {
  evidence: Evidence;
  text_truncated: boolean;
  resume_line: number;
}

function isUsableEvidence(value: unknown): value is Evidence {
  if (!isRecord(value)) return false;
  return (
    typeof value.evidence_id === "string" &&
    value.evidence_id.length > 0 &&
    typeof value.doc_id === "string" &&
    typeof value.source_type === "string" &&
    typeof value.visibility === "string"
  );
}

function compactEvidence(evidence: Evidence, maxChars: number, query: string): CompactEvidenceResult {
  // Do not emit raw neighbours alongside their redacted, budgeted rendering.
  const { context_before, context_after, context_start_line, context_end_line, ...core } = evidence;
  const window = evidenceWindow(evidence, query, maxChars);
  return {
    evidence: {
      ...core,
      title: typeof evidence.title === "string" ? evidence.title : "",
      locator: isRecord(evidence.locator) ? evidence.locator : {},
      text: window.text,
    },
    text_truncated: window.coreTruncated,
    resume_line: (evidence.locator?.start_line ?? 1) + window.resumeLineOffset,
  };
}

function compactFile(file: FileRecord): Record<string, unknown> {
  return {
    file_id: file.file_id,
    doc_id: file.doc_id,
    workspace_id: file.workspace_id,
    rel_path: file.rel_path,
    mime: file.mime,
    size_bytes: file.size_bytes,
    processing_depth: file.processing_depth,
    visibility: file.visibility,
    index_state: file.index_state,
    text_available: hasDocumentText(file),
    source_updated_at: file.source_updated_at,
    indexed_at: file.indexed_at,
  };
}

function integerOrDefault(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) ? value : fallback;
}

function stringOrDefault(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

/**
 * 创建包装 `ipc.searchIndex` / `ipc.sliceDocument` / `ipc.listCatalog` / `ipc.recentChanges`
 * 的内置只读工具适配器。
 *
 * 每次调用都会重新读取 `effectiveVisibleScopes(ctx)`，绝不信任模型传入的作用域参数，
 * 并对 IPC 返回结果再做一次可见范围过滤。
 */
export function createCoreToolAdapters(
  ipc: SavaletdClient,
  options: CoreToolOptions = {},
): RegisteredTool[] {
  const maxEvidenceChars =
    typeof options.evidence_text_chars === "number" && options.evidence_text_chars > 0
      ? Math.floor(options.evidence_text_chars)
      : 1200;
  const defaultCatalogPageSize =
    typeof options.catalog_page_size === "number" && options.catalog_page_size > 0
      ? Math.floor(options.catalog_page_size)
      : 20;
  const defaultChangesPageSize =
    typeof options.changes_page_size === "number" && options.changes_page_size > 0
      ? Math.floor(options.changes_page_size)
      : 20;
  const defaultSliceLines =
    typeof options.default_slice_lines === "number" && options.default_slice_lines > 0
      ? Math.floor(options.default_slice_lines)
      : 80;
  const maxSliceLines =
    typeof options.max_slice_lines === "number" && options.max_slice_lines > 0
      ? Math.floor(options.max_slice_lines)
      : 400;

  const workspacePattern = /^[A-Za-z0-9_.:-]{1,128}$/;
  const docIdPattern = /^[A-Za-z0-9_.:-]{1,128}$/;

  return [
    {
      name: "catalog.query",
      action: "catalog.read",
      description:
        "按名称或路径查目录。找正文可设 index_state=indexed，排除仅编目项。可读项用 doc_id 调 knowledge.slice，不必先取大纲。",
      parameters: {
        type: "object",
        properties: {
          workspace_id: { type: "string", maxLength: 128, description: "可选：限定只查看某个工作区 ID" },
          path_prefix: { type: "string", maxLength: 200, description: "可选：按相对路径前缀过滤（如 docs/ 或 src/）" },
          index_state: { type: "string", enum: ["indexed", "pending", "skipped", "failed"], description: "可选，在分页前筛选索引状态" },
          name_contains: { type: "string", maxLength: 120, description: "按文件名或路径子串过滤（不含通配符，忽略英文字母大小写）" },
          limit: { type: "integer", minimum: 1, maximum: 100, description: "返回条数，默认 20，最大 100" },
          offset: { type: "integer", minimum: 0, maximum: 1_000_000, description: "默认 0。翻页时使用 next_cursor 中 offset: 后的数字，保持筛选条件不变" },
        },
        additionalProperties: false,
      },
      validate: (args) => [
        ...validateStringArgument(args, "workspace_id", {
          max_length: 128,
          pattern: workspacePattern,
        }),
        ...validateStringArgument(args, "path_prefix", { max_length: 200 }),
        ...validateEnumArgument(args, "index_state", ["indexed", "pending", "skipped", "failed"]),
        ...validateStringArgument(args, "name_contains", { max_length: 120 }),
        ...validateIntegerArgument(args, "limit", { min: 1, max: 100 }),
        ...validateIntegerArgument(args, "offset", { min: 0, max: 1_000_000 }),
      ],
      resolveTarget: () => ({}),
      async execute(ctx, args, limits): Promise<ToolResult> {
        const scopes = effectiveVisibleScopes(ctx);
        const limit = Math.min(integerOrDefault(args.limit, defaultCatalogPageSize), limits?.max_items ?? 100);
        const offset = integerOrDefault(args.offset, 0);
        const workspaceId = stringOrDefault(args.workspace_id, ctx.location?.workspace_id ?? "");
        if (ctx.location?.workspace_id && workspaceId !== ctx.location.workspace_id) {
          return documentFailure({ code: "SCOPE_FORBIDDEN" });
        }
        const state = args.index_state as Exclude<FileRecord["index_state"], "deleted"> | undefined;
        const pathPrefix = typeof args.path_prefix === "string"
          ? args.path_prefix.trim().replace(/\\/g, "/").replace(/^\/+/, "") : "";
        const nameContains = typeof args.name_contains === "string"
          ? args.name_contains.trim().replace(/\\/g, "/") : "";
        const result = await ipc.listCatalog({
          visible_scopes: scopes,
          ...(workspaceId ? { workspace_id: workspaceId } : {}),
          ...(pathPrefix || nameContains || state ? { filters: {
            ...(state ? { index_state: state } : {}),
            ...(pathPrefix ? { path_prefix: pathPrefix } : {}),
            ...(nameContains ? { name_contains: nameContains } : {}),
          } } : {}),
          limit, offset,
        });
        const rawFiles = Array.isArray(result.files) ? result.files : [];
        const files = rawFiles.filter((file) => scopes.includes(file.visibility) && file.index_state !== "deleted" &&
          (!workspaceId || file.workspace_id === workspaceId) && (!state || file.index_state === state));
        // Older daemons ignore unknown filter fields. Never present unrelated rows as matches.
        if (nameContains && files.some((file) =>
          !file.rel_path.replace(/\\/g, "/").toLowerCase().includes(nameContains.toLowerCase()))) {
          return {
            call_id: "", status: "failed", evidence_ids: [], truncated: false,
            content: { reason_code: "CATALOG_FILTER_UNSUPPORTED", detail: "请重启新版数据服务后按文件名查找。" },
          };
        }
        const total =
          files.length === rawFiles.length && typeof result.total === "number"
            ? result.total
            : files.length;
        const nextCursor =
          files.length > 0 && offset + files.length < total ? `offset:${offset + files.length}` : undefined;
        return {
          call_id: "",
          status: "success",
          content: { files: files.map(compactFile), total },
          evidence_ids: [],
          truncated: total > offset + files.length,
          ...(nextCursor ? { next_cursor: nextCursor } : {}),
        };
      },
    },

    {
      name: "changes.recent",
      action: "catalog.read",
      description: "查询当前请求可见范围内的近期文件变更记录（只读，按 source_time 优先排序）。",
      parameters: {
        type: "object",
        properties: {
          workspace_id: { type: "string", maxLength: 128, description: "可选：限定某个工作区 ID" },
          since: { type: "string", maxLength: 64, description: "可选：起始 ISO 8601 时间（如 2026-12-01T00:00:00Z）" },
          limit: { type: "integer", minimum: 1, maximum: 100, description: "返回条数，默认 20，最大 100" },
        },
        additionalProperties: false,
      },
      validate: (args) => {
        const issues = [
          ...validateStringArgument(args, "workspace_id", {
            max_length: 128,
            pattern: workspacePattern,
          }),
          ...validateStringArgument(args, "since", { max_length: 64 }),
          ...validateIntegerArgument(args, "limit", { min: 1, max: 100 }),
        ];
        if (
          issues.length === 0 &&
          typeof args.since === "string" &&
          args.since.length > 0 &&
          Number.isNaN(Date.parse(args.since))
        ) {
          issues.push({ field: "since", message: "since 必须是可解析的 ISO 时间" });
        }
        return issues;
      },
      resolveTarget: () => ({}),
      async execute(ctx, args): Promise<ToolResult> {
        const scopes = effectiveVisibleScopes(ctx);
        const limit = integerOrDefault(args.limit, defaultChangesPageSize);
        const workspaceId = stringOrDefault(args.workspace_id, ctx.location?.workspace_id ?? "");
        if (ctx.location?.workspace_id && workspaceId !== ctx.location.workspace_id) {
          return documentFailure({ code: "SCOPE_FORBIDDEN" });
        }
        const since = typeof args.since === "string" && args.since.length > 0 ? args.since : undefined;
        const result = await ipc.recentChanges({
          visible_scopes: scopes,
          ...(workspaceId ? { workspace_id: workspaceId } : {}),
          ...(since ? { since } : {}),
          limit,
        });
        const rawChanges = Array.isArray(result.changes) ? result.changes : [];
        const changes = rawChanges.filter((change) => scopes.includes(change.visibility) &&
          (!workspaceId || change.workspace_id === workspaceId));
        return {
          call_id: "",
          status: "success",
          content: {
            changes: changes.map((change) => ({
              change_id: change.change_id,
              workspace_id: change.workspace_id,
              file_id: change.file_id,
              rel_path: change.rel_path,
              change_type: change.change_type,
              source_time: change.source_time,
              detected_at: change.detected_at,
              visibility: change.visibility,
            })),
            pending_count:
              typeof result.pending_count === "number" ? result.pending_count : 0,
          },
          evidence_ids: [],
          truncated: false,
        };
      },
    },

    {
      name: "knowledge.search",
      action: "knowledge.search",
      description:
        "在当前请求可见的知识库索引中做混合检索，返回带 doc_id 与行号定位的证据片段。query 应传入精炼关键词、实体名、术语或报错片段（不要直接传入整句口语提问）。找到目标文档后可用 knowledge.outline / knowledge.slice 精读上下文。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 500, description: "精炼检索关键词（如函数名、专有名词、核心概念）" },
          workspace_id: { type: "string", maxLength: 128, description: "可选：限定检索单个工作区 ID" },
          source_path: { type: "string", minLength: 1, maxLength: 512, description: "用户指定的单个文件名或库内相对路径" },
          mode: { type: "string", enum: ["hybrid", "lexical", "vector"], description: "检索模式：默认 hybrid；精确查函数/报错用 lexical；查语义概念用 vector" },
          top_k: { type: "integer", minimum: 1, maximum: 20, description: "返回条数，默认 5，最大 20" },
        },
        required: ["query"],
        additionalProperties: false,
      },
      validate: (args) => {
        const issues = [
          ...validateStringArgument(args, "query", { required: true, min_length: 1, max_length: 500 }),
          ...validateStringArgument(args, "workspace_id", {
            max_length: 128,
            pattern: workspacePattern,
          }),
          ...validateEnumArgument(args, "mode", ["hybrid", "lexical", "vector"]),
          ...validateIntegerArgument(args, "top_k", { min: 1, max: 20 }),
        ];
        if (args.source_path !== undefined && !sourcePath(args.source_path)) {
          issues.push({ field: "source_path", message: "仅支持文件名或库内相对路径" });
        }
        if (issues.length === 0 && typeof args.query === "string" && hasControlCharacters(args.query)) {
          issues.push({ field: "query", message: "query 不能包含控制字符" });
        }
        return issues;
      },
      resolveTarget: () => ({}),
      async execute(ctx, args, limits): Promise<ToolResult> {
        const scopes = effectiveVisibleScopes(ctx);
        const query = stringOrDefault(args.query, "");
        const workspaceId = stringOrDefault(args.workspace_id, ctx.location?.workspace_id ?? "");
        if (ctx.location?.workspace_id && workspaceId !== ctx.location.workspace_id) {
          return documentFailure({ code: "SCOPE_FORBIDDEN" });
        }
        const mode =
          args.mode === "lexical" || args.mode === "vector" || args.mode === "hybrid"
            ? args.mode
            : "hybrid";
        const topK = integerOrDefault(args.top_k, 5);
        const source = sourcePath(args.source_path);
        const retrieval = options.retrieval?.();
        let approximate = false;
        const result = await searchForCoverage(ipc, {
          visible_scopes: scopes,
          ...(retrieval?.parent_child_enabled ? { parent_child_enabled: true } : {}),
          ...(retrieval?.adjacent_chunks ? { adjacent_chunks: retrieval.adjacent_chunks } : {}),
          ...(workspaceId ? { workspace_id: workspaceId } : {}),
          ...(source ? { source_path: source } : {}),
          query,
          mode,
          top_k: searchCandidateCount(query, topK, mode),
        }, undefined, undefined, undefined, () => { approximate = true; });
        const rawHits = Array.isArray(result.hits) ? result.hits : [];
        const usable = rawHits
          .filter(isUsableEvidence)
          .filter((evidence) => evidence.source_type !== "web")
          .filter((evidence) => scopes.includes(evidence.visibility) && (!workspaceId || evidence.locator?.workspace_id === workspaceId));
        const chars = Math.min(maxEvidenceChars, limits?.max_content_chars ?? Infinity);
        const selected = selectCoverage(query, orderEvidence(query, usable), topK);
        const compacted = distinctEvidenceWindows(selected).map((evidence) => compactEvidence(evidence, chars, query));
        let nextCursor: string | undefined;
        const firstTruncated = compacted.find((item) => item.text_truncated);
        if (firstTruncated) {
          nextCursor = `doc:${firstTruncated.evidence.doc_id}:line:${firstTruncated.resume_line}`;
        }
        return {
          call_id: "",
          status: "success",
          content: {
            ...(approximate && compacted.length ? { match_note: APPROXIMATE_MATCH_NOTE } : {}),
            hits: compacted.map((item) => ({
              ...item.evidence,
              text_truncated: item.text_truncated,
              ...(item.text_truncated ? { resume_line: item.resume_line } : {}),
            })),
            evidences: compacted.map((item) => item.evidence),
          },
          evidence_ids: [
            ...new Set(compacted.map((item) => item.evidence.evidence_id)),
          ],
          truncated: compacted.some((item) => item.text_truncated),
          ...(nextCursor ? { next_cursor: nextCursor } : {}),
        };
      },
    },

    {
      name: "knowledge.slice",
      action: "knowledge.slice",
      description: "按 doc_id 与行号读取已索引文档。续读时按 next_cursor 的 line 和可选 column 设置 start_line、start_column。",
      parameters: {
        type: "object",
        properties: {
          doc_id: { type: "string", minLength: 1, maxLength: 128, description: "目标文档 doc_id（来自 knowledge.search 或 catalog.query）" },
          start_line: { type: "integer", minimum: 1, description: "起始行号（从 1 开始，默认 1）" },
          start_column: { type: "integer", minimum: 1, description: "仅在续读超长单行时填写游标中的列号" },
          end_line: { type: "integer", minimum: 1, description: "结束行号（默认向后读 80 行，单次最多 400 行）" },
        },
        required: ["doc_id"],
        additionalProperties: false,
      },
      validate: (args) => {
        const issues = [
          ...validateStringArgument(args, "doc_id", {
            required: true,
            min_length: 1,
            max_length: 128,
            pattern: docIdPattern,
          }),
          ...validateIntegerArgument(args, "start_line", { min: 1 }),
          ...validateIntegerArgument(args, "start_column", { min: 1 }),
          ...validateIntegerArgument(args, "end_line", { min: 1 }),
        ];
        if (issues.length === 0) {
          const startLine = integerOrDefault(args.start_line, 1);
          const endLine = integerOrDefault(args.end_line, startLine + defaultSliceLines - 1);
          if (endLine < startLine) {
            issues.push({ field: "end_line", message: "end_line 必须大于等于 start_line" });
          } else if (endLine - startLine + 1 > maxSliceLines) {
            issues.push({
              field: "end_line",
              message: `单次最多读取 ${maxSliceLines} 行`,
            });
          }
        }
        return issues;
      },
      resolveTarget: () => ({}),
      async execute(ctx, args, limits): Promise<ToolResult> {
        const scopes = effectiveVisibleScopes(ctx);
        const docId = stringOrDefault(args.doc_id, "");
        const startLine = Math.max(1, integerOrDefault(args.start_line, 1));
        const requestedEnd = integerOrDefault(
          args.end_line,
          startLine + defaultSliceLines - 1,
        );
        const endLine = Math.min(requestedEnd, startLine + maxSliceLines - 1);

        return readDocumentPage(ipc, {
          scopes, docId, start: startLine, end: endLine,
          ...(ctx.location?.workspace_id ? { workspaceId: ctx.location.workspace_id } : {}),
          column: integerOrDefault(args.start_column, 1),
          chars: Math.min(maxEvidenceChars, limits?.max_content_chars ?? Infinity),
        });
      },
    },

    {
      name: "knowledge.outline",
      action: "knowledge.slice",
      description:
        "获取长文档（论文 PDF、Markdown 笔记或源码）的 L0 概览与 L1 章节树（含精确行号范围），便于后续用 knowledge.slice 精准阅读指定章节。",
      parameters: {
        type: "object",
        properties: {
          doc_id: { type: "string", minLength: 1, maxLength: 128, description: "目标文档 doc_id（来自 knowledge.search 或 catalog.query）" },
          max_depth: { type: "integer", minimum: 1, maximum: 6, description: "章节树最大展开深度（1–6，默认 4）" },
        },
        required: ["doc_id"],
        additionalProperties: false,
      },
      validate: (args) => [
        ...validateStringArgument(args, "doc_id", {
          required: true,
          min_length: 1,
          max_length: 128,
          pattern: docIdPattern,
        }),
        ...validateIntegerArgument(args, "max_depth", { min: 1, max: 6 }),
      ],
      resolveTarget: () => ({}),
      async execute(ctx, args): Promise<ToolResult> {
        const scopes = effectiveVisibleScopes(ctx);
        const docId = stringOrDefault(args.doc_id, "");
        const maxDepth =
          typeof args.max_depth === "number" && Number.isInteger(args.max_depth)
            ? Math.max(1, Math.min(6, args.max_depth))
            : 4;
        try {
          const { outline } = await resolveDocumentOutline(ipc, {
            visible_scopes: scopes,
            doc_id: docId,
            max_depth: maxDepth,
            ...(ctx.location?.workspace_id ? { workspace_id: ctx.location.workspace_id } : {}),
          });
          if (outline.doc_id !== docId || !scopes.includes(outline.visibility) ||
              (ctx.location?.workspace_id && outline.workspace_id !== ctx.location.workspace_id)) {
            return {
              call_id: "",
              status: "denied",
              content: { reason_code: "SCOPE_FORBIDDEN" },
              evidence_ids: [],
              truncated: false,
            };
          }
          return {
            call_id: "",
            status: "success",
            content: {
              doc_id: outline.doc_id,
              title: outline.title,
              source_kind: outline.source_kind,
              total_lines: outline.total_lines,
              l0_summary: outline.l0_summary,
              summary_source: outline.summary_source,
              nodes: outline.nodes.slice(0, 60).map((node) => ({
                node_id: node.node_id,
                level: node.level,
                title: node.title,
                start_line: node.start_line,
                end_line: node.end_line,
                summary: node.summary ?? node.preview,
              })),
              markdown: formatOutlineMarkdown(outline, { max_depth: maxDepth }),
            },
            evidence_ids: [],
            truncated: outline.nodes.length > 60 || !!outline.next_line,
            ...(outline.next_line ? { next_cursor: "line:" + outline.next_line } : {}),
          };
        } catch (error) {
          return documentFailure(error);
        }
      },
    },
  ];
}

export function registerCoreToolAdapters(
  runtime: ToolRuntime,
  ipc: SavaletdClient,
  options: CoreToolOptions = {},
): ToolRuntime {
  for (const tool of createCoreToolAdapters(ipc, options)) {
    runtime.register(tool);
  }
  return runtime;
}

/** 与 `@savalet/web-tools` 结构兼容的最小联网服务接口（避免跨包循环依赖）。 */
export interface WebToolsRuntimeAdapterTarget {
  fetchUrl(
    url: string,
    options?: { max_chars?: number; offset?: number },
  ): Promise<{
    url: string;
    title: string;
    markdown: string;
    truncated: boolean;
    total_chars?: number;
    published_at?: string;
    evidence: Evidence;
  }>;
  searchWeb?(
    ctx: RequestContext,
    query: string,
    options?: {
      max_results?: number;
      freshness?: "day" | "week" | "month" | "year";
      language?: "auto" | "zh" | "en";
    },
  ): Promise<{ evidences: Evidence[]; warnings: string[]; provider?: string; query: string }>;
  searchRelated(
    ctx: RequestContext,
    localTopics: readonly string[],
  ): Promise<{ evidences: Evidence[]; warnings: string[] }>;
}

/**
 * 创建面向 AGENT_LOOP（Work 模式）的受控联网工具：`web.search` 与 `web.fetch`。
 * 两次调用均经 `policy-core` 的 `web.fetch` 权限核验，且输出严格标记 `external-untrusted`。
 */
export function createWebToolAdapters(
  webTools: WebToolsRuntimeAdapterTarget,
): RegisteredTool[] {
  const freshnessValues = ["day", "week", "month", "year"] as const;
  return [
    {
      name: "web.search",
      action: "web.fetch",
      description:
        "搜索公开网页，返回标题、链接、发布日期和摘要。必须传入精炼关键词（去掉口语废话；关注近期/新发布动态时带上当前年份），严禁把本地路径、私人笔记原文或密钥放入 query。",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            minLength: 2,
            maxLength: 160,
            description: "精炼公开搜索关键词（如 'DeepSeek 新模型 2026' 或 'Rust 1.85 release notes'）",
          },
          freshness: {
            type: "string",
            enum: [...freshnessValues],
            description: "可选时效过滤：day | week | month | year",
          },
          max_results: {
            type: "integer",
            minimum: 1,
            maximum: 8,
            description: "返回条数（1–8，默认 6）",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      validate: (args) => {
        const issues = [
          ...validateStringArgument(args, "query", { required: true, min_length: 2, max_length: 160 }),
          ...validateEnumArgument(args, "freshness", freshnessValues),
          ...validateIntegerArgument(args, "max_results", { min: 1, max: 8 }),
        ];
        if (issues.length === 0 && typeof args.query === "string" && hasControlCharacters(args.query)) {
          issues.push({ field: "query", message: "query 不能包含控制字符" });
        }
        return issues;
      },
      resolveTarget: () => ({}),
      async execute(ctx, args): Promise<ToolResult> {
        const query = stringOrDefault(args.query, "").trim();
        const maxResults = integerOrDefault(args.max_results, 6);
        const freshness =
          args.freshness === "day" ||
          args.freshness === "week" ||
          args.freshness === "month" ||
          args.freshness === "year"
            ? args.freshness
            : undefined;
        const out =
          typeof webTools.searchWeb === "function"
            ? await webTools.searchWeb(ctx, query, {
                max_results: maxResults,
                ...(freshness ? { freshness } : {}),
              })
            : {
                ...(await webTools.searchRelated(ctx, query.split(/\s+/).filter((t) => t.length >= 2))),
                query,
              };
        const items = (Array.isArray(out.evidences) ? out.evidences : []).filter(
          (evidence) =>
            isUsableEvidence(evidence) &&
            evidence.source_type === "web" &&
            evidence.visibility === "external-untrusted",
        );
        return {
          call_id: "",
          status: "success",
          content: {
            query: out.query ?? query,
            ...(out.provider ? { provider: out.provider } : {}),
            hits: items.map((item) => ({
              evidence_id: item.evidence_id,
              title: item.title,
              url: item.locator?.url ?? "",
              text: item.text,
            })),
            evidences: items,
            warnings: out.warnings ?? [],
          },
          evidence_ids: [...new Set(items.map((item) => item.evidence_id))],
          truncated: false,
        };
      },
    },
    {
      name: "web.fetch",
      action: "web.fetch",
      description:
        "抓取单个公开网页的正文 Markdown（内置防 SSRF 与主正文提取）。当需要核实文档细节、参数规格或完整公告时调用；超长页面可用 offset 续读。",
      parameters: {
        type: "object",
        properties: {
          url: {
            type: "string",
            minLength: 8,
            maxLength: 1024,
            description: "要读取的公开 http:// 或 https:// 网址",
          },
          max_chars: {
            type: "integer",
            minimum: 500,
            maximum: 12000,
            description: "最多返回的字符数（默认 6000）",
          },
          offset: {
            type: "integer",
            minimum: 0,
            maximum: 100000,
            description: "可选：长网页续读的字符偏移量（默认 0）",
          },
        },
        required: ["url"],
        additionalProperties: false,
      },
      validate: (args) => {
        const issues = [
          ...validateStringArgument(args, "url", { required: true, min_length: 8, max_length: 1024 }),
          ...validateIntegerArgument(args, "max_chars", { min: 500, max: 12000 }),
          ...validateIntegerArgument(args, "offset", { min: 0, max: 100000 }),
        ];
        if (issues.length === 0 && typeof args.url === "string") {
          try {
            const parsed = new URL(args.url.trim());
            if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
              issues.push({ field: "url", message: "仅支持 http:// 或 https:// 网址" });
            }
          } catch {
            issues.push({ field: "url", message: "url 不是合法的网址" });
          }
        }
        return issues;
      },
      resolveTarget: () => ({}),
      async execute(_ctx, args): Promise<ToolResult> {
        const url = stringOrDefault(args.url, "").trim();
        const maxChars = integerOrDefault(args.max_chars, 6000);
        const offset = integerOrDefault(args.offset, 0);
        const fetched = await webTools.fetchUrl(url, { max_chars: maxChars, offset });
        const nextCursor = fetched.truncated ? `offset:${offset + maxChars}` : undefined;
        return {
          call_id: "",
          status: "success",
          content: {
            url: fetched.url,
            title: fetched.title,
            ...(fetched.published_at ? { published_at: fetched.published_at } : {}),
            ...(typeof fetched.total_chars === "number" ? { total_chars: fetched.total_chars } : {}),
            text: fetched.markdown,
            evidences: [fetched.evidence],
          },
          evidence_ids: [fetched.evidence.evidence_id],
          truncated: fetched.truncated,
          ...(nextCursor ? { next_cursor: nextCursor } : {}),
        };
      },
    },
  ];
}
