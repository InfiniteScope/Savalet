/**
 * Savalet 图谱（D022）。语义、结构、混合决定分组，三种布局复用同一份授权数据。
 *
 * 信息架构与克制美学：
 * - 首屏极简纯净：顶栏仅保留视图定位（分区 + 模式）与「图谱选项」二级菜单入口，
 *   左上角仅保留一行极轻量的颜色图例微胶囊，画布留白最大化；
 * - 二级菜单分门别类：点击「图谱选项」展开结构清晰的分组面板——
 *   1. 图谱概览与图例（2×2 节点统计）
 *   2. 图层与聚焦（层级连线 / 交叉标签线 / 近期活跃 / 聚焦模式与 1-hop/2-hop）
 *   3. 动效与引力（平稳微动效 / 关联引力）
 *   4. 维护与分享（同步状态 / 增量更新 / 重新归纳 / 公开链接，仅主人可见）
 * - 高性能 HiDPI Canvas 2D 渲染，零 React 重渲染、零内联样式严格兼容 CSP。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PdfButton } from "./PdfReader.tsx";
import {
  ApiError,
  fetchDocumentOutline,
  fetchDocumentSlice,
  fetchOwnerAtlas,
  fetchPublicAtlas,
  fetchPublicAtlasDocument,
  patchOwnerAtlasNode,
  refreshOwnerAtlas,
} from "../lib/api.ts";
import {
  createAtlasCanvasController,
  type AtlasCanvasController,
} from "../lib/atlas-canvas.ts";
import {
  computeFocusedSet,
  computeRadialAtlasLayout,
} from "../lib/atlas-layout.ts";
import type {
  AtlasAudience,
  AtlasGraph,
  AtlasNode,
  AtlasViewMode,
  DocumentOutlineNode,
  DocumentSlice,
} from "../lib/types.ts";
import { AtlasExplorer } from "./AtlasExplorer.tsx";
import {
  AtlasIcon,
  ChevronLeftIcon,
  CloseIcon,
  EditIcon,
  OutlineTreeIcon,
  PinIcon,
  RefreshIcon,
  SearchIcon,
  ShareIcon,
  SlidersIcon,
  TargetIcon,
} from "./icons.tsx";

export interface AtlasViewProps {
  en: boolean;
  publicAccess?: boolean;
  audience: AtlasAudience;
  frozenPartitions?: ReadonlySet<string>;
  onBackToChat?: () => void;
  onAskAboutTopic?: (prompt: string, partitionId?: string | null) => void;
  onSummaryLoaded?: (stats: { domains: number; total_docs: number; pending_docs: number }) => void;
  onNotify?: (message: string, tone?: "info" | "error") => void;
}

type QuickFilter = "all" | "pinned" | "recent";
type Presentation = "radial" | "tree" | "distribution";

interface DocReaderState {
  node: AtlasNode;
  startLine: number;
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

function prefersReducedMotion(): boolean {
  try {
    const pref = document.documentElement.dataset.motion;
    if (pref === "reduced") return true;
    if (pref === "full") return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function formatBytes(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDateShort(en: boolean, iso?: string | null): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso.slice(0, 10);
  return new Date(ts).toLocaleDateString(en ? "en-US" : "zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
}

function describeAtlasError(en: boolean, error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.detail) return error.detail;
    if (error.status === 401 || error.status === 403) return en ? `${fallback}. Owner access is required.` : `${fallback}，请以主人身份登录。`;
    if (error.status === 429) return en ? "Too many requests. Try again later." : "请求过于频繁，请稍后再试。";
    return `${fallback} (HTTP ${error.status} · ${error.code})`;
  }
  if (error instanceof Error && error.message) return `${fallback} · ${error.message}`;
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

function AtlasChapters({ docId, en, onJump }: {
  docId: string;
  en: boolean;
  onJump: (line: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [nodes, setNodes] = useState<DocumentOutlineNode[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const toggle = useRef<HTMLButtonElement>(null);
  async function load() {
    if (loading) return;
    setLoading(true);
    setError("");
    try {
      const { outline } = await fetchDocumentOutline(docId, { use_llm: false });
      setNodes(outline.nodes);
    } catch (err) {
      setError(describeAtlasError(en, err, en ? "Could not load the outline" : "读取大纲失败"));
    } finally {
      setLoading(false);
    }
  }
  return (
    <div className="atlas-chapters">
      <button ref={toggle} type="button" className="atlas-inline-link" aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          if (!open && !nodes) void load();
        }}>
        <OutlineTreeIcon width={14} height={14} />
        {open ? (en ? "Hide outline" : "收起大纲") : (en ? "Document outline" : "文档大纲")}
      </button>
      {open && (loading ? <p role="status" className="atlas-muted-hint">{en ? "Loading…" : "读取中…"}</p>
        : error ? <p role="alert" className="atlas-error-text">{error}{" "}
            <button type="button" className="atlas-inline-link" onClick={() => void load()}>{en ? "Retry" : "重试"}</button>
          </p>
        : !nodes?.length ? <p className="atlas-muted-hint">{en ? "No sections found." : "未识别到章节。"}</p>
        : <ul className="v2-outline-tree">
            {nodes.map(node => (
              <li key={node.node_id} className={`v2-outline-depth-${Math.min(4, node.level)}`}>
                <button type="button" className="v2-outline-node-btn" title={node.heading_path} onClick={() => {
                  setOpen(false);
                  toggle.current?.focus({ preventScroll: true });
                  onJump(node.start_line);
                }}>
                  <span className="v2-outline-node-head">
                    <span className="v2-outline-node-title">{node.title}</span>
                    <span className="v2-outline-node-lines">L{node.start_line}–{node.end_line}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>)}
    </div>
  );
}

/** 轻量无障碍瑞士风药丸开关（取代原生浏览器粗陋复选框）。 */
function AtlasSwitchRow({
  label,
  hint,
  checked,
  disabled = false,
  onToggle,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <div className={disabled ? "atlas-menu-switch-row disabled" : "atlas-menu-switch-row"}>
      <div className="atlas-menu-switch-text">
        <span className="atlas-menu-switch-label">{label}</span>
        {hint ? <span className="atlas-menu-switch-hint">{hint}</span> : null}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        className={checked ? "atlas-switch on" : "atlas-switch"}
        onClick={onToggle}
      >
        <span className="atlas-switch-thumb" aria-hidden="true" />
      </button>
    </div>
  );
}

export function AtlasView({
  en,
  publicAccess = false,
  audience,
  frozenPartitions,
  onBackToChat,
  onAskAboutTopic,
  onSummaryLoaded,
  onNotify,
}: AtlasViewProps) {
  const text = (zh: string, english: string) => en ? english : zh;
  const kindLabel = en ? { center: "Center", domain: "Domain", topic: "Topic", document: "Document", tag: "Tag" } : KIND_LABEL;
  const isOwner = audience === "owner";

  // ---------- 视图模式与图谱数据 ----------
  const [mode, setMode] = useState<AtlasViewMode>("semantic");
  const [presentation, setPresentation] = useState<Presentation>("radial");
  const radial = presentation === "radial";
  const [partitionId, setPartitionId] = useState<string>("");
  const [graph, setGraph] = useState<AtlasGraph | null>(null);
  const [partitions, setPartitions] = useState<AtlasGraph["partitions"]>([]);
  const readVersion = useRef(0);
  const reading = useRef(false);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [confirmFullOpen, setConfirmFullOpen] = useState(false);
  const [error, setError] = useState("");

  // ---------- 二级菜单与画布控制 ----------
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuTab, setMenuTab] = useState<"display" | "manage">("display");
  const menuAnchorRef = useRef<HTMLDivElement | null>(null);
  const [drillNodeId, setDrillNodeId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showHierarchyEdges, setShowHierarchyEdges] = useState(true);
  const [showTagEdges, setShowTagEdges] = useState(true);
  const [focusMode, setFocusMode] = useState(true);
  const [focusHops, setFocusHops] = useState<1 | 2>(1);
  const [highlightRecent, setHighlightRecent] = useState(false);
  const [motionEnabled, setMotionEnabled] = useState<boolean>(() => !prefersReducedMotion());
  const [gravityEnabled, setGravityEnabled] = useState(true);
  const [quickFilter, setQuickFilter] = useState<QuickFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [zoomPct, setZoomPct] = useState(100);

  // ---------- Canvas 控制器与回调 Ref ----------
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const controllerRef = useRef<AtlasCanvasController | null>(null);
  const lastLayoutKeyRef = useRef<string>("");

  // ---------- 人工编辑（仅主人）与文档阅读 ----------
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [patchingNode, setPatchingNode] = useState(false);
  const [readerState, setReader] = useState<DocReaderState | null>(null);
  const detailCloseRef = useRef<HTMLButtonElement | null>(null);
  const excerptRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  function clearSelection() {
    setSelectedId(null);
    setReader(null);
    setRenaming(false);
  }

  function closeDetails() {
    clearSelection();
    const trigger = returnFocusRef.current;
    if (!radial && trigger) requestAnimationFrame(() => trigger.focus());
  }

  function changeLayout(next: Presentation) {
    if (next === presentation) return;
    clearSelection();
    setDrillNodeId(null);
    setMenuOpen(false);
    setSearchOpen(false);
    setPresentation(next);
  }

  // 点击菜单外或按 Esc 自动收起二级菜单
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: globalThis.PointerEvent) => {
      const target = event.target as Node | null;
      if (menuAnchorRef.current && target && menuAnchorRef.current.contains(target)) {
        return;
      }
      if (target instanceof Element && target.closest(".atlas-micro-legend")) {
        return;
      }
      setMenuOpen(false);
      setConfirmFullOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false);
        setConfirmFullOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const loadAtlas = useCallback(
    async (opts?: { silent?: boolean; autoSync?: boolean }): Promise<void> => {
      if (opts?.silent && reading.current) return;
      const id = ++readVersion.current;
      reading.current = true;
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
        if (id !== readVersion.current) return;
        setPartitions(next.partitions);
        setGraph(next);
        onSummaryLoaded?.({
          domains: next.stats.domains,
          total_docs: next.stats.total_docs,
          pending_docs: next.sync.pending_docs,
        });
      } catch (caught) {
        if (id === readVersion.current) setError(describeAtlasError(en, caught, text("读取知识图谱失败", "Could not load the atlas")));
      } finally {
        if (id === readVersion.current) {
          reading.current = false;
          if (!opts?.silent) setLoading(false);
        }
      }
    },
    [en, isOwner, mode, partitionId, onSummaryLoaded],
  );

  useEffect(() => {
    setDrillNodeId(null);
    setSelectedId(null);
    setReader(null);
    setRenaming(false);
    setConfirmFullOpen(false);
    setGraph(null);
    void loadAtlas({ autoSync: true });
    return () => { readVersion.current++; };
  }, [loadAtlas]);

  const isCompiling = Boolean(graph?.sync.compiling);
  useEffect(() => {
    if (!isOwner || !isCompiling || refreshing || patchingNode) return;
    const timer = window.setInterval(() => {
      void loadAtlas({ silent: true, autoSync: false });
    }, 2400);
    return () => window.clearInterval(timer);
  }, [isOwner, isCompiling, loadAtlas, refreshing, patchingNode]);

  // ---------- 派生布局与聚焦集合 ----------
  const layout = useMemo(() => {
    if (!graph || !radial) return null;
    return computeRadialAtlasLayout(graph, { drillNodeId });
  }, [graph, drillNodeId, radial]);

  const nodeById = useMemo(() => {
    const map = new Map<string, AtlasNode>();
    for (const n of graph?.nodes ?? []) map.set(n.id, n);
    return map;
  }, [graph]);

  const pinnedSet = useMemo(() => {
    const set = new Set<string>();
    for (const n of graph?.nodes ?? []) {
      if (n.pinned) set.add(n.id);
    }
    return set;
  }, [graph]);

  const recentSet = useMemo(() => {
    const set = new Set<string>();
    for (const n of graph?.nodes ?? []) {
      if (n.recently_active) set.add(n.id);
    }
    return set;
  }, [graph]);

  const selectedNode = selectedId ? nodeById.get(selectedId) ?? null : null;
  const readerNode = readerState && nodeById.get(readerState.node.id);
  const reader = readerState && readerNode ? { ...readerState, node: readerNode } : null;
  useEffect(() => {
    if (!radial && selectedId) detailCloseRef.current?.focus({ preventScroll: true });
  }, [radial, selectedId]);
  // Disabling the pin button or replacing Retry with the excerpt can drop
  // focus on the body. Keep Escape and Tab inside the reader in that case.
  useEffect(() => {
    if (selectedId && document.activeElement === document.body) {
      detailCloseRef.current?.focus({ preventScroll: true });
    }
  }, [selectedId, patchingNode, reader?.loading, reader?.loadingMore]);

  const focusedIds = useMemo(() => {
    if (!graph || !focusMode || !selectedId) return null;
    return computeFocusedSet(graph, selectedId, focusHops);
  }, [graph, focusMode, selectedId, focusHops]);

  const computeFocusForHover = useCallback(
    (nodeId: string): ReadonlySet<string> | null => {
      if (!graph) return null;
      return computeFocusedSet(graph, nodeId, focusHops);
    },
    [graph, focusHops],
  );

  const openDocumentReader = useCallback(
    async (docNode: AtlasNode, startLine = 1): Promise<void> => {
      if (!docNode.doc_id) return;
      const request = { node: docNode, startLine, slice: null, loading: true, loadingMore: false, error: "" };
      setReader(request);
      try {
        const query = { doc_id: docNode.doc_id, start_line: startLine, end_line: startLine + DOC_PAGE_LINES - 1 };
        const slice = await (isOwner ? fetchDocumentSlice(query) : fetchPublicAtlasDocument(query));
        setReader(cur => cur === request ? { ...cur, slice, loading: false } : cur);
      } catch (caught) {
        setReader(cur => cur === request ? {
          ...cur, loading: false,
          error: describeAtlasError(en, caught, text("读取文档正文失败", "Could not open the document")),
        } : cur);
      }
    },
    [en, isOwner],
  );

  const callbacksRef = useRef({ openDoc: openDocumentReader });
  callbacksRef.current.openDoc = openDocumentReader;

  // ---------- 挂载 Canvas 2D 控制器 ----------
  const hasCanvasData = Boolean(radial && graph && graph.stats.total_docs > 0);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !hasCanvasData) {
      controllerRef.current?.destroy();
      controllerRef.current = null;
      return;
    }

    const controller = createAtlasCanvasController(
      canvas,
      {
        en,
        showHierarchyEdges,
        showTagEdges,
        highlightRecent,
        motionEnabled,
        gravityEnabled,
        selectedId,
        focusedIds,
        quickFilter,
        pinnedSet,
        recentSet,
        focusMode,
        computeFocusForHover,
      },
      {
        onSelectNode: (node) => {
          setSearchOpen(false);
          setRenaming(false);
          setMenuOpen(false);
          if (!node) {
            setSelectedId(null);
            setReader(null);
            return;
          }
          setSelectedId(node.id);
          if (node.kind === "document") {
            void callbacksRef.current.openDoc(node);
          } else {
            setReader(null);
          }
        },
        onDoubleClickNode: (node) => {
          if (node.kind === "domain" || node.kind === "topic") {
            setDrillNodeId(node.id);
            setSelectedId(node.id);
            setReader(null);
          }
        },
        onZoomPercentChange: (pct) => {
          setZoomPct(pct);
        },
      },
    );
    controllerRef.current = controller;

    return () => {
      controller.destroy();
      lastLayoutKeyRef.current = "";
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasCanvasData]);

  useEffect(() => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    const layoutKey = `${mode}|${partitionId}|${drillNodeId ?? ""}|${graph?.center_id ?? ""}`;
    const shouldResetCamera = layoutKey !== lastLayoutKeyRef.current;
    lastLayoutKeyRef.current = layoutKey;
    ctrl.setLayout(layout, shouldResetCamera);
  }, [layout, mode, partitionId, drillNodeId, graph?.center_id]);

  useEffect(() => {
    controllerRef.current?.setConfig({
      en,
      showHierarchyEdges,
      showTagEdges,
      highlightRecent,
      motionEnabled,
      gravityEnabled,
      selectedId,
      focusedIds,
      quickFilter,
      pinnedSet,
      recentSet,
      focusMode,
      computeFocusForHover,
    });
  }, [
    en,
    showHierarchyEdges,
    showTagEdges,
    highlightRecent,
    motionEnabled,
    gravityEnabled,
    selectedId,
    focusedIds,
    quickFilter,
    pinnedSet,
    recentSet,
    focusMode,
    computeFocusForHover,
  ]);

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

  // ---------- 操作方法 ----------
  const focusNodeOnCanvas = useCallback((node: AtlasNode) => {
    setSelectedId(node.id);
    setReader(null);
    setRenaming(false);
    setSearchOpen(false);
    setMenuOpen(false);
    const flown = controllerRef.current?.flyToNode(node.id) ?? false;
    if (controllerRef.current && !flown && node.kind === "document" && node.parent_id) {
      setDrillNodeId(node.parent_id);
    }
  }, []);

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
        if (!cur || !cur.slice || cur.slice !== reader.slice) return cur;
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
        cur && cur.slice === reader.slice
          ? { ...cur, loadingMore: false, error: describeAtlasError(en, caught, text("加载更多行失败", "Could not load more lines")) }
          : cur,
      );
    }
  }, [en, reader, isOwner]);

  const handleManualRefresh = useCallback(
    async (strategy: "incremental" | "full") => {
      if (!isOwner || refreshing || patchingNode || loading) return;
      const id = ++readVersion.current;
      reading.current = false;
      setRefreshing(true);
      setConfirmFullOpen(false);
      setError("");
      try {
        const next = await refreshOwnerAtlas({
          strategy,
          partition_id: partitionId || null,
          mode,
          sync_public: publicAccess,
        });
        if (id !== readVersion.current) return;
        setPartitions(next.partitions);
        setGraph(next);
        onSummaryLoaded?.({
          domains: next.stats.domains,
          total_docs: next.stats.total_docs,
          pending_docs: next.sync.pending_docs,
        });
        onNotify?.(
          strategy === "full"
            ? text("已完成全库语义重新归纳（已保留人工重命名与钉选）。", "Rebuilt the atlas. Your labels and pins were preserved.")
            : text("已完成图谱增量同步。", "Atlas updated."),
        );
      } catch (caught) {
        if (id !== readVersion.current) return;
        const msg = describeAtlasError(en, caught, text("更新知识图谱失败", "Could not update the atlas"));
        setError(msg);
        onNotify?.(msg, "error");
      } finally {
        setRefreshing(false);
      }
    },
    [en, isOwner, refreshing, patchingNode, loading, partitionId, mode, onSummaryLoaded, onNotify, publicAccess],
  );

  const handleTogglePin = useCallback(
    async (node: AtlasNode) => {
      if (!isOwner || refreshing || patchingNode || node.kind === "center") return;
      const id = ++readVersion.current;
      reading.current = false;
      setPatchingNode(true);
      try {
        const res = await patchOwnerAtlasNode(node.id, {
          pinned: !node.pinned,
          partition_id: partitionId || null,
          mode,
        });
        if (id !== readVersion.current) return;
        setGraph(res.atlas);
        onNotify?.(
          !node.pinned
            ? res.synced_to_public
              ? text("已钉选重要节点（已同步至公开图谱）。", "Pinned the node and updated the public atlas.")
              : text("已钉选重要节点，全景视图将优先展示。", "Pinned the node in the overview.")
            : text("已取消钉选。", "Unpinned the node."),
        );
      } catch (caught) {
        onNotify?.(describeAtlasError(en, caught, text("更新钉选状态失败", "Could not change the pin")), "error");
      } finally {
        setPatchingNode(false);
      }
    },
    [en, isOwner, refreshing, patchingNode, partitionId, mode, onNotify],
  );

  const handleSaveRename = useCallback(
    async (node: AtlasNode, nextLabel: string | null) => {
      if (!isOwner || refreshing || patchingNode || node.kind === "center") return;
      const trimmed = nextLabel === null ? null : nextLabel.trim();
      if (trimmed !== null && trimmed.length === 0) return;
      const id = ++readVersion.current;
      reading.current = false;
      setPatchingNode(true);
      try {
        const res = await patchOwnerAtlasNode(node.id, {
          custom_label: trimmed,
          partition_id: partitionId || null,
          mode,
        });
        if (id !== readVersion.current) return;
        setGraph(res.atlas);
        setRenaming(false);
        onNotify?.(
          trimmed === null
            ? text("已恢复自动归纳名称。", "Restored the original label.")
            : res.synced_to_public
              ? text("已重命名节点（已同步至公开图谱）。", "Renamed the node and updated the public atlas.")
              : text("已重命名节点，后续重新归纳将自动保留。", "Renamed the node. Future updates will keep this label."),
        );
      } catch (caught) {
        onNotify?.(describeAtlasError(en, caught, text("重命名节点失败", "Could not rename this node")), "error");
      } finally {
        setPatchingNode(false);
      }
    },
    [en, isOwner, refreshing, patchingNode, partitionId, mode, onNotify],
  );

  const handleCopyPublicLink = useCallback(async () => {
    try {
      const shareUrl = `${window.location.origin}/atlas`;
      await navigator.clipboard.writeText(shareUrl);
      onNotify?.(text(`已复制公开只读图谱链接 ${shareUrl}`, `Copied the public link ${shareUrl}`));
    } catch {
      onNotify?.(text("公开只读图谱路径为 /atlas，请直接分享给访客。", "Share the read-only atlas with visitors at /atlas."));
    }
  }, [en, onNotify]);

  const catalogCount = graph?.partitions.reduce((sum, part) =>
    !graph.partition_id || graph.partition_id === part.id ? sum + part.doc_count : sum, 0) ?? 0;
  const syncLabel = !graph
    ? text("加载中…", "Loading…")
    : graph.sync.compiling
      ? text("正在后台增量整理…", "Updating in the background…")
      : graph.sync.compiler === "structure"
        ? text("分区结构视图 · 0 Token", "Structure · 0 tokens")
        : graph.sync.degraded
          ? text("确定性降级归纳", "Using local grouping")
          : graph.sync.pending_docs > 0
            ? text(`已同步（${graph.sync.pending_docs} 篇待精归类）`, `Synced · ${graph.sync.pending_docs} pending`)
            : text("语义图谱已同步", "Atlas up to date");

  const statusIndicatorTone =
    graph?.sync.compiling || refreshing
      ? "syncing"
      : isOwner && graph?.sync.degraded && mode !== "structure"
        ? "degraded"
        : "ready";

  return (
    <div className={isOwner ? "v2-subview atlas-subview" : "atlas-subview atlas-public-stage"}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || menuOpen || renaming || !selectedNode) return;
        event.preventDefault();
        closeDetails();
      }}>
      {/* ==================== ULTRA-CLEAN TOP HEADER BAR ==================== */}
      <div className="v2-stage-header atlas-header">
        <div className="v2-stage-header-left atlas-header-left">
          <span className="v2-stage-title">{isOwner ? text("知识图谱", "Atlas") : text("公开知识图谱", "Public atlas")}</span>

          {drillTrail.length > 1 ? (
            <div className="atlas-breadcrumb" aria-label={en ? "Atlas path" : "下钻路径"}>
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
                    }}
                  >
                    {item.label}
                  </button>
                </span>
              ))}
            </div>
          ) : null}

          {isOwner && partitions.length > 0 ? (
            <select
              className="atlas-select"
              aria-label={en ? "Filter by partition" : "按知识库分区聚合"}
              value={partitionId}
              disabled={refreshing || patchingNode}
              onChange={(event) => setPartitionId(event.target.value)}
            >
              <option value="">{en ? "All partitions" : "全部知识库（跨分区聚合）"}</option>
              {partitions.map((part) => (
                <option key={part.id} value={part.id} disabled={frozenPartitions?.has(part.id)}>
                  {part.name} ({frozenPartitions?.has(part.id) ? text("已冻结", "Frozen") : part.doc_count})
                </option>
              ))}
            </select>
          ) : null}

          <div className="v2-seg-pills atlas-mode-pills" role="tablist" aria-label={en ? "Atlas view" : "图谱组织模式"}>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "semantic"}
              disabled={refreshing || patchingNode}
              className={mode === "semantic" ? "v2-seg-pill active" : "v2-seg-pill"}
              onClick={() => setMode("semantic")}
            >
              {en ? "Topics" : "语义主题"}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "structure"}
              disabled={refreshing || patchingNode}
              className={mode === "structure" ? "v2-seg-pill active" : "v2-seg-pill"}
              onClick={() => setMode("structure")}
            >
              {isOwner ? text("分区结构", "Structure") : text("目录结构", "Folders")}
            </button>
            {isOwner ? (
              <button
                type="button"
                role="tab"
                aria-selected={mode === "hybrid"}
                disabled={refreshing || patchingNode}
                className={mode === "hybrid" ? "v2-seg-pill active" : "v2-seg-pill"}
                onClick={() => setMode("hybrid")}
              >
                {en ? "Hybrid" : "分区 + 语义"}
              </button>
            ) : null}
          </div>
        </div>

        <div className="v2-stage-header-actions atlas-header-actions">
          {!isOwner ? <span className="v2-scope-pill">{en ? "Read only · Public posts" : "严格只读 · 公开文章"}</span> : null}

          <div className="atlas-layout-choices" role="group" aria-label={text("图谱布局", "Atlas layout")}
            title={text("切换当前图谱的显示方式，重新打开时恢复星图", "Change this view. Reopening the atlas restores the map.")}>
            <button type="button" aria-pressed={radial} onClick={() => changeLayout("radial")}>
              <AtlasIcon width={15} height={15} />{text("星图", "Map")}
            </button>
            <button type="button" aria-pressed={presentation === "tree"} onClick={() => changeLayout("tree")}>
              <OutlineTreeIcon width={15} height={15} />{text("层级树", "Tree")}
            </button>
            <button type="button" aria-pressed={presentation === "distribution"} onClick={() => changeLayout("distribution")}>
              <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true" stroke="currentColor" strokeWidth="2">
                <path d="M2 3h12M2 8h7M2 13h10" />
              </svg>{text("分布", "Distribution")}
            </button>
          </div>

          {/* 二级菜单锚点：「图谱选项」收口全部图例、图层、动效与维护功能 */}
          <div className="atlas-menu-anchor" ref={menuAnchorRef} hidden={!isOwner && !radial}>
            <button
              type="button"
              className={menuOpen ? "v2-ghost-pill atlas-menu-trigger active" : "v2-ghost-pill atlas-menu-trigger"}
              aria-expanded={menuOpen}
              aria-haspopup="dialog"
              onClick={() => {
                if (!radial) setMenuTab("manage");
                setMenuOpen((prev) => !prev);
                setConfirmFullOpen(false);
              }}
            >
              <SlidersIcon width={14} height={14} />
              <span>{en ? "Options" : "图谱选项"}</span>
              {statusIndicatorTone !== "ready" ? (
                <span
                  className={`atlas-trigger-dot ${statusIndicatorTone}`}
                  title={syncLabel}
                  aria-hidden="true"
                />
              ) : null}
            </button>

            {menuOpen ? (
              <div
                className="atlas-options-popover"
                role="dialog"
                aria-label={en ? "Atlas options" : "图谱选项与控制面板"}
              >
                <div className="atlas-menu-head">
                  <span className="atlas-menu-title">{en ? "Options" : "图谱选项"}</span>
                  <button
                    type="button"
                    className="v2-mini-icon-btn"
                    aria-label={en ? "Close options" : "关闭图谱选项"}
                    onClick={() => {
                      setMenuOpen(false);
                      setConfirmFullOpen(false);
                    }}
                  >
                    <CloseIcon width={14} height={14} />
                  </button>
                </div>

                {isOwner && radial ? (
                  <div className="atlas-menu-tabs" role="tablist" aria-label={en ? "Atlas settings" : "图谱选项分类"}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={menuTab === "display"}
                      className={menuTab === "display" ? "atlas-menu-tab active" : "atlas-menu-tab"}
                      onClick={() => setMenuTab("display")}
                    >
                      {en ? "Display" : "显示与动效"}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={menuTab === "manage"}
                      className={menuTab === "manage" ? "atlas-menu-tab active" : "atlas-menu-tab"}
                      onClick={() => setMenuTab("manage")}
                    >
                      <span>{publicAccess ? text("维护与分享", "Manage and share") : text("图谱维护", "Manage")}</span>
                      {statusIndicatorTone !== "ready" ? (
                        <span className={`atlas-trigger-dot ${statusIndicatorTone}`} aria-hidden="true" />
                      ) : null}
                    </button>
                  </div>
                ) : null}

                <div className="atlas-menu-scroll">
                  {!isOwner || (radial && menuTab === "display") ? (
                    <>
                      {/* 分组一：图层与聚焦 */}
                      <section className="atlas-menu-section">
                        <div className="atlas-menu-sec-head">
                          <span>{en ? "Layers and focus" : "图层与聚焦"}</span>
                        </div>
                        <div className="atlas-menu-group">
                          <AtlasSwitchRow
                            label={en ? "Hierarchy" : "层级连线"}
                            hint={en ? "Domain → topic → document" : "领域 → 专题 → 文档路径"}
                            checked={showHierarchyEdges}
                            onToggle={() => setShowHierarchyEdges((v) => !v)}
                          />
                          <AtlasSwitchRow
                            label={en ? "Tag links" : "交叉标签线"}
                            hint={en ? "Connect topics by tag" : "外环 #tag 跨主题关联"}
                            checked={showTagEdges}
                            onToggle={() => setShowTagEdges((v) => !v)}
                          />
                          <AtlasSwitchRow
                            label={`${text("近期活跃高亮", "Highlight recent")}${graph ? ` (${graph.stats.recently_active_docs})` : ""}`}
                            hint={en ? "New or updated in 30 days" : "标出近 30 天新增或更新"}
                            checked={highlightRecent}
                            onToggle={() => setHighlightRecent((v) => !v)}
                          />
                          <AtlasSwitchRow
                            label={en ? "Focus mode" : "聚焦模式"}
                            hint={en ? "Dim unrelated nodes" : "悬停或选中时淡化无关节点"}
                            checked={focusMode}
                            onToggle={() => setFocusMode((v) => !v)}
                          />
                          {focusMode ? (
                            <div className="atlas-menu-hop-row">
                              <span className="atlas-menu-hop-label">{en ? "Highlight depth" : "关联高亮深度"}</span>
                              <div className="atlas-hop-switch compact" role="group" aria-label={en ? "Focus depth" : "聚焦深度"}>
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
                            </div>
                          ) : null}
                        </div>
                      </section>

                      {/* 分组二：动效与引力 */}
                      <section className="atlas-menu-section">
                        <div className="atlas-menu-sec-head">
                          <span>{en ? "Motion and attraction" : "动效与引力"}</span>
                        </div>
                        <div className="atlas-menu-group">
                          <AtlasSwitchRow
                            label={en ? "Gentle motion" : "平稳微动效"}
                            hint={en ? "Turn off idle animation" : "关闭后静止 0% 后台渲染开销"}
                            checked={motionEnabled}
                            onToggle={() => setMotionEnabled((v) => !v)}
                          />
                          <AtlasSwitchRow
                            label={en ? "Attraction" : "关联引力"}
                            hint={en ? "Draw related nodes closer on focus" : "悬停与聚焦时相关节点柔和牵引"}
                            checked={gravityEnabled}
                            onToggle={() => setGravityEnabled((v) => !v)}
                          />
                        </div>
                      </section>
                    </>
                  ) : (
                    <>
                      {/* 分组三：图谱概览与图例 */}
                      {graph ? (
                        <section className="atlas-menu-section">
                          <div className="atlas-menu-sec-head">
                            <span>{en ? "Atlas overview" : "图谱概览与图例"}</span>
                          </div>
                          <div className="atlas-stat-grid">
                            <div className="atlas-stat-cell">
                              <span className="atlas-legend-left">
                                <span className="atlas-dot domain" />
                                <span>{text("一级领域", "Domains")}</span>
                              </span>
                              <span className="atlas-legend-count">{graph.stats.domains}</span>
                            </div>
                            <div className="atlas-stat-cell">
                              <span className="atlas-legend-left">
                                <span className="atlas-dot topic" />
                                <span>{text("核心专题", "Topics")}</span>
                              </span>
                              <span className="atlas-legend-count">{graph.stats.topics}</span>
                            </div>
                            <div className="atlas-stat-cell">
                              <span className="atlas-legend-left">
                                <span className="atlas-dot document" />
                                <span>{text("具体文档", "Documents")}</span>
                              </span>
                              <span className="atlas-legend-count">{graph.stats.total_docs}</span>
                            </div>
                            <div className="atlas-stat-cell">
                              <span className="atlas-legend-left">
                                <span className="atlas-dot tag" />
                                <span>{text("交叉标签", "Tags")}</span>
                              </span>
                              <span className="atlas-legend-count">{graph.stats.tags}</span>
                            </div>
                          </div>
                          {layout && layout.hiddenDocsTotal > 0 ? (
                            <p className="atlas-menu-note">
                              {text(`已精选显示部分文档。打开专题可查看其余 ${layout.hiddenDocsTotal} 篇。`, `Open a topic to see the remaining ${layout.hiddenDocsTotal} documents.`)}
                            </p>
                          ) : null}
                        </section>
                      ) : null}

                      {/* 分组四：维护与分享（仅主人可见） */}
                      <section className="atlas-menu-section">
                        <div className="atlas-menu-sec-head">
                          <span>{publicAccess ? text("维护与分享", "Manage and share") : text("图谱维护", "Manage")}</span>
                        </div>

                        <div
                          className={
                            statusIndicatorTone === "degraded"
                              ? "atlas-menu-status degraded"
                              : statusIndicatorTone === "syncing"
                                ? "atlas-menu-status syncing"
                                : "atlas-menu-status"
                          }
                        >
                          <div className="atlas-menu-status-head">
                            <span className="atlas-sync-dot" aria-hidden="true" />
                            <span>{syncLabel}</span>
                          </div>
                          {graph?.sync.degraded && mode !== "structure" && graph.sync.degraded_reason ? (
                            <p className="atlas-menu-status-sub">{graph.sync.degraded_reason}</p>
                          ) : null}
                        </div>

                        <div className="atlas-menu-actions">
                          <button
                            type="button"
                            className="atlas-menu-btn"
                            onClick={() => void handleManualRefresh("incremental")}
                            disabled={refreshing || loading}
                          >
                            <RefreshIcon width={14} height={14} />
                            <span>{refreshing ? text("整理中…", "Updating…") : text("增量更新", "Update changes")}</span>
                          </button>

                          {confirmFullOpen ? (
                            <div className="atlas-menu-confirm-row">
                              <button
                                type="button"
                                className="atlas-menu-btn primary"
                                onClick={() => void handleManualRefresh("full")}
                                disabled={refreshing}
                              >
                                {en ? "Confirm rebuild" : "确认重新归纳"}
                              </button>
                              <button
                                type="button"
                                className="atlas-menu-btn"
                                onClick={() => setConfirmFullOpen(false)}
                              >
                                {en ? "Cancel" : "取消"}
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="atlas-menu-btn"
                              onClick={() => setConfirmFullOpen(true)}
                              disabled={refreshing || loading}
                            >
                              <span>{en ? "Rebuild atlas" : "重新归纳全库"}</span>
                            </button>
                          )}

                          {publicAccess && hasPublicPartition ? (
                            <button
                              type="button"
                              className="atlas-menu-btn"
                              onClick={() => void handleCopyPublicLink()}
                            >
                              <ShareIcon width={14} height={14} />
                              <span>{en ? "Copy public link (/atlas)" : "复制公开只读链接（/atlas）"}</span>
                            </button>
                          ) : null}
                        </div>
                      </section>
                    </>
                  )}
                </div>
              </div>
            ) : null}
          </div>

          {onBackToChat ? (
            <button type="button" className="v2-ghost-pill" onClick={onBackToChat}>
              {isOwner ? text("返回对话", "Back to chat") : text("前往公开对话", "Open public chat")}
            </button>
          ) : null}
        </div>
      </div>

      {/* 仅真正发生请求错误时才在顶部显示单行错误条，常态与降级态保持画布零干扰 */}
      {error ? <div className="atlas-inline-strip error" role="alert">{error}
        <button className="v2-ghost-pill" disabled={loading || refreshing || patchingNode}
          onClick={() => void loadAtlas({ autoSync: false })}>{en ? "Retry" : "重新加载"}</button>
      </div> : null}
      {graph && catalogCount > graph.stats.visible_docs && (
        <div className="atlas-inline-strip info" role="status">
          {text(`目录共 ${catalogCount} 个文件，当前图谱收录 ${graph.stats.visible_docs} 篇。筛选与统计仅覆盖图谱内的文档。`,
            `The atlas contains ${graph.stats.visible_docs} of ${catalogCount} files. Filters and counts cover these documents only.`)}
          {isOwner && !partitionId && partitions.length > 1 && text("可切换分区查看。", " Choose a partition to narrow the scope.")}
        </div>
      )}

      {/* ==================== HIGH-FPS HIDPI CANVAS STAGE ==================== */}
      <div className={radial ? "atlas-canvas-wrap" : "atlas-canvas-wrap atlas-browse-wrap"}>
        {loading && !graph ? (
          <div className="atlas-empty-state">
            <div className="atlas-spinner" aria-hidden="true" />
            <p className="atlas-empty-title">{en ? "Loading the atlas…" : "正在加载图谱…"}</p>
            <p className="atlas-empty-sub">{en ? "Loading indexed folders and topics" : "正在读取已索引目录结构与主题脉络"}</p>
          </div>
        ) : graph && graph.stats.total_docs === 0 ? (
          <div className="atlas-empty-state">
            <p className="atlas-empty-title">{en ? "No indexed documents in this view" : "当前视野下暂无已收录文档"}</p>
            <p className="atlas-empty-sub">
              {isOwner
                ? text("请先在右侧「知识库」添加本地目录并完成索引扫描，图谱会自动构建并随变更增量更新。", "Add a local folder under Library and index it. The atlas updates when your documents change.")
                : text("当前公开博客尚未发布可展示的公开文章。", "No public posts are available yet.")}
            </p>
          </div>
        ) : !graph ? null : !radial ? (
          <AtlasExplorer graph={graph} layout={presentation} en={en} selectedId={selectedId}
            onClearSelection={clearSelection}
            onSelect={node => {
              returnFocusRef.current = document.activeElement as HTMLElement | null;
              focusNodeOnCanvas(node);
              if (node.kind === "document") void openDocumentReader(node);
            }} />
        ) : (
          <canvas
            ref={canvasRef}
            className="atlas-canvas"
            role="img"
            aria-label={en ? "Radial knowledge map" : "径向层次知识地图画布"}
          />
        )}

        {/* 左上角极简单行颜色图例微胶囊（占极小面积，点击直达二级选项面板） */}
        {hasCanvasData && graph ? (
          <button
            type="button"
            className="atlas-micro-legend"
            title={en ? "Open atlas statistics and display settings" : "点击打开「图谱选项」查看详细统计、图层与动效控制"}
            onClick={() => setMenuOpen((prev) => !prev)}
          >
            <span className="atlas-micro-legend-item">
              <span className="atlas-dot domain" />
              <span>{text("领域", "Domains")} {graph.stats.domains}</span>
            </span>
            <span className="atlas-micro-legend-sep" aria-hidden="true" />
            <span className="atlas-micro-legend-item">
              <span className="atlas-dot topic" />
              <span>{text("专题", "Topics")} {graph.stats.topics}</span>
            </span>
            <span className="atlas-micro-legend-sep" aria-hidden="true" />
            <span className="atlas-micro-legend-item">
              <span className="atlas-dot document" />
              <span>{text("文档", "Docs")} {graph.stats.total_docs}</span>
            </span>
            <span className="atlas-micro-legend-sep" aria-hidden="true" />
            <span className="atlas-micro-legend-item">
              <span className="atlas-dot tag" />
              <span>{text("标签", "Tags")} {graph.stats.tags}</span>
            </span>
          </button>
        ) : null}

        {/* ==================== Selected node ==================== */}
        {selectedNode ? (
          <aside className="atlas-focus-card" aria-label={en ? "Node details" : "聚焦节点详情"}>
            <div className="atlas-focus-head">
              <div className="atlas-focus-eyebrow">
                <span>{text("当前节点", "Selected")} · {kindLabel[selectedNode.kind]}</span>
                {selectedNode.pinned ? <span className="atlas-badge pinned">{text("已钉选", "Pinned")}</span> : null}
                {selectedNode.recently_active ? (
                  <span className="atlas-badge recent">{en ? "Recent" : "近期活跃"}</span>
                ) : null}
              </div>
              <button
                type="button"
                className="v2-mini-icon-btn"
                title={en ? "Close node details" : "关闭聚焦详情"}
                aria-label={en ? "Close node details" : "关闭聚焦详情"}
                ref={detailCloseRef}
                onClick={closeDetails}
              >
                <CloseIcon width={14} height={14} />
              </button>
            </div>

            {reader ? (
              <div className="atlas-reader-pane" key={reader.node.id}>
                <div className="atlas-reader-bar">
                  <button
                    type="button"
                    className="atlas-inline-link"
                    onClick={() => !radial && reader.node.id === selectedId ? closeDetails() : setReader(null)}
                  >
                    <ChevronLeftIcon /> {en ? "Back to nodes" : "返回节点列表"}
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
                    {reader.node.workspace_id && reader.node.rel_path?.toLowerCase().endsWith(".pdf") &&
                      <PdfButton en={en} label={text("查看 PDF 原页", "View PDF page")}
                        source={{ workspace_id: reader.node.workspace_id, doc_id: reader.node.doc_id,
                          file_name: reader.node.label, path: reader.node.rel_path, line: reader.startLine }}/>}
                    <button
                      type="button"
                      className={reader.node.pinned ? "atlas-act-btn active" : "atlas-act-btn"}
                      disabled={patchingNode}
                      onClick={() => void handleTogglePin(reader.node)}
                    >
                      <PinIcon width={13} height={13} filled={reader.node.pinned} />
                      <span>{reader.node.pinned ? text("已钉选", "Pinned") : text("钉选文档", "Pin document")}</span>
                    </button>
                    {onAskAboutTopic ? (
                      <button
                        type="button"
                        className="atlas-act-btn primary"
                        onClick={() =>
                          onAskAboutTopic(
                            en ? `Summarize the main points and conclusions of “${reader.node.label}” (${reader.node.rel_path ?? reader.node.doc_id ?? ""}).` : `请基于文档《${reader.node.label}》（${reader.node.rel_path ?? reader.node.doc_id ?? ""}）提炼核心要点与关键结论。`,
                            reader.node.partition_id ?? null,
                          )
                        }
                      >
                        {en ? "Ask about this document" : "围绕此文档提问"}
                      </button>
                    ) : null}
                  </div>
                ) : onAskAboutTopic ? (
                  <div className="atlas-action-strip">
                    <button
                      type="button"
                      className="atlas-act-btn primary"
                      onClick={() =>
                        onAskAboutTopic(en ? `Summarize the public post “${reader.node.label}”.` : `请介绍一下公开文章《${reader.node.label}》的核心内容。`)
                      }
                    >
                      {text("在公开对话提问", "Ask in public chat")}
                    </button>
                  </div>
                ) : null}

                {isOwner && reader.node.doc_id && <AtlasChapters docId={reader.node.doc_id} en={en}
                  onJump={line => {
                    const offset = reader.slice ? line - reader.slice.start_line : -1;
                    const loaded = excerptRef.current?.children[offset];
                    if (loaded instanceof HTMLElement) {
                      loaded.focus({ preventScroll: true });
                      loaded.scrollIntoView({ block: "nearest" });
                    } else {
                      void openDocumentReader(reader.node, line);
                    }
                  }} />}

                {reader.loading ? (
                  <p className="atlas-muted-hint">{en ? "Loading excerpt…" : "正在读取文档切片…"}</p>
                ) : reader.error && !reader.slice ? (
                  <div role="alert" className="atlas-error-text">{reader.error}{" "}
                    <button type="button" className="atlas-inline-link" onClick={() => void openDocumentReader(reader.node, reader.startLine)}>
                      {text("重试", "Retry")}
                    </button>
                  </div>
                ) : reader.slice ? (
                  <>
                    <div className="atlas-slice-meta">
                      <span>
                        {text("行", "Lines")} {reader.slice.start_line}–{reader.slice.end_line}
                      </span>
                      {reader.node.source_updated_at ? (
                        <span>{text("更新于", "Updated")} {formatDateShort(en, reader.node.source_updated_at)}</span>
                      ) : null}
                      {reader.node.size_bytes ? (
                        <span>{formatBytes(reader.node.size_bytes)}</span>
                      ) : null}
                    </div>
                    <div className="atlas-slice-box" role="region" ref={excerptRef} aria-label={en ? "Document excerpt" : "文档原文切片"}>
                      {reader.slice.text.split("\n").map((line, index) => (
                        <div className="slice-line" tabIndex={-1} key={`atlas-ln-${reader.slice!.start_line}-${index}`}>
                          <span className="slice-line-no" aria-hidden="true">
                            {reader.slice!.start_line + index}
                          </span>
                          <span className="slice-line-text">{line.length > 0 ? line : " "}</span>
                        </div>
                      ))}
                    </div>
                    {reader.error && <p role="alert" className="atlas-error-text">{reader.error}</p>}
                    {reader.slice.next_cursor || reader.slice.truncated ? (
                      <button
                        type="button"
                        className="atlas-act-btn atlas-load-more"
                        onClick={() => void loadMoreDocLines()}
                        disabled={reader.loadingMore}
                      >
                        {reader.loadingMore ? text("正在加载…", "Loading…")
                          : reader.error ? text("重试", "Retry") : text("加载更多行", "Load more lines")}
                      </button>
                    ) : null}
                  </>
                ) : null}
              </div>
            ) : (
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
                      placeholder={en ? "New topic name…" : "输入新的主题名称…"}
                      onChange={(event) => setRenameDraft(event.target.value)}
                    />
                    <div className="atlas-rename-actions">
                      <button
                        type="submit"
                        className="atlas-act-btn primary"
                        disabled={patchingNode || renameDraft.trim().length === 0}
                      >
                        {en ? "Save" : "保存"}
                      </button>
                      {selectedNode.renamed ? (
                        <button
                          type="button"
                          className="atlas-act-btn"
                          disabled={patchingNode}
                          onClick={() => void handleSaveRename(selectedNode, null)}
                        >
                          {en ? "Restore original" : "恢复原名"}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="atlas-act-btn"
                        onClick={() => setRenaming(false)}
                      >
                        {en ? "Cancel" : "取消"}
                      </button>
                    </div>
                  </form>
                ) : (
                  <>
                    <h3 className="atlas-focus-title">{selectedNode.label}</h3>
                    {selectedNode.renamed && selectedNode.original_label ? (
                      <p className="atlas-original-name">{text("自动归纳原名", "Original label")} · {selectedNode.original_label}</p>
                    ) : null}
                  </>
                )}

                {selectedNode.summary ? (
                  <p className="atlas-focus-summary">{selectedNode.summary}</p>
                ) : null}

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
                        <span>{selectedNode.pinned ? text("取消钉选", "Unpin") : text("钉选", "Pin")}</span>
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
                          <span>{en ? "Rename" : "重命名"}</span>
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
                        setPresentation("radial");
                        setDrillNodeId(selectedNode.id);
                      }}
                    >
                      <TargetIcon width={13} height={13} />
                      <span>{radial ? text("下钻为中心", "Focus here") : text("在星图中聚焦", "Focus on map")}</span>
                    </button>
                  ) : null}

                  {onAskAboutTopic && selectedNode.kind !== "center" ? (
                    <button
                      type="button"
                      className="atlas-act-btn primary"
                      onClick={() =>
                        onAskAboutTopic(
                          en ? `Summarize key ideas and representative documents about “${selectedNode.label}” in the library.` : `请梳理知识库中与「${selectedNode.label}」主题相关的核心内容、关键脉络与代表文档。`,
                          partitionId || null,
                        )
                      }
                    >
                      {isOwner ? text("围绕此主题提问", "Ask about this topic") : text("在公开对话提问", "Ask in public chat")}
                    </button>
                  ) : null}
                </div>

                {focusDetails.relatedTags.length > 0 ? (
                  <div className="atlas-focus-section">
                    <div className="atlas-focus-sec-title">{en ? "Related tags" : "关联标签"}</div>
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

                {focusDetails.childTopics.length > 0 ? (
                  <div className="atlas-focus-section">
                    <div className="atlas-focus-sec-title">
                      {selectedNode.kind === "center" ? text("一级领域", "Domains") : text("二级专题", "Topics")} ({focusDetails.childTopics.length})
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
                                {topic.pinned && <PinIcon width={14} height={14}/>} {topic.label}
                              </span>
                            </span>
                            <span className="atlas-list-row-count">{topic.doc_count}{text(" 篇", topic.doc_count === 1 ? " doc" : " docs")}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                <div className="atlas-focus-section">
                  <div className="atlas-focus-sec-title">
                    {text("覆盖文档", "Documents")} ({focusDetails.docs.length}) · {text("点击阅读原文", "Click to read")}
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
                              {doc.pinned && <PinIcon width={14} height={14}/>} {doc.label}
                            </span>
                            <span className="atlas-list-row-sub">
                              {doc.partition_name ? `${doc.partition_name} · ` : ""}
                              {doc.rel_path ?? doc.doc_id}
                            </span>
                          </span>
                          {doc.recently_active ? (
                            <span className="atlas-dot recent" title={en ? "Updated recently" : "近期更新"} />
                          ) : null}
                        </button>
                      </li>
                    ))}
                  </ul>
                  {focusDetails.docs.length > 80 ? (
                    <p className="atlas-muted-hint">
                      {en ? "Showing the first 80 documents. Use the atlas search for more." : "仅显示前 80 篇，可用图谱搜索查找更多文档。"}
                    </p>
                  ) : null}
                </div>
              </div>
            )}
          </aside>
        ) : null}

        {/* ==================== BOTTOM FLOATING DOCK ==================== */}
        {hasCanvasData && graph ? (
          <div className="atlas-bottom-dock">
            <div className="atlas-search-wrap">
              <SearchIcon className="atlas-search-icon" width={14} height={14} />
              <input
                type="search"
                className="atlas-search-input"
                value={searchQuery}
                placeholder={en ? "Search topics, docs, #tags…" : "搜索主题、文档或 #标签…"}
                aria-label={en ? "Search the atlas" : "搜索图谱节点"}
                onFocus={() => setSearchOpen(true)}
                onChange={(event) => {
                  setSearchQuery(event.target.value);
                  setSearchOpen(true);
                }}
              />
              {searchOpen && searchQuery.trim().length > 0 ? (
                <div className="atlas-search-popover" role="listbox" aria-label={en ? "Matching nodes" : "节点搜索结果"}>
                  {searchMatches.length === 0 ? (
                    <div className="atlas-search-empty">{en ? "No matching nodes" : "未找到匹配节点"}</div>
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
                        <span className="atlas-search-item-kind">{kindLabel[item.kind]}</span>
                      </button>
                    ))
                  )}
                </div>
              ) : null}
            </div>

            <div className="atlas-dock-sep" />

            <div className="atlas-filter-pills" role="group" aria-label={en ? "Quick filters" : "快捷筛选"}>
              <button
                type="button"
                className={quickFilter === "all" ? "atlas-dock-pill active" : "atlas-dock-pill"}
                onClick={() => setQuickFilter("all")}
              >
                {en ? "All" : "全部"}
              </button>
              <button
                type="button"
                className={quickFilter === "pinned" ? "atlas-dock-pill active" : "atlas-dock-pill"}
                onClick={() => setQuickFilter("pinned")}
              >
                {text("仅钉选", "Pinned")}{graph.stats.pinned > 0 ? ` (${graph.stats.pinned})` : ""}
              </button>
              <button
                type="button"
                className={quickFilter === "recent" ? "atlas-dock-pill active" : "atlas-dock-pill"}
                onClick={() => setQuickFilter("recent")}
              >
                {text("近期活跃", "Recent")}
              </button>
            </div>

            <div className="atlas-dock-sep" />

            <div className="atlas-zoom-bar" role="group" aria-label={en ? "Zoom controls" : "缩放控制"}>
              <button
                type="button"
                className="atlas-zoom-btn"
                title={en ? "Zoom out" : "缩小"}
                onClick={() => controllerRef.current?.zoomBy(0.82)}
              >
                −
              </button>
              <button
                type="button"
                className="atlas-zoom-pct"
                title={en ? "Reset to 100%" : "重置为 100%"}
                onClick={() => controllerRef.current?.setZoomAbsolute(1)}
              >
                {zoomPct}%
              </button>
              <button
                type="button"
                className="atlas-zoom-btn"
                title={en ? "Zoom in" : "放大"}
                onClick={() => controllerRef.current?.zoomBy(1.22)}
              >
                +
              </button>
              <button
                type="button"
                className="atlas-zoom-fit"
                title={en ? "Fit to view" : "自适应居中"}
                onClick={() => controllerRef.current?.fitToScreen(false)}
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
