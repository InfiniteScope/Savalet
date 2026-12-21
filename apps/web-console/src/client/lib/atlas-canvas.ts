import {
  computeLabelOffset,
  type PositionedAtlasNode,
  type RadialAtlasLayout,
} from "./atlas-layout.ts";
import {
  computeControlPointForHierarchy,
  createAtlasPhysicsState,
  stepAtlasPhysics,
  type AtlasBody,
  type AtlasPhysicsState,
} from "./atlas-physics.ts";
import type { AtlasNode } from "./types.ts";

/**
 * 高性能 HiDPI Canvas 2D 渲染与丝滑相机引擎（60/120fps，零 React 重渲染）。
 *
 * 解决痛点：
 * - 零闪烁：缩放、拖动、悬停全部在 Canvas 内部闭环完成，React 绝不覆写运动坐标；
 * - 极度流畅：滚轮以鼠标指针为锚点平滑插值缩放、拖拽带轻柔惯性滑行、聚焦/FIT 平滑飞行；
 * - 零文字叠压：每帧按优先级执行屏幕空间包围盒（AABB）碰撞检测，随缩放动态揭示细节（Semantic Zoom LOD）；
 * - 纯哑光新瑞士制图美学：从 CSS 变量实时读取浅/深双主题配色，严格兼容 CSP 零内联样式；
 * - 智能休眠：关闭微动效且相机/透明度过渡平稳后自动停止 rAF（闲置 0% CPU）。
 */

export interface AtlasCanvasPalette {
  bg: string;
  orbitStroke: string;
  orbitCore: string;
  bandEdge: string;
  orbitText: string;
  edgeHierarchy: string;
  edgeHierarchyActive: string;
  edgeTag: string;
  edgeTagActive: string;
  centerFill: string;
  centerStroke: string;
  domainFill: string;
  topicFill: string;
  docFill: string;
  tagFill: string;
  tagStroke: string;
  haloSelected: string;
  haloPinned: string;
  haloRecent: string;
  inkPrimary: string;
  inkSecondary: string;
  inkMuted: string;
  accentTeal: string;
  tooltipBg: string;
  tooltipBorder: string;
  fontSans: string;
  fontMono: string;
}

export interface AtlasRenderConfig {
  en: boolean;
  showHierarchyEdges: boolean;
  showTagEdges: boolean;
  highlightRecent: boolean;
  motionEnabled: boolean;
  gravityEnabled: boolean;
  selectedId: string | null;
  focusedIds: ReadonlySet<string> | null;
  quickFilter: "all" | "pinned" | "recent";
  pinnedSet: ReadonlySet<string>;
  recentSet: ReadonlySet<string>;
  focusMode: boolean;
  computeFocusForHover: (nodeId: string) => ReadonlySet<string> | null;
}

export interface AtlasCanvasCallbacks {
  onSelectNode: (node: AtlasNode | null) => void;
  onDoubleClickNode: (node: AtlasNode) => void;
  onZoomPercentChange: (pct: number) => void;
}

export interface AtlasCanvasController {
  setLayout(layout: RadialAtlasLayout | null, resetCamera: boolean): void;
  setConfig(config: AtlasRenderConfig): void;
  refreshPalette(): void;
  zoomBy(factor: number): void;
  setZoomAbsolute(scale: number): void;
  fitToScreen(instant?: boolean): void;
  flyToNode(nodeId: string): boolean;
  destroy(): void;
}

interface CameraState {
  x: number;
  y: number;
  zoom: number;
  targetX: number;
  targetY: number;
  targetZoom: number;
  vx: number;
  vy: number;
}

interface LabelBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

interface InteractiveLabelRect extends LabelBox {
  nodeId: string;
}

/** 相对 FIT 基准的缩放范围：防止缩得过小成一团，也保证放大细节充裕。 */
const MIN_RELATIVE_ZOOM = 0.78;
const MAX_RELATIVE_ZOOM = 3.8;

function readCssPalette(el: HTMLElement): AtlasCanvasPalette {
  const cs = window.getComputedStyle(el);
  const pick = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
  return {
    bg: pick("--atlas-canvas-bg", "#f7f7f7"),
    orbitStroke: pick("--atlas-orbit-stroke", "rgba(15, 20, 26, 0.10)"),
    orbitCore: pick("--atlas-orbit-core", "rgba(15, 82, 76, 0.22)"),
    bandEdge: pick("--atlas-band-edge", "rgba(15, 82, 76, 0.045)"),
    orbitText: pick("--atlas-orbit-text", "#6d817e"),
    edgeHierarchy: pick("--atlas-edge-hierarchy", "rgba(15, 82, 76, 0.19)"),
    edgeHierarchyActive: pick("--atlas-edge-hierarchy-active", "rgba(30, 126, 116, 0.62)"),
    edgeTag: pick("--atlas-edge-tag", "rgba(100, 116, 139, 0.17)"),
    edgeTagActive: pick("--atlas-edge-tag-active", "rgba(17, 102, 94, 0.52)"),
    centerFill: pick("--atlas-center-fill", "#ffffff"),
    centerStroke: pick("--atlas-center-stroke", "#0f524c"),
    domainFill: pick("--atlas-domain-fill", "#0f524c"),
    topicFill: pick("--atlas-topic-fill", "#1e7e74"),
    docFill: pick("--atlas-doc-fill", "#858585"),
    tagFill: pick("--atlas-tag-fill", "#ffffff"),
    tagStroke: pick("--atlas-tag-stroke", "#6d817e"),
    haloSelected: pick("--atlas-halo-selected", "rgba(17, 102, 94, 0.56)"),
    haloPinned: pick("--atlas-halo-pinned", "rgba(17, 102, 94, 0.48)"),
    haloRecent: pick("--atlas-halo-recent", "rgba(30, 126, 116, 0.46)"),
    inkPrimary: pick("--ink-primary", "#10201e"),
    inkSecondary: pick("--ink-secondary", "#415653"),
    inkMuted: pick("--ink-muted", "#6d817e"),
    accentTeal: pick("--accent-teal", "#1e7e74"),
    tooltipBg: pick("--bg-surface", "#ffffff"),
    tooltipBorder: pick("--line-strong", "rgba(15, 82, 76, 0.18)"),
    fontSans: pick("--font-sans", "system-ui, sans-serif"),
    fontMono: pick("--font-mono", "monospace"),
  };
}

function truncateText(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

/** 绘制仿 Apple 连续曲率（G2 超椭圆近似）圆角矩形路径，消除标准圆弧起止处生硬折角。 */
function traceContinuousRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, w * 0.5, h * 0.5));
  const p = Math.min(r * 1.528, w * 0.5, h * 0.5);
  const c1 = p * 0.44;
  const c2 = p * 0.14;
  const x2 = x + w;
  const y2 = y + h;

  ctx.beginPath();
  ctx.moveTo(x + p, y);
  ctx.lineTo(x2 - p, y);
  ctx.bezierCurveTo(x2 - c1, y, x2 - c2, y, x2 - c2 * 0.45, y + c2 * 0.45);
  ctx.bezierCurveTo(x2, y + c2, x2, y + c1, x2, y + p);
  ctx.lineTo(x2, y2 - p);
  ctx.bezierCurveTo(x2, y2 - c1, x2, y2 - c2, x2 - c2 * 0.45, y2 - c2 * 0.45);
  ctx.bezierCurveTo(x2 - c2, y2, x2 - c1, y2, x2 - p, y2);
  ctx.lineTo(x + p, y2);
  ctx.bezierCurveTo(x + c1, y2, x + c2, y2, x + c2 * 0.45, y2 - c2 * 0.45);
  ctx.bezierCurveTo(x, y2 - c2, x, y2 - c1, x, y2 - p);
  ctx.lineTo(x, y + p);
  ctx.bezierCurveTo(x, y + c1, x, y + c2, x + c2 * 0.45, y + c2 * 0.45);
  ctx.bezierCurveTo(x + c2, y, x + c1, y, x + p, y);
  ctx.closePath();
}

function boxesOverlap(a: LabelBox, b: LabelBox): boolean {
  return !(a.x2 < b.x1 || a.x1 > b.x2 || a.y2 < b.y1 || a.y1 > b.y2);
}

export function createAtlasCanvasController(
  canvas: HTMLCanvasElement,
  initialConfig: AtlasRenderConfig,
  callbacks: AtlasCanvasCallbacks,
): AtlasCanvasController {
  const ctx = canvas.getContext("2d", { alpha: false });
  let palette = readCssPalette(canvas);
  let layout: RadialAtlasLayout | null = null;
  let physics: AtlasPhysicsState | null = null;
  let config: AtlasRenderConfig = initialConfig;

  let width = 800;
  let height = 600;
  let dpr = 1;
  let fitScale = 1;

  const camera: CameraState = {
    x: 0,
    y: 0,
    zoom: 1,
    targetX: 0,
    targetY: 0,
    targetZoom: 1,
    vx: 0,
    vy: 0,
  };

  let hoveredId: string | null = null;
  let pointerScreenX = 0;
  let pointerScreenY = 0;
  let pointerInside = false;

  /** 标签防闪现滞回状态（记录每节点标签平滑透明度与上一帧可见态）以及可点击文字热区。 */
  const labelAlphaMap = new Map<string, number>();
  const labelVisibleSet = new Set<string>();
  let interactiveLabels: InteractiveLabelRect[] = [];
  let labelFadeActive = false;

  let dragging = false;
  let dragMoved = false;
  let dragPointerId = -1;
  let lastDragX = 0;
  let lastDragY = 0;
  let lastDragTime = 0;
  let lastClickTime = 0;
  let lastClickNodeId: string | null = null;
  let lastReportedZoomPct = 100;

  let rafId = 0;
  let lastFrameTs = 0;
  let lastStepDt = 0.016;
  let destroyed = false;

  function minZoomBound(): number {
    return Math.max(0.42, fitScale * MIN_RELATIVE_ZOOM);
  }

  function maxZoomBound(): number {
    return Math.max(2.6, fitScale * MAX_RELATIVE_ZOOM);
  }

  function clampZoom(z: number): number {
    return Math.min(maxZoomBound(), Math.max(minZoomBound(), z));
  }

  /** 放大时节点采用次线性点径增长（类似地图/Obsidian），真正拉开相邻节点留白。 */
  function visualWorldRadius(baseRadius: number): number {
    const rel = camera.zoom / Math.max(0.35, fitScale);
    if (rel <= 1) return baseRadius;
    const screenScale = Math.pow(rel, 0.68);
    return baseRadius * (screenScale / rel);
  }

  function computeFitScale(): number {
    if (!layout) return 1;
    // 为底部悬浮操控栏留出 72px 垂直安全呼吸区，确保最底部 #tag 不紧贴搜索框
    const usableW = Math.max(240, width - 36);
    const usableH = Math.max(240, height - 76);
    const minSide = Math.min(usableW, usableH);
    const diameter = layout.boundsRadius * 2;
    return Math.min(1.35, Math.max(0.5, (minSide * 0.94) / diameter));
  }

  function fitCenterY(scale: number): number {
    return scale > 0 ? -18 / scale : 0;
  }

  function resizeBuffer(): void {
    const rect = canvas.getBoundingClientRect();
    const nextW = Math.max(1, Math.round(rect.width));
    const nextH = Math.max(1, Math.round(rect.height));
    const nextDpr = Math.min(2.5, Math.max(1, window.devicePixelRatio || 1));
    if (nextW === width && nextH === height && nextDpr === dpr) return;
    const prevFit = fitScale;
    width = nextW;
    height = nextH;
    dpr = nextDpr;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    fitScale = computeFitScale();
    if (Math.abs(camera.targetZoom - prevFit) < 0.03 && Math.abs(camera.targetX) < 2) {
      const cy = fitCenterY(fitScale);
      camera.zoom = fitScale;
      camera.targetZoom = fitScale;
      camera.y = cy;
      camera.targetY = cy;
    } else {
      camera.zoom = clampZoom(camera.zoom);
      camera.targetZoom = clampZoom(camera.targetZoom);
    }
    requestFrame();
  }

  function screenToWorld(sx: number, sy: number): { wx: number; wy: number } {
    return {
      wx: (sx - width * 0.5) / camera.zoom - camera.x,
      wy: (sy - height * 0.5) / camera.zoom - camera.y,
    };
  }

  function worldToScreen(wx: number, wy: number): { sx: number; sy: number } {
    return {
      sx: (wx + camera.x) * camera.zoom + width * 0.5,
      sy: (wy + camera.y) * camera.zoom + height * 0.5,
    };
  }

  function hitTest(sx: number, sy: number): AtlasNode | null {
    if (!layout || !physics) return null;
    const { wx, wy } = screenToWorld(sx, sy);
    let bestNode: AtlasNode | null = null;
    let bestDistSq = Number.POSITIVE_INFINITY;

    // 1. 优先命中圆点本体（附带友好触控/鼠标热区）
    const hitPadWorld = Math.max(6, 9 / camera.zoom);
    for (let i = 0; i < physics.bodies.length; i += 1) {
      const b = physics.bodies[i]!;
      const hitR = visualWorldRadius(b.radius) + hitPadWorld;
      const dx = wx - b.x;
      const dy = wy - b.y;
      const dSq = dx * dx + dy * dy;
      if (dSq <= hitR * hitR && dSq < bestDistSq) {
        const item = layout.nodeById.get(b.id);
        if (item) {
          bestDistSq = dSq;
          bestNode = item.node;
        }
      }
    }
    if (bestNode) return bestNode;

    // 2. 命中屏幕上已显示的节点标题文字（悬停或点击文字同样生效）
    for (let i = 0; i < interactiveLabels.length; i += 1) {
      const rect = interactiveLabels[i]!;
      if (sx >= rect.x1 - 3 && sx <= rect.x2 + 3 && sy >= rect.y1 - 2 && sy <= rect.y2 + 2) {
        const item = layout.nodeById.get(rect.nodeId);
        if (item) return item.node;
      }
    }
    return null;
  }

  function reportZoomIfChanged(): void {
    const base = fitScale > 0 ? fitScale : 1;
    const pct = Math.round((camera.zoom / base) * 100);
    if (pct !== lastReportedZoomPct) {
      lastReportedZoomPct = pct;
      callbacks.onZoomPercentChange(pct);
    }
  }

  function updateCursor(): void {
    canvas.classList.toggle("dragging", dragging);
    canvas.classList.toggle("node-hover", !dragging && hoveredId !== null);
  }

  function renderFrame(): void {
    if (!ctx || !layout || !physics) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, width, height);

    const activeFocusSet =
      config.focusMode && hoveredId && !config.selectedId
        ? config.computeFocusForHover(hoveredId)
        : config.focusedIds;

    // ---------- 世界空间：同心轨道、连线与哑光节点 ----------
    ctx.save();
    ctx.translate(width * 0.5, height * 0.5);
    ctx.scale(camera.zoom, camera.zoom);
    ctx.translate(camera.x, camera.y);

    const invZoom = 1 / Math.max(0.4, camera.zoom);

    // 1. 中心参考环与 4 层同心虚线轨道
    ctx.strokeStyle = palette.orbitCore;
    ctx.lineWidth = Math.max(0.7, 0.95 * invZoom);
    ctx.setLineDash([2.5 * invZoom, 4 * invZoom]);
    ctx.beginPath();
    ctx.arc(0, 0, 36, 0, Math.PI * 2);
    ctx.stroke();

    for (const orbit of layout.orbits) {
      // 极淡宽轨道带边界线
      ctx.setLineDash([]);
      ctx.strokeStyle = palette.bandEdge;
      ctx.lineWidth = Math.max(0.5, 0.7 * invZoom);
      ctx.beginPath();
      ctx.arc(0, 0, orbit.bandMin, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 0, orbit.bandMax, 0, Math.PI * 2);
      ctx.stroke();

      // 主虚线同心轨道
      ctx.strokeStyle = palette.orbitStroke;
      ctx.lineWidth = Math.max(0.65, 0.95 * invZoom);
      ctx.setLineDash(
        orbit.ring === 4
          ? [2 * invZoom, 5.5 * invZoom]
          : [3.5 * invZoom, 4.5 * invZoom],
      );
      ctx.beginPath();
      ctx.arc(0, 0, orbit.radius, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // 2. 曲率弧线（层级连线 & 交叉标签连线）
    const { bodies, links } = physics;
    for (let k = 0; k < links.length; k += 1) {
      const link = links[k]!;
      if (link.kind === "hierarchy" && !config.showHierarchyEdges) continue;
      if (link.kind === "tag" && !config.showTagEdges) continue;

      const src = bodies[link.sourceIdx]!;
      const dst = bodies[link.targetIdx]!;
      const edgeAlpha = Math.min(src.alpha, dst.alpha);
      if (edgeAlpha < 0.05) continue;

      const isActiveEdge =
        activeFocusSet !== null &&
        activeFocusSet.has(src.id) &&
        activeFocusSet.has(dst.id);

      ctx.save();
      ctx.globalAlpha = activeFocusSet
        ? isActiveEdge
          ? 0.95
          : 0.1
        : Math.min(1, edgeAlpha);

      if (link.kind === "tag") {
        ctx.strokeStyle = isActiveEdge ? palette.edgeTagActive : palette.edgeTag;
        ctx.lineWidth = (isActiveEdge ? 1.35 : 0.85) * invZoom;
        ctx.setLineDash([3 * invZoom, 3.5 * invZoom]);
        const mx = (src.x + dst.x) * 0.43;
        const my = (src.y + dst.y) * 0.43;
        ctx.beginPath();
        ctx.moveTo(src.x, src.y);
        ctx.quadraticCurveTo(mx, my, dst.x, dst.y);
        ctx.stroke();
      } else {
        ctx.strokeStyle = isActiveEdge ? palette.edgeHierarchyActive : palette.edgeHierarchy;
        ctx.lineWidth = (isActiveEdge ? 1.55 : 1.0) * invZoom;
        const ctrl = computeControlPointForHierarchy(src.x, src.y, src.visualRing, dst.x, dst.y);
        ctx.beginPath();
        ctx.moveTo(src.x, src.y);
        ctx.quadraticCurveTo(ctrl.cx, ctrl.cy, dst.x, dst.y);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 3. 哑光极简节点（由外环向内环绘制，保证高层次与高亮节点始终置顶）
    const drawOrder = bodies
      .map((body, idx) => ({ body, idx, item: layout!.nodeById.get(body.id) }))
      .filter((entry): entry is { body: AtlasBody; idx: number; item: PositionedAtlasNode } =>
        Boolean(entry.item),
      )
      .sort((a, b) => b.body.visualRing - a.body.visualRing || a.body.glow - b.body.glow);

    for (const { body, item } of drawOrder) {
      const n = item.node;
      const isSelected = config.selectedId === n.id;
      const isHovered = hoveredId === n.id;
      const r = visualWorldRadius(body.radius) + body.glow * (1.35 * invZoom);

      ctx.save();
      ctx.globalAlpha = Math.max(0.14, Math.min(1, body.alpha));

      // 近期活跃软环
      if (config.highlightRecent && n.recently_active) {
        ctx.strokeStyle = palette.haloRecent;
        ctx.lineWidth = 1.4 * invZoom;
        ctx.beginPath();
        ctx.arc(body.x, body.y, r + 5 * invZoom, 0, Math.PI * 2);
        ctx.stroke();
      }

      // 钉选 / 选中 / 悬停光环
      if (isSelected || body.glow > 0.06) {
        ctx.strokeStyle = palette.haloSelected;
        ctx.lineWidth = (isSelected ? 2.4 : 1.8) * invZoom;
        ctx.beginPath();
        ctx.arc(body.x, body.y, r + (3.6 + body.glow * 1.4) * invZoom, 0, Math.PI * 2);
        ctx.stroke();
      } else if (n.pinned) {
        ctx.strokeStyle = palette.haloPinned;
        ctx.lineWidth = 1.5 * invZoom;
        ctx.setLineDash([2.5 * invZoom, 2 * invZoom]);
        ctx.beginPath();
        ctx.arc(body.x, body.y, r + 3.8 * invZoom, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // 节点本体（纯哑光扁平圆 + 极细背景隔离描边，杜绝廉价反光）
      ctx.beginPath();
      ctx.arc(body.x, body.y, r, 0, Math.PI * 2);
      if (n.kind === "center") {
        ctx.fillStyle = palette.centerFill;
        ctx.fill();
        ctx.strokeStyle = palette.centerStroke;
        ctx.lineWidth = 2 * invZoom;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(body.x, body.y, r * 0.42, 0, Math.PI * 2);
        ctx.fillStyle = palette.centerStroke;
        ctx.fill();
      } else if (n.kind === "tag") {
        ctx.fillStyle = palette.tagFill;
        ctx.fill();
        ctx.strokeStyle = isSelected || isHovered ? palette.accentTeal : palette.tagStroke;
        ctx.lineWidth = (isSelected || isHovered ? 1.8 : 1.25) * invZoom;
        ctx.stroke();
      } else {
        ctx.fillStyle =
          n.kind === "domain"
            ? palette.domainFill
            : n.kind === "topic"
              ? palette.topicFill
              : palette.docFill;
        ctx.fill();
        // 背景色细描边，让线条汇入节点处保持干净瑞士印刷锐度
        ctx.strokeStyle = palette.bg;
        ctx.lineWidth = 1.45 * invZoom;
        ctx.stroke();
      }

      ctx.restore();
    }

    ctx.restore();

    // ---------- 屏幕空间：12 点钟轨道铭文 + 无叠压语义缩放标签 ----------
    const placedBoxes: LabelBox[] = [];

    // 1. 轨道铭文（固定 12 点钟走廊）
    ctx.save();
    ctx.font = `600 10px ${palette.fontMono}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    for (const orbit of layout.orbits) {
      const topPos = worldToScreen(0, -orbit.radius);
      if (topPos.sy < 12 || topPos.sy > height - 48) continue;
      const text = config.en ? orbit.code : `${orbit.code} · ${orbit.label}`;
      const tw = ctx.measureText(text).width;
      const box: LabelBox = {
        x1: topPos.sx - tw * 0.5 - 4,
        y1: topPos.sy - 17,
        x2: topPos.sx + tw * 0.5 + 4,
        y2: topPos.sy - 3,
      };
      placedBoxes.push(box);
      ctx.lineWidth = 3.5;
      ctx.lineJoin = "round";
      ctx.strokeStyle = palette.bg;
      ctx.strokeText(text, topPos.sx, topPos.sy - 5);
      ctx.fillStyle = palette.orbitText;
      ctx.fillText(text, topPos.sx, topPos.sy - 5);
    }
    ctx.restore();

    // 2. 节点文字标签（双边距滞回碰撞 + 200ms 平滑淡入淡出，彻底杜绝缓行或缩放时文字闪现）
    const relZoom = camera.zoom / Math.max(0.35, fitScale);
    const labelFadeLerp = 1 - Math.exp(-9.5 * lastStepDt);
    const nextInteractiveLabels: InteractiveLabelRect[] = [];
    const nextVisibleSet = new Set<string>();
    labelFadeActive = false;

    const labelCandidates = drawOrder
      .map(({ body, item }) => {
        const n = item.node;
        const isSelected = config.selectedId === n.id;
        const isHovered = hoveredId === n.id;
        const inActiveFocus = activeFocusSet !== null && activeFocusSet.has(n.id);

        let priority = 0;
        let eligible = false;
        if (isSelected) {
          priority = 1000;
          eligible = true;
        } else if (isHovered) {
          priority = 950;
          eligible = true;
        } else if (n.kind === "center") {
          priority = 900;
          eligible = true;
        } else if (n.pinned) {
          priority = 800;
          eligible = true;
        } else if (n.kind === "domain") {
          priority = 700 + Math.min(50, n.doc_count);
          eligible = true;
        } else if (n.kind === "tag") {
          priority = 520 + (inActiveFocus ? 200 : 0) + n.doc_count;
          eligible = relZoom >= 0.78 || inActiveFocus;
        } else if (n.kind === "topic") {
          priority = 420 + (inActiveFocus ? 240 : 0) + Math.min(40, n.doc_count);
          eligible = item.showLabelByDefault || inActiveFocus || relZoom >= 1.15;
        } else if (n.kind === "document") {
          priority = 220 + (inActiveFocus ? 280 : 0);
          eligible = item.showLabelByDefault || inActiveFocus || relZoom >= 1.55;
        }
        return { body, item, priority, eligible, isSelected, isHovered };
      })
      .sort((a, b) => b.priority - a.priority);

    ctx.save();
    ctx.textBaseline = "middle";
    for (const c of labelCandidates) {
      const n = c.item.node;
      const pos = worldToScreen(c.body.x, c.body.y);
      const offscreen = pos.sx < -90 || pos.sx > width + 90 || pos.sy < -34 || pos.sy > height + 34;

      const fontSize =
        n.kind === "center"
          ? 12.5
          : n.kind === "domain"
            ? 12
            : n.kind === "topic"
              ? 11
              : 10.5;
      const weight =
        n.kind === "center" || c.isSelected || c.isHovered
          ? "650"
          : n.kind === "domain"
            ? "600"
            : "500";
      const family = n.kind === "tag" ? palette.fontMono : palette.fontSans;
      ctx.font = `${weight} ${fontSize}px ${family}`;

      const rawLabel = n.pinned
        ? `• ${truncateText(n.label, n.kind === "domain" ? 14 : 18)}`
        : truncateText(n.label, n.kind === "domain" ? 14 : 18);

      const angle = Math.atan2(c.body.y, c.body.x);
      const screenR = visualWorldRadius(c.body.radius) * camera.zoom;
      const off = computeLabelOffset(angle, screenR, c.body.visualRing);
      const lx = pos.sx + off.labelDx;
      const ly = pos.sy + off.labelDy;

      const tw = ctx.measureText(rawLabel).width;
      const baseX1 =
        off.labelAnchor === "start"
          ? lx
          : off.labelAnchor === "end"
            ? lx - tw
            : lx - tw * 0.5;
      const rawBox: LabelBox = {
        x1: baseX1,
        y1: ly - fontSize * 0.58,
        x2: baseX1 + tw,
        y2: ly + fontSize * 0.58,
      };

      // 滞回边距：已经显示的标签用紧凑边距（防抖动退出），新进入的标签需更宽敞留白（防擦边闪入）
      const wasVisible = labelVisibleSet.has(n.id);
      const padX = wasVisible ? 3 : 10;
      const padY = wasVisible ? 2 : 6;
      const testBox: LabelBox = {
        x1: rawBox.x1 - padX,
        y1: rawBox.y1 - padY,
        x2: rawBox.x2 + padX,
        y2: rawBox.y2 + padY,
      };

      const forceShow = c.isSelected || c.isHovered || n.kind === "center";
      let wantsVisible = false;
      if (!offscreen && c.eligible && c.body.alpha > 0.22) {
        if (forceShow || !placedBoxes.some((existing) => boxesOverlap(existing, testBox))) {
          wantsVisible = true;
          nextVisibleSet.add(n.id);
          placedBoxes.push({
            x1: rawBox.x1 - 5,
            y1: rawBox.y1 - 3,
            x2: rawBox.x2 + 5,
            y2: rawBox.y2 + 3,
          });
        }
      }

      const prevAlpha = labelAlphaMap.get(n.id) ?? (wantsVisible ? 1 : 0);
      const targetLabelAlpha = wantsVisible ? 1 : 0;
      const nextAlpha = forceShow
        ? 1
        : prevAlpha + (targetLabelAlpha - prevAlpha) * labelFadeLerp;
      if (Math.abs(targetLabelAlpha - nextAlpha) > 0.015) {
        labelFadeActive = true;
        labelAlphaMap.set(n.id, nextAlpha);
      } else {
        labelAlphaMap.set(n.id, targetLabelAlpha);
      }

      const finalAlpha = Math.min(1, nextAlpha * c.body.alpha * (c.isSelected || c.isHovered ? 1 : 0.94));
      if (finalAlpha < 0.04 || offscreen) continue;

      if (wantsVisible) {
        nextInteractiveLabels.push({ nodeId: n.id, ...rawBox });
      }

      ctx.globalAlpha = finalAlpha;
      ctx.textAlign =
        off.labelAnchor === "start"
          ? "left"
          : off.labelAnchor === "end"
            ? "right"
            : "center";
      ctx.lineWidth = 3.4;
      ctx.lineJoin = "round";
      ctx.strokeStyle = palette.bg;
      ctx.strokeText(rawLabel, lx, ly);
      ctx.fillStyle =
        n.kind === "center" || c.isSelected || c.isHovered
          ? palette.accentTeal
          : n.kind === "domain"
            ? palette.inkPrimary
            : n.kind === "tag"
              ? palette.inkMuted
              : palette.inkSecondary;
      ctx.fillText(rawLabel, lx, ly);
    }
    ctx.restore();

    labelVisibleSet.clear();
    for (const id of nextVisibleSet) labelVisibleSet.add(id);
    interactiveLabels = nextInteractiveLabels;

    // 3. 悬停极简瑞士风微提示条（精确显示全名与覆盖文档数，替代嘈杂的 +N 药丸）
    if (hoveredId && !dragging) {
      const hoveredItem = layout.nodeById.get(hoveredId);
      const hoveredBody = physics.bodies[physics.indexById.get(hoveredId) ?? -1];
      if (hoveredItem && hoveredBody) {
        const n = hoveredItem.node;
        const pos = worldToScreen(hoveredBody.x, hoveredBody.y);
        const subtitle =
          n.kind === "document"
            ? n.partition_name || n.rel_path || (config.en ? "Read document" : "点击阅读原文")
            : config.en ? `Documents · ${n.doc_count}` : `${n.doc_count} 篇文档`;
        const text = `${n.label}  ·  ${subtitle}`;
        ctx.save();
        ctx.font = `500 12px ${palette.fontSans}`;
        const tw = ctx.measureText(text).width;
        const padX = 10;
        const boxW = tw + padX * 2;
        const boxH = 26;
        const bx = Math.min(width - boxW - 14, Math.max(14, pos.sx - boxW * 0.5));
        const by = Math.max(14, pos.sy - hoveredBody.radius * camera.zoom - boxH - 12);

        ctx.fillStyle = palette.tooltipBg;
        ctx.strokeStyle = palette.tooltipBorder;
        ctx.lineWidth = 1;
        traceContinuousRect(ctx, bx, by, boxW, boxH, 9);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = palette.inkPrimary;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(text, bx + padX, by + boxH * 0.5 + 0.5);
        ctx.restore();
      }
    }
  }

  function stepAndDraw(nowTs: number): void {
    rafId = 0;
    if (destroyed) return;
    if (document.hidden) {
      lastFrameTs = nowTs;
      return;
    }

    const dt = lastFrameTs > 0 ? Math.min(0.05, Math.max(0.001, (nowTs - lastFrameTs) / 1000)) : 0.016;
    lastStepDt = dt;
    lastFrameTs = nowTs;

    let needMoreFrames = false;

    // 1. 丝滑相机插值 + 拖拽惯性滑行
    if (!dragging) {
      if (Math.hypot(camera.vx, camera.vy) > 0.4) {
        camera.targetX += camera.vx * dt;
        camera.targetY += camera.vy * dt;
        const friction = Math.exp(-9.5 * dt);
        camera.vx *= friction;
        camera.vy *= friction;
        needMoreFrames = true;
      } else {
        camera.vx = 0;
        camera.vy = 0;
      }
    }

    const camLerp = 1 - Math.exp(-15 * dt);
    const dx = camera.targetX - camera.x;
    const dy = camera.targetY - camera.y;
    const dz = camera.targetZoom - camera.zoom;
    if (Math.abs(dx) > 0.05 || Math.abs(dy) > 0.05 || Math.abs(dz) > 0.0005) {
      camera.x += dx * camLerp;
      camera.y += dy * camLerp;
      camera.zoom += dz * camLerp;
      needMoreFrames = true;
    } else {
      camera.x = camera.targetX;
      camera.y = camera.targetY;
      camera.zoom = camera.targetZoom;
    }
    reportZoomIfChanged();

    // 2. 推进平和微动效与平滑聚焦透明度
    if (physics) {
      const effectiveFocus =
        config.focusMode && hoveredId && !config.selectedId
          ? config.computeFocusForHover(hoveredId)
          : config.focusedIds;
      const physActive = stepAtlasPhysics(physics, dt, {
        motionEnabled: config.motionEnabled,
        gravityEnabled: config.gravityEnabled,
        hoveredId,
        selectedId: config.selectedId,
        focusedIds: effectiveFocus,
        quickFilter: config.quickFilter,
        pinnedSet: config.pinnedSet,
        recentSet: config.recentSet,
      });
      if (physActive) needMoreFrames = true;
    }

    renderFrame();
    if (labelFadeActive) needMoreFrames = true;

    if (needMoreFrames || dragging) {
      rafId = window.requestAnimationFrame(stepAndDraw);
    }
  }

  function requestFrame(): void {
    if (destroyed || rafId !== 0) return;
    lastFrameTs = performance.now();
    rafId = window.requestAnimationFrame(stepAndDraw);
  }

  // ---------- 指针与滚轮事件（全部直通 Canvas，零 React setState 抖动） ----------
  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    const rect = canvas.getBoundingClientRect();
    pointerScreenX = event.clientX - rect.left;
    pointerScreenY = event.clientY - rect.top;
    dragging = true;
    dragMoved = false;
    dragPointerId = event.pointerId;
    lastDragX = pointerScreenX;
    lastDragY = pointerScreenY;
    lastDragTime = performance.now();
    camera.vx = 0;
    camera.vy = 0;
    canvas.setPointerCapture(event.pointerId);
    updateCursor();
    requestFrame();
  };

  const onPointerMove = (event: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    const sx = event.clientX - rect.left;
    const sy = event.clientY - rect.top;
    pointerScreenX = sx;
    pointerScreenY = sy;
    pointerInside = true;

    if (dragging && event.pointerId === dragPointerId) {
      const dx = sx - lastDragX;
      const dy = sy - lastDragY;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) dragMoved = true;
      const nowMs = performance.now();
      const dtSec = Math.max(0.004, (nowMs - lastDragTime) / 1000);
      const worldDx = dx / camera.zoom;
      const worldDy = dy / camera.zoom;
      camera.x += worldDx;
      camera.y += worldDy;
      camera.targetX = camera.x;
      camera.targetY = camera.y;
      // 平滑记录拖拽释放惯性速度
      camera.vx = camera.vx * 0.45 + (worldDx / dtSec) * 0.55;
      camera.vy = camera.vy * 0.45 + (worldDy / dtSec) * 0.55;
      lastDragX = sx;
      lastDragY = sy;
      lastDragTime = nowMs;
      requestFrame();
      return;
    }

    const hit = hitTest(sx, sy);
    const nextHoverId = hit?.id ?? null;
    if (nextHoverId !== hoveredId) {
      hoveredId = nextHoverId;
      updateCursor();
      requestFrame();
    }
  };

  const onPointerUp = (event: PointerEvent) => {
    if (!dragging || event.pointerId !== dragPointerId) return;
    const wasClick = !dragMoved;
    dragging = false;
    if (canvas.hasPointerCapture(event.pointerId)) {
      canvas.releasePointerCapture(event.pointerId);
    }

    if (wasClick) {
      camera.vx = 0;
      camera.vy = 0;
      const hit = hitTest(pointerScreenX, pointerScreenY);
      const nowMs = performance.now();
      if (hit && hit.id === lastClickNodeId && nowMs - lastClickTime < 340) {
        lastClickNodeId = null;
        lastClickTime = 0;
        callbacks.onDoubleClickNode(hit);
      } else {
        lastClickNodeId = hit?.id ?? null;
        lastClickTime = nowMs;
        callbacks.onSelectNode(hit);
      }
    } else if (performance.now() - lastDragTime > 60) {
      // 停顿后松手不加惯性
      camera.vx = 0;
      camera.vy = 0;
    }

    updateCursor();
    requestFrame();
  };

  const onPointerLeave = () => {
    pointerInside = false;
    if (hoveredId !== null) {
      hoveredId = null;
      updateCursor();
      requestFrame();
    }
  };

  /** 鼠标指针锚定滚轮缩放（类似 Figma / Apple Maps，指哪缩哪且丝滑插值）。 */
  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const sx = event.clientX - rect.left;
    const sy = event.clientY - rect.top;
    // 兼容触控板平滑小步长与鼠标滚轮大步长
    const delta = Math.max(-140, Math.min(140, event.deltaY));
    const factor = Math.exp(-delta * 0.0018);
    const nextZoom = clampZoom(camera.targetZoom * factor);

    // 计算当前目标相机下鼠标指向的世界坐标，确保缩放后该世界点仍停留在鼠标正下方
    const wx = (sx - width * 0.5) / camera.targetZoom - camera.targetX;
    const wy = (sy - height * 0.5) / camera.targetZoom - camera.targetY;
    camera.targetZoom = nextZoom;
    camera.targetX = (sx - width * 0.5) / nextZoom - wx;
    camera.targetY = (sy - height * 0.5) / nextZoom - wy;
    camera.vx = 0;
    camera.vy = 0;
    requestFrame();
  };

  const onVisibilityChange = () => {
    if (!document.hidden && config.motionEnabled) {
      requestFrame();
    }
  };

  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerUp);
  canvas.addEventListener("pointerleave", onPointerLeave);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  document.addEventListener("visibilitychange", onVisibilityChange);

  const resizeObserver = new ResizeObserver(() => resizeBuffer());
  resizeObserver.observe(canvas);

  const themeObserver = new MutationObserver(() => {
    palette = readCssPalette(canvas);
    requestFrame();
  });
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });

  resizeBuffer();

  return {
    setLayout(nextLayout, resetCamera) {
      layout = nextLayout;
      physics = nextLayout ? createAtlasPhysicsState(nextLayout) : null;
      fitScale = computeFitScale();
      if (resetCamera) {
        labelAlphaMap.clear();
        labelVisibleSet.clear();
        interactiveLabels = [];
        const cy = fitCenterY(fitScale);
        camera.x = 0;
        camera.y = cy;
        camera.targetX = 0;
        camera.targetY = cy;
        camera.zoom = fitScale;
        camera.targetZoom = fitScale;
        camera.vx = 0;
        camera.vy = 0;
        hoveredId = null;
        updateCursor();
      }
      if (pointerInside && layout) {
        hoveredId = hitTest(pointerScreenX, pointerScreenY)?.id ?? null;
        updateCursor();
      }
      requestFrame();
    },

    setConfig(nextConfig) {
      config = nextConfig;
      requestFrame();
    },

    refreshPalette() {
      palette = readCssPalette(canvas);
      requestFrame();
    },

    zoomBy(factor) {
      camera.targetZoom = clampZoom(camera.targetZoom * factor);
      requestFrame();
    },

    setZoomAbsolute(relativeScale) {
      camera.targetZoom = clampZoom(fitScale * relativeScale);
      requestFrame();
    },

    fitToScreen(instant = false) {
      fitScale = computeFitScale();
      const cy = fitCenterY(fitScale);
      camera.targetX = 0;
      camera.targetY = cy;
      camera.targetZoom = fitScale;
      camera.vx = 0;
      camera.vy = 0;
      if (instant) {
        camera.x = 0;
        camera.y = cy;
        camera.zoom = fitScale;
      }
      requestFrame();
    },

    flyToNode(nodeId) {
      if (!physics) return false;
      const idx = physics.indexById.get(nodeId);
      if (idx === undefined) return false;
      const body = physics.bodies[idx]!;
      const targetZoom = clampZoom(Math.max(camera.targetZoom, fitScale * 1.35));
      camera.targetZoom = targetZoom;
      // 略微向左偏置圆心，给右侧弹出的 IN FOCUS 详情卡留出视野
      const rightCardOffset = width > 900 ? -120 / targetZoom : 0;
      camera.targetX = -body.x + rightCardOffset;
      camera.targetY = -body.y;
      camera.vx = 0;
      camera.vy = 0;
      requestFrame();
      return true;
    },

    destroy() {
      destroyed = true;
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      themeObserver.disconnect();
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerUp);
      canvas.removeEventListener("pointerleave", onPointerLeave);
      canvas.removeEventListener("wheel", onWheel);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    },
  };
}
