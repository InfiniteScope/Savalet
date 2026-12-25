import { useMemo, useState } from "react";
import type { AtlasGraph, AtlasNode } from "../lib/types.ts";
import { atlasMonth, groupAtlasDocuments, type AtlasGroup, type AtlasGrouping, type AtlasFilter } from "../lib/atlas-groups.ts";
import { ChevronRightIcon, FolderIcon, PinIcon, SearchIcon } from "./icons.tsx";

interface ExplorerProps {
  graph: AtlasGraph;
  layout: "tree" | "distribution";
  en: boolean;
  selectedId: string | null;
  onSelect: (node: AtlasNode) => void;
  onClearSelection: () => void;
}

type Selection = Pick<ExplorerProps, "selectedId" | "en" | "onSelect">;

const PAGE_SIZE = 40;

function DocumentRows({ docs, en, selectedId, onSelect }: Selection & { docs: AtlasNode[] }) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  return (
    <ul className="atlas-tree-docs">
      {docs.slice(0, limit).map(doc => (
        <li key={doc.id}>
          <button type="button" className="atlas-tree-document" aria-current={selectedId === doc.id || undefined}
            onClick={() => onSelect(doc)}>
            <span className="atlas-dot document" />
            <span className="atlas-tree-filename">
              <span>{doc.pinned && <PinIcon filled width={13} height={13} />} {doc.label}</span>
              {doc.rel_path && <small title={doc.rel_path}>{doc.rel_path}</small>}
            </span>
            <small>{atlasMonth(doc)}</small>
          </button>
        </li>
      ))}
      {docs.length > limit && <li>
        <button type="button" className="atlas-inline-link atlas-tree-more" onClick={() => setLimit(n => n + PAGE_SIZE)}>
          {en ? "Show more" : "显示更多"} · {limit} / {docs.length}
        </button>
      </li>}
    </ul>
  );
}

function Branch({ group, tree, total, expanded, ...selection }: Selection & {
  group: AtlasGroup; tree: boolean; total: number; expanded: boolean;
}) {
  const [open, setOpen] = useState(expanded);
  const { en, onSelect, selectedId } = selection;
  const share = group.documents.length / total;
  const nested = tree && group.children.size > 0;
  const percentage = share < .001 ? "<0.1%" : `${Math.round(share * 1000) / 10}%`;
  const node = group.node;
  return (
    <li>
      <div className="atlas-branch-head">
        <button type="button" className="atlas-branch-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <ChevronRightIcon className="atlas-branch-chevron" width={14} height={14} />
          {tree && <FolderIcon width={16} height={16} />}
          <span className="atlas-branch-name" title={group.label}>{group.label}</span>
          {!tree && <>
            <svg aria-hidden="true" viewBox="0 0 1000 10" preserveAspectRatio="none" className="atlas-share-bar">
              <rect width="1000" height="10" rx="5" />
              <rect width={1000 * share} height="10" rx="5" />
            </svg>
            <small>{percentage}</small>
          </>}
          <span className="atlas-branch-count">{group.documents.length}</span>
        </button>
        {node && <button type="button" className="atlas-inline-link atlas-node-detail"
          aria-label={en ? `Details for ${group.label}` : `查看${group.label}详情`}
          aria-current={selectedId === node.id || undefined}
          onClick={() => onSelect(node)}>{en ? "Details" : "详情"}</button>}
      </div>
      {open && (nested
        ? <ul className="atlas-tree-children">{[...group.children.values()].map(child =>
            <Branch key={child.key} group={child} tree total={group.documents.length} expanded={expanded} {...selection} />)}</ul>
        : <DocumentRows docs={group.documents} {...selection} />)}
    </li>
  );
}

export function AtlasExplorer({ graph, layout, onClearSelection, ...selection }: ExplorerProps) {
  const { en } = selection;
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<AtlasFilter>("all");
  const [metric, setMetric] = useState<AtlasGrouping>("domain");
  const tree = layout === "tree";
  const grouping = tree ? "domain" : metric;
  const { groups, matched, total } = useMemo(() =>
    groupAtlasDocuments(graph, { grouping, query, filter, en }), [graph, grouping, query, filter, en]);
  const groupLabels = {
    domain: graph.mode === "semantic" ? (en ? "Domain" : "领域")
      : graph.mode === "structure" && graph.partition_id
        ? (en ? "Folder" : "目录") : (en ? "Partition" : "分区"),
    format: en ? "File format" : "文件格式",
    month: en ? "Month updated" : "更新月份",
  };
  const reset = () => {
    setQuery("");
    setFilter("all");
    onClearSelection();
  };
  return (
    <section className="atlas-explorer" aria-label={tree ? (en ? "Document tree" : "文档层级树") : (en ? "Document distribution" : "文档分布")}>
      <div className="atlas-explorer-tools">
        {!tree && <select className="atlas-select" aria-label={en ? "Group documents by" : "分布维度"} value={metric}
          onChange={event => { setMetric(event.target.value as AtlasGrouping); onClearSelection(); }}>
          {Object.entries(groupLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>}
        <label className="atlas-search-wrap">
          <SearchIcon className="atlas-search-icon" width={14} height={14} />
          <input type="search" className="atlas-search-input" value={query}
            aria-label={en ? "Filter atlas documents" : "筛选图谱文档"}
            placeholder={en ? "Name, path, topic or #tag" : "名称、路径、主题或 #标签"}
            onChange={event => { setQuery(event.target.value); onClearSelection(); }} />
        </label>
        <select className="atlas-select" aria-label={en ? "Document filter" : "文档范围"} value={filter}
          onChange={event => { setFilter(event.target.value as AtlasFilter); onClearSelection(); }}>
          <option value="all">{en ? "All documents" : "全部文档"}</option>
          <option value="pinned">{en ? "Pinned documents" : "钉选文档"}</option>
          <option value="recent">{en ? "Recently active" : "近期活跃"}</option>
        </select>
      </div>
      <div className="atlas-explorer-caption">
        <span role="status">{en ? `${matched} of ${total} atlas documents` : `图谱内 ${matched} / ${total} 篇`}</span>
        {!tree && <span>{en ? "Share of filtered documents" : "占筛选结果的比例"}</span>}
      </div>
      {matched ? (
        <ul className={tree ? "atlas-branches" : "atlas-branches atlas-distribution"}
          key={JSON.stringify([layout, grouping, filter, query.trim()])}>
          {groups.map(group => <Branch key={group.key} group={group} tree={tree} total={matched}
            expanded={tree && matched <= 12 && (filter !== "all" || query.trim() !== "")} {...selection} />)}
        </ul>
      ) : (
        <div className="atlas-explorer-empty">
          <p>{en ? "No documents match these filters." : "没有符合筛选条件的文档。"}</p>
          <button type="button" className="v2-ghost-pill" onClick={reset}>{en ? "Clear filters" : "清空筛选"}</button>
        </div>
      )}
    </section>
  );
}
