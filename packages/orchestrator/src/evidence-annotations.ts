import { formatAnnotationsMarkdown } from "@savalet/annotations";
import type { Evidence, RequestContext } from "@savalet/contracts";
import { effectiveVisibleScopes, redactText } from "@savalet/policy-core";
import { withTimeout } from "./shared.ts";
import type { OrchestratorDeps } from "./types.ts";

export async function renderEvidenceAnnotations(
  ctx: RequestContext,
  deps: OrchestratorDeps,
  evidences: readonly Evidence[],
): Promise<{ block: string; hasCorrection: boolean }> {
  const empty = { block: "", hasCorrection: false };
  if (!deps.annotations || evidences.length === 0) return empty;
  const scopes = effectiveVisibleScopes(ctx);
  const docHashes = new Map<string, string>();
  for (const evidence of evidences) {
    if (!evidence.doc_id || evidence.source_type === "web" || !scopes.includes(evidence.visibility)) continue;
    if (!docHashes.has(evidence.doc_id)) docHashes.set(evidence.doc_id, evidence.content_version);
  }
  if (docHashes.size === 0) return empty;
  try {
    const items = await withTimeout(
      Promise.resolve(deps.annotations.listActiveForDocs(ctx, [...docHashes.keys()], docHashes)),
      350,
      "Evidence annotation lookup timed out",
    );
    const visible = items.filter((ann) =>
      ann.status === "active" && docHashes.has(ann.doc_id) && scopes.includes(ann.scope) &&
      (ctx.viewer.role === "owner" || ann.visibility === "blog-public"));
    const corrections = visible.filter((ann) => ann.kind === "correction");
    const rendered = formatAnnotationsMarkdown(
      [...corrections, ...visible.filter((ann) => ann.kind !== "correction")], 1400,
    );
    return {
      block: rendered
        ? "命中文档的关联知识批注（仅作补充参考，标有「可能过时」者以最新原文为准）：\n" + redactText(rendered)
        : "",
      hasCorrection: corrections.length > 0,
    };
  } catch {
    return empty;
  }
}
