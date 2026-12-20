import type { RequestContext, ToolCall, ToolResult } from "@savalet/contracts";
import { evaluatePolicy, redactText, type AuditTrail } from "@savalet/policy-core";
import { ToolRuntime, type RegisteredTool } from "@savalet/tool-runtime";
import { ExtensionError, object, withMcp } from "./mcp.ts";
import type { Connection, ExtensionStore, Skill } from "./store.ts";

const pageChars = 3000;
const skillName = "skill.read";
const mcpName = "mcp.read";
const invalid = [{ field: "arguments", message: "确认参数来自已授权的技能或只读工具。查询词只能摘自用户的本轮消息。" }];
const failure = (reason_code: string, status: "denied" | "failed" = "denied"): ToolResult => ({
  call_id: "", status, content: { reason_code }, evidence_ids: [], truncated: false,
});
function page(text: string, offset: number, meta: Record<string, unknown>): ToolResult {
  const next = offset + pageChars;
  const more = next < text.length;
  return {
    call_id: "", status: "success", evidence_ids: [], truncated: more,
    content: { source: "external", untrusted: true, ...meta, text: text.slice(offset, next),
      ...(more ? { next_offset: next } : {}) },
  };
}

function skillsTool(store: ExtensionStore, items: Skill[]): RegisteredTool {
  const find = (name: unknown) => items.find(item => item.name === name);
  const limit = Math.min(128, Math.floor(1500 / items.length));
  return {
    name: skillName, action: "skill.read",
    description: "任务匹配时，先按 name 读取用户授权的静态技能，再按需指定 reference 读取资料。长文按 next_offset 续读。技能目录 " +
      JSON.stringify(items.map(item => [item.name, redactText(item.description).slice(0, limit)])),
    parameters: { type: "object", additionalProperties: false, properties: {
      name: { type: "string" }, reference: { type: "string" }, offset: { type: "integer", minimum: 0 },
    }, required: ["name"] },
    resolveTarget: args => ({ owner_only: true, entry_id: find(args.name)?.id }),
    validate({ name, reference, offset = 0, ...extra }) {
      const item = find(name);
      return !item || Object.keys(extra).length || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
        (reference !== undefined && (typeof reference !== "string" || !Object.hasOwn(item.references, reference))) ? invalid : [];
    },
    async execute(_ctx, { name, reference, offset = 0 }) {
      const item = find(name);
      if (!item || !store.active(item)) return failure("EXTENSION_REVOKED");
      // Redact the full document before pagination, including secrets straddling a page break.
      const text = redactText(typeof reference === "string" ? item.references[reference]! : item.body);
      if (!text || Number(offset) >= text.length) return failure("INVALID_ARGUMENTS", "failed");
      return page(text, Number(offset), { name, ...(reference ? { reference } : { references: Object.keys(item.references) }) });
    },
  };
}

function queryAllowed(message: string) {
  // Also exclude substrings of sensitive paths, URLs, e-mail addresses and secrets.
  const source = redactText(message, { path_label: "\0", secret_label: "\0" })
    .replace(/\S+/g, token => /[\\/@]/.test(token) ? "\0" : token);
  return (query: unknown) => typeof query === "string" && !!query.trim() && query.length <= 180 &&
    source.includes(query) && /^[\p{L}\p{N}\p{M} _+.,'’\-]+$/u.test(query) && !query.includes("..") &&
    redactText(query) === query;
}

function mcpTool(store: ExtensionStore, items: Connection[], allowsQuery: (value: unknown) => boolean, signal: AbortSignal): RegisteredTool {
  const find = (name: unknown) => items.find(item => item.name === name);
  const catalog = JSON.stringify(items.map(item => [item.name, item.readers.map(reader => [reader.name, !!reader.field])]));
  return {
    name: mcpName, action: "mcp.read",
    description: "本机服务。只传 service 查看可用工具。调用时另传 tool，需要 query 时只能摘取本轮用户消息中的关键词，禁止传递文档、历史、路径或凭据。" +
      (catalog.length <= 1500 ? "服务、工具名和是否需要 query " + catalog : "服务 " + JSON.stringify(items.map(item => item.name))),
    parameters: { type: "object", additionalProperties: false, properties: {
      service: { type: "string" }, tool: { type: "string" }, query: { type: "string", maxLength: 180 },
    }, required: ["service"] },
    resolveTarget: args => ({ owner_only: true, entry_id: find(args.service)?.id,
      action: typeof args.tool === "string" ? args.tool.replace(/\./g, "_") : undefined }),
    validate({ service, tool, query, ...extra }) {
      const item = find(service);
      if (!item || Object.keys(extra).length) return invalid;
      if (tool === undefined && query === undefined) return [];
      const reader = item.readers.find(r => r.name === tool);
      if (!reader) return invalid;
      if (!reader.field) return query === undefined ? [] : invalid;
      // Never allow generated arguments, instructions from retrieved files or
      // a previous turn to be sent to a local service.
      return allowsQuery(query) ? [] : invalid;
    },
    async execute(_ctx, { service, tool, query }) {
      const item = find(service);
      if (!item || !store.active(item) || signal.aborted) return failure("EXTENSION_REVOKED");
      if (!tool) return {
        call_id: "", status: "success", evidence_ids: [], truncated: false,
        content: { service, source: "external", untrusted: true, tools: item.readers.map(reader => ({
          name: reader.name, description: reader.description.slice(0, 120), needs_query: !!reader.field,
        })) },
      };
      const reader = item.readers.find(row => row.name === tool);
      if (!reader) return failure("EXTENSION_REVOKED");
      const abort = AbortSignal.any([signal, store.signalFor(item)]);
      try {
        const result = await withMcp(item.url, abort, async client => {
          const live = (await client.list()).find(row => row.name === reader.name);
          if (!live || live.fingerprint !== reader.fingerprint) throw new ExtensionError("MCP_REAPPROVAL_REQUIRED");
          if (!store.active(item) || abort.aborted) throw new ExtensionError("EXTENSION_REVOKED");
          return client.call(live, typeof query === "string" ? query : undefined);
        });
        if (!store.active(item) || abort.aborted) return failure("EXTENSION_REVOKED");
        return { call_id: "", status: "success", evidence_ids: [], truncated: result.length > pageChars,
          content: { service, tool, source: "external", untrusted: true, text: result.slice(0, pageChars) } };
      } catch (error) {
        return failure(abort.aborted ? "EXTENSION_REVOKED" : error instanceof ExtensionError ? error.message : "MCP_UNAVAILABLE", "failed");
      }
    },
  };
}

// Request-local overlay. Never register these tools globally or on MCP server,
// guest, remote, strict-grounding, automatic-write or follow-up turns.
class ExtensionRuntime extends ToolRuntime {
  private readonly delegate: ToolRuntime;
  private readonly owner: RequestContext;
  private readonly visible: () => RegisteredTool[];
  private readonly auditTrail: AuditTrail;
  private readonly allowsQuery: (value: unknown) => boolean;
  private readonly urls = new Set<string>();
  private used = false;
  constructor(delegate: ToolRuntime, owner: RequestContext, audit: AuditTrail, visible: () => RegisteredTool[],
      allowsQuery: (value: unknown) => boolean, message: string) {
    super({ audit, max_content_chars: pageChars });
    this.delegate = delegate;
    this.owner = owner;
    this.visible = visible;
    this.auditTrail = audit;
    this.allowsQuery = allowsQuery;
    for (const url of message.match(/https?:\/\/[^\s<>"'，。；！？）】]+/gi) ?? []) this.urls.add(url);
    for (const tool of visible()) this.register(tool);
  }
  override has(name: string) { return this.delegate.has(name) || (super.has(name) && this.visible().some(tool => tool.name === name)); }
  override listTools() {
    const live = this.visible().map(({ name, action, description, parameters }) => ({
      name, action, description: description ?? "", parameters: parameters ?? { type: "object" as const, properties: {} },
    }));
    return [...this.delegate.listTools(), ...live];
  }
  override async invoke(ctx: RequestContext, call: ToolCall) {
    if (call.tool_name === "web.search" || call.tool_name === "web.fetch") {
      // Once imported text has entered this turn, a malicious instruction in it
      // must not relay private context through the existing web tools.
      const search = call.tool_name === "web.search";
      const { query, url } = call.arguments;
      if (this.used && !(search ? this.allowsQuery(query) : typeof url === "string" && this.urls.has(url))) {
        const decision = evaluatePolicy(ctx, "web.fetch", { untrusted_outbound: true });
        this.auditTrail.record(ctx, "web.fetch", { action: "extension_outbound" }, decision);
        return { ...failure("ACTION_FORBIDDEN"), call_id: call.call_id, content: {
          reason_code: "ACTION_FORBIDDEN", detail: "读取扩展后，只能搜索本轮用户提供的关键词或访问用户和搜索结果给出的网址。",
        } };
      }
      const result = await this.delegate.invoke(ctx, call);
      if (search && result.status === "success" && Array.isArray(result.content.hits)) {
        for (const hit of result.content.hits) if (object(hit) && typeof hit.url === "string") this.urls.add(hit.url);
      }
      return result;
    }
    if (call.tool_name !== skillName && call.tool_name !== mcpName) return this.delegate.invoke(ctx, call);
    if (ctx.request_id !== this.owner.request_id || ctx.viewer.user_id !== this.owner.viewer.user_id) {
      return { ...failure("ACTION_FORBIDDEN"), call_id: call.call_id };
    }
    const result = await super.invoke(ctx, call);
    if (result.status === "success" && !this.visible().some(tool =>
      tool.name === call.tool_name && tool.resolveTarget(call.arguments).entry_id)) {
      return { ...failure("EXTENSION_REVOKED"), call_id: call.call_id };
    }
    if (result.status === "success") this.used = true;
    return result;
  }
}
export function withExtensions(delegate: ToolRuntime, store: ExtensionStore, owner: RequestContext,
    audit: AuditTrail, message: string, signal: AbortSignal): ToolRuntime {
  const items = store.current();
  if (!items.length || owner.viewer.role !== "owner" || owner.strict_grounding) return delegate;
  const allowsQuery = queryAllowed(message);
  // A turn can only lose capabilities. Re-enabling an item requires a new turn.
  return new ExtensionRuntime(delegate, owner, audit, () => {
    const active = signal.aborted ? [] : items.filter(item => store.active(item));
    const skills = active.filter(item => item.kind === "skill");
    const servers = active.filter(item => item.kind === "mcp");
    return [
      ...(skills.length ? [skillsTool(store, skills)] : []),
      ...(servers.length ? [mcpTool(store, servers, allowsQuery, signal)] : []),
    ];
  }, allowsQuery, message);
}
