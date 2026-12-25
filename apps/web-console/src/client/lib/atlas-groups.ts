import type { AtlasGraph, AtlasNode } from "./types.ts";

export type AtlasGrouping = "domain" | "format" | "month";
export type AtlasFilter = "all" | "recent" | "pinned";

export interface AtlasGroup {
  key: string;
  label: string;
  node?: AtlasNode;
  documents: AtlasNode[];
  children: Map<string, AtlasGroup>;
}

function groupIn(groups: Map<string, AtlasGroup>, key: string, label: string, node?: AtlasNode) {
  let group = groups.get(key);
  if (!group) {
    group = { key, label, node, documents: [], children: new Map() };
    groups.set(key, group);
  }
  return group;
}

function fileFormat(doc: AtlasNode) {
  const ext = doc.rel_path?.match(/(?:^|[/\\])[^/\\]+\.([a-z0-9]{1,12})$/i)?.[1];
  return ext?.toUpperCase() ?? doc.mime?.split(";")[0]?.trim() ?? "";
}

// Group by the same local calendar date the reader displays. A missing
// timestamp is not the day the index was created.
export function atlasMonth(doc: AtlasNode): string {
  if (!doc.source_updated_at) return "";
  const date = new Date(doc.source_updated_at);
  return Number.isFinite(date.getTime())
    ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`
    : "";
}

export function groupAtlasDocuments(
  graph: Pick<AtlasGraph, "nodes">,
  { grouping, query, filter, en }: { grouping: AtlasGrouping; query: string; filter: AtlasFilter; en: boolean },
) {
  // Work from the authorized graph, not the sampled nodes on the canvas or
  // the tag edges (a document may be connected to several tags).
  const branches = new Map(graph.nodes.filter(n => n.kind === "domain" || n.kind === "topic").map(n => [n.id, n]));
  const groups = new Map<string, AtlasGroup>();
  const seen = new Set<string>();
  const needle = query.trim().toLowerCase();
  let matched = 0;
  for (const doc of graph.nodes) {
    if (doc.kind !== "document") continue;
    const id = doc.doc_id || doc.id;
    if (seen.has(id)) continue;
    seen.add(id);
    if ((filter === "recent" && !doc.recently_active) || (filter === "pinned" && !doc.pinned)) continue;
    const parent = branches.get(doc.parent_id ?? "");
    const topic = parent?.kind === "topic" ? parent : undefined;
    const domain = topic ? branches.get(topic.parent_id ?? "") : parent;
    if (needle && ![doc.label, doc.rel_path, doc.partition_name, topic?.label, domain?.label]
      .some(value => value?.toLowerCase().includes(needle)) &&
      !doc.tags?.some(tag => ("#" + tag).toLowerCase().includes(needle))) continue;
    matched++;
    if (grouping === "domain") {
      const group = groupIn(groups, domain?.id ?? "", domain?.label ?? (en ? "Unclassified" : "未分类"), domain);
      group.documents.push(doc);
      groupIn(group.children, topic?.id ?? "", topic?.label ?? (en ? "Other documents" : "其他文档"), topic)
        .documents.push(doc);
    } else {
      const key = grouping === "month" ? atlasMonth(doc) : fileFormat(doc);
      const unknown = grouping === "month" ? (en ? "Date unknown" : "日期未知") : (en ? "Format unknown" : "格式未知");
      groupIn(groups, key, key || unknown).documents.push(doc);
    }
  }
  const ordered = [...groups.values()].sort((a, b) => grouping === "month"
    ? b.key.localeCompare(a.key)
    : b.documents.length - a.documents.length || a.label.localeCompare(b.label));
  return { groups: ordered, matched, total: seen.size };
}
