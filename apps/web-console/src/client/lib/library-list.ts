import type { KnowledgeGroup, KnowledgePartitionInfo } from "./types.ts";

// For display and clipboard only. Never send a joined path as a file identifier.
export function fileDisplayPath(root: string | undefined, relative: string) {
  if (!root) return relative;
  const windows = /^(?:[a-z]:[\\/]|\\\\)/i.test(root);
  const sep = windows ? "\\" : "/";
  return root.replace(windows ? /[\\/]+$/ : /\/+$/, "") + sep + relative.replace(/\//g, sep);
}

const normalize = (text: string) => text.normalize("NFKC").replaceAll("\\", "/").toLowerCase();

// Grouping is presentational. Never infer access, retrieval scope, or write permissions from it.
export function libraryList(groups: KnowledgeGroup[], partitions: KnowledgePartitionInfo[], query: string) {
  const terms = normalize(query.trim()).split(/\s+/).filter(Boolean);
  const filter = !!terms.length;
  const byGroup = new Map(groups.map(group => [group.id, { group, rows: [] as KnowledgePartitionInfo[] }]));
  const ungrouped: KnowledgePartitionInfo[] = [];
  let count = 0;
  for (const partition of partitions) {
    const section = byGroup.get(partition.group_id ?? "");
    if (filter) {
      const fields = normalize([section?.group.name ?? "", partition.name,
        ...partition.roots.flatMap(root => [root.name, root.path])].join(" "));
      if (!terms.every(term => fields.includes(term))) continue;
    }
    (section?.rows ?? ungrouped).push(partition);
    ++count;
  }
  const sections = [...byGroup.values()].filter(({ group, rows }) =>
    !filter || rows.length > 0 || terms.every(term => normalize(group.name).includes(term)),
  );
  return { filter, sections, ungrouped, count };
}

export function indexLabel(item: Pick<KnowledgePartitionInfo, "file_count" | "indexed_count">, en: boolean) {
  const { file_count: files, indexed_count: ready } = item;
  const formatted = (n: number) => n.toLocaleString(en ? "en-US" : "zh-CN");
  const progress = ready < files ? formatted(ready) + "/" + formatted(files) : formatted(ready);
  return files || ready ? (en ? progress + " indexed" : "已索引 " + progress) : (en ? "No files" : "暂无文件");
}
