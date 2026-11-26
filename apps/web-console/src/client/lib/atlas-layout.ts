import type { AtlasEdge, AtlasGraph, AtlasNode } from "./types.ts";

/**
 * 确定性径向同心圆扇区布局算法（Radial Sector Tree）。
 *
 * 特点：
 * - 越接近圆心层级越高：L0 圆心 → L1 一级领域/分区 → L2 二级专题 → L3 文档 → L4 外环交叉标签；
 * - 同一子树分配连续扇角，连线极少交叉且每次打开坐标稳定，形成空间记忆；
 * - 支持任意 L1 / L2 节点下钻为新圆心，以及大知识库全景视口收敛（优先保留钉选与近期活跃节点）；
 * - 纯数学计算，零 DOM / 零内联 style 依赖，天然兼容严格 CSP 与单元测试。
 */

export interface PositionedAtlasNode {
  node: AtlasNode;
  x: number;
  y: number;
  angle: number;
  orbit: number;
  radius: number;
  visualRing: 0 | 1 | 2 | 3 | 4;
  labelX: number;
  labelY: number;
  labelAnchor: "start" | "middle" | "end";
  showLabelByDefault: boolean;
  /** 若该专题在全景态有被折叠的尾部文档，记录隐藏数量以便展示角标。 */
  hiddenChildCount: number;
}

export interface PositionedAtlasEdge {
  edge: AtlasEdge;
  path: string;
}

export interface OrbitRingSpec {
  ring: 1 | 2 | 3 | 4;
  radius: number;
  code: string;
  label: string;
}

export interface RadialAtlasLayout {
  centerNodeId: string;
  nodes: PositionedAtlasNode[];
  nodeById: Map<string, PositionedAtlasNode>;
  edges: PositionedAtlasEdge[];
  orbits: OrbitRingSpec[];
  boundsRadius: number;
  hiddenDocsTotal: number;
}

const FULL_CIRCLE = Math.PI * 2;
/** 在 12 点钟方向预留极窄的纵轴刻度走廊，让同心圆轨道标签（DOMAIN/TOPIC/DOCUMENT/TAGS）绝不与顶部节点重叠。 */
const AXIS_CORRIDOR = 0.22;
const START_ANGLE = -Math.PI / 2 + AXIS_CORRIDOR * 0.5;
const USABLE_CIRCLE = FULL_CIRCLE - AXIS_CORRIDOR;
const MAX_PANORAMA_DOCS = 128;

export const DEFAULT_ORBITS: readonly OrbitRingSpec[] = [
  { ring: 1, radius: 138, code: "DOMAIN", label: "一级领域" },
  { ring: 2, radius: 262, code: "TOPIC", label: "核心专题" },
  { ring: 3, radius: 386, code: "DOCUMENT", label: "具体文档" },
  { ring: 4, radius: 492, code: "TAGS", label: "交叉标签" },
];

function polarToCartesian(radius: number, angle: number): { x: number; y: number } {
  return {
    x: Math.round(Math.cos(angle) * radius * 100) / 100,
    y: Math.round(Math.sin(angle) * radius * 100) / 100,
  };
}

function labelPlacement(
  x: number,
  y: number,
  angle: number,
  nodeRadius: number,
  visualRing: number,
): { labelX: number; labelY: number; labelAnchor: "start" | "middle" | "end" } {
  if (visualRing === 0) {
    return { labelX: 0, labelY: nodeRadius + 22, labelAnchor: "middle" };
  }
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const offset = nodeRadius + (visualRing === 1 ? 12 : visualRing === 4 ? 10 : 9);
  if (Math.abs(cos) < 0.22) {
    return {
      labelX: x,
      labelY: y + (sin >= 0 ? offset + 6 : -offset),
      labelAnchor: "middle",
    };
  }
  return {
    labelX: Math.round((x + (cos >= 0 ? offset : -offset)) * 100) / 100,
    labelY: Math.round((y + 4) * 100) / 100,
    labelAnchor: cos >= 0 ? "start" : "end",
  };
}

function radiusForNode(node: AtlasNode, visualRing: number): number {
  if (visualRing === 0) return 18;
  if (visualRing === 1) {
    return Math.round(Math.min(18, Math.max(9.5, 8.5 + Math.sqrt(Math.max(1, node.doc_count)) * 2.1)) * 10) / 10;
  }
  if (visualRing === 2) {
    return Math.round(Math.min(12.5, Math.max(6.8, 6 + Math.sqrt(Math.max(1, node.doc_count)) * 1.45)) * 10) / 10;
  }
  if (visualRing === 3) {
    return node.pinned ? 6.6 : 4.8;
  }
  return 5.4;
}

function curvedHierarchyPath(
  source: PositionedAtlasNode,
  target: PositionedAtlasNode,
): string {
  const dx = target.x - source.x;
  const dy = target.y - source.y;
  if (source.visualRing === 0) {
    // 从圆心放射出极轻微的优雅弧度
    const midX = source.x + dx * 0.5;
    const midY = source.y + dy * 0.5;
    const perpX = -dy * 0.06;
    const perpY = dx * 0.06;
    return `M ${source.x} ${source.y} Q ${(midX + perpX).toFixed(1)} ${(midY + perpY).toFixed(1)} ${target.x} ${target.y}`;
  }
  // 层级间径向控制点（沿父节点半径方向先外延再收向子节点）
  const ctrlR = (source.orbit + target.orbit) * 0.5;
  const midAngle = source.angle + normalizeDeltaAngle(target.angle - source.angle) * 0.35;
  const ctrl = polarToCartesian(ctrlR, midAngle);
  return `M ${source.x} ${source.y} Q ${ctrl.x} ${ctrl.y} ${target.x} ${target.y}`;
}

function curvedTagPath(
  source: PositionedAtlasNode,
  target: PositionedAtlasNode,
): string {
  // 标签连线向内微弧，类似建筑图纸的跨轨道连线
  const mx = (source.x + target.x) * 0.44;
  const my = (source.y + target.y) * 0.44;
  return `M ${source.x} ${source.y} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${target.x} ${target.y}`;
}

function normalizeDeltaAngle(delta: number): number {
  let d = delta;
  while (d > Math.PI) d -= FULL_CIRCLE;
  while (d < -Math.PI) d += FULL_CIRCLE;
  return d;
}

function docPriorityScore(doc: AtlasNode): number {
  let score = 0;
  if (doc.pinned) score += 1000;
  if (doc.recently_active) score += 200;
  if (doc.source_updated_at) {
    const ts = Date.parse(doc.source_updated_at);
    if (!Number.isNaN(ts)) score += ts / 1e12;
  }
  return score;
}

/**
 * 角度环形防碰撞松弛：确保外环 `#tag` 节点之间保留最小夹角间距，避免文字叠压。
 */
function relaxAngles(items: Array<{ id: string; angle: number }>, minGap: number): Map<string, number> {
  if (items.length === 0) return new Map();
  const sorted = items
    .map((item) => {
      let a = item.angle;
      while (a < 0) a += FULL_CIRCLE;
      while (a >= FULL_CIRCLE) a -= FULL_CIRCLE;
      return { id: item.id, angle: a };
    })
    .sort((a, b) => a.angle - b.angle);

  const effectiveGap = Math.min(minGap, (FULL_CIRCLE * 0.88) / sorted.length);
  for (let pass = 0; pass < 6; pass += 1) {
    for (let i = 0; i < sorted.length; i += 1) {
      const cur = sorted[i]!;
      const next = sorted[(i + 1) % sorted.length]!;
      let diff = next.angle - cur.angle;
      if (i === sorted.length - 1) diff += FULL_CIRCLE;
      if (diff < effectiveGap) {
        const push = (effectiveGap - diff) * 0.5;
        cur.angle = (cur.angle - push + FULL_CIRCLE) % FULL_CIRCLE;
        next.angle = (next.angle + push) % FULL_CIRCLE;
      }
    }
  }
  return new Map(sorted.map((s) => [s.id, s.angle]));
}

export function computeRadialAtlasLayout(
  graph: AtlasGraph,
  options: {
    drillNodeId?: string | null;
    maxPanoramaDocs?: number;
  } = {},
): RadialAtlasLayout {
  const maxDocs = options.maxPanoramaDocs ?? MAX_PANORAMA_DOCS;
  const allById = new Map(graph.nodes.map((n) => [n.id, n]));
  const childrenByParent = new Map<string, AtlasNode[]>();
  for (const node of graph.nodes) {
    if (!node.parent_id) continue;
    const list = childrenByParent.get(node.parent_id) ?? [];
    list.push(node);
    childrenByParent.set(node.parent_id, list);
  }

  // 按钉选优先 -> 权重降序 -> 名称排序，确保空间位置确定稳定
  for (const list of childrenByParent.values()) {
    list.sort(
      (a, b) =>
        (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) ||
        b.doc_count - a.doc_count ||
        a.label.localeCompare(b.label),
    );
  }

  const requestedDrill = options.drillNodeId ? allById.get(options.drillNodeId) ?? null : null;
  const drillRoot =
    requestedDrill && (requestedDrill.kind === "domain" || requestedDrill.kind === "topic")
      ? requestedDrill
      : null;

  const centerNode = drillRoot ?? allById.get(graph.center_id) ?? graph.nodes[0];
  if (!centerNode) {
    return {
      centerNodeId: graph.center_id,
      nodes: [],
      nodeById: new Map(),
      edges: [],
      orbits: [...DEFAULT_ORBITS],
      boundsRadius: 540,
      hiddenDocsTotal: 0,
    };
  }

  const positioned: PositionedAtlasNode[] = [];
  const nodeById = new Map<string, PositionedAtlasNode>();
  let hiddenDocsTotal = 0;

  const addNode = (
    node: AtlasNode,
    visualRing: 0 | 1 | 2 | 3 | 4,
    orbit: number,
    angle: number,
    showLabelByDefault: boolean,
    hiddenChildCount = 0,
  ): PositionedAtlasNode => {
    const pos = visualRing === 0 ? { x: 0, y: 0 } : polarToCartesian(orbit, angle);
    const radius = radiusForNode(node, visualRing);
    const label = labelPlacement(pos.x, pos.y, angle, radius, visualRing);
    const entry: PositionedAtlasNode = {
      node,
      x: pos.x,
      y: pos.y,
      angle,
      orbit,
      radius,
      visualRing,
      ...label,
      showLabelByDefault: showLabelByDefault || node.pinned,
      hiddenChildCount,
    };
    positioned.push(entry);
    nodeById.set(node.id, entry);
    return entry;
  };

  addNode(centerNode, 0, 0, START_ANGLE, true);

  let orbits: OrbitRingSpec[];
  if (drillRoot && drillRoot.kind === "topic") {
    // 专题下钻：圆心=专题，环1/2=全部文档，环3=关联标签
    orbits = [
      { ring: 1, radius: 190, code: "DOCUMENT", label: "专题文档" },
      { ring: 3, radius: 340, code: "TAGS", label: "交叉标签" },
    ];
    const docs = childrenByParent.get(drillRoot.id) ?? [];
    const step = docs.length > 0 ? USABLE_CIRCLE / docs.length : USABLE_CIRCLE;
    docs.forEach((doc, idx) => {
      const angle = START_ANGLE + (idx + 0.5) * step;
      const stagger = docs.length > 14 ? (idx % 2 === 0 ? -24 : 24) : 0;
      addNode(doc, 3, 190 + stagger, angle, docs.length <= 24 || doc.pinned);
    });
  } else if (drillRoot && drillRoot.kind === "domain") {
    // 领域下钻：圆心=领域，环1=专题，环2=全部文档，环3=关联标签
    orbits = [
      { ring: 1, radius: 152, code: "TOPIC", label: "核心专题" },
      { ring: 2, radius: 300, code: "DOCUMENT", label: "专题文档" },
      { ring: 4, radius: 424, code: "TAGS", label: "交叉标签" },
    ];
    const topics = childrenByParent.get(drillRoot.id) ?? [];
    const weights = topics.map((t) => Math.max(1.2, Math.sqrt(Math.max(1, t.doc_count))));
    const totalW = weights.reduce((a, b) => a + b, 0) || 1;
    let cursor = START_ANGLE;
    topics.forEach((topic, idx) => {
      const span = (weights[idx]! / totalW) * USABLE_CIRCLE;
      const mid = cursor + span * 0.5;
      addNode(topic, 2, 152, mid, true);

      const docs = childrenByParent.get(topic.id) ?? [];
      const pad = Math.min(span * 0.14, 0.14);
      const usable = Math.max(0.08, span - pad * 2);
      docs.forEach((doc, dIdx) => {
        const ratio = docs.length === 1 ? 0.5 : dIdx / (docs.length - 1);
        const angle = cursor + pad + ratio * usable;
        const stagger = docs.length > 6 ? (dIdx % 2 === 0 ? -18 : 18) : 0;
        addNode(doc, 3, 300 + stagger, angle, docs.length <= 16 || doc.pinned);
      });
      cursor += span;
    });
  } else {
    // 标准 4 环全景布局
    orbits = [...DEFAULT_ORBITS];
    const domains = childrenByParent.get(centerNode.id) ?? [];
    const domainWeights = domains.map((d) => {
      const topicCount = (childrenByParent.get(d.id) ?? []).length;
      return Math.max(1.6, Math.sqrt(Math.max(1, d.doc_count)) + topicCount * 0.45);
    });
    const totalDomainWeight = domainWeights.reduce((a, b) => a + b, 0) || 1;

    // 决定大知识库中全景可见的 L3 文档白名单（钉选与近期活跃绝对保留）
    const allTopics = domains.flatMap((d) => childrenByParent.get(d.id) ?? []);
    const totalDocs = allTopics.reduce((acc, t) => acc + (childrenByParent.get(t.id)?.length ?? 0), 0);
    const visibleDocIds = new Set<string>();
    if (totalDocs <= maxDocs) {
      for (const t of allTopics) {
        for (const doc of childrenByParent.get(t.id) ?? []) visibleDocIds.add(doc.id);
      }
    } else {
      // 每个专题先保底分配名额，再按优先级填满 maxDocs
      const remainingPool: AtlasNode[] = [];
      const perTopicFloor = Math.max(1, Math.min(3, Math.floor(maxDocs / Math.max(1, allTopics.length))));
      for (const t of allTopics) {
        const docs = [...(childrenByParent.get(t.id) ?? [])].sort(
          (a, b) => docPriorityScore(b) - docPriorityScore(a),
        );
        docs.forEach((doc, idx) => {
          if (doc.pinned || idx < perTopicFloor) visibleDocIds.add(doc.id);
          else remainingPool.push(doc);
        });
      }
      remainingPool.sort((a, b) => docPriorityScore(b) - docPriorityScore(a));
      for (const doc of remainingPool) {
        if (visibleDocIds.size >= maxDocs) break;
        visibleDocIds.add(doc.id);
      }
    }

    let domainCursor = START_ANGLE;
    domains.forEach((domain, dIdx) => {
      const domainSpan = (domainWeights[dIdx]! / totalDomainWeight) * USABLE_CIRCLE;
      const domainMid = domainCursor + domainSpan * 0.5;
      addNode(domain, 1, 138, domainMid, true);

      const topics = childrenByParent.get(domain.id) ?? [];
      const topicWeights = topics.map((t) => Math.max(1, Math.sqrt(Math.max(1, t.doc_count))));
      const totalTopicW = topicWeights.reduce((a, b) => a + b, 0) || 1;
      const domainGap = domains.length > 1 ? Math.min(0.14, domainSpan * 0.1) : 0;
      let topicCursor = domainCursor + domainGap * 0.5;
      const usableDomainSpan = Math.max(0.12, domainSpan - domainGap);

      topics.forEach((topic, tIdx) => {
        const topicSpan = (topicWeights[tIdx]! / totalTopicW) * usableDomainSpan;
        const topicMid = topicCursor + topicSpan * 0.5;
        const allTopicDocs = childrenByParent.get(topic.id) ?? [];
        const shownDocs = allTopicDocs.filter((doc) => visibleDocIds.has(doc.id));
        const hiddenCount = Math.max(0, allTopicDocs.length - shownDocs.length);
        hiddenDocsTotal += hiddenCount;

        const topicJitter = topics.length > 4 ? (tIdx % 2 === 0 ? -12 : 12) : 0;
        addNode(topic, 2, 262 + topicJitter, topicMid, allTopics.length <= 26, hiddenCount);

        const docPad = Math.min(0.08, topicSpan * 0.12);
        const docSpan = Math.max(0.04, topicSpan - docPad * 2);
        shownDocs.forEach((doc, idx) => {
          const ratio = shownDocs.length === 1 ? 0.5 : idx / (shownDocs.length - 1);
          const angle = topicCursor + docPad + ratio * docSpan;
          const docStagger = shownDocs.length > 4 ? (idx % 2 === 0 ? -17 : 17) : 0;
          addNode(doc, 3, 386 + docStagger, angle, totalDocs <= 22 || doc.pinned);
        });

        topicCursor += topicSpan;
      });

      domainCursor += domainSpan;
    });
  }

  // 最外环（L4）：放置与当前可见文档相关联的交叉标签，用圆均值角度 + 防重叠松弛
  const tagRingRadius = orbits[orbits.length - 1]?.radius ?? 492;
  const tagNodes = graph.nodes.filter((n) => n.kind === "tag");
  const tagAngles: Array<{ id: string; angle: number; node: AtlasNode }> = [];

  for (const tag of tagNodes) {
    const linkedDocs: PositionedAtlasNode[] = [];
    for (const edge of graph.edges) {
      if (edge.kind !== "tag") continue;
      if (edge.target === tag.id) {
        const src = nodeById.get(edge.source);
        if (src) linkedDocs.push(src);
      } else if (edge.source === tag.id) {
        const dst = nodeById.get(edge.target);
        if (dst) linkedDocs.push(dst);
      }
    }
    if (linkedDocs.length === 0) continue;
    let sumCos = 0;
    let sumSin = 0;
    for (const doc of linkedDocs) {
      sumCos += Math.cos(doc.angle);
      sumSin += Math.sin(doc.angle);
    }
    const meanAngle = Math.atan2(sumSin, sumCos);
    tagAngles.push({ id: tag.id, angle: Number.isFinite(meanAngle) ? meanAngle : START_ANGLE, node: tag });
  }

  const relaxed = relaxAngles(
    tagAngles.map((t) => ({ id: t.id, angle: t.angle })),
    0.24,
  );
  for (const item of tagAngles) {
    let finalAngle = relaxed.get(item.id) ?? item.angle;
    // 避开正 12 点轨道标签走廊（-PI/2 ± 0.12），避免外环 #tag 与 TAGS 轨道文字叠压
    const deltaFromTop = normalizeDeltaAngle(finalAngle - -Math.PI / 2);
    if (Math.abs(deltaFromTop) < 0.13) {
      finalAngle = -Math.PI / 2 + (deltaFromTop >= 0 ? 0.14 : -0.14);
    }
    addNode(item.node, 4, tagRingRadius, finalAngle, true);
  }

  // 仅生成两端均在当前视口内的连线
  const edges: PositionedAtlasEdge[] = [];
  for (const edge of graph.edges) {
    const src = nodeById.get(edge.source);
    const dst = nodeById.get(edge.target);
    if (!src || !dst) continue;
    const path =
      edge.kind === "tag" ? curvedTagPath(src, dst) : curvedHierarchyPath(src, dst);
    edges.push({ edge, path });
  }

  return {
    centerNodeId: centerNode.id,
    nodes: positioned,
    nodeById,
    edges,
    orbits,
    boundsRadius: tagRingRadius + 78,
    hiddenDocsTotal,
  };
}

/**
 * 计算聚焦模式（Focus Mode）下应保持高亮的节点 ID 集合：
 * 包含选中节点本身、向圆心的全部祖先链、以及 1-hop 或 2-hop 邻接节点。
 */
export function computeFocusedSet(
  graph: AtlasGraph,
  selectedNodeId: string,
  hops: 1 | 2,
): Set<string> {
  const result = new Set<string>([selectedNodeId]);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));

  // 1. 始终点亮通往圆心的祖先路径
  let cur = byId.get(selectedNodeId);
  while (cur?.parent_id) {
    result.add(cur.parent_id);
    cur = byId.get(cur.parent_id);
  }

  // 2. 构建无向邻接表执行 N-hop BFS
  const adj = new Map<string, string[]>();
  for (const e of graph.edges) {
    const listA = adj.get(e.source) ?? [];
    listA.push(e.target);
    adj.set(e.source, listA);
    const listB = adj.get(e.target) ?? [];
    listB.push(e.source);
    adj.set(e.target, listB);
  }

  let frontier = new Set<string>([selectedNodeId]);
  for (let step = 0; step < hops; step += 1) {
    const next = new Set<string>();
    for (const id of frontier) {
      for (const nb of adj.get(id) ?? []) {
        if (!result.has(nb)) {
          result.add(nb);
          next.add(nb);
        }
      }
    }
    frontier = next;
  }

  return result;
}
