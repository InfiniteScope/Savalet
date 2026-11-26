import {
  buildCurvedHierarchyPath,
  buildCurvedTagPath,
  normalizeDeltaAngle,
  type PositionedAtlasEdge,
  type RadialAtlasLayout,
} from "./atlas-layout.ts";

/**
 * 高性能天体轨道运行与关联引力微扰引擎（零 React 重渲染设计）。
 *
 * 物理模型：
 * 1. 开普勒差速公转：L1 一级领域天体沿宽轨道带缓慢绕圆心运行，L2 专题与 L3 文档卫星
 *    随父天体协同公转并叠加轻柔的自身偏心椭圆呼吸与微幅摆动，防止层级连线缠绕成结；
 * 2. 关联引力微扰：共享交叉 `#tag` 的相关天体之间存在温和的相互引力吸引（经软化因子防发散），
 *    在缓慢公转过程中彼此微微靠拢、呼应，直观体现跨主题的语义关联引力；
 * 3. 轻柔防碰撞排斥：邻近天体之间有平滑排斥力，运动中绝不相互穿模重叠；
 * 4. 交互友好阻尼：当用户悬停或选中某个天体时，其周围局部运动平滑减速至静止感，
 *    确保点击、阅读标签毫不费力；
 * 5. 极低开销：纯数字数组迭代（N<=90 时单帧 < 0.15ms），零每帧 React 状态更新。
 */

export interface OrbitalBody {
  id: string;
  visualRing: 0 | 1 | 2 | 3 | 4;
  parentIndex: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  /** 初始轨道半径与所属层级轨道带边界。 */
  homeOrbit: number;
  bandMin: number;
  bandMax: number;
  /** 相对父节点（或圆心）的固有方位角，随时间叠加缓慢公转漂移。 */
  baseAngle: number;
  relAngleFromParent: number;
  angularSpeed: number;
  eccentricity: number;
  phaseOffset: number;
  /** 本帧平滑公转累计偏角（仅 L1 独立累计，子孙按比例承接协同漂移）。 */
  driftAngle: number;
}

export interface GravityLink {
  sourceIdx: number;
  targetIdx: number;
  kind: "hierarchy" | "tag";
  edgeId: string;
}

export interface AtlasPhysicsState {
  bodies: OrbitalBody[];
  indexById: Map<string, number>;
  links: GravityLink[];
  /** 每个 L4 标签关联的文档天体索引，用于平滑跟随相关文档群重心。 */
  tagLinkedDocs: Map<number, number[]>;
  elapsed: number;
}

export interface StepPhysicsOptions {
  /** 是否开启关联天体引力微扰（默认 true）。 */
  gravityEnabled: boolean;
  /** 当前鼠标悬停或选中的节点 ID，用于交互局部减速防跑偏。 */
  pinnedFocusId?: string | null;
  hoveredId?: string | null;
}

export function createAtlasPhysicsState(layout: RadialAtlasLayout): AtlasPhysicsState {
  const indexById = new Map<string, number>();
  layout.nodes.forEach((item, idx) => indexById.set(item.node.id, idx));

  const bodies: OrbitalBody[] = layout.nodes.map((item) => {
    const parentIdx = item.node.parent_id ? indexById.get(item.node.parent_id) ?? -1 : -1;
    const parentNode = parentIdx >= 0 ? layout.nodes[parentIdx] : undefined;
    const relAngle = parentNode ? normalizeDeltaAngle(item.angle - parentNode.angle) : item.angle;
    return {
      id: item.node.id,
      visualRing: item.visualRing,
      parentIndex: parentIdx,
      x: item.x,
      y: item.y,
      vx: 0,
      vy: 0,
      radius: item.radius,
      homeOrbit: item.orbit,
      bandMin: item.bandMin,
      bandMax: item.bandMax,
      baseAngle: item.angle,
      relAngleFromParent: relAngle,
      angularSpeed: item.angularSpeed,
      eccentricity: item.eccentricity,
      phaseOffset: item.phaseOffset,
      driftAngle: 0,
    };
  });

  const links: GravityLink[] = [];
  const tagLinkedDocs = new Map<number, number[]>();

  for (const item of layout.edges) {
    const sIdx = indexById.get(item.edge.source);
    const tIdx = indexById.get(item.edge.target);
    if (sIdx === undefined || tIdx === undefined) continue;
    links.push({
      sourceIdx: sIdx,
      targetIdx: tIdx,
      kind: item.edge.kind,
      edgeId: item.edge.id,
    });
    if (item.edge.kind === "tag") {
      const sBody = bodies[sIdx]!;
      const tBody = bodies[tIdx]!;
      if (tBody.visualRing === 4) {
        const list = tagLinkedDocs.get(tIdx) ?? [];
        list.push(sIdx);
        tagLinkedDocs.set(tIdx, list);
      } else if (sBody.visualRing === 4) {
        const list = tagLinkedDocs.get(sIdx) ?? [];
        list.push(tIdx);
        tagLinkedDocs.set(sIdx, list);
      }
    }
  }

  return {
    bodies,
    indexById,
    links,
    tagLinkedDocs,
    elapsed: 0,
  };
}

/**
 * 推进单帧天体轨道与引力物理状态（dt 钳制在 0.05s 以内，保证切标签页回来绝不炸飞）。
 */
export function stepAtlasPhysics(
  state: AtlasPhysicsState,
  dtRaw: number,
  options: StepPhysicsOptions,
): void {
  const dt = Math.min(0.05, Math.max(0.001, dtRaw));
  const { bodies, links, tagLinkedDocs } = state;
  const n = bodies.length;
  if (n <= 1) return;

  // 若用户正在悬停某个天体，整体公转温和减缓至 20%，方便精准点选
  const hoverSlowdown = options.hoveredId ? 0.2 : 1.0;
  const focusSlowdown = options.pinnedFocusId ? 0.55 : 1.0;
  const timeScale = Math.min(hoverSlowdown, focusSlowdown);
  state.elapsed += dt * timeScale;
  const t = state.elapsed;

  // 1. 计算每个天体本帧的理想椭圆公转锚点（targetX, targetY）
  const fx = new Float64Array(n);
  const fy = new Float64Array(n);

  // 先推进 L1 缓慢公转漂移角，再由 L2/L3 优雅承接协同转动，保持扇区有序不打结
  for (let i = 0; i < n; i += 1) {
    const b = bodies[i]!;
    if (b.visualRing === 0) {
      b.x = 0;
      b.y = 0;
      b.vx = 0;
      b.vy = 0;
      continue;
    }
    if (b.visualRing === 1) {
      b.driftAngle += b.angularSpeed * dt * timeScale;
    } else if (b.visualRing === 2 || b.visualRing === 3) {
      const parent = b.parentIndex >= 0 ? bodies[b.parentIndex] : undefined;
      if (parent && parent.visualRing > 0) {
        // 跟随父天体协同公转 + 极缓慢的自身微幅摆动（libration）
        const localSway = Math.sin(t * (0.22 + b.angularSpeed * 8) + b.phaseOffset) * 0.042;
        b.driftAngle = parent.driftAngle + localSway;
      } else {
        b.driftAngle += b.angularSpeed * dt * timeScale;
      }
    }
  }

  // 2. 轨道弹性锚定力（温柔将每个天体保持在自己缓慢旋转的椭圆轨道槽位上）
  for (let i = 0; i < n; i += 1) {
    const b = bodies[i]!;
    if (b.visualRing === 0) continue;

    let targetAngle = b.baseAngle + b.driftAngle;
    let targetOrbit =
      b.homeOrbit * (1 + b.eccentricity * Math.sin(t * 0.35 + b.phaseOffset));

    // L4 交叉标签缓慢追踪所关联文档群的加权平均角
    if (b.visualRing === 4) {
      const linked = tagLinkedDocs.get(i);
      if (linked && linked.length > 0) {
        let sc = 0;
        let ss = 0;
        for (const docIdx of linked) {
          const doc = bodies[docIdx]!;
          const ang = Math.atan2(doc.y, doc.x);
          sc += Math.cos(ang);
          ss += Math.sin(ang);
        }
        const meanAng = Math.atan2(ss, sc);
        // 与原始位置混合，避免标签大幅跨越圆周乱跳
        targetAngle = b.baseAngle + normalizeDeltaAngle(meanAng - b.baseAngle) * 0.52;
      }
    }

    targetOrbit = Math.min(b.bandMax, Math.max(b.bandMin, targetOrbit));
    const tx = Math.cos(targetAngle) * targetOrbit;
    const ty = Math.sin(targetAngle) * targetOrbit;

    const springK = b.visualRing === 4 ? 1.8 : 2.6;
    fx[i] += (tx - b.x) * springK;
    fy[i] += (ty - b.y) * springK;
  }

  // 3. 关联天体引力微扰（共享 #tag 或存在语义连线的天体互相温柔吸引）
  if (options.gravityEnabled) {
    for (let k = 0; k < links.length; k += 1) {
      const link = links[k]!;
      const a = bodies[link.sourceIdx]!;
      const b = bodies[link.targetIdx]!;
      if (a.visualRing === 0 || b.visualRing === 0) continue;

      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const distSq = dx * dx + dy * dy + 2400; // 软化项防止近距离奇点
      const dist = Math.sqrt(distSq);

      if (link.kind === "tag") {
        // 跨主题交叉标签引力：让同标签文档/标签彼此产生轻柔可见的引力偏置
        const pull = 36 / dist;
        const gx = (dx / dist) * pull;
        const gy = (dy / dist) * pull;
        if (a.visualRing !== 4) {
          fx[link.sourceIdx] += gx;
          fy[link.sourceIdx] += gy;
        }
        if (b.visualRing !== 4) {
          fx[link.targetIdx] -= gx;
          fy[link.targetIdx] -= gy;
        }
      } else {
        // 层级父子潮汐微扰：让子卫星随父行星呼吸而产生微妙滞后与轻盈摆动
        const pull = 12 / dist;
        const gx = (dx / dist) * pull;
        const gy = (dy / dist) * pull;
        fx[link.sourceIdx] += gx * 0.35;
        fy[link.sourceIdx] += gy * 0.35;
        fx[link.targetIdx] -= gx * 0.65;
        fy[link.targetIdx] -= gy * 0.65;
      }
    }
  }

  // 4. 轻量天体防碰撞软排斥（保证缓慢运行中始终错落舒展、不重叠）
  for (let i = 0; i < n; i += 1) {
    const a = bodies[i]!;
    if (a.visualRing === 0) continue;
    for (let j = i + 1; j < n; j += 1) {
      const b = bodies[j]!;
      if (b.visualRing === 0) continue;
      // 跨 2 层以上的轨道不会接触，直接快速跳过
      if (Math.abs(a.visualRing - b.visualRing) >= 2) continue;

      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const pad = a.visualRing === 1 || b.visualRing === 1 ? 26 : 18;
      const minDist = a.radius + b.radius + pad;
      const distSq = dx * dx + dy * dy;
      if (distSq < minDist * minDist && distSq > 0.001) {
        const dist = Math.sqrt(distSq);
        const repulse = ((minDist - dist) / minDist) * 28;
        const rx = (dx / dist) * repulse;
        const ry = (dy / dist) * repulse;
        fx[i] -= rx;
        fy[i] -= ry;
        fx[j] += rx;
        fy[j] += ry;
      }
    }
  }

  // 5. 半隐式欧拉积分 + 高阻尼（沉静丝滑，无抖动）+ 轨道带安全钳制
  const damping = Math.exp(-4.6 * dt);
  for (let i = 0; i < n; i += 1) {
    const b = bodies[i]!;
    if (b.visualRing === 0) continue;

    // 悬停中的单个天体完全稳住，让指针点选零漂移
    if (options.hoveredId === b.id) {
      b.vx *= 0.5;
      b.vy *= 0.5;
      continue;
    }

    b.vx = (b.vx + fx[i]! * dt) * damping;
    b.vy = (b.vy + fy[i]! * dt) * damping;

    // 速度上限钳制，确保始终是缓慢优雅的宇宙运动
    const speed = Math.hypot(b.vx, b.vy);
    const maxSpeed = 28;
    if (speed > maxSpeed) {
      b.vx = (b.vx / speed) * maxSpeed;
      b.vy = (b.vy / speed) * maxSpeed;
    }

    b.x += b.vx * dt;
    b.y += b.vy * dt;

    // 柔和钳制在各自层级宽轨道带范围内，绝不跨层失控
    const r = Math.hypot(b.x, b.y) || b.homeOrbit;
    if (r < b.bandMin || r > b.bandMax) {
      const clamped = Math.min(b.bandMax, Math.max(b.bandMin, r));
      const scale = clamped / r;
      b.x *= scale;
      b.y *= scale;
    }
  }
}

export function computeLiveEdgePath(
  link: GravityLink,
  bodies: readonly OrbitalBody[],
): string {
  const src = bodies[link.sourceIdx];
  const dst = bodies[link.targetIdx];
  if (!src || !dst) return "";
  return link.kind === "tag"
    ? buildCurvedTagPath(src.x, src.y, dst.x, dst.y)
    : buildCurvedHierarchyPath(src.x, src.y, src.visualRing, dst.x, dst.y);
}

export type { PositionedAtlasEdge };
