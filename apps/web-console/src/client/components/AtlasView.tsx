/**
 * Savalet「图谱（Knowledge Atlas）」行星轨道径向知识地图视图（D022）。
 *
 * 视觉与性能架构：
 * - 天体美术体系：在 SVG `<defs>` 中共享 3D 球面光照渐变与 5 套矢量星球纹路模板
 *   （气态条纹 / 子午经纬 / 环形山 / 涡旋气流 / 晶格卫星）+ 真 3D 前后遮挡行星环；
 *   零 `feGaussianBlur` GPU 滤镜、零内联样式，严格兼容 CSP 与 2K/4K 锐度；
 * - 宽轨道带错落排布：各层级天体分布在带纵深的轨道带内，大知识库外层自动密度收敛；
 * - 高性能缓慢运行与引力微扰：独立 `requestAnimationFrame` 循环直接通过 DOM Ref
 *   更新 SVG `transform` 与连线 `d` 属性，**每帧零 React 重渲染**；切后台自动暂停、
 *   悬停天体局部稳停便于点选，并提供「天体运行 / 引力微扰」即时开关。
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
  computeLabelOffset,
  computeRadialAtlasLayout,
  type PositionedAtlasNode,
} from "../lib/atlas-layout.ts";
import {
  computeLiveEdgePath,
  createAtlasPhysicsState,
  stepAtlasPhysics,
  type AtlasPhysicsState,
} from "../lib/atlas-physics.ts";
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
  onBackToChat?: () => void;
  onAskAboutTopic?: (prompt: string, partitionId?: string | null) => void;
  onSummaryLoaded?: (stats: { domains: number; total_docs: number; pending_docs: number }) => void;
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
  center: "中心星核",
  domain: "一级领域 · 主星",
  topic: "核心专题 · 行星",
  document: "具体文档 · 卫星",
  tag: "交叉标签 · 星标",
};

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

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

function planetFillId(item: PositionedAtlasNode): string {
  if (item.node.kind === "center") return "url(#atlas-grad-star-core)";
  if (item.node.kind === "domain") return `url(#atlas-grad-domain-${item.paletteIndex})`;
  if (item.node.kind === "topic") return `url(#atlas-grad-topic-${item.paletteIndex})`;
  return `url(#atlas-grad-doc-${item.paletteIndex})`;
}

/** 共享天体视觉 `<defs>`（单份定义，全画布实例零开销复用，支持浅/深双主题变量）。 */
function CelestialDefs() {
  return (
    <defs>
      <clipPath id="atlas-unit-clip">
        <circle cx="0" cy="0" r="20" />
      </clipPath>

      {/* 中心星核 & 外冕 */}
      <radialGradient id="atlas-grad-star-corona" cx="50%" cy="50%" r="50%">
        <stop offset="0%" className="atlas-stop-corona-in" />
        <stop offset="65%" className="atlas-stop-corona-mid" />
        <stop offset="100%" className="atlas-stop-corona-out" />
      </radialGradient>
      <radialGradient id="atlas-grad-star-core" cx="35%" cy="32%" r="68%">
        <stop offset="0%" className="atlas-stop-star-hi" />
        <stop offset="56%" className="atlas-stop-star-mid" />
        <stop offset="100%" className="atlas-stop-star-lo" />
      </radialGradient>

      {/* L1 主星（3 组低饱和青黛 / 松烟青 / 深海青球面渐变） */}
      <radialGradient id="atlas-grad-domain-0" cx="32%" cy="28%" r="72%">
        <stop offset="0%" className="atlas-stop-d0-hi" />
        <stop offset="55%" className="atlas-stop-d0-mid" />
        <stop offset="100%" className="atlas-stop-d0-lo" />
      </radialGradient>
      <radialGradient id="atlas-grad-domain-1" cx="32%" cy="28%" r="72%">
        <stop offset="0%" className="atlas-stop-d1-hi" />
        <stop offset="55%" className="atlas-stop-d1-mid" />
        <stop offset="100%" className="atlas-stop-d1-lo" />
      </radialGradient>
      <radialGradient id="atlas-grad-domain-2" cx="32%" cy="28%" r="72%">
        <stop offset="0%" className="atlas-stop-d2-hi" />
        <stop offset="55%" className="atlas-stop-d2-mid" />
        <stop offset="100%" className="atlas-stop-d2-lo" />
      </radialGradient>

      {/* L2 专题行星（3 组暖赭 / 琥珀砂 / 陶土金渐变） */}
      <radialGradient id="atlas-grad-topic-0" cx="32%" cy="28%" r="72%">
        <stop offset="0%" className="atlas-stop-t0-hi" />
        <stop offset="55%" className="atlas-stop-t0-mid" />
        <stop offset="100%" className="atlas-stop-t0-lo" />
      </radialGradient>
      <radialGradient id="atlas-grad-topic-1" cx="32%" cy="28%" r="72%">
        <stop offset="0%" className="atlas-stop-t1-hi" />
        <stop offset="55%" className="atlas-stop-t1-mid" />
        <stop offset="100%" className="atlas-stop-t1-lo" />
      </radialGradient>
      <radialGradient id="atlas-grad-topic-2" cx="32%" cy="28%" r="72%">
        <stop offset="0%" className="atlas-stop-t2-hi" />
        <stop offset="55%" className="atlas-stop-t2-mid" />
        <stop offset="100%" className="atlas-stop-t2-lo" />
      </radialGradient>

      {/* L3 文档卫星（3 组深石板蓝 / 暮灰钢 / 冰雾银渐变） */}
      <radialGradient id="atlas-grad-doc-0" cx="32%" cy="28%" r="72%">
        <stop offset="0%" className="atlas-stop-s0-hi" />
        <stop offset="58%" className="atlas-stop-s0-mid" />
        <stop offset="100%" className="atlas-stop-s0-lo" />
      </radialGradient>
      <radialGradient id="atlas-grad-doc-1" cx="32%" cy="28%" r="72%">
        <stop offset="0%" className="atlas-stop-s1-hi" />
        <stop offset="58%" className="atlas-stop-s1-mid" />
        <stop offset="100%" className="atlas-stop-s1-lo" />
      </radialGradient>
      <radialGradient id="atlas-grad-doc-2" cx="32%" cy="28%" r="72%">
        <stop offset="0%" className="atlas-stop-s2-hi" />
        <stop offset="58%" className="atlas-stop-s2-mid" />
        <stop offset="100%" className="atlas-stop-s2-lo" />
      </radialGradient>

      {/* 通用 3D 球面明暗交界与高光覆层 */}
      <radialGradient id="atlas-grad-sphere-shade" cx="30%" cy="26%" r="74%">
        <stop offset="0%" className="atlas-stop-spec-hi" />
        <stop offset="46%" className="atlas-stop-spec-mid" />
        <stop offset="100%" className="atlas-stop-spec-lo" />
      </radialGradient>

      {/* 纹路 1：气态条纹巨行星（木星云带 + 气旋眼） */}
      <g id="atlas-tex-bands" clipPath="url(#atlas-unit-clip)">
        <g transform="rotate(-18)">
          <path d="M -24 -11 Q 0 -14 24 -10 L 24 -5 Q 0 -8 -24 -6 Z" className="atlas-tex-light" />
          <path d="M -24 -2 Q 0 -5 24 -1 L 24 4 Q 0 1 -24 3 Z" className="atlas-tex-dark" />
          <path d="M -24 7 Q 0 5 24 8 L 24 12 Q 0 10 -24 11 Z" className="atlas-tex-light" />
          <ellipse cx="6" cy="5.5" rx="4.2" ry="2.2" className="atlas-tex-storm" />
        </g>
        <circle cx="0" cy="0" r="20" fill="url(#atlas-grad-sphere-shade)" />
      </g>

      {/* 纹路 2：星仪经纬球（新瑞士天文测绘感） */}
      <g id="atlas-tex-meridian" clipPath="url(#atlas-unit-clip)">
        <g transform="rotate(-14)">
          <ellipse cx="0" cy="0" rx="9" ry="20" className="atlas-tex-line" />
          <ellipse cx="0" cy="0" rx="16" ry="20" className="atlas-tex-line" />
          <path d="M -21 -7 Q 0 -4 21 -7" className="atlas-tex-line" />
          <path d="M -22 1 Q 0 4 22 1" className="atlas-tex-line-strong" />
          <path d="M -20 9 Q 0 12 20 9" className="atlas-tex-line" />
        </g>
        <circle cx="0" cy="0" r="20" fill="url(#atlas-grad-sphere-shade)" />
      </g>

      {/* 纹路 3：环形山岩质行星（月海 + 大小陨石坑） */}
      <g id="atlas-tex-craters" clipPath="url(#atlas-unit-clip)">
        <path d="M -18 -4 Q -6 -12 4 -4 Q 10 3 2 11 Q -10 14 -18 4 Z" className="atlas-tex-dark" />
        <circle cx="-6" cy="-5" r="4.4" className="atlas-tex-crater" />
        <circle cx="6.5" cy="4.5" r="3.6" className="atlas-tex-crater" />
        <circle cx="3" cy="-9.5" r="2.2" className="atlas-tex-crater" />
        <circle cx="-8.5" cy="8" r="2.6" className="atlas-tex-crater" />
        <circle cx="0" cy="0" r="20" fill="url(#atlas-grad-sphere-shade)" />
      </g>

      {/* 纹路 4：涡旋海洋大气星（流体曲线 + 极冠） */}
      <g id="atlas-tex-swirl" clipPath="url(#atlas-unit-clip)">
        <path d="M -22 -14 Q 0 -10 22 -15 L 22 -22 L -22 -22 Z" className="atlas-tex-light" />
        <path d="M -22 -3 C -9 -10, 6 4, 22 -4" className="atlas-tex-swirl-stroke" />
        <path d="M -22 6 C -6 -2, 8 12, 22 4" className="atlas-tex-swirl-stroke" />
        <path d="M -16 14 Q 2 9 18 15" className="atlas-tex-line" />
        <circle cx="0" cy="0" r="20" fill="url(#atlas-grad-sphere-shade)" />
      </g>

      {/* 纹路 5：卫星 / 小行星（简洁弧脊 + 亮斑） */}
      <g id="atlas-tex-satellite" clipPath="url(#atlas-unit-clip)">
        <path d="M -18 4 Q -2 -6 18 2" className="atlas-tex-line" />
        <circle cx="-5.5" cy="-5" r="3.2" className="atlas-tex-crater" />
        <circle cx="6" cy="5.5" r="2.2" className="atlas-tex-crater" />
        <circle cx="0" cy="0" r="20" fill="url(#atlas-grad-sphere-shade)" />
      </g>
    </defs>
  );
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

  // ---------- 画布与动力学交互状态 ----------
  const [drillNodeId, setDrillNodeId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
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

  // ---------- 零重渲染 rAF 物理 DOM Ref ----------
  const physicsRef = useRef<AtlasPhysicsState | null>(null);
  const nodeElsRef = useRef<Map<string, SVGGElement>>(new Map());
  const labelElsRef = useRef<Map<string, SVGTextElement>>(new Map());
  const edgeElsRef = useRef<Map<string, SVGPathElement>>(new Map());
  const liveOptsRef = useRef({
    gravityEnabled: true,
    hoveredId: null as string | null,
    selectedId: null as string | null,
    showHierarchyEdges: true,
    showTagEdges: true,
  });

  // ---------- 人工编辑（仅主人）与文档阅读 ----------
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [patchingNode, setPatchingNode] = useState(false);
  const [reader, setReader] = useState<DocReaderState | null>(null);

  useEffect(() => {
    liveOptsRef.current = {
      gravityEnabled,
      hoveredId,
      selectedId,
      showHierarchyEdges,
      showTagEdges,
    };
  }, [gravityEnabled, hoveredId, selectedId, showHierarchyEdges, showTagEdges]);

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

  const isCompiling = Boolean(graph?.sync.compiling);
  useEffect(() => {
    if (!isOwner || !isCompiling) return;
    const timer = window.setInterval(() => {
      void loadAtlas({ silent: true, autoSync: false });
    }, 2400);
    return () => window.clearInterval(timer);
  }, [isOwner, isCompiling, loadAtlas]);

  // ---------- 错落宽轨道带布局 ----------
  const layout = useMemo(() => {
    if (!graph) return null;
    return computeRadialAtlasLayout(graph, { drillNodeId });
  }, [graph, drillNodeId]);

  // 初始化物理引擎状态
  useEffect(() => {
    if (!layout) {
      physicsRef.current = null;
      return;
    }
    physicsRef.current = createAtlasPhysicsState(layout);
  }, [layout]);

  // 零 React 重渲染的高性能 rAF 轨道运行与引力微扰循环
  useEffect(() => {
    if (!layout || !motionEnabled) return;
    let rafId = 0;
    let lastTs = performance.now();
    let frameCounter = 0;

    const tick = (nowTs: number) => {
      rafId = window.requestAnimationFrame(tick);
      if (document.hidden) {
        lastTs = nowTs;
        return;
      }
      const state = physicsRef.current;
      if (!state) return;

      const dt = (nowTs - lastTs) / 1000;
      lastTs = nowTs;
      frameCounter += 1;

      const opts = liveOptsRef.current;
      stepAtlasPhysics(state, dt, {
        gravityEnabled: opts.gravityEnabled,
        hoveredId: opts.hoveredId,
        pinnedFocusId: opts.selectedId,
      });

      const nodeEls = nodeElsRef.current;
      const labelEls = labelElsRef.current;
      const shouldUpdateLabelAnchor = frameCounter % 18 === 0;

      for (let i = 0; i < state.bodies.length; i += 1) {
        const body = state.bodies[i]!;
        if (body.visualRing === 0) continue;
        const gEl = nodeEls.get(body.id);
        if (gEl) {
          gEl.setAttribute("transform", `translate(${body.x.toFixed(2)}, ${body.y.toFixed(2)})`);
        }
        if (shouldUpdateLabelAnchor) {
          const textEl = labelEls.get(body.id);
          const layoutItem = layout.nodeById.get(body.id);
          if (textEl && layoutItem) {
            const ang = Math.atan2(body.y, body.x);
            const nextOffset = computeLabelOffset(
              ang,
              layoutItem.radius,
              layoutItem.visualRing,
              layoutItem.hasRing,
            );
            textEl.setAttribute("x", String(nextOffset.labelDx));
            textEl.setAttribute("y", String(nextOffset.labelDy));
            textEl.setAttribute("text-anchor", nextOffset.labelAnchor);
          }
        }
      }

      const edgeEls = edgeElsRef.current;
      for (let k = 0; k < state.links.length; k += 1) {
        const link = state.links[k]!;
        if (link.kind === "hierarchy" && !opts.showHierarchyEdges) continue;
        if (link.kind === "tag" && !opts.showTagEdges) continue;
        const pathEl = edgeEls.get(link.edgeId);
        if (!pathEl) continue;
        const d = computeLiveEdgePath(link, state.bodies);
        if (d) pathEl.setAttribute("d", d);
      }
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [layout, motionEnabled]);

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
      const phys = physicsRef.current;
      const bodyIdx = phys?.indexById.get(node.id);
      const liveBody = bodyIdx !== undefined ? phys?.bodies[bodyIdx] : undefined;
      if (liveBody) {
        setPan({ x: Math.round(-liveBody.x * 0.55), y: Math.round(-liveBody.y * 0.55) });
        return;
      }
      const pos = layout?.nodeById.get(node.id);
      if (pos) {
        setPan({ x: Math.round(-pos.x * 0.55), y: Math.round(-pos.y * 0.55) });
      } else if (node.kind === "document" && node.parent_id) {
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

  const bounds = layout?.boundsRadius ?? 580;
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

      {/* ==================== INLINE STATUS STRIP ==================== */}
      {error ? <div className="atlas-inline-strip error">{error}</div> : null}

      {isOwner && graph?.sync.degraded && mode !== "structure" ? (
        <div className="atlas-inline-strip info">
          <span>
            {graph.sync.degraded_reason ||
              "当前展示零成本确定性主题聚类，可在设置中配置模型后点击「重新归纳」升级语义图谱。"}
          </span>
        </div>
      ) : null}

      {/* ==================== CELESTIAL ORBITAL CANVAS ==================== */}
      <div className="atlas-canvas-wrap">
        {loading && !graph ? (
          <div className="atlas-empty-state">
            <div className="atlas-spinner" aria-hidden="true" />
            <p className="atlas-empty-title">正在绘制星轨知识地图…</p>
            <p className="atlas-empty-sub">正在读取已索引目录结构与天体轨道坐标</p>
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
            aria-label="行星轨道层次知识地图画布"
            onPointerDown={onCanvasPointerDown}
            onPointerMove={onCanvasPointerMove}
            onPointerUp={onCanvasPointerUp}
            onPointerCancel={onCanvasPointerUp}
            onWheel={onCanvasWheel}
          >
            <CelestialDefs />

            <g transform={transformValue}>
              {/* 0. 静态天文观测微星尘（零动画开销） */}
              <g className="atlas-stardust-layer" aria-hidden="true">
                {layout.starDust.map((pt, idx) => (
                  <circle
                    key={`sd-${idx}`}
                    cx={pt.x}
                    cy={pt.y}
                    r={pt.r}
                    className={pt.bright ? "atlas-stardust bright" : "atlas-stardust"}
                  />
                ))}
              </g>

              {/* 1. 中心星核外冕 + 宽轨道带双边界与主虚线轨道 */}
              <circle cx={0} cy={0} r={54} fill="url(#atlas-grad-star-corona)" className="atlas-star-corona" />
              <circle cx={0} cy={0} r={44} className="atlas-orbit-core" />
              <g className="atlas-astrolabe-ticks" aria-hidden="true">
                <line x1="0" y1="-54" x2="0" y2="-46" className="atlas-tick-line" />
                <line x1="0" y1="46" x2="0" y2="54" className="atlas-tick-line" />
                <line x1="-54" y1="0" x2="-46" y2="0" className="atlas-tick-line" />
                <line x1="46" y1="0" x2="54" y2="0" className="atlas-tick-line" />
              </g>

              {layout.orbits.map((orbit) => (
                <g key={`orbit-${orbit.ring}`} className="atlas-orbit-group">
                  <circle cx={0} cy={0} r={orbit.bandMin} className="atlas-orbit-band-edge" />
                  <circle cx={0} cy={0} r={orbit.bandMax} className="atlas-orbit-band-edge" />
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

              {/* 2. 引力与层级弧形轨道连线（DOM Ref 实时驱动） */}
              <g className="atlas-edges-layer">
                {layout.edges.map(({ edge, path }) => {
                  if (edge.kind === "hierarchy" && !showHierarchyEdges) return null;
                  if (edge.kind === "tag" && !showTagEdges) return null;
                  const srcActive =
                    !focusedIds || (focusedIds.has(edge.source) && focusedIds.has(edge.target));
                  const edgeCls = [
                    "atlas-edge",
                    edge.kind === "tag" ? "edge-tag" : "edge-hierarchy",
                    focusedIds ? (srcActive ? "active" : "dimmed") : "",
                  ]
                    .filter(Boolean)
                    .join(" ");
                  return (
                    <path
                      key={edge.id}
                      ref={(el) => {
                        if (el) edgeElsRef.current.set(edge.id, el);
                        else edgeElsRef.current.delete(edge.id);
                      }}
                      d={path}
                      className={edgeCls}
                    />
                  );
                })}
              </g>

              {/* 3. 天体行星层（共享 `<use>` 星球纹路 + 真 3D 行星环 + DOM Ref 零重渲染运动） */}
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
                      (zoom >= 1.38 && emphasized);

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

                    const unitScale = (item.radius / 20).toFixed(3);
                    const ringRx = Math.round(item.radius * 1.72 * 10) / 10;
                    const ringRy = Math.round(item.radius * 0.48 * 10) / 10;

                    return (
                      <g
                        key={n.id}
                        ref={(el) => {
                          if (el) nodeElsRef.current.set(n.id, el);
                          else nodeElsRef.current.delete(n.id);
                        }}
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

                        {/* 钉选 / 选中 / 近期活跃星环光晕 */}
                        {n.pinned || isSelected ? (
                          <circle
                            cx={0}
                            cy={0}
                            r={item.radius + (item.hasRing ? 7 : 5)}
                            className={
                              isSelected ? "atlas-node-halo selected" : "atlas-node-halo pinned"
                            }
                          />
                        ) : null}

                        {highlightRecent && n.recently_active ? (
                          <circle
                            cx={0}
                            cy={0}
                            r={item.radius + (item.hasRing ? 10 : 8)}
                            className="atlas-node-halo recent"
                          />
                        ) : null}

                        {n.kind === "tag" ? (
                          /* L4 外环：星仪菱形星标 */
                          <g className="atlas-tag-reticle">
                            <polygon
                              points="0,-6.8 6.8,0 0,6.8 -6.8,0"
                              className="atlas-tag-diamond"
                            />
                            <circle cx={0} cy={0} r={1.8} className="atlas-tag-core" />
                          </g>
                        ) : n.kind === "center" ? (
                          /* L0 中心：恒星星核 + 精密经纬十字 */
                          <g className="atlas-center-star">
                            <circle
                              cx={0}
                              cy={0}
                              r={item.radius}
                              fill={planetFillId(item)}
                              className="atlas-planet-rim kind-center"
                            />
                            <g transform={`scale(${unitScale})`}>
                              <use href="#atlas-tex-meridian" />
                            </g>
                            <circle cx={0} cy={0} r={5.5} className="atlas-center-core" />
                          </g>
                        ) : (
                          /* L1 / L2 / L3：带纹理的 3D 星球 + 前后遮挡行星环 */
                          <g className="atlas-planet-body">
                            {/* 行星环后半弧（被星球遮挡） */}
                            {item.hasRing ? (
                              <path
                                d={`M ${-ringRx} 0 A ${ringRx} ${ringRy} 0 0 1 ${ringRx} 0`}
                                transform={`rotate(${item.ringTiltDeg})`}
                                className={`atlas-planet-ring-back kind-${n.kind}`}
                              />
                            ) : null}

                            {/* 3D 球面底色 */}
                            <circle
                              cx={0}
                              cy={0}
                              r={item.radius}
                              fill={planetFillId(item)}
                              className={`atlas-planet-rim kind-${n.kind}`}
                            />

                            {/* 矢量星球表面纹路（共享 <defs> 复用） */}
                            <g transform={`scale(${unitScale})`}>
                              <use href={`#atlas-tex-${item.texture}`} />
                            </g>

                            {/* 行星环前半弧（环绕在星球前方，构成真 3D 纵深） */}
                            {item.hasRing ? (
                              <path
                                d={`M ${ringRx} 0 A ${ringRx} ${ringRy} 0 0 1 ${-ringRx} 0`}
                                transform={`rotate(${item.ringTiltDeg})`}
                                className={`atlas-planet-ring-front kind-${n.kind}`}
                              />
                            ) : null}
                          </g>
                        )}

                        {/* 专题未展开卫星聚合计数角标 */}
                        {item.hiddenChildCount > 0 ? (
                          <g
                            transform={`translate(${(item.radius + 7).toFixed(1)}, ${(-item.radius - 2).toFixed(1)})`}
                            className="atlas-more-pill-g"
                          >
                            <rect
                              x={-11}
                              y={-7}
                              width={22}
                              height={14}
                              rx={7}
                              className="atlas-more-pill-bg"
                            />
                            <text
                              x={0}
                              y={3.2}
                              textAnchor="middle"
                              className="atlas-node-more-badge"
                            >
                              +{item.hiddenChildCount}
                            </text>
                          </g>
                        ) : null}

                        {/* 天体铭文标签（可直接点击） */}
                        {showLabel ? (
                          <text
                            ref={(el) => {
                              if (el) labelElsRef.current.set(n.id, el);
                              else labelElsRef.current.delete(n.id);
                            }}
                            x={item.labelDx}
                            y={item.labelDy}
                            textAnchor={item.labelAnchor}
                            className={`atlas-node-label kind-${n.kind}`}
                          >
                            {n.pinned
                              ? `★ ${truncateLabel(n.label, n.kind === "domain" ? 14 : 18)}`
                              : truncateLabel(n.label, n.kind === "domain" ? 14 : 18)}
                          </text>
                        ) : null}
                      </g>
                    );
                  })}
              </g>
            </g>
          </svg>
        ) : null}

        {/* ==================== TOP-LEFT LEGEND & MOTION CONTROLS ==================== */}
        {graph && graph.stats.total_docs > 0 ? (
          <aside className="atlas-legend-card" aria-label="星图图例与运行控制">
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

            {layout && layout.hiddenDocsTotal > 0 ? (
              <div className="atlas-density-note">
                全景精选展示，其余 {layout.hiddenDocsTotal} 篇归于专题 `+N` 卫星簇
              </div>
            ) : null}

            <div className="atlas-legend-divider" />

            <div className="atlas-toggle-list">
              <label className="atlas-check-row">
                <input
                  type="checkbox"
                  checked={motionEnabled}
                  onChange={(event) => setMotionEnabled(event.target.checked)}
                />
                <span>轨道缓行</span>
              </label>
              <label className="atlas-check-row">
                <input
                  type="checkbox"
                  checked={gravityEnabled}
                  disabled={!motionEnabled}
                  onChange={(event) => setGravityEnabled(event.target.checked)}
                />
                <span>关联引力</span>
              </label>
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
