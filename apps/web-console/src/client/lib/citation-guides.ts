/**
 * 原文引用标签 → 右侧证据卡片的手写风格虚线辅助线几何引擎（纯函数）。
 *
 * 设计要点：
 * 1. 所有随机微扰均由 `(evidenceId, occurrenceIndex)` 经 FNV-1a 哈希确定性派生，
 *    滚动与流式输出时绝不闪烁抖动，同时让每条曲线带有自然手绘的弧度与笔触差异；
 * 2. 采用非对称三次贝塞尔曲线 + 沿真实末段切线方向生成的双笔微弧手绘箭头，
 *    不依赖 SVG `<marker>`，彻底避免虚线继承与朝向偏差；
 * 3. 多枚正文标签指向同一张证据卡时，终点沿卡片左侧边均匀扇形错开，避免箭头叠撞；
 * 4. 当目标证据卡滚动至右侧可视区外时，常规状态自动隐藏以免在边角堆叠杂线，
 *    仅在当前高亮/选中该证据时轻柔贴合右侧栏上下边缘指示方向。
 */

export interface GuideRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

export interface CitationAnchorInput {
  evidenceId: string;
  rect: GuideRect;
  /** 同行紧邻右侧是否有另一枚引用标签（有则优先从肩部起笔上扬/下潜，避免横穿相邻标签）。 */
  crowdedRight?: boolean;
}

export interface EvidenceCardAnchorInput {
  evidenceId: string;
  rect: GuideRect;
}

export interface GuideLayoutInput {
  citations: CitationAnchorInput[];
  cards: EvidenceCardAnchorInput[];
  chatBounds: GuideRect;
  rightBounds: GuideRect;
  focusedEvidenceId: string | null;
  maxCurves?: number;
}

export interface GuideCurve {
  key: string;
  evidenceId: string;
  toneIndex: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  /** 虚线主干路径（略早于箭头尖端收笔，避免虚线刺穿箭尖）。 */
  shaftPath: string;
  /** 手写双笔微弧开放式箭头路径（实线绘制）。 */
  arrowPath: string;
  /** 细微变化的虚线节律（SVG strokeDasharray 属性值，零内联样式）。 */
  dashArray: string;
  focused: boolean;
  dimmed: boolean;
  offscreenTarget: boolean;
}

const DEFAULT_MAX_CURVES = 18;
const DASH_PATTERNS = ["5.6 4.8", "6.2 5.0", "5.0 4.6", "5.8 5.2", "5.2 4.5"];
const TONE_COUNT = 5;

/** FNV-1a 32-bit 哈希，保证曲线的手写偏移稳定可复现。 */
function hashString(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** 从无符号种子派生 [-1, 1] 区间内的确定性手绘扰动值。 */
function signedUnit(seed: number, shift: number): number {
  const mixed = ((seed >>> shift) ^ (seed * 2654435761)) >>> 0;
  return ((mixed % 1000) / 500) - 1;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** 构造一条自然手写风格的三次贝塞尔虚线及其末端手绘开放式箭头。 */
function buildHandDrawnArrow(params: {
  sx: number;
  sy: number;
  tx: number;
  ty: number;
  seed: number;
  topCeiling: number;
  bottomFloor: number;
  crowdedRight: boolean;
  laneSlot: number;
}): { shaftPath: string; arrowPath: string; dashArray: string } {
  const { sx, sy, tx, ty, seed, topCeiling, bottomFloor, crowdedRight, laneSlot } = params;
  const dx = Math.max(36, tx - sx);
  const dy = ty - sy;

  const j1 = signedUnit(seed, 3);
  const j2 = signedUnit(seed, 11);
  const j3 = signedUnit(seed, 19);

  // 根据水平跨度与起止高度差计算自然拱弧，避免水平连线僵直如尺绘
  const flatFactor = Math.max(0, 1 - Math.abs(dy) / 160);
  const baseArch = Math.min(36, Math.max(15, dx * 0.072)) * (0.82 + 0.36 * flatFactor);
  const nearTop = sy - topCeiling < 86;
  const nearBottom = bottomFloor - sy < 72;

  let archDir: number;
  if (nearTop) {
    archDir = 1;
  } else if (nearBottom) {
    archDir = -1;
  } else if (crowdedRight) {
    // 连续并排标签优先根据目标方向做柔和上扬或下弯，尽量绕开右侧同行标签
    archDir = dy > 28 ? 1 : -1;
  } else {
    archDir = dy > 95 ? 1 : -1;
  }

  const organicArch = archDir * baseArch * (1 + j1 * 0.24) + (laneSlot % 3 - 1) * 5.5;

  // 非对称控制点（手写曲线特征：起笔略轻快上挑/下弯，落笔柔和收束指向卡片）
  const t1 = (crowdedRight ? 0.24 : 0.33) + j1 * 0.055;
  const t2 = 0.69 + j2 * 0.055;

  const cp1x = sx + dx * t1;
  const cp1y = Math.max(
    topCeiling + 6,
    Math.min(bottomFloor - 6, sy + dy * 0.12 + organicArch),
  );

  const cp2x = sx + dx * t2;
  const tailLift = flatFactor * organicArch * 0.42 + j3 * 11;
  const cp2y = Math.max(
    topCeiling + 6,
    Math.min(bottomFloor - 6, ty - dy * 0.14 + tailLift),
  );

  // 末端切线方向 T = P3 - P2（用于对齐手绘箭尖，并让虚线主干提前 1.8px 收尾）
  let vx = tx - cp2x;
  let vy = ty - cp2y;
  const vLen = Math.hypot(vx, vy) || 1;
  vx /= vLen;
  vy /= vLen;

  const shaftEndX = tx - vx * 1.8;
  const shaftEndY = ty - vy * 1.8;

  const shaftPath = `M ${round1(sx)} ${round1(sy)} C ${round1(cp1x)} ${round1(cp1y)}, ${round1(cp2x)} ${round1(cp2y)}, ${round1(shaftEndX)} ${round1(shaftEndY)}`;

  // 手写双笔微弧箭头（两翼角度与长度带有细微手绘不对称感）
  const theta = Math.atan2(vy, vx);
  const wingLen1 = 9.4 + j1 * 0.9;
  const wingLen2 = 9.0 - j2 * 0.9;
  const spread1 = 0.43 + j2 * 0.05;
  const spread2 = 0.46 - j1 * 0.05;

  const a1 = theta + Math.PI - spread1;
  const a2 = theta + Math.PI + spread2;

  const wx1 = tx + Math.cos(a1) * wingLen1;
  const wy1 = ty + Math.sin(a1) * wingLen1;
  const wx2 = tx + Math.cos(a2) * wingLen2;
  const wy2 = ty + Math.sin(a2) * wingLen2;

  // 每条箭翼中点略微外弓 1.1px，形成钢笔/触控笔轻挑的笔锋
  const nx = -vy;
  const ny = vx;
  const qx1 = (wx1 + tx) * 0.5 - nx * (1.1 + j3 * 0.35);
  const qy1 = (wy1 + ty) * 0.5 - ny * (1.1 + j3 * 0.35);
  const qx2 = (wx2 + tx) * 0.5 + nx * (1.0 - j3 * 0.35);
  const qy2 = (wy2 + ty) * 0.5 + ny * (1.0 - j3 * 0.35);

  const arrowPath =
    `M ${round1(wx1)} ${round1(wy1)} Q ${round1(qx1)} ${round1(qy1)} ${round1(tx)} ${round1(ty)} ` +
    `M ${round1(wx2)} ${round1(wy2)} Q ${round1(qx2)} ${round1(qy2)} ${round1(tx)} ${round1(ty)}`;

  const dashArray = DASH_PATTERNS[seed % DASH_PATTERNS.length] ?? DASH_PATTERNS[0]!;
  return { shaftPath, arrowPath, dashArray };
}

/**
 * 计算当前视口内所有可见引用标签到右侧证据卡片的手写虚线箭头几何。
 */
export function computeCitationGuides(input: GuideLayoutInput): GuideCurve[] {
  const { citations, cards, chatBounds, rightBounds, focusedEvidenceId } = input;
  const maxCurves = input.maxCurves ?? DEFAULT_MAX_CURVES;

  if (
    citations.length === 0 ||
    cards.length === 0 ||
    chatBounds.width <= 0 ||
    rightBounds.width <= 0 ||
    rightBounds.left <= chatBounds.left + 40
  ) {
    return [];
  }

  const cardById = new Map<string, EvidenceCardAnchorInput>();
  const toneById = new Map<string, number>();
  cards.forEach((card, idx) => {
    if (!cardById.has(card.evidenceId)) {
      cardById.set(card.evidenceId, card);
      toneById.set(card.evidenceId, idx % TONE_COUNT);
    }
  });

  // 1. 筛选处于对话可视区内的引用标签（排除已滚出顶部或被底部输入框遮挡的标签）
  const visibleCitations = citations.filter((item) => {
    if (item.rect.width <= 0 || item.rect.height <= 0) return false;
    const centerY = item.rect.top + item.rect.height / 2;
    return (
      centerY >= chatBounds.top + 8 &&
      centerY <= chatBounds.bottom - 8 &&
      item.rect.right <= rightBounds.left - 18
    );
  });

  if (visibleCitations.length === 0) return [];

  // 2. 匹配右侧证据卡片，区分「右侧可视区内」与「已滚出右侧可视区」两类候选
  interface MatchedCandidate {
    citation: CitationAnchorInput;
    card: EvidenceCardAnchorInput;
    occurrenceIdx: number;
    focused: boolean;
    offscreenTarget: boolean;
    offscreenEdge: "top" | "bottom" | null;
  }

  const perEvidenceOccurrence = new Map<string, number>();
  const inViewMatched: MatchedCandidate[] = [];
  const offscreenMatched: MatchedCandidate[] = [];

  for (const citation of visibleCitations) {
    const card = cardById.get(citation.evidenceId);
    if (!card || card.rect.width <= 0 || card.rect.height <= 0) continue;

    const focused = focusedEvidenceId === citation.evidenceId;
    const cardVisible =
      card.rect.bottom >= rightBounds.top + 14 &&
      card.rect.top <= rightBounds.bottom - 14;

    const occ = perEvidenceOccurrence.get(citation.evidenceId) ?? 0;
    perEvidenceOccurrence.set(citation.evidenceId, occ + 1);

    const candidate: MatchedCandidate = {
      citation,
      card,
      occurrenceIdx: occ,
      focused,
      offscreenTarget: !cardVisible,
      offscreenEdge: cardVisible
        ? null
        : card.rect.bottom < rightBounds.top + 14
          ? "top"
          : "bottom",
    };

    if (cardVisible) {
      inViewMatched.push(candidate);
    } else {
      offscreenMatched.push(candidate);
    }
  }

  let matched: MatchedCandidate[];
  if (inViewMatched.length > 0) {
    // 已有卡片在右侧可视区时，优先连接可视卡片 + 当前聚焦项，避免边角堆叠杂线
    matched = [
      ...inViewMatched,
      ...offscreenMatched.filter((item) => item.focused),
    ];
  } else if (offscreenMatched.length > 0) {
    // 未选中任何证据且可视正文对应的卡片尚未滚入右侧窗口时，
    // 回退绘制指向右侧上/下边缘的柔和方向曲线，确保开启辅助线立即可见
    const focusedOffscreen = offscreenMatched.filter((item) => item.focused);
    const othersOffscreen = offscreenMatched.filter((item) => !item.focused);
    matched = [...focusedOffscreen, ...othersOffscreen].slice(0, Math.min(6, maxCurves));
  } else {
    return [];
  }

  // 聚焦项优先保留，避免达到上限时被截断
  const prioritized =
    matched.length > maxCurves
      ? [
          ...matched.filter((m) => m.focused),
          ...matched.filter((m) => !m.focused),
        ].slice(0, maxCurves)
      : matched;

  // 统计每张目标卡片将汇入多少条连线，用于终点扇形分散
  const targetTotals = new Map<string, number>();
  for (const item of prioritized) {
    targetTotals.set(
      item.citation.evidenceId,
      (targetTotals.get(item.citation.evidenceId) ?? 0) + 1,
    );
  }
  const targetCursor = new Map<string, number>();
  let topEdgeCursor = 0;
  let bottomEdgeCursor = 0;

  const topCeiling = Math.min(chatBounds.top, rightBounds.top);
  const bottomFloor = Math.max(chatBounds.bottom, rightBounds.bottom);
  const hasFocus = focusedEvidenceId !== null;

  const curves: GuideCurve[] = prioritized.map((item, globalIdx) => {
    const { citation, card, occurrenceIdx, focused, offscreenTarget, offscreenEdge } = item;
    const id = citation.evidenceId;
    const totalToCard = targetTotals.get(id) ?? 1;
    const slot = targetCursor.get(id) ?? 0;
    targetCursor.set(id, slot + 1);

    // 终点 Y：可视卡片落在左边缘上三分之一处并扇形分散；滚出可视区的卡片沿上/下边柔和错开
    let endY: number;
    if (offscreenTarget && offscreenEdge === "top") {
      endY = Math.min(rightBounds.bottom - 18, rightBounds.top + 16 + topEdgeCursor * 10);
      topEdgeCursor += 1;
    } else if (offscreenTarget && offscreenEdge === "bottom") {
      endY = Math.max(rightBounds.top + 18, rightBounds.bottom - 16 - bottomEdgeCursor * 10);
      bottomEdgeCursor += 1;
    } else {
      const fanOffset = totalToCard > 1 ? (slot - (totalToCard - 1) / 2) * 11 : 0;
      const rawTargetY = card.rect.top + Math.min(34, card.rect.height * 0.34) + fanOffset;
      endY = Math.max(
        rightBounds.top + 14,
        Math.min(rightBounds.bottom - 14, rawTargetY),
      );
    }
    const endX = Math.max(card.rect.left, rightBounds.left) - 4;

    // 起点：常规从标签右侧边缘起笔；同行右侧紧邻另一标签时从上/下肩部轻巧起笔
    const crowded = Boolean(citation.crowdedRight);
    let startX = citation.rect.right + 2.5;
    let startY = citation.rect.top + citation.rect.height * 0.5;
    if (crowded) {
      startX = citation.rect.left + citation.rect.width * 0.72;
      startY = endY > startY + 28 ? citation.rect.bottom + 1 : citation.rect.top - 1;
    }

    const seed = hashString(`${id}#${occurrenceIdx}`);
    const { shaftPath, arrowPath, dashArray } = buildHandDrawnArrow({
      sx: startX,
      sy: startY,
      tx: endX,
      ty: endY,
      seed,
      topCeiling,
      bottomFloor,
      crowdedRight: crowded,
      laneSlot: globalIdx,
    });

    return {
      key: `${id}:${occurrenceIdx}`,
      evidenceId: id,
      toneIndex: toneById.get(id) ?? 0,
      startX: round1(startX),
      startY: round1(startY),
      endX: round1(endX),
      endY: round1(endY),
      shaftPath,
      arrowPath,
      dashArray,
      focused,
      dimmed: hasFocus && !focused,
      offscreenTarget,
    };
  });

  // 聚焦曲线最后绘制，保证压在背景虚线之上
  curves.sort((a, b) => Number(a.focused) - Number(b.focused));
  return curves;
}
