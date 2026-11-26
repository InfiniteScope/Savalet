import type { AtlasEdge, AtlasGraph, AtlasNode } from "./types.ts";

/**
 * 错落有致的径向行星轨道布局引擎（Staggered Orbital Band Layout）。
 *
 * 设计要点：
 * - 每一层级拥有宽阔的「轨道带（Orbital Band）」而非死板单线，节点在轨道带内按确定性
 *   黄金角与哈希种子错落分布，避免机械齐整与外层堆叠成团；
 * - 内环层级更高、天体更大；全景模式对外层 L3 文档执行优雅密度收敛（默认上限 56 颗，
 *   钉选与近期活跃绝对保留，其余收敛至 L2 专题角标 `+N`，聚焦/下钻时全部绽放）；
 * - 内置 2D 轻量防碰撞松弛迭代，确保静态首帧与暂停态下节点始终疏朗清晰；
 * - 为每个天体生成确定性的星球纹路变体（气态条纹 / 子午经纬 / 环形山 / 涡旋气流 / 晶格卫星）
 *   与行星环倾角参数，供 SVG 共享 `<defs>` 高性能复用渲染。
 */

export type PlanetTextureVariant = "bands" | "meridian" | "craters" | "swirl" | "satellite";

export interface PositionedAtlasNode {
  node: AtlasNode;
  x: number;
  y: number;
  angle: number;
  orbit: number;
  /** 允许的轨道带范围（供缓慢公转与引力微扰约束在所属层级内）。 */
  bandMin: number;
  bandMax: number;
  radius: number;
  visualRing: 0 | 1 | 2 | 3 | 4;
  /** 节点文字相对圆心的局部偏移（供 rAF 移动节点时零计算随行）。 */
  labelDx: number;
  labelDy: number;
  labelAnchor: "start" | "middle" | "end";
  showLabelByDefault: boolean;
  /** 全景态被折叠到聚焦清单的尾部文档数。 */
  hiddenChildCount: number;
  /** 确定性星球纹路类型与视觉细节。 */
  texture: PlanetTextureVariant;
  paletteIndex: 0 | 1 | 2;
  hasRing: boolean;
  ringTiltDeg: number;
  /** 缓慢公转角速度（rad/s，带微小个体差速）与椭圆偏心率。 */
  angularSpeed: number;
  eccentricity: number;
  phaseOffset: number;
}

export interface PositionedAtlasEdge {
  edge: AtlasEdge;
  path: string;
}

export interface OrbitRingSpec {
  ring: 1 | 2 | 3 | 4;
  radius: number;
  bandMin: number;
  bandMax: number;
  code: string;
  label: string;
}

export interface StarDustPoint {
  x: number;
  y: number;
  r: number;
  bright: boolean;
}

export interface RadialAtlasLayout {
  centerNodeId: string;
  nodes: PositionedAtlasNode[];
  nodeById: Map<string, PositionedAtlasNode>;
  edges: PositionedAtlasEdge[];
  orbits: OrbitRingSpec[];
  starDust: StarDustPoint[];
  boundsRadius: number;
  hiddenDocsTotal: number;
}

const FULL_CIRCLE = Math.PI * 2;
/** 在 12 点钟方向预留纵轴刻度走廊，确保轨道铭文与天体互不遮挡。 */
const AXIS_CORRIDOR = 0.24;
const START_ANGLE = -Math.PI / 2 + AXIS_CORRIDOR * 0.5;
const USABLE_CIRCLE = FULL_CIRCLE - AXIS_CORRIDOR;
/** 全景态外层文档天体上限，防止大知识库外圈密密麻麻。 */
const MAX_PANORAMA_DOCS = 56;

export const DEFAULT_ORBITS: readonly OrbitRingSpec[] = [
  { ring: 1, radius: 142, bandMin: 118, bandMax: 168, code: "DOMAIN", label: "一级领域" },
  { ring: 2, radius: 264, bandMin: 222, bandMax: 304, code: "TOPIC", label: "核心专题" },
  { ring: 3, radius: 398, bandMin: 344, bandMax: 448, code: "DOCUMENT", label: "具体文档" },
  { ring: 4, radius: 516, bandMin: 492, bandMax: 540, code: "TAGS", label: "交叉标签" },
];

const TEXTURE_CYCLE_L1: readonly PlanetTextureVariant[] = ["bands", "swirl", "meridian", "craters"];
const TEXTURE_CYCLE_L2: readonly PlanetTextureVariant[] = ["craters", "bands", "meridian", "swirl"];

/** 确定性字符串哈希 -> [0, 1) 伪随机浮点数，保证每次打开空间记忆稳定。 */
export function hashUnit(seed: string, salt = 0): number {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 100_000) / 100_000;
}

function polarToCartesian(radius: number, angle: number): { x: number; y: number } {
  return {
    x: Math.round(Math.cos(angle) * radius * 100) / 100,
    y: Math.round(Math.sin(angle) * radius * 100) / 100,
  };
}

export function normalizeDeltaAngle(delta: number): number {
  let d = delta;
  while (d > Math.PI) d -= FULL_CIRCLE;
  while (d < -Math.PI) d += FULL_CIRCLE;
  return d;
}

export function computeLabelOffset(
  angle: number,
  nodeRadius: number,
  visualRing: number,
  hasRing: boolean,
): { labelDx: number; labelDy: number; labelAnchor: "start" | "middle" | "end" } {
  if (visualRing === 0) {
    return { labelDx: 0, labelDy: nodeRadius + 22, labelAnchor: "middle" };
  }
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const ringExtra = hasRing ? 6 : 0;
  const offset = nodeRadius + ringExtra + (visualRing === 1 ? 13 : visualRing === 4 ? 11 : 10);
  if (Math.abs(cos) < 0.24) {
    return {
      labelDx: 0,
      labelDy: Math.round((sin >= 0 ? offset + 7 : -offset) * 10) / 10,
      labelAnchor: "middle",
    };
  }
  return {
    labelDx: Math.round((cos >= 0 ? offset : -offset) * 10) / 10,
    labelDy: 4,
    labelAnchor: cos >= 0 ? "start" : "end",
  };
}

function radiusForNode(node: AtlasNode, visualRing: number): number {
  if (visualRing === 0) return 22;
  if (visualRing === 1) {
    return Math.round(Math.min(22, Math.max(12.5, 11.5 + Math.sqrt(Math.max(1, node.doc_count)) * 2.35)) * 10) / 10;
  }
  if (visualRing === 2) {
    return Math.round(Math.min(14.5, Math.max(8.2, 7.2 + Math.sqrt(Math.max(1, node.doc_count)) * 1.55)) * 10) / 10;
  }
  if (visualRing === 3) {
    return node.pinned ? 8.2 : 5.8;
  }
  return 6.2;
}

function angularSpeedForRing(visualRing: number, seed: number): number {
  const variance = 0.86 + seed * 0.28;
  // 舒缓沉静的开普勒差速：内层稍快、外层更慢，避免眩晕感
  if (visualRing === 1) return 0.017 * variance;
  if (visualRing === 2) return 0.0115 * variance;
  if (visualRing === 3) return 0.0075 * variance;
  if (visualRing === 4) return 0.0048 * variance;
  return 0;
}

export function buildCurvedHierarchyPath(
  sx: number,
  sy: number,
  sRing: number,
  tx: number,
  ty: number,
): string {
  const dx = tx - sx;
  const dy = ty - sy;
  if (sRing === 0) {
    const midX = sx + dx * 0.5 - dy * 0.065;
    const midY = sy + dy * 0.5 + dx * 0.065;
    return `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${midX.toFixed(1)} ${midY.toFixed(1)} ${tx.toFixed(1)} ${ty.toFixed(1)}`;
  }
  const sr = Math.hypot(sx, sy) || 1;
  const tr = Math.hypot(tx, ty) || 1;
  const sAngle = Math.atan2(sy, sx);
  const tAngle = Math.atan2(ty, tx);
  const ctrlR = (sr + tr) * 0.5;
  const midAngle = sAngle + normalizeDeltaAngle(tAngle - sAngle) * 0.36;
  const cx = Math.cos(midAngle) * ctrlR;
  const cy = Math.sin(midAngle) * ctrlR;
  return `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${tx.toFixed(1)} ${ty.toFixed(1)}`;
}

export function buildCurvedTagPath(sx: number, sy: number, tx: number, ty: number): string {
  const mx = (sx + tx) * 0.43;
  const my = (sy + ty) * 0.43;
  return `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${tx.toFixed(1)} ${ty.toFixed(1)}`;
}

function docPriorityScore(doc: AtlasNode): number {
  let score = 0;
  if (doc.pinned) score += 1000;
  if (doc.recently_active) score += 220;
  if (doc.source_updated_at) {
    const ts = Date.parse(doc.source_updated_at);
    if (!Number.isNaN(ts)) score += ts / 1e12;
  }
  return score;
}

/** 静态轻量背景星尘点（零动画开销，营造天文观测星图氛围）。 */
function generateStarDust(bounds: number): StarDustPoint[] {
  const points: StarDustPoint[] = [];
  const count = 44;
  for (let i = 0; i < count; i += 1) {
    const u = hashUnit(`star-${i}`, 11);
    const v = hashUnit(`star-${i}`, 29);
    const w = hashUnit(`star-${i}`, 53);
    const radius = 64 + Math.sqrt(u) * (bounds - 42);
    const angle = v * FULL_CIRCLE;
    points.push({
      x: Math.round(Math.cos(angle) * radius * 10) / 10,
      y: Math.round(Math.sin(angle) * radius * 10) / 10,
      r: w > 0.78 ? 1.5 : 0.95,
      bright: w > 0.78,
    });
  }
  return points;
}

/** 角度环形防碰撞松弛：确保外环 `#tag` 留出舒适角度间距。 */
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

  const effectiveGap = Math.min(minGap, (FULL_CIRCLE * 0.86) / sorted.length);
  for (let pass = 0; pass < 8; pass += 1) {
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

/**
 * 静态首帧 2D 舒展防碰撞松弛：
 * 让错落分布在宽轨道带上的行星彼此保持呼吸感，同时严格约束在各自所属的轨道带 [bandMin, bandMax] 内。
 */
function relaxStaggeredPositions(nodes: PositionedAtlasNode[]): void {
  const movable = nodes.filter((n) => n.visualRing >= 1 && n.visualRing <= 3);
  if (movable.length <= 1) return;

  for (let iter = 0; iter < 16; iter += 1) {
    for (let i = 0; i < movable.length; i += 1) {
      const a = movable[i]!;
      for (let j = i + 1; j < movable.length; j += 1) {
        const b = movable[j]!;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy) || 0.01;
        const pad = a.visualRing === 1 || b.visualRing === 1 ? 30 : a.visualRing === 2 || b.visualRing === 2 ? 24 : 18;
        const minDist = a.radius + b.radius + pad;
        if (dist < minDist) {
          const push = ((minDist - dist) / dist) * 0.38;
          const ox = dx * push;
          const oy = dy * push;
          a.x -= ox;
          a.y -= oy;
          b.x += ox;
          b.y += oy;
        }
      }
    }

    // 每轮结束后温柔拉回所属轨道带半径，同时保持错落深度
    for (const item of movable) {
      const r = Math.hypot(item.x, item.y) || item.orbit;
      const clampedR = Math.min(item.bandMax, Math.max(item.bandMin, r));
      let angle = Math.atan2(item.y, item.x);
      // 避开正 12 点轨道标签走廊
      const deltaTop = normalizeDeltaAngle(angle - -Math.PI / 2);
      if (Math.abs(deltaTop) < 0.12) {
        angle = -Math.PI / 2 + (deltaTop >= 0 ? 0.13 : -0.13);
      }
      item.orbit = Math.round(clampedR * 100) / 100;
      item.angle = angle;
      item.x = Math.round(Math.cos(angle) * clampedR * 100) / 100;
      item.y = Math.round(Math.sin(angle) * clampedR * 100) / 100;
    }
  }

  // 松弛后更新最终文字锚点方向
  for (const item of movable) {
    const offset = computeLabelOffset(item.angle, item.radius, item.visualRing, item.hasRing);
    item.labelDx = offset.labelDx;
    item.labelDy = offset.labelDy;
    item.labelAnchor = offset.labelAnchor;
  }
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
      starDust: generateStarDust(560),
      boundsRadius: 580,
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
    bandMin: number,
    bandMax: number,
    angle: number,
    showLabelByDefault: boolean,
    hiddenChildCount = 0,
  ): PositionedAtlasNode => {
    const h1 = hashUnit(node.id, 1);
    const h2 = hashUnit(node.id, 2);
    const h3 = hashUnit(node.id, 3);
    const pos = visualRing === 0 ? { x: 0, y: 0 } : polarToCartesian(orbit, angle);
    const radius = radiusForNode(node, visualRing);
    const texture: PlanetTextureVariant =
      visualRing === 1
        ? TEXTURE_CYCLE_L1[Math.floor(h1 * TEXTURE_CYCLE_L1.length) % TEXTURE_CYCLE_L1.length]!
        : visualRing === 2
          ? TEXTURE_CYCLE_L2[Math.floor(h1 * TEXTURE_CYCLE_L2.length) % TEXTURE_CYCLE_L2.length]!
          : "satellite";
    const paletteIndex = (Math.floor(h2 * 3) % 3) as 0 | 1 | 2;
    const hasRing =
      (visualRing === 1 && (node.pinned || node.doc_count >= 3 || h3 > 0.52)) ||
      (visualRing === 2 && (node.pinned || node.doc_count >= 4));
    const ringTiltDeg = Math.round((-26 + h3 * 52) * 10) / 10;
    const label = computeLabelOffset(angle, radius, visualRing, hasRing);

    const entry: PositionedAtlasNode = {
      node,
      x: pos.x,
      y: pos.y,
      angle,
      orbit: Math.round(orbit * 100) / 100,
      bandMin,
      bandMax,
      radius,
      visualRing,
      ...label,
      showLabelByDefault: showLabelByDefault || node.pinned,
      hiddenChildCount,
      texture,
      paletteIndex,
      hasRing,
      ringTiltDeg,
      angularSpeed: angularSpeedForRing(visualRing, h2),
      eccentricity: visualRing === 0 ? 0 : 0.018 + h3 * 0.036,
      phaseOffset: h1 * FULL_CIRCLE,
    };
    positioned.push(entry);
    nodeById.set(node.id, entry);
    return entry;
  };

  addNode(centerNode, 0, 0, 0, 0, START_ANGLE, true);

  let orbits: OrbitRingSpec[];
  if (drillRoot && drillRoot.kind === "topic") {
    orbits = [
      { ring: 1, radius: 205, bandMin: 152, bandMax: 262, code: "DOCUMENT", label: "专题文档" },
      { ring: 3, radius: 360, bandMin: 336, bandMax: 388, code: "TAGS", label: "交叉标签" },
    ];
    const docs = childrenByParent.get(drillRoot.id) ?? [];
    const step = docs.length > 0 ? USABLE_CIRCLE / docs.length : USABLE_CIRCLE;
    docs.forEach((doc, idx) => {
      const jitter = (hashUnit(doc.id, 7) - 0.5) * Math.min(0.18, step * 0.42);
      const angle = START_ANGLE + (idx + 0.5) * step + jitter;
      // 黄金比例多层错落半径
      const radialSlot = ((idx * 0.6180339 + hashUnit(doc.id, 5) * 0.35) % 1);
      const orbitR = 158 + radialSlot * 98;
      addNode(doc, 3, orbitR, 152, 262, angle, docs.length <= 24 || doc.pinned);
    });
  } else if (drillRoot && drillRoot.kind === "domain") {
    orbits = [
      { ring: 1, radius: 156, bandMin: 128, bandMax: 186, code: "TOPIC", label: "核心专题" },
      { ring: 2, radius: 310, bandMin: 256, bandMax: 366, code: "DOCUMENT", label: "专题文档" },
      { ring: 4, radius: 444, bandMin: 422, bandMax: 468, code: "TAGS", label: "交叉标签" },
    ];
    const topics = childrenByParent.get(drillRoot.id) ?? [];
    const weights = topics.map((t) => Math.max(1.2, Math.sqrt(Math.max(1, t.doc_count))));
    const totalW = weights.reduce((a, b) => a + b, 0) || 1;
    let cursor = START_ANGLE;
    topics.forEach((topic, idx) => {
      const span = (weights[idx]! / totalW) * USABLE_CIRCLE;
      const mid = cursor + span * (0.42 + hashUnit(topic.id, 4) * 0.16);
      const topicR = 134 + ((idx * 0.6180339 + hashUnit(topic.id, 9) * 0.25) % 1) * 46;
      addNode(topic, 2, topicR, 128, 186, mid, true);

      const docs = childrenByParent.get(topic.id) ?? [];
      const pad = Math.min(span * 0.12, 0.12);
      const usable = Math.max(0.08, span - pad * 2);
      docs.forEach((doc, dIdx) => {
        const baseRatio = docs.length === 1 ? 0.5 : dIdx / (docs.length - 1);
        const jitter = (hashUnit(doc.id, 8) - 0.5) * (usable / Math.max(2, docs.length)) * 0.45;
        const angle = cursor + pad + baseRatio * usable + jitter;
        const radialSlot = ((dIdx * 0.6180339 + hashUnit(doc.id, 6) * 0.3) % 1);
        const docR = 262 + radialSlot * 98;
        addNode(doc, 3, docR, 256, 366, angle, docs.length <= 18 || doc.pinned);
      });
      cursor += span;
    });
  } else {
    // 标准 4 宽轨道带全景布局：错落分布 + 外圈疏朗密度控制
    orbits = [...DEFAULT_ORBITS];
    const domains = childrenByParent.get(centerNode.id) ?? [];
    const domainWeights = domains.map((d) => {
      const topicCount = (childrenByParent.get(d.id) ?? []).length;
      return Math.max(1.6, Math.sqrt(Math.max(1, d.doc_count)) + topicCount * 0.45);
    });
    const totalDomainWeight = domainWeights.reduce((a, b) => a + b, 0) || 1;

    const allTopics = domains.flatMap((d) => childrenByParent.get(d.id) ?? []);
    const totalDocs = allTopics.reduce((acc, t) => acc + (childrenByParent.get(t.id)?.length ?? 0), 0);
    const visibleDocIds = new Set<string>();

    if (totalDocs <= maxDocs) {
      for (const t of allTopics) {
        for (const doc of childrenByParent.get(t.id) ?? []) visibleDocIds.add(doc.id);
      }
    } else {
      const remainingPool: AtlasNode[] = [];
      const perTopicCap = Math.max(1, Math.min(3, Math.floor(maxDocs / Math.max(1, allTopics.length))));
      for (const t of allTopics) {
        const docs = [...(childrenByParent.get(t.id) ?? [])].sort(
          (a, b) => docPriorityScore(b) - docPriorityScore(a),
        );
        docs.forEach((doc, idx) => {
          if (doc.pinned || idx < perTopicCap) visibleDocIds.add(doc.id);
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
      // 领域在扇区内带轻微有机偏移，并在 L1 宽轨道带 [118, 168] 内黄金比例错落
      const dAngleOffset = (hashUnit(domain.id, 13) - 0.5) * Math.min(0.14, domainSpan * 0.22);
      const domainMid = domainCursor + domainSpan * 0.5 + dAngleOffset;
      const dBandSlot = ((dIdx * 0.6180339 + hashUnit(domain.id, 17) * 0.28) % 1);
      const domainR = 122 + dBandSlot * 42;
      addNode(domain, 1, domainR, 118, 168, domainMid, true);

      const topics = childrenByParent.get(domain.id) ?? [];
      const topicWeights = topics.map((t) => Math.max(1, Math.sqrt(Math.max(1, t.doc_count))));
      const totalTopicW = topicWeights.reduce((a, b) => a + b, 0) || 1;
      const domainGap = domains.length > 1 ? Math.min(0.14, domainSpan * 0.1) : 0;
      let topicCursor = domainCursor + domainGap * 0.5;
      const usableDomainSpan = Math.max(0.12, domainSpan - domainGap);

      topics.forEach((topic, tIdx) => {
        const topicSpan = (topicWeights[tIdx]! / totalTopicW) * usableDomainSpan;
        const tAngleOffset = (hashUnit(topic.id, 19) - 0.5) * Math.min(0.12, topicSpan * 0.28);
        const topicMid = topicCursor + topicSpan * 0.5 + tAngleOffset;
        const allTopicDocs = childrenByParent.get(topic.id) ?? [];
        const shownDocs = allTopicDocs.filter((doc) => visibleDocIds.has(doc.id));
        const hiddenCount = Math.max(0, allTopicDocs.length - shownDocs.length);
        hiddenDocsTotal += hiddenCount;

        // L2 专题在宽轨道带 [222, 304] 内黄金比例错落排布
        const tBandSlot = (((dIdx * 3 + tIdx) * 0.6180339 + hashUnit(topic.id, 23) * 0.22) % 1);
        const topicR = 228 + tBandSlot * 70;
        addNode(topic, 2, topicR, 222, 304, topicMid, allTopics.length <= 24, hiddenCount);

        const docPad = Math.min(0.06, topicSpan * 0.08);
        const docSpan = Math.max(0.05, topicSpan - docPad * 2);
        shownDocs.forEach((doc, idx) => {
          const baseRatio = shownDocs.length === 1 ? 0.5 : idx / (shownDocs.length - 1);
          const jitter =
            (hashUnit(doc.id, 31) - 0.5) * Math.min(0.16, docSpan / Math.max(1.5, shownDocs.length));
          const angle = topicCursor + docPad + baseRatio * docSpan + jitter;
          // L3 文档天体像小行星带一样在 [344, 448] 的 104px 径向深度内错落分布
          const docBandSlot = (((tIdx * 5 + idx) * 0.6180339 + hashUnit(doc.id, 37) * 0.3) % 1);
          const docR = 350 + docBandSlot * 94;
          addNode(doc, 3, docR, 344, 448, angle, totalDocs <= 18 || doc.pinned);
        });

        topicCursor += topicSpan;
      });

      domainCursor += domainSpan;
    });
  }

  // 对 L1~L3 执行轻量 2D 错落松弛，彻底消除初始拥挤叠压
  relaxStaggeredPositions(positioned);

  // 最外环（L4）：放置交叉标签星标（在 [bandMin, bandMax] 内微微错落）
  const tagOrbit = orbits[orbits.length - 1] ?? DEFAULT_ORBITS[3]!;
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
    0.26,
  );
  tagAngles.forEach((item, idx) => {
    let finalAngle = relaxed.get(item.id) ?? item.angle;
    const deltaFromTop = normalizeDeltaAngle(finalAngle - -Math.PI / 2);
    if (Math.abs(deltaFromTop) < 0.14) {
      finalAngle = -Math.PI / 2 + (deltaFromTop >= 0 ? 0.15 : -0.15);
    }
    const tagR =
      tagOrbit.bandMin +
      ((idx * 0.6180339 + hashUnit(item.id, 41) * 0.25) % 1) * (tagOrbit.bandMax - tagOrbit.bandMin);
    addNode(item.node, 4, tagR, tagOrbit.bandMin, tagOrbit.bandMax, finalAngle, true);
  });

  const edges: PositionedAtlasEdge[] = [];
  for (const edge of graph.edges) {
    const src = nodeById.get(edge.source);
    const dst = nodeById.get(edge.target);
    if (!src || !dst) continue;
    const path =
      edge.kind === "tag"
        ? buildCurvedTagPath(src.x, src.y, dst.x, dst.y)
        : buildCurvedHierarchyPath(src.x, src.y, src.visualRing, dst.x, dst.y);
    edges.push({ edge, path });
  }

  const boundsRadius = tagOrbit.bandMax + 72;
  return {
    centerNodeId: centerNode.id,
    nodes: positioned,
    nodeById,
    edges,
    orbits,
    starDust: generateStarDust(boundsRadius),
    boundsRadius,
    hiddenDocsTotal,
  };
}

/**
 * 计算聚焦模式（Focus Mode）下应保持高亮的节点 ID 集合：
 * 包含选中节点本身、通往圆心的祖先链、以及 1-hop 或 2-hop 邻接天体。
 */
export function computeFocusedSet(
  graph: AtlasGraph,
  selectedNodeId: string,
  hops: 1 | 2,
): Set<string> {
  const result = new Set<string>([selectedNodeId]);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));

  let cur = byId.get(selectedNodeId);
  while (cur?.parent_id) {
    result.add(cur.parent_id);
    cur = byId.get(cur.parent_id);
  }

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
