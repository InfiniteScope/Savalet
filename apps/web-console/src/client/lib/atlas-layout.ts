import type { AtlasEdge, AtlasGraph, AtlasNode } from "./types.ts";

/**
 * 新瑞士极简径向同心圆布局引擎（Matte Swiss Radial Layout）。
 *
 * 美学与密度准则（致敬 Brain Kitty 的疏朗建筑图纸质感 × Savalet 青黛色阶）：
 * - 克制纤细的哑光点径比例：L1 主节点 7.5–12.5px、L2 专题 4.6–7.4px、
 *   L3 文档 2.8–4.2px、L4 外环标签 3.6px 空心圆，为 60+ 专题的大知识库保留 65%+ 呼吸留白；
 * - 宽轨道带错落排布 + 黄金比例径向层次 + 2D 防碰撞松弛，拒绝死板单线与外圈堆叠；
 * - 全景外层文档默认上限收敛至 56 颗（钉选与近期活跃绝对保留），下钻与聚焦时完整展开；
 * - 纯数学确定性计算，每次打开方位稳定，零 DOM / 零内联样式依赖。
 */

export interface PositionedAtlasNode {
  node: AtlasNode;
  x: number;
  y: number;
  angle: number;
  orbit: number;
  bandMin: number;
  bandMax: number;
  radius: number;
  visualRing: 0 | 1 | 2 | 3 | 4;
  labelDx: number;
  labelDy: number;
  labelAnchor: "start" | "middle" | "end";
  showLabelByDefault: boolean;
  hiddenChildCount: number;
  /** 极舒缓的相位参数，供平稳微漂移与弹性呼吸使用。 */
  phaseOffset: number;
  driftRate: number;
  swayAmp: number;
}

export interface PositionedAtlasEdge {
  edge: AtlasEdge;
  sourceId: string;
  targetId: string;
}

export interface OrbitRingSpec {
  ring: 1 | 2 | 3 | 4;
  radius: number;
  bandMin: number;
  bandMax: number;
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
/** 12 点钟刻度走廊：保持顶部同心轨道铭文清晰无遮挡。 */
const AXIS_CORRIDOR = 0.22;
const START_ANGLE = -Math.PI / 2 + AXIS_CORRIDOR * 0.5;
const USABLE_CIRCLE = FULL_CIRCLE - AXIS_CORRIDOR;
const MAX_PANORAMA_DOCS = 56;

export const DEFAULT_ORBITS: readonly OrbitRingSpec[] = [
  { ring: 1, radius: 132, bandMin: 108, bandMax: 158, code: "DOMAIN", label: "一级领域" },
  { ring: 2, radius: 248, bandMin: 204, bandMax: 294, code: "TOPIC", label: "核心专题" },
  { ring: 3, radius: 374, bandMin: 326, bandMax: 426, code: "DOCUMENT", label: "具体文档" },
  { ring: 4, radius: 486, bandMin: 468, bandMax: 508, code: "TAGS", label: "交叉标签" },
];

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
): { labelDx: number; labelDy: number; labelAnchor: "start" | "middle" | "end" } {
  if (visualRing === 0) {
    return { labelDx: 0, labelDy: nodeRadius + 16, labelAnchor: "middle" };
  }
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const offset = nodeRadius + (visualRing === 1 ? 8 : visualRing === 4 ? 7 : 6);
  if (Math.abs(cos) < 0.22) {
    return {
      labelDx: 0,
      labelDy: Math.round((sin >= 0 ? offset + 6 : -offset) * 10) / 10,
      labelAnchor: "middle",
    };
  }
  return {
    labelDx: Math.round((cos >= 0 ? offset : -offset) * 10) / 10,
    labelDy: 3.5,
    labelAnchor: cos >= 0 ? "start" : "end",
  };
}

/** 克制纤细的哑光点径（用对数缩放替代平方根，大库下节点保持优雅比例而不臃肿）。 */
function radiusForNode(node: AtlasNode, visualRing: number): number {
  if (visualRing === 0) return 9.5;
  if (visualRing === 1) {
    return Math.round(Math.min(12.5, Math.max(7.2, 6.8 + Math.log2(Math.max(1, node.doc_count) + 1) * 0.92)) * 10) / 10;
  }
  if (visualRing === 2) {
    return Math.round(Math.min(7.6, Math.max(4.4, 4.1 + Math.log2(Math.max(1, node.doc_count) + 1) * 0.62)) * 10) / 10;
  }
  if (visualRing === 3) {
    return node.pinned ? 4.4 : 3.1;
  }
  return 3.6;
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

/** 轻量 2D 错落松弛：让节点在各自轨道带内保持清晰呼吸感，不挤在一起。 */
function relaxStaggeredPositions(nodes: PositionedAtlasNode[]): void {
  const movable = nodes.filter((n) => n.visualRing >= 1 && n.visualRing <= 3);
  if (movable.length <= 1) return;

  for (let iter = 0; iter < 18; iter += 1) {
    for (let i = 0; i < movable.length; i += 1) {
      const a = movable[i]!;
      for (let j = i + 1; j < movable.length; j += 1) {
        const b = movable[j]!;
        if (Math.abs(a.visualRing - b.visualRing) >= 2) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy) || 0.01;
        const pad = a.visualRing === 1 || b.visualRing === 1 ? 26 : a.visualRing === 2 || b.visualRing === 2 ? 17 : 14;
        const minDist = a.radius + b.radius + pad;
        if (dist < minDist) {
          const push = ((minDist - dist) / dist) * 0.36;
          const ox = dx * push;
          const oy = dy * push;
          a.x -= ox;
          a.y -= oy;
          b.x += ox;
          b.y += oy;
        }
      }
    }

    for (const item of movable) {
      const r = Math.hypot(item.x, item.y) || item.orbit;
      const clampedR = Math.min(item.bandMax, Math.max(item.bandMin, r));
      let angle = Math.atan2(item.y, item.x);
      const deltaTop = normalizeDeltaAngle(angle - -Math.PI / 2);
      if (Math.abs(deltaTop) < 0.11) {
        angle = -Math.PI / 2 + (deltaTop >= 0 ? 0.12 : -0.12);
      }
      item.orbit = Math.round(clampedR * 100) / 100;
      item.angle = angle;
      item.x = Math.round(Math.cos(angle) * clampedR * 100) / 100;
      item.y = Math.round(Math.sin(angle) * clampedR * 100) / 100;
    }
  }

  for (const item of movable) {
    const offset = computeLabelOffset(item.angle, item.radius, item.visualRing);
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
      boundsRadius: 560,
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
    const pos = visualRing === 0 ? { x: 0, y: 0 } : polarToCartesian(orbit, angle);
    const radius = radiusForNode(node, visualRing);
    const label = computeLabelOffset(angle, radius, visualRing);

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
      phaseOffset: h1 * FULL_CIRCLE,
      // 极克制沉稳的协同缓慢角速度（几乎如钟表指针般优雅不眩晕）
      driftRate:
        visualRing === 1
          ? 0.0045
          : visualRing === 2
            ? 0.0045
            : visualRing === 3
              ? 0.0045
              : visualRing === 4
                ? 0.0022
                : 0,
      swayAmp:
        visualRing === 1
          ? 2.2 + h2 * 1.4
          : visualRing === 2
            ? 2.8 + h2 * 1.6
            : visualRing === 3
              ? 3.2 + h2 * 1.8
              : 1.8,
    };
    positioned.push(entry);
    nodeById.set(node.id, entry);
    return entry;
  };

  addNode(centerNode, 0, 0, 0, 0, START_ANGLE, true);

  let orbits: OrbitRingSpec[];
  if (drillRoot && drillRoot.kind === "topic") {
    orbits = [
      { ring: 1, radius: 196, bandMin: 146, bandMax: 252, code: "DOCUMENT", label: "专题文档" },
      { ring: 3, radius: 344, bandMin: 326, bandMax: 368, code: "TAGS", label: "交叉标签" },
    ];
    const docs = childrenByParent.get(drillRoot.id) ?? [];
    const step = docs.length > 0 ? USABLE_CIRCLE / docs.length : USABLE_CIRCLE;
    docs.forEach((doc, idx) => {
      const jitter = (hashUnit(doc.id, 7) - 0.5) * Math.min(0.16, step * 0.4);
      const angle = START_ANGLE + (idx + 0.5) * step + jitter;
      const radialSlot = (idx * 0.6180339 + hashUnit(doc.id, 5) * 0.32) % 1;
      addNode(doc, 3, 152 + radialSlot * 94, 146, 252, angle, docs.length <= 24 || doc.pinned);
    });
  } else if (drillRoot && drillRoot.kind === "domain") {
    orbits = [
      { ring: 1, radius: 148, bandMin: 120, bandMax: 178, code: "TOPIC", label: "核心专题" },
      { ring: 2, radius: 294, bandMin: 244, bandMax: 348, code: "DOCUMENT", label: "专题文档" },
      { ring: 4, radius: 422, bandMin: 404, bandMax: 444, code: "TAGS", label: "交叉标签" },
    ];
    const topics = childrenByParent.get(drillRoot.id) ?? [];
    const weights = topics.map((t) => Math.max(1.2, Math.sqrt(Math.max(1, t.doc_count))));
    const totalW = weights.reduce((a, b) => a + b, 0) || 1;
    let cursor = START_ANGLE;
    topics.forEach((topic, idx) => {
      const span = (weights[idx]! / totalW) * USABLE_CIRCLE;
      const mid = cursor + span * (0.44 + hashUnit(topic.id, 4) * 0.12);
      const topicR = 126 + ((idx * 0.6180339 + hashUnit(topic.id, 9) * 0.25) % 1) * 46;
      addNode(topic, 2, topicR, 120, 178, mid, true);

      const docs = childrenByParent.get(topic.id) ?? [];
      const pad = Math.min(span * 0.12, 0.12);
      const usable = Math.max(0.08, span - pad * 2);
      docs.forEach((doc, dIdx) => {
        const baseRatio = docs.length === 1 ? 0.5 : dIdx / (docs.length - 1);
        const jitter = (hashUnit(doc.id, 8) - 0.5) * (usable / Math.max(2, docs.length)) * 0.4;
        const angle = cursor + pad + baseRatio * usable + jitter;
        const radialSlot = (dIdx * 0.6180339 + hashUnit(doc.id, 6) * 0.3) % 1;
        addNode(doc, 3, 250 + radialSlot * 92, 244, 348, angle, docs.length <= 18 || doc.pinned);
      });
      cursor += span;
    });
  } else {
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
      // 按专题轮询分配全景文档名额：多专题大库每专题上限 3 篇，少专题小库按比例放宽至多 8 篇（钉选不受限），确保 360° 均衡不扎堆
      const maxPerTopic = Math.min(8, Math.max(3, Math.ceil(maxDocs / Math.max(1, allTopics.length))));
      const queues = allTopics.map((t) => ({
        topicId: t.id,
        docs: [...(childrenByParent.get(t.id) ?? [])].sort(
          (a, b) => docPriorityScore(b) - docPriorityScore(a),
        ),
        taken: 0,
      }));
      // 1. 先全部保留钉选文档
      for (const q of queues) {
        for (const doc of q.docs) {
          if (doc.pinned) {
            visibleDocIds.add(doc.id);
            q.taken += 1;
          }
        }
      }
      // 2. 按专题轮询均衡补齐（round-robin），确保 360° 外环疏朗均衡
      for (let round = 0; round < maxPerTopic && visibleDocIds.size < maxDocs; round += 1) {
        for (const q of queues) {
          if (visibleDocIds.size >= maxDocs) break;
          if (q.taken >= maxPerTopic) continue;
          const nextDoc = q.docs.find((d) => !visibleDocIds.has(d.id));
          if (nextDoc) {
            visibleDocIds.add(nextDoc.id);
            q.taken += 1;
          }
        }
      }
    }

    let domainCursor = START_ANGLE;
    domains.forEach((domain, dIdx) => {
      const domainSpan = (domainWeights[dIdx]! / totalDomainWeight) * USABLE_CIRCLE;
      const dAngleOffset = (hashUnit(domain.id, 13) - 0.5) * Math.min(0.12, domainSpan * 0.2);
      const domainMid = domainCursor + domainSpan * 0.5 + dAngleOffset;
      const dBandSlot = (dIdx * 0.6180339 + hashUnit(domain.id, 17) * 0.26) % 1;
      addNode(domain, 1, 114 + dBandSlot * 40, 108, 158, domainMid, true);

      const topics = childrenByParent.get(domain.id) ?? [];
      const topicWeights = topics.map((t) => Math.max(1, Math.sqrt(Math.max(1, t.doc_count))));
      const totalTopicW = topicWeights.reduce((a, b) => a + b, 0) || 1;
      const domainGap = domains.length > 1 ? Math.min(0.12, domainSpan * 0.09) : 0;
      let topicCursor = domainCursor + domainGap * 0.5;
      const usableDomainSpan = Math.max(0.12, domainSpan - domainGap);

      topics.forEach((topic, tIdx) => {
        const topicSpan = (topicWeights[tIdx]! / totalTopicW) * usableDomainSpan;
        const tAngleOffset = (hashUnit(topic.id, 19) - 0.5) * Math.min(0.1, topicSpan * 0.24);
        const topicMid = topicCursor + topicSpan * 0.5 + tAngleOffset;
        const allTopicDocs = childrenByParent.get(topic.id) ?? [];
        const shownDocs = allTopicDocs.filter((doc) => visibleDocIds.has(doc.id));
        const hiddenCount = Math.max(0, allTopicDocs.length - shownDocs.length);
        hiddenDocsTotal += hiddenCount;

        const tBandSlot = ((dIdx * 3 + tIdx) * 0.6180339 + hashUnit(topic.id, 23) * 0.24) % 1;
        addNode(topic, 2, 210 + tBandSlot * 78, 204, 294, topicMid, allTopics.length <= 24, hiddenCount);

        const docPad = Math.min(0.05, topicSpan * 0.08);
        const docSpan = Math.max(0.04, topicSpan - docPad * 2);
        shownDocs.forEach((doc, idx) => {
          const baseRatio = shownDocs.length === 1 ? 0.5 : idx / (shownDocs.length - 1);
          const jitter =
            (hashUnit(doc.id, 31) - 0.5) * Math.min(0.14, docSpan / Math.max(1.5, shownDocs.length));
          const angle = topicCursor + docPad + baseRatio * docSpan + jitter;
          const docBandSlot = ((tIdx * 5 + idx) * 0.6180339 + hashUnit(doc.id, 37) * 0.3) % 1;
          addNode(doc, 3, 332 + docBandSlot * 88, 326, 426, angle, totalDocs <= 16 || doc.pinned);
        });

        topicCursor += topicSpan;
      });

      domainCursor += domainSpan;
    });
  }

  relaxStaggeredPositions(positioned);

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
    0.25,
  );
  tagAngles.forEach((item, idx) => {
    let finalAngle = relaxed.get(item.id) ?? item.angle;
    const deltaFromTop = normalizeDeltaAngle(finalAngle - -Math.PI / 2);
    if (Math.abs(deltaFromTop) < 0.2) {
      finalAngle = -Math.PI / 2 + (deltaFromTop >= 0 ? 0.22 : -0.22);
    }
    const tagR =
      tagOrbit.bandMin +
      ((idx * 0.6180339 + hashUnit(item.id, 41) * 0.24) % 1) * (tagOrbit.bandMax - tagOrbit.bandMin);
    addNode(item.node, 4, tagR, tagOrbit.bandMin, tagOrbit.bandMax, finalAngle, true);
  });

  const edges: PositionedAtlasEdge[] = [];
  for (const edge of graph.edges) {
    if (!nodeById.has(edge.source) || !nodeById.has(edge.target)) continue;
    edges.push({ edge, sourceId: edge.source, targetId: edge.target });
  }

  const boundsRadius = tagOrbit.bandMax + 72;
  return {
    centerNodeId: centerNode.id,
    nodes: positioned,
    nodeById,
    edges,
    orbits,
    boundsRadius,
    hiddenDocsTotal,
  };
}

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
