/**
 * 原文引用 → 右侧证据原文的手写风格虚线辅助线覆盖层。
 *
 * - 纯 SVG 几何属性渲染，零内联 `style`，严格遵守 CSP `style-src 'self'`；
 * - 监听对话区与右侧证据区的滚动、尺寸变化与流式 DOM 更新，以 `requestAnimationFrame`
 *   节流同步坐标，不干扰正文点击与文本选中（`pointer-events: none`）；
 * - 悬停正文引用标签或右侧证据卡时仅高亮对应辅助线，不触发右侧面板滚动。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import {
  computeCitationGuides,
  type CitationAnchorInput,
  type EvidenceCardAnchorInput,
  type GuideCurve,
  type GuideRect,
} from "../lib/citation-guides.ts";

export interface CitationGuideOverlayProps {
  enabled: boolean;
  chatScrollRef: RefObject<HTMLDivElement | null>;
  rightBodyRef: RefObject<HTMLDivElement | null>;
  selectedEvidenceId: string | null;
  /** 外部布局/消息变化签名，变化时自动重算坐标并短暂跟随侧栏过渡动画。 */
  layoutVersion: string;
}

interface OverlaySnapshot {
  width: number;
  height: number;
  curves: GuideCurve[];
}

function toGuideRect(rect: DOMRect): GuideRect {
  return {
    left: rect.left,
    right: rect.right,
    top: rect.top,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  };
}

export function CitationGuideOverlay({
  enabled,
  chatScrollRef,
  rightBodyRef,
  selectedEvidenceId,
  layoutVersion,
}: CitationGuideOverlayProps) {
  const [hoveredEvidenceId, setHoveredEvidenceId] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<OverlaySnapshot>({
    width: 0,
    height: 0,
    curves: [],
  });

  const focusedEvidenceId = hoveredEvidenceId ?? selectedEvidenceId;
  const focusedRef = useRef<string | null>(focusedEvidenceId);
  focusedRef.current = focusedEvidenceId;
  const selectedRef = useRef<string | null>(selectedEvidenceId);
  selectedRef.current = selectedEvidenceId;
  const autoAlignedOnEnableRef = useRef(false);

  const measure = useCallback(() => {
    const chatEl = chatScrollRef.current;
    const rightEl = rightBodyRef.current;
    if (!enabled || !chatEl || !rightEl) {
      setSnapshot((prev) => (prev.curves.length === 0 ? prev : { width: 0, height: 0, curves: [] }));
      return;
    }

    const rawChatRect = chatEl.getBoundingClientRect();
    const rawRightRect = rightEl.getBoundingClientRect();
    if (rawChatRect.width <= 0 || rawRightRect.width <= 0) {
      setSnapshot((prev) => (prev.curves.length === 0 ? prev : { width: 0, height: 0, curves: [] }));
      return;
    }

    // 底部输入框浮在 .v2-chat-scroll 之上，裁剪有效可见下边界避免从输入框背面伸出杂线
    let effectiveChatBottom = rawChatRect.bottom;
    const viewportEl = chatEl.closest(".v2-chat-viewport");
    const composerShell = viewportEl?.querySelector(".v2-composer-shell");
    if (composerShell) {
      const compRect = composerShell.getBoundingClientRect();
      if (compRect.height > 0 && compRect.top > rawChatRect.top + 40) {
        effectiveChatBottom = Math.min(effectiveChatBottom, compRect.top - 10);
      }
    }

    const chatBounds: GuideRect = {
      left: rawChatRect.left,
      right: rawChatRect.right,
      top: rawChatRect.top + 12,
      bottom: effectiveChatBottom,
      width: rawChatRect.width,
      height: Math.max(0, effectiveChatBottom - (rawChatRect.top + 12)),
    };
    const rightBounds = toGuideRect(rawRightRect);

    const chipNodes = Array.from(
      chatEl.querySelectorAll<HTMLElement>(".citation-chip[data-evidence-id]"),
    );
    const chipRects = chipNodes.map((node) => ({
      evidenceId: node.dataset.evidenceId ?? "",
      rect: toGuideRect(node.getBoundingClientRect()),
    }));

    const citations: CitationAnchorInput[] = chipRects
      .filter((item) => item.evidenceId.length > 0)
      .map((item, idx, arr) => {
        const next = arr[idx + 1];
        const sameLineNext =
          next !== undefined &&
          Math.abs(next.rect.top - item.rect.top) < 12 &&
          next.rect.left - item.rect.right >= -2 &&
          next.rect.left - item.rect.right < 26;
        return {
          evidenceId: item.evidenceId,
          rect: item.rect,
          crowdedRight: sameLineNext,
        };
      });

    const cardNodes = Array.from(
      rightEl.querySelectorAll<HTMLElement>(".evidence-card[data-evidence-id]"),
    );
    const cardNodeById = new Map<string, HTMLElement>();
    const cards: EvidenceCardAnchorInput[] = [];
    for (const node of cardNodes) {
      const id = node.dataset.evidenceId ?? "";
      if (!id) continue;
      if (!cardNodeById.has(id)) cardNodeById.set(id, node);
      cards.push({ evidenceId: id, rect: toGuideRect(node.getBoundingClientRect()) });
    }

    // 首次开启且尚未选中任何证据时：若可视正文对应的卡片全在右侧可视区外，
    // 自动将右侧证据栏柔和滚动到第一枚可见引用对应的卡片，立即可见完整指向曲线
    if (
      !autoAlignedOnEnableRef.current &&
      selectedRef.current === null &&
      rightBounds.width >= 120 &&
      cards.length > 0
    ) {
      const visibleIds = citations
        .filter((c) => {
          const cy = c.rect.top + c.rect.height / 2;
          return cy >= chatBounds.top + 8 && cy <= chatBounds.bottom - 8;
        })
        .map((c) => c.evidenceId)
        .filter((id) => cardNodeById.has(id));

      if (visibleIds.length > 0) {
        autoAlignedOnEnableRef.current = true;
        const hasVisibleCard = visibleIds.some((id) => {
          const card = cards.find((item) => item.evidenceId === id);
          return (
            card !== undefined &&
            card.rect.bottom >= rightBounds.top + 14 &&
            card.rect.top <= rightBounds.bottom - 14
          );
        });
        if (!hasVisibleCard) {
          const firstCard = cardNodeById.get(visibleIds[0]!);
          firstCard?.scrollIntoView({ block: "nearest", behavior: "smooth" });
        }
      }
    }

    const curves = computeCitationGuides({
      citations,
      cards,
      chatBounds,
      rightBounds,
      focusedEvidenceId: focusedRef.current,
    });

    setSnapshot({
      width: window.innerWidth,
      height: window.innerHeight,
      curves,
    });
  }, [enabled, chatScrollRef, rightBodyRef]);

  // 订阅滚动、窗口缩放、容器尺寸变化与流式内容变更
  useEffect(() => {
    if (!enabled) {
      autoAlignedOnEnableRef.current = false;
      setHoveredEvidenceId(null);
      setSnapshot({ width: 0, height: 0, curves: [] });
      return;
    }

    let rafId = 0;
    const schedule = () => {
      if (rafId !== 0) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        measure();
      });
    };

    measure();

    const chatEl = chatScrollRef.current;
    const rightEl = rightBodyRef.current;
    const workbenchEl = chatEl?.closest(".v2-workbench") ?? null;

    chatEl?.addEventListener("scroll", schedule, { passive: true });
    rightEl?.addEventListener("scroll", schedule, { passive: true });
    workbenchEl?.addEventListener("transitionend", schedule);
    window.addEventListener("resize", schedule, { passive: true });

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(schedule);
      if (chatEl) resizeObserver.observe(chatEl);
      if (rightEl) resizeObserver.observe(rightEl);
    }

    let mutationObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined") {
      mutationObserver = new MutationObserver(schedule);
      if (chatEl) {
        mutationObserver.observe(chatEl, { childList: true, subtree: true, characterData: true });
      }
      if (rightEl) {
        mutationObserver.observe(rightEl, { childList: true, subtree: true });
      }
    }

    // 侧栏展开/收起过渡及首次自动对齐滚动期间，短暂逐帧同步让连线丝滑跟随
    const transitionStart = performance.now();
    let followRaf = 0;
    const followTransition = (now: number) => {
      measure();
      if (now - transitionStart < 460) {
        followRaf = window.requestAnimationFrame(followTransition);
      }
    };
    followRaf = window.requestAnimationFrame(followTransition);

    return () => {
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
      if (followRaf !== 0) window.cancelAnimationFrame(followRaf);
      chatEl?.removeEventListener("scroll", schedule);
      rightEl?.removeEventListener("scroll", schedule);
      workbenchEl?.removeEventListener("transitionend", schedule);
      window.removeEventListener("resize", schedule);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [enabled, layoutVersion, chatScrollRef, rightBodyRef, measure]);

  // 选中或悬停状态变化时即时重算聚焦层级
  useEffect(() => {
    if (!enabled) return;
    measure();
  }, [enabled, focusedEvidenceId, measure]);

  // 仅用于辅助线柔和聚焦的被动悬停监听（绝不触发右侧面板滚动）
  useEffect(() => {
    if (!enabled) return;
    const chatEl = chatScrollRef.current;
    const rightEl = rightBodyRef.current;

    const findEvidenceId = (target: EventTarget | null): string | null => {
      if (!(target instanceof Element)) return null;
      const anchor = target.closest<HTMLElement>("[data-evidence-id]");
      return anchor?.dataset.evidenceId ?? null;
    };

    const handleOver = (event: MouseEvent) => {
      const id = findEvidenceId(event.target);
      if (id) setHoveredEvidenceId(id);
    };

    const handleOut = (event: MouseEvent) => {
      const fromId = findEvidenceId(event.target);
      if (!fromId) return;
      const toId = findEvidenceId(event.relatedTarget);
      if (toId !== fromId) {
        setHoveredEvidenceId((prev) => (prev === fromId ? null : prev));
      }
    };

    chatEl?.addEventListener("mouseover", handleOver);
    chatEl?.addEventListener("mouseout", handleOut);
    rightEl?.addEventListener("mouseover", handleOver);
    rightEl?.addEventListener("mouseout", handleOut);

    return () => {
      chatEl?.removeEventListener("mouseover", handleOver);
      chatEl?.removeEventListener("mouseout", handleOut);
      rightEl?.removeEventListener("mouseover", handleOver);
      rightEl?.removeEventListener("mouseout", handleOut);
    };
  }, [enabled, layoutVersion, chatScrollRef, rightBodyRef]);

  if (!enabled || snapshot.curves.length === 0 || snapshot.width <= 0 || snapshot.height <= 0) {
    return null;
  }

  return (
    <svg
      className="v2-guide-overlay"
      viewBox={`0 0 ${snapshot.width} ${snapshot.height}`}
      width={snapshot.width}
      height={snapshot.height}
      aria-hidden="true"
    >
      {snapshot.curves.map((curve) => {
        const stateClass = curve.focused
          ? " is-focused"
          : curve.dimmed
            ? " is-dimmed"
            : "";
        const offscreenClass = curve.offscreenTarget ? " is-offscreen" : "";
        return (
          <g
            key={curve.key}
            className={`v2-guide-item guide-tone-${curve.toneIndex}${stateClass}${offscreenClass}`}
          >
            <circle
              cx={curve.startX}
              cy={curve.startY}
              r={curve.focused ? 2.6 : 2.1}
              className="v2-guide-origin"
            />
            <path
              d={curve.shaftPath}
              strokeDasharray={curve.dashArray}
              className="v2-guide-shaft"
            />
            <path d={curve.arrowPath} className="v2-guide-arrow" />
          </g>
        );
      })}
    </svg>
  );
}
