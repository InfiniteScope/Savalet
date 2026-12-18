import type { PartitionRagOverrides, PartitionRootInfo } from "./types.ts";

export type VectorPolicy = "default" | "on" | "off";

export function vectorPolicy(enabled?: boolean): VectorPolicy {
  return enabled === undefined ? "default" : enabled ? "on" : "off";
}

/** Preview the policy that would apply after saving, including a return to directory defaults. */
export function vectorRootCount(
  roots: readonly Pick<PartitionRootInfo, "embed_default" | "embed_enabled">[],
  policy: VectorPolicy,
): number {
  if (policy === "off") return 0;
  if (policy === "on") return roots.length;
  return roots.filter(root => (root.embed_default ?? root.embed_enabled) !== false).length;
}

/** The panel replaces the override object. Keep settings available only via the API. */
export function retainAdvancedOverrides(ov?: PartitionRagOverrides): PartitionRagOverrides {
  const out: PartitionRagOverrides = {};
  if (ov?.vector_min_score !== undefined) out.vector_min_score = ov.vector_min_score;
  if (ov?.max_chunks_per_doc !== undefined) out.max_chunks_per_doc = ov.max_chunks_per_doc;
  if (ov?.rerank_enabled !== undefined) out.rerank_enabled = ov.rerank_enabled;
  if (ov?.chunk_separator !== undefined) out.chunk_separator = ov.chunk_separator;
  return out;
}
