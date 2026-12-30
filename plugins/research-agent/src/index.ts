import { resolveDocumentOutline, textPage } from "@savalet/contracts";
import type {
  AnnotationKind, AnnotationProposalInput, DeploymentMode, DocumentAnnotation, DocumentOutline,
  PluginManifest, RequestContext, SavaletdClient, ToolResult,
} from "@savalet/contracts";
import { effectiveVisibleScopes, redactText, type PluginToolDefinition, type SavaletPlugin } from "@savalet/plugin-host";
import { prepareNotePatch, type NotePatchArgs, type NotePatchWorkspace } from "./note-patch.ts";

export { executeApprovedNotePatch, executeApprovedMobileRevision } from "./note-patch.ts";
export type { NotePatchArgs, NotePatchParams, NotePatchResult, NotePatchWorkspace } from "./note-patch.ts";

export const RESEARCH_AGENT_PLUGIN_ID = "research-agent";
export const RESEARCH_PATCH_TOOL = "research.patch_note";
const OUTLINE_TOOL = "research.outline_read";
const ANNOTATION_TOOL = "research.propose_annotation";
const hook = { event: "context.assemble", matcher: "AGENT_LOOP", priority: 50 };

export const researchAgentManifest: PluginManifest = {
  id: RESEARCH_AGENT_PLUGIN_ID,
  version: "0.1.0",
  provides: { routes: ["AGENT_LOOP"], tools: [OUTLINE_TOOL, ANNOTATION_TOOL, RESEARCH_PATCH_TOOL] },
  requires: { services: ["ipc_client", "policy_core"] },
  hooks: [hook],
};

export interface ResearchAgentServices {
  resolve_workspace?: (workspaceId: string) => NotePatchWorkspace | undefined;
  annotations_store?: (input: AnnotationProposalInput) => DocumentAnnotation;
}

type ResearchToolSchema = NonNullable<PluginToolDefinition["parameters"]> & {
  properties: Record<string, { type: string; minLength?: number; maxLength?: number; enum?: string[]; description?: string }>;
};

const ANNOTATION_KINDS = ["insight", "pitfall", "summary", "correction", "todo"] as const;
const DOC_ID = { type: "string", minLength: 1, maxLength: 128, description: "目标文档 doc_id（来自 knowledge.search 或 catalog.query）" };
const NODE_ID = { type: "string", minLength: 1, maxLength: 128, description: "可选：章节节点 node_id（来自大纲返回）" };

function schema(
  properties: ResearchToolSchema["properties"], required: string[],
): ResearchToolSchema {
  return { type: "object", properties, required, additionalProperties: false };
}

function validateArgs(parameters: ResearchToolSchema): NonNullable<PluginToolDefinition["validate"]> {
  return (args) => {
    const issues = Object.keys(args)
      .filter((field) => !Object.hasOwn(parameters.properties, field))
      .map((field) => ({ field, message: "不支持的参数" }));
    for (const [field, spec] of Object.entries(parameters.properties)) {
      const value = args[field];
      if (value === undefined && !parameters.required?.includes(field)) continue;
      if (typeof value !== "string" || value.includes("\0") ||
          value.length < (spec.minLength ?? 0) || value.length > (spec.maxLength ?? 8192) ||
          (spec.enum && !spec.enum.includes(value))) {
        issues.push({ field, message: "无效的文本参数" });
      }
    }
    return issues;
  };
}

function toolResult(
  status: ToolResult["status"], content: Record<string, unknown>,
  evidence_ids: string[] = [], truncated = false, next_cursor?: string,
): ToolResult {
  return { call_id: "", status, content, evidence_ids, truncated, ...(next_cursor ? { next_cursor } : {}) };
}

async function visibleOutline(
  ipc: SavaletdClient, ctx: RequestContext, docId: string,
): Promise<DocumentOutline | null> {
  const scopes = effectiveVisibleScopes(ctx);
  try {
    const { outline } = await resolveDocumentOutline(ipc, { visible_scopes: scopes, doc_id: docId, max_nodes: 80,
      ...(ctx.location?.workspace_id ? { workspace_id: ctx.location.workspace_id } : {}) });
    return outline.doc_id === docId && scopes.includes(outline.visibility) ? outline : null;
  } catch (error) {
    if (error instanceof Error && /\b(SCOPE_FORBIDDEN|ACTION_FORBIDDEN)\b/.test(
      "code" in error ? String(error.code) : error.message)) return null;
    throw error;
  }
}

function outlineTool(ipc: SavaletdClient): PluginToolDefinition {
  const parameters = schema({
    doc_id: DOC_ID,
    node_id: NODE_ID,
    section_query: { type: "string", minLength: 1, maxLength: 200, description: "可选：按章节标题关键词匹配并直接读取该章节原文" },
  }, ["doc_id"]);
  return {
    name: OUTLINE_TOOL,
    action: "index.read",
    description: "读取可见文档的简明大纲。传 node_id 或章节关键词 section_query 时返回对应原文证据。",
    parameters,
    validate: validateArgs(parameters),
    resolveTarget: () => ({}),
    async execute(ctx, args) {
      const source = await visibleOutline(ipc, ctx, String(args.doc_id));
      if (!source) return toolResult("denied", { reason_code: "SCOPE_FORBIDDEN" });
      const outline = {
        doc_id: source.doc_id, title: source.title.slice(0, 160), total_lines: source.total_lines,
        l0_summary: source.l0_summary.slice(0, 400),
        ...(source.next_line ? { next_line: source.next_line } : {}),
        nodes: source.nodes.slice(0, 12).map(({ node_id, level, title, start_line, end_line }) =>
          ({ node_id, level, title: title.slice(0, 120), start_line, end_line })),
      };
      const truncated = !!source.next_line || source.nodes.length > outline.nodes.length;
      const query = typeof args.section_query === "string" ? args.section_query.trim().toLowerCase() : "";
      if (args.node_id === undefined && args.section_query === undefined) {
        return toolResult("success", { outline }, [], truncated);
      }
      const node = source.nodes.find((entry) => args.node_id !== undefined
        ? entry.node_id === args.node_id
        : query && entry.heading_path.toLowerCase().includes(query));
      if (!node) return toolResult("failed", { reason_code: "SECTION_NOT_FOUND", outline }, [], truncated);
      const scopes = effectiveVisibleScopes(ctx);
      const endLine = Math.min(node.end_line, node.start_line + 59);
      const sliced = await ipc.sliceDocument({
        visible_scopes: scopes, doc_id: source.doc_id, start_line: node.start_line, end_line: endLine,
        ...(ctx.location?.workspace_id ? { workspace_id: ctx.location.workspace_id } : {}),
      });
      const { evidence_id, doc_id, source_type, source_id, title, locator, text, content_version, visibility } =
        sliced.evidence;
      if (doc_id !== source.doc_id || visibility !== source.visibility || !scopes.includes(visibility) ||
          (locator.workspace_id && locator.workspace_id !== source.workspace_id) ||
          (ctx.location?.workspace_id && locator.workspace_id !== ctx.location.workspace_id)) {
        return toolResult("denied", { reason_code: "SCOPE_FORBIDDEN" });
      }
      if (content_version !== source.content_hash || (locator.path && locator.path !== source.rel_path)) {
        return toolResult("failed", { reason_code: "INDEX_STALE" });
      }
      const matched_node = {
        node_id: node.node_id, title: node.title.slice(0, 160),
        start_line: node.start_line, end_line: node.end_line,
      };
      const page = textPage(redactText(text, { preserve_line_breaks: true }).split(/\r\n|\r|\n/),
        locator.start_line ?? node.start_line, 1, 1200);
      if (!page) return toolResult("failed", { reason_code: "INVALID_RANGE" });
      const evidence = {
        evidence_id, doc_id, source_type, source_id, title: title.slice(0, 160),
        locator: page.next ? { ...locator, end_line: page.end } : locator,
        text: page.text, content_version, visibility,
      };
      return toolResult("success", { matched_node, evidence, outline }, [evidence_id],
        truncated || sliced.truncated || !!page.next || endLine < node.end_line,
        page.next ?? sliced.next_cursor ?? (endLine < node.end_line ? "line:" + (endLine + 1) : undefined));
    },
  };
}

function annotationTool(
  ipc: SavaletdClient, propose: ResearchAgentServices["annotations_store"],
): PluginToolDefinition {
  const parameters = schema({
    doc_id: DOC_ID,
    node_id: NODE_ID,
    kind: { type: "string", enum: [...ANNOTATION_KINDS], description: "批注类型：insight | pitfall | summary | correction | todo" },
    title: { type: "string", minLength: 1, maxLength: 160, description: "简明批注标题" },
    body: { type: "string", minLength: 1, maxLength: 4000, description: "批注正文内容（Markdown 文本）" },
  }, ["doc_id", "title", "body"]);
  return {
    name: ANNOTATION_TOOL,
    action: "annotation.write",
    description: "提出可见文档的知识批注草稿，可用 node_id 锚定章节。草稿需主人审核。",
    parameters,
    validate: validateArgs(parameters),
    resolveTarget: () => ({}),
    async execute(ctx, args) {
      if (ctx.viewer.role !== "owner") return toolResult("denied", { reason_code: "ACTION_FORBIDDEN" });
      if (!propose) return toolResult("failed", { reason_code: "ANNOTATION_STORE_UNAVAILABLE" });
      const outline = await visibleOutline(ipc, ctx, String(args.doc_id));
      if (!outline) return toolResult("denied", { reason_code: "SCOPE_FORBIDDEN" });
      const node = outline.nodes.find((entry) => entry.node_id === args.node_id);
      if (args.node_id !== undefined && !node) return toolResult("failed", { reason_code: "SECTION_NOT_FOUND" });

      const annotation = propose({
        doc_id: outline.doc_id,
        workspace_id: outline.workspace_id,
        rel_path: outline.rel_path,
        scope: outline.visibility,
        source_content_hash: outline.content_hash,
        visibility: "owner-private",
        source_agent: RESEARCH_AGENT_PLUGIN_ID,
        title: String(args.title),
        body: String(args.body),
        ...(args.kind ? { kind: args.kind as AnnotationKind } : {}),
        ...(node ? {
          anchor_start_line: node.start_line, anchor_end_line: node.end_line, anchor_heading: node.title,
        } : {}),
      });
      return toolResult("success", { annotation_id: annotation.annotation_id, status: annotation.status });
    },
  };
}

export function createPatchTool(
  ipc: SavaletdClient, deployment: DeploymentMode | undefined, resolveWorkspace: ResearchAgentServices["resolve_workspace"],
): PluginToolDefinition {
  const parameters = schema({
    workspace_id: { type: "string", minLength: 1, maxLength: 128, description: "目标可写工作区 ID" },
    scope: { type: "string", minLength: 1, maxLength: 128, description: "工作区作用域（若省略则按 workspace_id 自动解析）" },
    rel_path: { type: "string", minLength: 1, maxLength: 512, description: "要修订的已有文件相对路径" },
    target_text: { type: "string", minLength: 1, maxLength: 8192, description: "原文件中需要被替换的精确片段（必须在文件中唯一匹配；调用前请先读取原文）" },
    replacement_text: { type: "string", maxLength: 8192, description: "替换后的新文本（可为空字符串以删除该片段）" },
    reason: { type: "string", maxLength: 512, description: "可选：本次修订的简短说明" },
  }, resolveWorkspace
    ? ["workspace_id", "rel_path", "target_text", "replacement_text"]
    : ["workspace_id", "scope", "rel_path", "target_text", "replacement_text"]);
  const withResolvedScope = (args: Record<string, unknown>): NotePatchArgs => {
    const explicit = typeof args.scope === "string" && args.scope.trim().length > 0 ? args.scope : undefined;
    const resolved = explicit ?? resolveWorkspace?.(String(args.workspace_id ?? ""))?.scope ?? "";
    return { ...(args as unknown as NotePatchArgs), scope: resolved };
  };
  const prepare: PluginToolDefinition["execute"] = async (ctx, args) => {
    const patch = await prepareNotePatch(ctx, ipc, withResolvedScope(args), {
      deployment_mode: deployment, resolve_workspace: resolveWorkspace,
    });
    return toolResult(patch.status, patch.content);
  };
  return {
    name: RESEARCH_PATCH_TOOL,
    action: "note.write",
    description:
      "仅精确修订已授权工作区中已存在的纯文本笔记、源码或数据文件，禁止 Office、PDF 等二进制文件。先读原文，按 target_text 唯一匹配替换。受控写入模式会返回 Diff 供主人确认并自动备份原文件。",
    parameters,
    validate: validateArgs(parameters),
    resolveTarget: (args) => {
      const explicit = typeof args.scope === "string" && args.scope.trim().length > 0 ? args.scope : undefined;
      const workspaceScope = resolveWorkspace?.(String(args.workspace_id ?? ""))?.scope;
      return {
        scope: explicit ?? workspaceScope,
        rel_path: typeof args.rel_path === "string" ? args.rel_path : undefined,
      };
    },
    prepareApproval: prepare,
    execute: prepare,
  };
}

export function createResearchAgentPlugin(options: { deployment_mode?: DeploymentMode } = {}): SavaletPlugin {
  return {
    manifest: researchAgentManifest,
    createContributions({ ipc, services }) {
      if (!ipc) throw new Error("research-agent requires ipc_client");
      const { resolve_workspace, annotations_store } = services as ResearchAgentServices;
      return {
        tools: [
          outlineTool(ipc),
          annotationTool(ipc, annotations_store),
          createPatchTool(ipc, options.deployment_mode, resolve_workspace),
        ],
        hooks: [{
          ...hook,
          handler: ({ ctx }) => ({
            notes: [
              "研读长文档时，用 research.outline_read 先定位章节，再按节点取证并引用证据 ID。",
              ...(ctx.viewer.role === "owner"
                ? ["需要保留发现时，用 research.propose_annotation 提交带章节锚点的批注草稿，交由主人审核。"]
                : []),
            ],
          }),
        }],
      };
    },
  };
}
