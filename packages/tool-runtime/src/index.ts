import {
  formatOutlineMarkdown,
  resolveDocumentOutline,
  type Evidence,
  type FileRecord,
  type IndexSliceResult,
  type RequestContext,
  type SavaletdClient,
  type ToolCall,
  type ToolResult,
} from "@savalet/contracts";
import {
  effectiveVisibleScopes,
  evaluatePolicy,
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
  execute(ctx: RequestContext, args: Record<string, unknown>): Promise<ToolResult>;
}

export interface ToolDescriptor {
  name: string;
  action: PolicyAction;
  description: string;
  parameters: ToolArgumentSchema;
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
  const maxChars =
    typeof limits.max_content_chars === "number" && limits.max_content_chars > 0
      ? Math.floor(limits.max_content_chars)
      : 4000;
  const maxItems =
    typeof limits.max_items === "number" && limits.max_items > 0
      ? Math.floor(limits.max_items)
      : 20;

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
  private readonly tools = new Map<string, RegisteredTool>();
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
    this.tools.set(tool.name, tool);
    return this;
  }

  unregister(toolName: string): void {
    this.tools.delete(toolName);
  }

  has(toolName: string): boolean {
    return this.tools.has(toolName);
  }

  listTools(): ToolDescriptor[] {
    return [...this.tools.values()].map((tool) => ({
      name: tool.name,
      action: tool.action,
      description: tool.description ?? "",
      parameters: structuredClone(tool.parameters ?? EMPTY_SCHEMA),
    }));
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
        : await tool.execute(ctx, args);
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
  kept_lines: number;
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

function compactEvidence(evidence: Evidence, maxChars: number): CompactEvidenceResult {
  const rawText = typeof evidence.text === "string" ? evidence.text : "";
  const kept = rawText.length > maxChars ? rawText.slice(0, maxChars) : rawText;
  const textTruncated = rawText.length > maxChars;
  return {
    evidence: {
      ...evidence,
      title: typeof evidence.title === "string" ? evidence.title : "",
      locator: isRecord(evidence.locator) ? evidence.locator : {},
      text: textTruncated ? `${kept}${TRUNCATION_MARKER}` : kept,
    },
    text_truncated: textTruncated,
    kept_lines: kept.split("\n").length,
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
      description: "列出当前请求可见范围内的文件清单（只读）。",
      parameters: {
        type: "object",
        properties: {
          workspace_id: { type: "string", maxLength: 128 },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          offset: { type: "integer", minimum: 0, maximum: 1_000_000 },
        },
        additionalProperties: false,
      },
      validate: (args) => [
        ...validateStringArgument(args, "workspace_id", {
          max_length: 128,
          pattern: workspacePattern,
        }),
        ...validateIntegerArgument(args, "limit", { min: 1, max: 100 }),
        ...validateIntegerArgument(args, "offset", { min: 0, max: 1_000_000 }),
      ],
      resolveTarget: () => ({}),
      async execute(ctx, args): Promise<ToolResult> {
        const scopes = effectiveVisibleScopes(ctx);
        const limit = integerOrDefault(args.limit, defaultCatalogPageSize);
        const offset = integerOrDefault(args.offset, 0);
        const workspaceId = stringOrDefault(args.workspace_id, ctx.location?.workspace_id ?? "");
        const result = await ipc.listCatalog({
          visible_scopes: scopes,
          ...(workspaceId ? { workspace_id: workspaceId } : {}),
          limit,
          offset,
        });
        const rawFiles = Array.isArray(result.files) ? result.files : [];
        const files = rawFiles.filter((file) => scopes.includes(file.visibility));
        const total =
          files.length === rawFiles.length && typeof result.total === "number"
            ? result.total
            : files.length;
        const nextCursor =
          offset + limit < total ? `offset:${offset + limit}` : undefined;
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
      description: "查询当前请求可见范围内的近期变更（只读，按 source_time 优先）。",
      parameters: {
        type: "object",
        properties: {
          workspace_id: { type: "string", maxLength: 128 },
          since: { type: "string", maxLength: 64 },
          limit: { type: "integer", minimum: 1, maximum: 100 },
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
        const since = typeof args.since === "string" && args.since.length > 0 ? args.since : undefined;
        const result = await ipc.recentChanges({
          visible_scopes: scopes,
          ...(workspaceId ? { workspace_id: workspaceId } : {}),
          ...(since ? { since } : {}),
          limit,
        });
        const rawChanges = Array.isArray(result.changes) ? result.changes : [];
        const changes = rawChanges.filter((change) => scopes.includes(change.visibility));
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
      description: "在当前请求可见范围内做混合检索，返回带行号定位的证据片段。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 500 },
          workspace_id: { type: "string", maxLength: 128 },
          mode: { type: "string", enum: ["hybrid", "lexical", "vector"] },
          top_k: { type: "integer", minimum: 1, maximum: 20 },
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
        if (issues.length === 0 && typeof args.query === "string" && hasControlCharacters(args.query)) {
          issues.push({ field: "query", message: "query 不能包含控制字符" });
        }
        return issues;
      },
      resolveTarget: () => ({}),
      async execute(ctx, args): Promise<ToolResult> {
        const scopes = effectiveVisibleScopes(ctx);
        const query = stringOrDefault(args.query, "");
        const workspaceId = stringOrDefault(args.workspace_id, ctx.location?.workspace_id ?? "");
        const mode =
          args.mode === "lexical" || args.mode === "vector" || args.mode === "hybrid"
            ? args.mode
            : "hybrid";
        const topK = integerOrDefault(args.top_k, 5);
        const result = await ipc.searchIndex({
          visible_scopes: scopes,
          ...(workspaceId ? { workspace_id: workspaceId } : {}),
          query,
          mode,
          top_k: topK,
        });
        const rawHits = Array.isArray(result.hits) ? result.hits : [];
        const usable = rawHits
          .filter(isUsableEvidence)
          .filter((evidence) => evidence.source_type !== "web")
          .filter((evidence) => scopes.includes(evidence.visibility));
        const compacted = usable.map((evidence) => compactEvidence(evidence, maxEvidenceChars));
        let nextCursor: string | undefined;
        const firstTruncated = compacted.find((item) => item.text_truncated);
        if (firstTruncated) {
          const startLine = firstTruncated.evidence.locator?.start_line ?? 1;
          nextCursor = `doc:${firstTruncated.evidence.doc_id}:line:${startLine + firstTruncated.kept_lines}`;
        }
        return {
          call_id: "",
          status: "success",
          content: {
            hits: compacted.map((item) => ({
              ...item.evidence,
              text_truncated: item.text_truncated,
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
      description: "按 doc_id 与行号范围读取原文片段（只读，保留续读游标）。",
      parameters: {
        type: "object",
        properties: {
          doc_id: { type: "string", minLength: 1, maxLength: 128 },
          start_line: { type: "integer", minimum: 1 },
          end_line: { type: "integer", minimum: 1 },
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
      async execute(ctx, args): Promise<ToolResult> {
        const scopes = effectiveVisibleScopes(ctx);
        const docId = stringOrDefault(args.doc_id, "");
        const startLine = Math.max(1, integerOrDefault(args.start_line, 1));
        const requestedEnd = integerOrDefault(
          args.end_line,
          startLine + defaultSliceLines - 1,
        );
        const endLine = Math.min(requestedEnd, startLine + maxSliceLines - 1);

        let result: IndexSliceResult;
        try {
          result = await ipc.sliceDocument({
            visible_scopes: scopes,
            doc_id: docId,
            start_line: startLine,
            end_line: endLine,
          });
        } catch (error) {
          const message = errorMessage(error);
          const code =
            error && typeof error === "object" && "code" in error
              ? (error as { code?: unknown }).code
              : undefined;
          if (
            /SCOPE_FORBIDDEN/i.test(message) ||
            code === "SCOPE_FORBIDDEN"
          ) {
            return {
              call_id: "",
              status: "denied",
              content: { reason_code: "SCOPE_FORBIDDEN" },
              evidence_ids: [],
              truncated: false,
            };
          }
          if (
            /PATH_FORBIDDEN/i.test(message) ||
            code === "PATH_FORBIDDEN"
          ) {
            return {
              call_id: "",
              status: "denied",
              content: { reason_code: "PATH_FORBIDDEN" },
              evidence_ids: [],
              truncated: false,
            };
          }
          throw error;
        }

        if (!isUsableEvidence(result?.evidence)) {
          return {
            call_id: "",
            status: "failed",
            content: { reason_code: "INVALID_EVIDENCE" },
            evidence_ids: [],
            truncated: false,
          };
        }
        if (result.evidence.source_type === "web") {
          return {
            call_id: "",
            status: "denied",
            content: { reason_code: "ACTION_FORBIDDEN" },
            evidence_ids: [],
            truncated: false,
          };
        }
        if (!scopes.includes(result.evidence.visibility)) {
          return {
            call_id: "",
            status: "denied",
            content: { reason_code: "SCOPE_FORBIDDEN" },
            evidence_ids: [],
            truncated: false,
          };
        }

        const compacted = compactEvidence(result.evidence, maxEvidenceChars);
        const truncated = result.truncated === true || compacted.text_truncated;
        const locatorStart = compacted.evidence.locator?.start_line ?? startLine;
        const serverNext =
          typeof result.next_cursor === "string" && result.next_cursor.length > 0
            ? result.next_cursor
            : undefined;
        const nextCursor =
          serverNext ??
          (truncated
            ? compacted.text_truncated
              ? `line:${locatorStart + compacted.kept_lines}`
              : `line:${(compacted.evidence.locator?.end_line ?? endLine) + 1}`
            : undefined);

        return {
          call_id: "",
          status: "success",
          content: {
            title: compacted.evidence.title,
            text: compacted.evidence.text,
            locator: compacted.evidence.locator,
            evidences: [compacted.evidence],
          },
          evidence_ids: [compacted.evidence.evidence_id],
          truncated,
          ...(nextCursor ? { next_cursor: nextCursor } : {}),
        };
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
          doc_id: { type: "string", minLength: 1, maxLength: 128 },
          max_depth: { type: "integer", minimum: 1, maximum: 6 },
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
          });
          if (!scopes.includes(outline.visibility)) {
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
            truncated: outline.nodes.length > 60,
          };
        } catch (error) {
          const message = errorMessage(error);
          const code =
            error && typeof error === "object" && "code" in error
              ? (error as { code?: unknown }).code
              : undefined;
          if (/SCOPE_FORBIDDEN/i.test(message) || code === "SCOPE_FORBIDDEN") {
            return {
              call_id: "",
              status: "denied",
              content: { reason_code: "SCOPE_FORBIDDEN" },
              evidence_ids: [],
              truncated: false,
            };
          }
          throw error;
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
