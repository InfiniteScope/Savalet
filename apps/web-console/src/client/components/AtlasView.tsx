/**
 * Savalet「图谱（Knowledge Atlas）」径向同心圆知识地图视图（D022）。
 *
 * 设计语言：
 * - 借鉴径向同心虚线轨道结构 × Savalet 新瑞士/包豪斯低饱和青黛主题（#2C7878）；
 * - 支持双视角复用：
 *   1. `audience="owner"`：主人工作台全功能版（跨分区聚合/单分区过滤、语义/结构/混合三视图、
 *      自动增量同步轮询、手动增量/全量更新、人工重命名与钉选、下钻与围绕主题提问）；
 *   2. `audience="public"`：服务器部署独立 `/atlas` 只读分享版（仅 `blog-public`，
 *      可观看/搜索/缩放/下钻/点击阅读公开原文，严禁任何修改操作）。
 * - 严格 CSP 零内联样式：全部视觉样式走 CSS 变量与类名，SVG 仅使用几何属性与 transform。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent, WheelEvent } from "react";
import {
  ApiError,
  fetchDocumentSlice,
  fetchOwnerAtlas,
  fetchPublicAtlas,
  fetchPublicAtlasDocument,
  patchOwnerAtlasNode,
  refreshOwnerAtlas,
} from "../lib/api.ts";
import {
  computeFocusedSet,
  computeRadialAtlasLayout,
  type PositionedAtlasNode,
} from "../lib/atlas-layout.ts";
import type {
  AtlasAudience,
  AtlasGraph,
  AtlasNode,
  AtlasViewMode,
  DocumentSlice,
} from "../lib/types.ts";
import {
  CloseIcon,
  EditIcon,
  PinIcon,
  RefreshIcon,
  SearchIcon,
  ShareIcon,
  TargetIcon,
} from "./icons.tsx";

export interface AtlasViewProps {
  audience: AtlasAudience;
  /** 仅主人工作台使用：返回主对话视图。 */
  onBackToChat?: () => void;
  /** 点击「围绕此主题提问」时跳回对话并预填提示词。 */
  onAskAboutTopic?: (prompt: string, partitionId?: string | null) => void;
  /** 通知顶层刷新左侧栏角标节点数。 */
  onSummaryLoaded?: (stats: { domains: number; total_docs: number; pending_docs: number }) => void;
  /** 轻量提示回调。 */
  onNotify?: (message: string, tone?: "info" | "error") => void;
}

type QuickFilter = "all" | "pinned" | "recent";

interface DocReaderState {
  node: AtlasNode;
  slice: DocumentSlice | null;
  loading: boolean;
  loadingMore: boolean;
  error: string;
}

const DOC_PAGE_LINES = 140;

const KIND_LABEL: Record<AtlasNode["kind"], string> = {
  center: "视野中心",
  domain: "一级领域",
  topic: "核心专题",
  document: "具体文档",
  tag: "交叉标签",
};

function truncateLabel(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function formatBytes(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDateShort(iso?: string | null): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso.slice(0, 10);
  return new Date(ts).toLocaleDateString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
}

function describeAtlasError(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.detail) return error.detail;
    if (error.status === 401 || error.status === 403) return `${fallback}：需要主人鉴权。`;
    if (error.status === 429) return "请求过于频繁，请稍后再试。";
    return `${fallback}（HTTP ${error.status} · ${error.code}）`;
  }
  if (error instanceof Error && error.message) return `${fallback}：${error.message}`;
  return fallback;
}

function nextStartLine(slice: DocumentSlice): number {
  const cursor = slice.next_cursor ?? "";
  const match = /^(?:line:)?(\d+)$/.exec(cursor);
  if (match) {
    const parsed = Number.parseInt(match[1], 10);
    if (Number.isFinite(parsed) && parsed > slice.start_line) return parsed;
  }
  return slice.end_line + 1;
}

export function AtlasView({
  audience,
  onBackToChat,
  onAskAboutTopic,
  onSummaryLoaded,
  onNotify,
}: AtlasViewProps) {
  const isOwner = audience === "owner";

  // ---------- 视图模式与图谱数据 ----------
  const [mode, setMode] = useState<AtlasViewMode>("semantic");
  const [partitionId, setPartitionId] = useState<string>("");
  const [graph, setGraph] = useState<AtlasGraph | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [confirmFullOpen, setConfirmFullOpen] = useState(false);
  const [error, setError] = useState("");

  // ---------- 画布交互状态 ----------
  const [drillNodeId, setDrillNodeId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [showHierarchyEdges, setShowHierarchyEdges] = useState(true);
  const [showTagEdges, setShowTagEdges] = useState(true);
  const [focusMode, setFocusMode] = useState(true);
  const [focusHops, setFocusHops] = useState<1 | 2>(1);
  const [highlightRecent, setHighlightRecent] = useState(false);
  const [quickFilter, setQuickFilter] = useState<QuickFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);

  // ---------- 平移与缩放 ----------
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragStateRef = useRef<{
    active: boolean;
    moved: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    originPanX: number;
    originPanY: number;
  }>({
    active: false,
    moved: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    originPanX: 0,
    originPanY: 0,
  });
  const [dragging, setDragging] = useState(false);

  // ---------- 人工编辑（仅主人）与文档阅读 ----------
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [patchingNode, setPatchingNode] = useState(false);
  const [reader, setReader] = useState<DocReaderState | null>(null);

  const loadAtlas = useCallback(
    async (opts?: { silent?: boolean; autoSync?: boolean }): Promise<void> => {
      if (!opts?.silent) setLoading(true);
      setError("");
      try {
        const next = isOwner
          ? await fetchOwnerAtlas({
              mode,
              partition_id: partitionId || null,
              auto_sync: opts?.autoSync ?? true,
            })
          : await fetchPublicAtlas(mode === "structure" ? "structure" : "semantic");
        setGraph(next);
        onSummaryLoaded?.({
          domains: next.stats.domains,
          total_docs: next.stats.total_docs,
          pending_docs: next.sync.pending_docs,
        });
      } catch (caught) {
        setError(describeAtlasError(caught, "读取知识图谱失败"));
      } finally {
        if (!opts?.silent) setLoading(false);
      }
    },
    [isOwner, mode, partitionId, onSummaryLoaded],
  );

  useEffect(() => {
    setDrillNodeId(null);
    setSelectedId(null);
    setReader(null);
    setRenaming(false);
    setConfirmFullOpen(false);
    setZoom(1);
    setPan({ x: 0, y: 0 });
    void loadAtlas({ autoSync: true });
  }, [loadAtlas]);

  // 后台自动增量语义归纳进行中时，温和轮询直到同步完成
  const isCompiling = Boolean(graph?.sync.compiling);
  useEffect(() => {
    if (!isOwner || !isCompiling) return;
    const timer = window.setInterval(() => {
      void loadAtlas({ silent: true, autoSync: false });
    }, 2400);
    return () => window.clearInterval(timer);
  }, [isOwner, isCompiling, loadAtlas]);

  // ---------- 径向同心圆布局 ----------
  const layout = useMemo(() => {
    if (!graph) return null;
    return computeRadialAtlasLayout(graph, { drillNodeId });
  }, [graph, drillNodeId]);

  const nodeById = useMemo(() => {
    const map = new Map<string, AtlasNode>();
    for (const n of graph?.nodes ?? []) map.set(n.id, n);
    return map;
  }, [graph]);

  const selectedNode = selectedId ? nodeById.get(selectedId) ?? null : null;
  const activeFocusId = selectedId ?? hoveredId;

  const focusedIds = useMemo(() => {
    if (!graph || !focusMode || !activeFocusId) return null;
    return computeFocusedSet(graph, activeFocusId, focusHops);
  }, [graph, focusMode, activeFocusId, focusHops]);

  // 与当前选中节点关联的下属文档与标签列表（支持搜索未在全景展开的全部文档）
  const focusDetails = useMemo(() => {
    if (!graph || !selectedNode) {
      return { childTopics: [] as AtlasNode[], docs: [] as AtlasNode[], relatedTags: [] as AtlasNode[] };
    }
    const allNodes = graph.nodes;
    const childTopics: AtlasNode[] = [];
    const docs: AtlasNode[] = [];
    const tagIds = new Set<string>();

    if (selectedNode.kind === "center") {
      for (const n of allNodes) {
        if (n.kind === "domain") childTopics.push(n);
        if (n.kind === "document") docs.push(n);
      }
    } else if (selectedNode.kind === "domain") {
      const topicIdSet = new Set<string>();
      for (const n of allNodes) {
        if (n.kind === "topic" && n.parent_id === selectedNode.id) {
          childTopics.push(n);
          topicIdSet.add(n.id);
        }
      }
      for (const n of allNodes) {
        if (n.kind === "document" && n.parent_id && topicIdSet.has(n.parent_id)) {
          docs.push(n);
        }
      }
    } else if (selectedNode.kind === "topic") {
      for (const n of allNodes) {
        if (n.kind === "document" && n.parent_id === selectedNode.id) docs.push(n);
      }
    } else if (selectedNode.kind === "document") {
      docs.push(selectedNode);
    } else if (selectedNode.kind === "tag") {
      const docIds = new Set<string>();
      for (const edge of graph.edges) {
        if (edge.kind !== "tag") continue;
        if (edge.target === selectedNode.id) docIds.add(edge.source);
        else if (edge.source === selectedNode.id) docIds.add(edge.target);
      }
      for (const n of allNodes) {
        if (docIds.has(n.id)) docs.push(n);
      }
    }

    const docNodeIdSet = new Set(docs.map((d) => d.id));
    for (const edge of graph.edges) {
      if (edge.kind !== "tag") continue;
      if (docNodeIdSet.has(edge.source)) tagIds.add(edge.target);
      else if (docNodeIdSet.has(edge.target)) tagIds.add(edge.source);
    }
    const relatedTags = allNodes.filter((n) => n.kind === "tag" && tagIds.has(n.id));

    docs.sort(
      (a, b) =>
        (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) ||
        (b.recently_active ? 1 : 0) - (a.recently_active ? 1 : 0) ||
        a.label.localeCompare(b.label),
    );
    childTopics.sort(
      (a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.doc_count - a.doc_count,
    );

    return { childTopics, docs, relatedTags };
  }, [graph, selectedNode]);

  // 搜索匹配（覆盖全图全部节点，包括全景折叠的文档）
  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q || !graph) return [];
    return graph.nodes
      .filter(
        (n) =>
          n.kind !== "center" &&
          (n.label.toLowerCase().includes(q) ||
            (n.rel_path ?? "").toLowerCase().includes(q) ||
            (n.summary ?? "").toLowerCase().includes(q) ||
            (n.tags ?? []).some((t) => t.toLowerCase().includes(q))),
      )
      .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || a.ring - b.ring)
      .slice(0, 14);
  }, [graph, searchQuery]);

  // 下钻面包屑路径
  const drillTrail = useMemo(() => {
    if (!graph) return [];
    const rootNode = nodeById.get(graph.center_id);
    const trail: AtlasNode[] = rootNode ? [rootNode] : [];
    if (!drillNodeId) return trail;
    const chain: AtlasNode[] = [];
    let cur = nodeById.get(drillNodeId);
    let guard = 0;
    while (cur && cur.id !== graph.center_id && guard < 5) {
      chain.unshift(cur);
      cur = cur.parent_id ? nodeById.get(cur.parent_id) : undefined;
      guard += 1;
    }
    return [...trail, ...chain];
  }, [graph, drillNodeId, nodeById]);

  const hasPublicPartition = useMemo(
    () => Boolean(graph?.partitions.some((p) => p.is_public)),
    [graph],
  );

  // ---------- 画布操作 ----------
  const resetViewport = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const focusNodeOnCanvas = useCallback(
    (node: AtlasNode) => {
      setSelectedId(node.id);
      setRenaming(false);
      setSearchOpen(false);
      const pos = layout?.nodeById.get(node.id);
      if (pos) {
        setPan({ x: Math.round(-pos.x * 0.55), y: Math.round(-pos.y * 0.55) });
      } else if (node.kind === "document" && node.parent_id) {
        // 文档在全景态被折叠时，自动下钻到其所属专题并打开聚焦详情
        setDrillNodeId(node.parent_id);
        setPan({ x: 0, y: 0 });
        setZoom(1);
      }
    },
    [layout],
  );

  const openDocumentReader = useCallback(
    async (docNode: AtlasNode): Promise<void> => {
      if (!docNode.doc_id) return;
      setReader({ node: docNode, slice: null, loading: true, loadingMore: false, error: "" });
      try {
        const slice = isOwner
          ? await fetchDocumentSlice({
              doc_id: docNode.doc_id,
              start_line: 1,
              end_line: DOC_PAGE_LINES,
            })
          : await fetchPublicAtlasDocument({
              doc_id: docNode.doc_id,
              start_line: 1,
              end_line: DOC_PAGE_LINES,
            });
        setReader({ node: docNode, slice, loading: false, loadingMore: false, error: "" });
      } catch (caught) {
        setReader({
          node: docNode,
          slice: null,
          loading: false,
          loadingMore: false,
          error: describeAtlasError(caught, "读取文档正文失败"),
        });
      }
    },
    [isOwner],
  );

  const loadMoreDocLines = useCallback(async (): Promise<void> => {
    if (!reader || !reader.slice || reader.loadingMore || !reader.node.doc_id) return;
    const start = nextStartLine(reader.slice);
    setReader((cur) => (cur ? { ...cur, loadingMore: true, error: "" } : cur));
    try {
      const next = isOwner
        ? await fetchDocumentSlice({
            doc_id: reader.node.doc_id,
            start_line: start,
            end_line: start + DOC_PAGE_LINES - 1,
            ...(reader.slice.next_cursor ? { cursor: reader.slice.next_cursor } : {}),
          })
        : await fetchPublicAtlasDocument({
            doc_id: reader.node.doc_id,
            start_line: start,
            end_line: start + DOC_PAGE_LINES - 1,
          });
      setReader((cur) => {
        if (!cur || !cur.slice) return cur;
        const sep = cur.slice.text.length > 0 && !cur.slice.text.endsWith("\n") ? "\n" : "";
        return {
          ...cur,
          loadingMore: false,
          slice: {
            ...next,
            text: `${cur.slice.text}${sep}${next.text}`,
            start_line: cur.slice.start_line,
            end_line: next.end_line,
          },
        };
      });
    } catch (caught) {
      setReader((cur) =>
        cur
          ? { ...cur, loadingMore: false, error: describeAtlasError(caught, "加载更多行失败") }
          : cur,
      );
    }
  }, [reader, isOwner]);

  const handleManualRefresh = useCallback(
    async (strategy: "incremental" | "full") => {
      if (!isOwner || refreshing) return;
      setRefreshing(true);
      setConfirmFullOpen(false);
      setError("");
      try {
        const next = await refreshOwnerAtlas({
          strategy,
          partition_id: partitionId || null,
          mode,
          sync_public: true,
        });
        setGraph(next);
        onSummaryLoaded?.({
          domains: next.stats.domains,
          total_docs: next.stats.total_docs,
          pending_docs: next.sync.pending_docs,
        });
        onNotify?.(
          strategy === "full"
            ? "已完成全库语义重新归纳（已保留人工重命名与钉选）。"
            : "已完成图谱增量同步。",
        );
      } catch (caught) {
        const msg = describeAtlasError(caught, "更新知识图谱失败");
        setError(msg);
        onNotify?.(msg, "error");
      } finally {
        setRefreshing(false);
      }
    },
    [isOwner, refreshing, partitionId, mode, onSummaryLoaded, onNotify],
  );

  const handleTogglePin = useCallback(
    async (node: AtlasNode) => {
      if (!isOwner || patchingNode || node.kind === "center") return;
      setPatchingNode(true);
      try {
        const res = await patchOwnerAtlasNode(node.id, {
          pinned: !node.pinned,
          partition_id: partitionId || null,
          mode,
        });
        setGraph(res.atlas);
        onNotify?.(
          !node.pinned
            ? res.synced_to_public
              ? "已钉选重要节点（已同步至公开图谱）。"
              : "已钉选重要节点，全景视图将优先展示。"
            : "已取消钉选。",
        );
      } catch (caught) {
        onNotify?.(describeAtlasError(caught, "更新钉选状态失败"), "error");
      } finally {
        setPatchingNode(false);
      }
    },
    [isOwner, patchingNode, partitionId, mode, onNotify],
  );

  const handleSaveRename = useCallback(
    async (node: AtlasNode, nextLabel: string | null) => {
      if (!isOwner || patchingNode || node.kind === "center") return;
      const trimmed = nextLabel === null ? null : nextLabel.trim();
      if (trimmed !== null && trimmed.length === 0) return;
      setPatchingNode(true);
      try {
        const res = await patchOwnerAtlasNode(node.id, {
          custom_label: trimmed,
          partition_id: partitionId || null,
          mode,
        });
        setGraph(res.atlas);
        setRenaming(false);
        onNotify?.(
          trimmed === null
            ? "已恢复自动归纳名称。"
            : res.synced_to_public
              ? "已重命名节点（已同步至公开图谱）。"
              : "已重命名节点，后续重新归纳将自动保留。",
        );
      } catch (caught) {
        onNotify?.(describeAtlasError(caught, "重命名节点失败"), "error");
      } finally {
        setPatchingNode(false);
      }
    },
    [isOwner, patchingNode, partitionId, mode, onNotify],
  );

  const handleCopyPublicLink = useCallback(async () => {
    try {
      const shareUrl = `${window.location.origin}/atlas`;
      await navigator.clipboard.writeText(shareUrl);
      onNotify?.(`已复制公开只读图谱链接：${shareUrl}`);
    } catch {
      onNotify?.("公开只读图谱路径为 /atlas，请直接分享给访客。");
    }
  }, [onNotify]);

  // ---------- Pointer 平移与滚轮缩放 ----------
  const onCanvasPointerDown = (event: PointerEvent<SVGSVGElement>) => {
    if (event.button !== 0) return;
    const target = event.target as Element | null;
    if (target?.closest(".atlas-node-g")) return;
    dragStateRef.current = {
      active: true,
      moved: false,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originPanX: pan.x,
      originPanY: pan.y,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  };

  const onCanvasPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const st = dragStateRef.current;
    if (!st.active || st.pointerId !== event.pointerId) return;
    const dx = event.clientX - st.startX;
    const dy = event.clientY - st.startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) st.moved = true;
    setPan({
      x: Math.round(st.originPanX + dx / zoom),
      y: Math.round(st.originPanY + dy / zoom),
    });
  };

  const onCanvasPointerUp = (event: PointerEvent<SVGSVGElement>) => {
    const st = dragStateRef.current;
    if (!st.active || st.pointerId !== event.pointerId) return;
    const wasClick = !st.moved;
    st.active = false;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (wasClick) {
      setSelectedId(null);
      setReader(null);
      setRenaming(false);
      setSearchOpen(false);
    }
  };

  const onCanvasWheel = (event: WheelEvent<SVGSVGElement>) => {
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.1 : 0.91;
    setZoom((prev) => Math.round(Math.min(2.6, Math.max(0.45, prev * factor)) * 100) / 100);
  };

  // ---------- 节点视觉过滤判断 ----------
  const isNodeEmphasized = (item: PositionedAtlasNode): boolean => {
    const n = item.node;
    if (quickFilter === "pinned") {
      return n.kind === "center" || n.pinned;
    }
    if (quickFilter === "recent") {
      return n.kind === "center" || Boolean(n.recently_active);
    }
    if (focusedIds) {
      return focusedIds.has(n.id);
    }
    return true;
  };

  const bounds = layout?.boundsRadius ?? 550;
  const viewBox = `${-bounds} ${-bounds} ${bounds * 2} ${bounds * 2}`;
  const transformValue = `translate(${pan.x}, ${pan.y}) scale(${zoom})`;

  const syncLabel = !graph
    ? "加载中…"
    : graph.sync.compiling
      ? "正在后台增量整理…"
      : graph.sync.compiler === "structure"
        ? "分区结构视图 · 0 Token"
        : graph.sync.degraded
          ? "确定性降级归纳"
          : graph.sync.pending_docs > 0
            ? `已同步（${graph.sync.pending_docs} 篇待精归类）`
            : "语义图谱已同步";

  return (
    <div className={isOwner ? "v2-subview atlas-subview" : "atlas-subview atlas-public-stage"}>
      {/* ==================== TOP HEADER BAR ==================== */}
      <div className="v2-stage-header atlas-header">
        <div className="v2-stage-header-left atlas-header-left">
          <span className="v2-stage-title">{isOwner ? "知识图谱" : "公开知识图谱"}</span>

          {/* 下钻面包屑 */}
          {drillTrail.length > 1 ? (
            <div className="atlas-breadcrumb" aria-label="下钻路径">
              {drillTrail.map((item, idx) => (
                <span key={item.id} className="atlas-crumb-item">
                  {idx > 0 ? <span className="atlas-crumb-sep">/</span> : null}
                  <button
                    type="button"
                    className={
                      idx === drillTrail.length - 1 ? "atlas-crumb-btn active" : "atlas-crumb-btn"
                    }
                    onClick={() => {
                      setDrillNodeId(idx === 0 ? null : item.id);
                      setSelectedId(idx === 0 ? null : item.id);
                      resetViewport();
                    }}
                  >
                    {item.label}
                  </button>
                </span>
              ))}
            </div>
          ) : null}

          {/* 分区筛选（仅主人） */}
          {isOwner && graph && graph.partitions.length > 0 ? (
            <select
              className="atlas-select"
              aria-label="按知识库分区聚合"
              value={partitionId}
              onChange={(event) => setPartitionId(event.target.value)}
            >
              <option value="">全部知识库（跨分区聚合）</option>
              {graph.partitions.map((part) => (
                <option key={part.id} value={part.id}>
                  {part.name}（{part.doc_count}）
                </option>
              ))}
            </select>
          ) : null}

          {/* 视图模式切换（语义 / 结构 / 混合） */}
          <div className="v2-seg-pills atlas-mode-pills" role="tablist" aria-label="图谱组织模式">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "semantic"}
              className={mode === "semantic" ? "v2-seg-pill active" : "v2-seg-pill"}
              onClick={() => setMode("semantic")}
            >
              语义主题
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "structure"}
              className={mode === "structure" ? "v2-seg-pill active" : "v2-seg-pill"}
              onClick={() => setMode("structure")}
            >
              {isOwner ? "分区结构" : "目录结构"}
            </button>
            {isOwner ? (
              <button
                type="button"
                role="tab"
                aria-selected={mode === "hybrid"}
                className={mode === "hybrid" ? "v2-seg-pill active" : "v2-seg-pill"}
                onClick={() => setMode("hybrid")}
              >
                分区 + 语义
              </button>
            ) : null}
          </div>
        </div>

        <div className="v2-stage-header-actions atlas-header-actions">
          <span
            className={
              graph?.sync.compiling
                ? "atlas-sync-pill syncing"
                : graph?.sync.degraded
                  ? "atlas-sync-pill degraded"
                  : "atlas-sync-pill"
            }
            title={graph?.sync.degraded_reason ?? syncLabel}
          >
            <span className="atlas-sync-dot" aria-hidden="true" />
            <span>{syncLabel}</span>
          </span>

          {isOwner ? (
            <>
              <button
                type="button"
                className="v2-ghost-pill"
                onClick={() => void handleManualRefresh("incremental")}
                disabled={refreshing || loading}
                title="仅对新增与变更文档执行增量语义归类"
              >
                <RefreshIcon width={14} height={14} />
                <span>{refreshing ? "整理中…" : "增量更新"}</span>
              </button>

              {confirmFullOpen ? (
                <div className="atlas-confirm-inline">
                  <button
                    type="button"
                    className="v2-ghost-pill atlas-confirm-yes"
                    onClick={() => void handleManualRefresh("full")}
                    disabled={refreshing}
                  >
                    确认重排
                  </button>
                  <button
                    type="button"
                    className="v2-ghost-pill"
                    onClick={() => setConfirmFullOpen(false)}
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="v2-ghost-pill"
                  onClick={() => setConfirmFullOpen(true)}
                  disabled={refreshing || loading}
                  title="重新归纳顶层主题（人工重命名与钉选将自动保留）"
                >
                  重新归纳
                </button>
              )}

              {hasPublicPartition ? (
                <button
                  type="button"
                  className="v2-ghost-pill"
                  onClick={() => void handleCopyPublicLink()}
                  title="复制访客只读图谱分享地址 /atlas"
                >
                  <ShareIcon width={14} height={14} />
                  <span>公开链接</span>
                </button>
              ) : null}
            </>
          ) : (
            <span className="v2-scope-pill">严格只读 · 公开文章</span>
          )}

          {onBackToChat ? (
            <button type="button" className="v2-ghost-pill" onClick={onBackToChat}>
              {isOwner ? "返回对话" : "前往公开对话"}
            </button>
          ) : null}
        </div>
      </div>

      {/* ==================== INLINE STATUS STRIP (NEVER OVERLAPS CANVAS/CARDS) ==================== */}
      {error ? <div className="atlas-inline-strip error">{error}</div> : null}

      {isOwner && graph?.sync.degraded && mode !== "structure" ? (
        <div className="atlas-inline-strip info">
          <span>
            {graph.sync.degraded_reason ||
              "当前展示零成本确定性主题聚类，可在设置中配置模型后点击「重新归纳」升级语义图谱。"}
          </span>
        </div>
      ) : null}

      {/* ==================== RADIAL CANVAS WORKSPACE ==================== */}
      <div className="atlas-canvas-wrap">
        {loading && !graph ? (
          <div className="atlas-empty-state">
            <div className="atlas-spinner" aria-hidden="true" />
            <p className="atlas-empty-title">正在绘制径向知识地图…</p>
            <p className="atlas-empty-sub">正在读取已索引目录结构与主题脉络</p>
          </div>
        ) : graph && graph.stats.total_docs === 0 ? (
          <div className="atlas-empty-state">
            <p className="atlas-empty-title">当前视野下暂无已收录文档</p>
            <p className="atlas-empty-sub">
              {isOwner
                ? "请先在右侧「知识库」添加本地目录并完成索引扫描，图谱会自动构建并随变更增量更新。"
                : "当前公开博客尚未发布可展示的公开文章。"}
            </p>
          </div>
        ) : layout ? (
          <svg
            className={dragging ? "atlas-svg dragging" : "atlas-svg"}
            viewBox={viewBox}
            role="img"
            aria-label="径向层次知识地图画布"
            onPointerDown={onCanvasPointerDown}
            onPointerMove={onCanvasPointerMove}
            onPointerUp={onCanvasPointerUp}
            onPointerCancel={onCanvasPointerUp}
            onWheel={onCanvasWheel}
          >
            <g transform={transformValue}>
              {/* 1. 同心虚线轨道 + 建筑制图刻度标签 */}
              <circle cx={0} cy={0} r={46} className="atlas-orbit-core" />
              {layout.orbits.map((orbit) => (
                <g key={`orbit-${orbit.ring}`} className="atlas-orbit-group">
                  <circle
                    cx={0}
                    cy={0}
                    r={orbit.radius}
                    className={`atlas-orbit-ring ring-${orbit.ring}`}
                  />
                  <text
                    x={0}
                    y={-orbit.radius - 7}
                    textAnchor="middle"
                    className="atlas-orbit-label"
                  >
                    {orbit.code} · {orbit.label}
                  </text>
                </g>
              ))}

              {/* 2. 层级与跨主题标签连线 */}
              <g className="atlas-edges-layer">
                {layout.edges.map(({ edge, path }) => {
                  if (edge.kind === "hierarchy" && !showHierarchyEdges) return null;
                  if (edge.kind === "tag" && !showTagEdges) return null;
                  const srcActive = !focusedIds || (focusedIds.has(edge.source) && focusedIds.has(edge.target));
                  const edgeCls = [
                    "atlas-edge",
                    edge.kind === "tag" ? "edge-tag" : "edge-hierarchy",
                    focusedIds ? (srcActive ? "active" : "dimmed") : "",
                  ]
                    .filter(Boolean)
                    .join(" ");
                  return <path key={edge.id} d={path} className={edgeCls} />;
                })}
              </g>

              {/* 3. 同心圆节点层（按外环 -> 内环绘制，保证高层级与选中节点置顶） */}
              <g className="atlas-nodes-layer">
                {[...layout.nodes]
                  .sort((a, b) => b.visualRing - a.visualRing)
                  .map((item) => {
                    const n = item.node;
                    const emphasized = isNodeEmphasized(item);
                    const isSelected = selectedId === n.id;
                    const isHovered = hoveredId === n.id;
                    const showLabel =
                      item.showLabelByDefault ||
                      isSelected ||
                      isHovered ||
                      (focusedIds !== null && focusedIds.has(n.id) && n.kind !== "document") ||
                      (zoom >= 1.45 && emphasized);

                    const gCls = [
                      "atlas-node-g",
                      `kind-${n.kind}`,
                      emphasized ? "" : "dimmed",
                      isSelected ? "selected" : "",
                      isHovered ? "hovered" : "",
                      n.pinned ? "pinned" : "",
                      highlightRecent && n.recently_active ? "recent-pulse" : "",
                    ]
                      .filter(Boolean)
                      .join(" ");

                    return (
                      <g
                        key={n.id}
                        className={gCls}
                        transform={`translate(${item.x}, ${item.y})`}
                        onMouseEnter={() => setHoveredId(n.id)}
                        onMouseLeave={() =>
                          setHoveredId((cur) => (cur === n.id ? null : cur))
                        }
                        onClick={(event) => {
                          event.stopPropagation();
                          setSelectedId(n.id);
                          setRenaming(false);
                          if (n.kind === "document") {
                            void openDocumentReader(n);
                          } else {
                            setReader(null);
                          }
                        }}
                        onDoubleClick={(event) => {
                          event.stopPropagation();
                          if (n.kind === "domain" || n.kind === "topic") {
                            setDrillNodeId(n.id);
                            setSelectedId(n.id);
                            setReader(null);
                            resetViewport();
                          }
                        }}
                      >
                        <title>
                          {`${n.label}（${KIND_LABEL[n.kind]} · ${n.doc_count} 篇）${n.summary ? `\n${n.summary}` : ""}`}
                        </title>

                        {/* 钉选 / 选中 / 近期活跃外圈光环 */}
                        {n.pinned || isSelected ? (
                          <circle
                            cx={0}
                            cy={0}
                            r={item.radius + 4.5}
                            className={isSelected ? "atlas-node-halo selected" : "atlas-node-halo pinned"}
                          />
                        ) : null}

                        {highlightRecent && n.recently_active ? (
                          <circle
                            cx={0}
                            cy={0}
                            r={item.radius + 7}
                            className="atlas-node-halo recent"
                          />
                        ) : null}

                        <circle cx={0} cy={0} r={item.radius} className={`atlas-node-dot kind-${n.kind}`} />

                        {/* 中心点内锚 */}
                        {n.kind === "center" ? (
                          <circle cx={0} cy={0} r={5} className="atlas-center-core" />
                        ) : null}

                        {/* 专题折叠计数小角标 */}
                        {item.hiddenChildCount > 0 ? (
                          <text
                            x={item.radius + 3}
                            y={-item.radius + 2}
                            className="atlas-node-more-badge"
                          >
                            +{item.hiddenChildCount}
                          </text>
                        ) : null}

                        {/* 节点标题 */}
                        {showLabel ? (
                          <text
                            x={item.labelX - item.x}
                            y={item.labelY - item.y}
                            textAnchor={item.labelAnchor}
                            className={`atlas-node-label kind-${n.kind}`}
                          >
                            {n.pinned ? `★ ${truncateLabel(n.label, n.kind === "domain" ? 14 : 18)}` : truncateLabel(n.label, n.kind === "domain" ? 14 : 18)}
                          </text>
                        ) : null}
                      </g>
                    );
                  })}
              </g>
            </g>
          </svg>
        ) : null}

        {/* ==================== TOP-LEFT LEGEND & CONTROLS ==================== */}
        {graph && graph.stats.total_docs > 0 ? (
          <aside className="atlas-legend-card" aria-label="图谱图例与显示控制">
            <div className="atlas-legend-list">
              <div className="atlas-legend-row">
                <span className="atlas-legend-left">
                  <span className="atlas-dot domain" />
                  <span>一级领域</span>
                </span>
                <span className="atlas-legend-count">{graph.stats.domains}</span>
              </div>
              <div className="atlas-legend-row">
                <span className="atlas-legend-left">
                  <span className="atlas-dot topic" />
                  <span>核心专题</span>
                </span>
                <span className="atlas-legend-count">{graph.stats.topics}</span>
              </div>
              <div className="atlas-legend-row">
                <span className="atlas-legend-left">
                  <span className="atlas-dot document" />
                  <span>具体文档</span>
                </span>
                <span className="atlas-legend-count">{graph.stats.total_docs}</span>
              </div>
              <div className="atlas-legend-row">
                <span className="atlas-legend-left">
                  <span className="atlas-dot tag" />
                  <span>交叉标签</span>
                </span>
                <span className="atlas-legend-count">{graph.stats.tags}</span>
              </div>
            </div>

            <div className="atlas-legend-divider" />

            <div className="atlas-toggle-list">
              <label className="atlas-check-row">
                <input
                  type="checkbox"
                  checked={showHierarchyEdges}
                  onChange={(event) => setShowHierarchyEdges(event.target.checked)}
                />
                <span>层级连线</span>
              </label>
              <label className="atlas-check-row">
                <input
                  type="checkbox"
                  checked={showTagEdges}
                  onChange={(event) => setShowTagEdges(event.target.checked)}
                />
                <span>交叉标签线</span>
              </label>
              <label className="atlas-check-row">
                <input
                  type="checkbox"
                  checked={highlightRecent}
                  onChange={(event) => setHighlightRecent(event.target.checked)}
                />
                <span>近期活跃（{graph.stats.recently_active_docs}）</span>
              </label>
              <div className="atlas-focus-control">
                <label className="atlas-check-row">
                  <input
                    type="checkbox"
                    checked={focusMode}
                    onChange={(event) => setFocusMode(event.target.checked)}
                  />
                  <span>聚焦模式</span>
                </label>
                {focusMode ? (
                  <div className="atlas-hop-switch" role="group" aria-label="聚焦深度">
                    <button
                      type="button"
                      className={focusHops === 1 ? "atlas-hop-btn active" : "atlas-hop-btn"}
                      onClick={() => setFocusHops(1)}
                    >
                      1-hop
                    </button>
                    <button
                      type="button"
                      className={focusHops === 2 ? "atlas-hop-btn active" : "atlas-hop-btn"}
                      onClick={() => setFocusHops(2)}
                    >
                      2-hop
                    </button>
                  </div>
                ) : null}
              </div>
            </div>
          </aside>
        ) : null}

        {/* ==================== RIGHT FLOATING `IN FOCUS` INSPECTOR ==================== */}
        {selectedNode ? (
          <aside className="atlas-focus-card" aria-label="聚焦节点详情">
            <div className="atlas-focus-head">
              <div className="atlas-focus-eyebrow">
                <span>IN FOCUS · {KIND_LABEL[selectedNode.kind]}</span>
                {selectedNode.pinned ? <span className="atlas-badge pinned">已钉选</span> : null}
                {selectedNode.recently_active ? (
                  <span className="atlas-badge recent">近期活跃</span>
                ) : null}
              </div>
              <button
                type="button"
                className="v2-mini-icon-btn"
                title="关闭聚焦详情"
                aria-label="关闭聚焦详情"
                onClick={() => {
                  setSelectedId(null);
                  setReader(null);
                  setRenaming(false);
                }}
              >
                <CloseIcon width={14} height={14} />
              </button>
            </div>

            {reader ? (
              /* ---------- 内嵌文档正文阅读器 ---------- */
              <div className="atlas-reader-pane">
                <div className="atlas-reader-bar">
                  <button
                    type="button"
                    className="atlas-inline-link"
                    onClick={() => setReader(null)}
                  >
                    ← 返回节点列表
                  </button>
                  {reader.node.partition_name ? (
                    <span className="atlas-badge">{reader.node.partition_name}</span>
                  ) : null}
                </div>
                <h3 className="atlas-focus-title">{reader.node.label}</h3>
                {reader.node.rel_path ? (
                  <p className="atlas-reader-path">{reader.node.rel_path}</p>
                ) : null}

                {isOwner ? (
                  <div className="atlas-action-strip">
                    <button
                      type="button"
                      className={reader.node.pinned ? "atlas-act-btn active" : "atlas-act-btn"}
                      disabled={patchingNode}
                      onClick={() => void handleTogglePin(reader.node)}
                    >
                      <PinIcon width={13} height={13} filled={reader.node.pinned} />
                      <span>{reader.node.pinned ? "已钉选" : "钉选文档"}</span>
                    </button>
                    {onAskAboutTopic ? (
                      <button
                        type="button"
                        className="atlas-act-btn primary"
                        onClick={() =>
                          onAskAboutTopic(
                            `请基于文档《${reader.node.label}》（${reader.node.rel_path ?? reader.node.doc_id ?? ""}）提炼核心要点与关键结论。`,
                            reader.node.partition_id ?? null,
                          )
                        }
                      >
                        围绕此文档提问
                      </button>
                    ) : null}
                  </div>
                ) : onAskAboutTopic ? (
                  <div className="atlas-action-strip">
                    <button
                      type="button"
                      className="atlas-act-btn primary"
                      onClick={() =>
                        onAskAboutTopic(`请介绍一下公开文章《${reader.node.label}》的核心内容。`)
                      }
                    >
                      在公开对话提问
                    </button>
                  </div>
                ) : null}

                {reader.loading ? (
                  <p className="atlas-muted-hint">正在读取文档切片…</p>
                ) : reader.error ? (
                  <p className="atlas-error-text">{reader.error}</p>
                ) : reader.slice ? (
                  <>
                    <div className="atlas-slice-meta">
                      <span>
                        行 {reader.slice.start_line}–{reader.slice.end_line}
                      </span>
                      {reader.node.source_updated_at ? (
                        <span>更新于 {formatDateShort(reader.node.source_updated_at)}</span>
                      ) : null}
                      {reader.node.size_bytes ? (
                        <span>{formatBytes(reader.node.size_bytes)}</span>
                      ) : null}
                    </div>
                    <div className="atlas-slice-box" role="region" aria-label="文档原文切片">
                      {reader.slice.text.split("\n").map((line, index) => (
                        <div className="slice-line" key={`atlas-ln-${reader.slice!.start_line}-${index}`}>
                          <span className="slice-line-no" aria-hidden="true">
                            {reader.slice!.start_line + index}
                          </span>
                          <span className="slice-line-text">{line.length > 0 ? line : " "}</span>
                        </div>
                      ))}
                    </div>
                    {reader.slice.next_cursor || reader.slice.truncated ? (
                      <button
                        type="button"
                        className="atlas-act-btn atlas-load-more"
                        onClick={() => void loadMoreDocLines()}
                        disabled={reader.loadingMore}
                      >
                        {reader.loadingMore ? "正在加载…" : "加载更多行"}
                      </button>
                    ) : null}
                  </>
                ) : null}
              </div>
            ) : (
              /* ---------- 主题 / 领域 / 标签 聚焦概览 ---------- */
              <div className="atlas-focus-body">
                {renaming && isOwner ? (
                  <form
                    className="atlas-rename-form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void handleSaveRename(selectedNode, renameDraft);
                    }}
                  >
                    <input
                      type="text"
                      className="atlas-rename-input"
                      value={renameDraft}
                      maxLength={64}
                      autoFocus
                      placeholder="输入新的主题名称…"
                      onChange={(event) => setRenameDraft(event.target.value)}
                    />
                    <div className="atlas-rename-actions">
                      <button
                        type="submit"
                        className="atlas-act-btn primary"
                        disabled={patchingNode || renameDraft.trim().length === 0}
                      >
                        保存
                      </button>
                      {selectedNode.renamed ? (
                        <button
                          type="button"
                          className="atlas-act-btn"
                          disabled={patchingNode}
                          onClick={() => void handleSaveRename(selectedNode, null)}
                        >
                          恢复原名
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="atlas-act-btn"
                        onClick={() => setRenaming(false)}
                      >
                        取消
                      </button>
                    </div>
                  </form>
                ) : (
                  <>
                    <h3 className="atlas-focus-title">{selectedNode.label}</h3>
                    {selectedNode.renamed && selectedNode.original_label ? (
                      <p className="atlas-original-name">自动归纳原名：{selectedNode.original_label}</p>
                    ) : null}
                  </>
                )}

                {selectedNode.summary ? (
                  <p className="atlas-focus-summary">{selectedNode.summary}</p>
                ) : null}

                {/* 快捷动作条 */}
                <div className="atlas-action-strip">
                  {isOwner && selectedNode.kind !== "center" ? (
                    <>
                      <button
                        type="button"
                        className={selectedNode.pinned ? "atlas-act-btn active" : "atlas-act-btn"}
                        disabled={patchingNode}
                        onClick={() => void handleTogglePin(selectedNode)}
                      >
                        <PinIcon width={13} height={13} filled={selectedNode.pinned} />
                        <span>{selectedNode.pinned ? "取消钉选" : "钉选"}</span>
                      </button>
                      {selectedNode.kind === "domain" || selectedNode.kind === "topic" ? (
                        <button
                          type="button"
                          className="atlas-act-btn"
                          onClick={() => {
                            setRenameDraft(selectedNode.label);
                            setRenaming(true);
                          }}
                        >
                          <EditIcon width={13} height={13} />
                          <span>重命名</span>
                        </button>
                      ) : null}
                    </>
                  ) : null}

                  {(selectedNode.kind === "domain" || selectedNode.kind === "topic") &&
                  drillNodeId !== selectedNode.id ? (
                    <button
                      type="button"
                      className="atlas-act-btn"
                      onClick={() => {
                        setDrillNodeId(selectedNode.id);
                        resetViewport();
                      }}
                    >
                      <TargetIcon width={13} height={13} />
                      <span>下钻为中心</span>
                    </button>
                  ) : null}

                  {onAskAboutTopic && selectedNode.kind !== "center" ? (
                    <button
                      type="button"
                      className="atlas-act-btn primary"
                      onClick={() =>
                        onAskAboutTopic(
                          `请梳理知识库中与「${selectedNode.label}」主题相关的核心内容、关键脉络与代表文档。`,
                          partitionId || null,
                        )
                      }
                    >
                      {isOwner ? "围绕此主题提问" : "在公开对话提问"}
                    </button>
                  ) : null}
                </div>

                {/* 关联交叉标签 */}
                {focusDetails.relatedTags.length > 0 ? (
                  <div className="atlas-focus-section">
                    <div className="atlas-focus-sec-title">关联标签</div>
                    <div className="atlas-tag-cloud">
                      {focusDetails.relatedTags.map((tag) => (
                        <button
                          key={tag.id}
                          type="button"
                          className="atlas-tag-chip"
                          onClick={() => focusNodeOnCanvas(tag)}
                        >
                          {tag.label}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}

                {/* 子专题列表（选中领域时） */}
                {focusDetails.childTopics.length > 0 ? (
                  <div className="atlas-focus-section">
                    <div className="atlas-focus-sec-title">
                      包含{selectedNode.kind === "center" ? "一级领域" : "二级专题"}（
                      {focusDetails.childTopics.length}）
                    </div>
                    <ul className="atlas-focus-list">
                      {focusDetails.childTopics.map((topic) => (
                        <li key={topic.id}>
                          <button
                            type="button"
                            className="atlas-list-row"
                            onClick={() => focusNodeOnCanvas(topic)}
                          >
                            <span className="atlas-list-row-main">
                              <span className={`atlas-dot ${topic.kind}`} />
                              <span className="atlas-list-row-title">
                                {topic.pinned ? `★ ${topic.label}` : topic.label}
                              </span>
                            </span>
                            <span className="atlas-list-row-count">{topic.doc_count} 篇</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {/* 文档清单（点击直接阅读原文） */}
                <div className="atlas-focus-section">
                  <div className="atlas-focus-sec-title">
                    覆盖文档（{focusDetails.docs.length}）· 点击阅读原文
                  </div>
                  <ul className="atlas-focus-list">
                    {focusDetails.docs.slice(0, 80).map((doc) => (
                      <li key={doc.id}>
                        <button
                          type="button"
                          className="atlas-list-row doc-row"
                          onClick={() => void openDocumentReader(doc)}
                        >
                          <span className="atlas-list-row-col">
                            <span className="atlas-list-row-title">
                              {doc.pinned ? `★ ${doc.label}` : doc.label}
                            </span>
                            <span className="atlas-list-row-sub">
                              {doc.partition_name ? `${doc.partition_name} · ` : ""}
                              {doc.rel_path ?? doc.doc_id}
                            </span>
                          </span>
                          {doc.recently_active ? (
                            <span className="atlas-dot recent" title="近期更新" />
                          ) : null}
                        </button>
                      </li>
                    ))}
                  </ul>
                  {focusDetails.docs.length > 80 ? (
                    <p className="atlas-muted-hint">
                      仅显示前 80 篇，可通过底部搜索框精确定位更多文档。
                    </p>
                  ) : null}
                </div>
              </div>
            )}
          </aside>
        ) : null}

        {/* ==================== BOTTOM FLOATING DOCK ==================== */}
        {graph && graph.stats.total_docs > 0 ? (
          <div className="atlas-bottom-dock">
            <div className="atlas-search-wrap">
              <SearchIcon className="atlas-search-icon" width={14} height={14} />
              <input
                type="search"
                className="atlas-search-input"
                value={searchQuery}
                placeholder="搜索主题、文档或 #标签…"
                aria-label="搜索图谱节点"
                onFocus={() => setSearchOpen(true)}
                onChange={(event) => {
                  setSearchQuery(event.target.value);
                  setSearchOpen(true);
                }}
              />
              {searchOpen && searchQuery.trim().length > 0 ? (
                <div className="atlas-search-popover" role="listbox" aria-label="节点搜索结果">
                  {searchMatches.length === 0 ? (
                    <div className="atlas-search-empty">未找到匹配节点</div>
                  ) : (
                    searchMatches.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className="atlas-search-item"
                        onClick={() => {
                          focusNodeOnCanvas(item);
                          if (item.kind === "document") void openDocumentReader(item);
                        }}
                      >
                        <span className={`atlas-dot ${item.kind}`} />
                        <span className="atlas-search-item-name">{item.label}</span>
                        <span className="atlas-search-item-kind">{KIND_LABEL[item.kind]}</span>
                      </button>
                    ))
                  )}
                </div>
              ) : null}
            </div>

            <div className="atlas-dock-sep" />

            <div className="atlas-filter-pills" role="group" aria-label="快捷筛选">
              <button
                type="button"
                className={quickFilter === "all" ? "atlas-dock-pill active" : "atlas-dock-pill"}
                onClick={() => setQuickFilter("all")}
              >
                全部
              </button>
              <button
                type="button"
                className={quickFilter === "pinned" ? "atlas-dock-pill active" : "atlas-dock-pill"}
                onClick={() => setQuickFilter("pinned")}
              >
                仅钉选{graph.stats.pinned > 0 ? ` (${graph.stats.pinned})` : ""}
              </button>
              <button
                type="button"
                className={quickFilter === "recent" ? "atlas-dock-pill active" : "atlas-dock-pill"}
                onClick={() => setQuickFilter("recent")}
              >
                近期活跃
              </button>
            </div>

            <div className="atlas-dock-sep" />

            <div className="atlas-zoom-bar" role="group" aria-label="缩放控制">
              <button
                type="button"
                className="atlas-zoom-btn"
                title="缩小"
                onClick={() =>
                  setZoom((z) => Math.round(Math.max(0.45, z * 0.85) * 100) / 100)
                }
              >
                −
              </button>
              <button
                type="button"
                className="atlas-zoom-pct"
                title="重置为 100%"
                onClick={() => setZoom(1)}
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                className="atlas-zoom-btn"
                title="放大"
                onClick={() =>
                  setZoom((z) => Math.round(Math.min(2.6, z * 1.18) * 100) / 100)
                }
              >
                +
              </button>
              <button
                type="button"
                className="atlas-zoom-fit"
                title="自适应居中"
                onClick={resetViewport}
              >
                FIT
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
