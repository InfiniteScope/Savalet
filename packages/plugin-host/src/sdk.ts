import type { Evidence, PluginManifest, RequestContext } from "@savalet/contracts";
import { effectiveVisibleScopes } from "@savalet/policy-core";
import type { PluginActivationContext, PluginHookHandler, PluginToolDefinition, SavaletPlugin } from "./index.ts";

export type { PluginActivationContext, PluginHookHandler, PluginToolDefinition, SavaletPlugin } from "./index.ts";
export type { Evidence, RequestContext, ToolResult } from "@savalet/contracts";
export { checkRelativePathSafety, effectiveVisibleScopes, redactText } from "@savalet/policy-core";

export interface NativeTool {
  services?: readonly string[];
  activate(context: PluginActivationContext): Omit<PluginToolDefinition, "name">;
}
export interface NativePluginOptions {
  id: string;
  version: string;
  tools: Record<string, NativeTool>;
  /** Applied to owner agent-loop turns only. Tools still require their own policy targets. */
  context?: PluginHookHandler;
  priority?: number;
}

/** For reviewed workspace plugins. This convenience API is not a sandbox. */
export function definePlugin(options: NativePluginOptions): SavaletPlugin {
  const entries = Object.entries(options.tools).map(([key, tool]) => {
    if (!/^[a-z][a-z0-9_]{0,47}$/.test(key)) throw new Error("Invalid tool key: " + key);
    return { name: options.id + "." + key, tool };
  });
  const context = options.context;
  const hook = { event: "context.assemble", matcher: "AGENT_LOOP", priority: options.priority ?? 50 };
  const manifest: PluginManifest = {
    id: options.id, version: options.version,
    provides: { routes: ["AGENT_LOOP"], tools: entries.map(item => item.name) },
    requires: { services: [...new Set(["policy_core", ...entries.flatMap(item => item.tool.services ?? [])])] },
    hooks: context ? [hook] : [],
  };
  return {
    manifest,
    createContributions(activation) {
      return {
        tools: entries.map(({ name, tool }) => ({ ...tool.activate(activation), name })),
        hooks: context ? [{ ...hook, handler: input => {
          if (input.ctx.viewer.role === "owner") return context(input);
        } }] : [],
      };
    },
  };
}

export interface ReaderOptions {
  description: string;
  topK?: number;
  /** Receives only authorized passages from this request. No host or filesystem handle. */
  summarize(hits: readonly Readonly<Evidence>[]): Record<string, unknown>;
}

/** Common read-only SDK path. The caller cannot set the workspace or scopes,
 * supply arbitrary search parameters, or manufacture source IDs. */
export function knowledgeReader(options: ReaderOptions): NativeTool {
  const topK = options.topK ?? 5;
  if (!Number.isSafeInteger(topK) || topK < 1 || topK > 20) throw new Error("topK must be 1–20");
  return {
    services: ["ipc_client"],
    activate({ ipc }) {
      if (!ipc) throw new Error("Missing ipc_client");
      return {
        action: "knowledge.search", description: options.description,
        parameters: { type: "object", additionalProperties: false, properties: {
          query: { type: "string", minLength: 1, maxLength: 500 },
        }, required: ["query"] },
        resolveTarget: () => ({ owner_only: true }),
        validate: ({ query, ...extra }) =>
          Object.keys(extra).length || typeof query !== "string" || !query.trim() ||
          query.length > 500 || /[\x00-\x1f]/.test(query)
            ? [{ field: "query", message: "Expected only a non-empty query of at most 500 characters." }] : [],
        async execute(ctx, { query }) {
          const scopes = effectiveVisibleScopes(ctx);
          const workspace = ctx.location?.workspace_id;
          const { hits } = await ipc.searchIndex({
            query: String(query), top_k: topK, mode: "hybrid", visible_scopes: [...scopes],
            ...(workspace ? { workspace_id: workspace } : {}),
          });
          const authorized = hits.filter(hit => scopes.includes(hit.visibility) &&
            (!workspace || hit.locator?.workspace_id === workspace)).slice(0, topK);
          const detail = options.summarize(structuredClone(authorized));
          return {
            call_id: "", status: "success", evidence_ids: [...new Set(authorized.map(hit => hit.evidence_id))],
            content: { detail, evidences: authorized }, truncated: false,
          };
        },
      };
    },
  };
}
