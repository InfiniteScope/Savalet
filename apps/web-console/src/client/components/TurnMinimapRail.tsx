/**
 * 左侧对话轮次定位圆点轨道与 Antigravity 风格悬浮摘要预览卡。
 *
 * 特性：
 * - 每轮「用户提问 + 助手回复」对应一颗圆润刻度点（显式保持 `corner-shape: round`）；
 * - 实时监听聊天容器滚动与尺寸变化（`ResizeObserver` + `requestAnimationFrame` 节流），精准高亮当前正在阅读的轮次；
 * - 点击圆点或预览卡后，精确计算相对聊天滚动容器的 `scrollTop`（保留 24px 顶部留白），避免误滚外层或被顶渐隐遮挡；
 * - 鼠标悬停圆点时在右侧浮出轻量预览卡，展示该轮提问前几字、回复前几字、轮次序号（如 `18 / 23`）与时间；
 * - 严格遵守 CSP：不使用 JSX 内联样式属性，垂直跟随坐标通过 CSSOM `setProperty` 写入 `--turn-pop-y`。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import {
  buildChatTurns,
  computeActiveTurnIndex,
  type ChatTurn,
  type TurnVerticalSpan,
} from "../lib/chat-turns.ts";
import type { ChatMessage } from "../lib/types.ts";

export interface TurnMinimapRailProps {
  messages: readonly ChatMessage[];
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  viewportRef: RefObject<HTMLDivElement | null>;
  onNavigate: (targetScrollTop: number) => void;
}

const CLICK_SCROLL_TOP_MARGIN = 24;
const POPOVER_ESTIMATED_HEIGHT = 152;
const POPOVER_EDGE_PADDING = 14;

export function TurnMinimapRail({
  messages,
  scrollContainerRef,
  viewportRef,
  onNavigate,
}: TurnMinimapRailProps) {
  const turns = useMemo(() => buildChatTurns(messages), [messages]);
  const [activeIndex, setActiveIndex] = useState<number>(() => Math.max(0, turns.length - 1));
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const dotButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const hideTimerRef = useRef<number | null>(null);
  const scrollLockRef = useRef<{ index: number; until: number } | null>(null);
  const rafRef = useRef<number | null>(null);

  const cancelPendingHide = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const scheduleHide = useCallback(() => {
    cancelPendingHide();
    hideTimerRef.current = window.setTimeout(() => {
      setHoveredIndex(null);
      hideTimerRef.current = null;
    }, 110);
  }, [cancelPendingHide]);

  // 精确测量每轮在滚动容器内容坐标系中的 [top, bottom] 并更新当前激活点
  const syncActiveTurn = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container || turns.length === 0) return;

    const lock = scrollLockRef.current;
    if (lock && Date.now() < lock.until) {
      setActiveIndex(Math.min(lock.index, turns.length - 1));
      return;
    }
    scrollLockRef.current = null;

    const containerRect = container.getBoundingClientRect();
    const scrollTop = container.scrollTop;
    const spans: TurnVerticalSpan[] = [];

    for (const turn of turns) {
      const startEl = document.getElementById(`msg-${turn.anchorMessageId}`);
      const endEl = document.getElementById(`msg-${turn.endMessageId}`) ?? startEl;
      if (!startEl || !endEl) {
        const prevBottom = spans[spans.length - 1]?.bottom ?? 0;
        spans.push({ top: prevBottom, bottom: prevBottom + 1 });
        continue;
      }
      const startTop = startEl.getBoundingClientRect().top - containerRect.top + scrollTop;
      const endBottom = endEl.getBoundingClientRect().bottom - containerRect.top + scrollTop;
      spans.push({
        top: startTop,
        bottom: Math.max(startTop + 1, endBottom),
      });
    }

    const nextIndex = computeActiveTurnIndex(
      spans,
      scrollTop,
      container.clientHeight,
      container.scrollHeight,
    );
    if (nextIndex >= 0) {
      setActiveIndex((prev) => (prev === nextIndex ? prev : nextIndex));
    }
  }, [scrollContainerRef, turns]);

  const scheduleSync = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      syncActiveTurn();
    });
  }, [syncActiveTurn]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || turns.length === 0) return;

    // 初次挂载或消息变化时同步一次
    scheduleSync();

    const onScroll = () => scheduleSync();
    container.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll, { passive: true });

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => scheduleSync());
      resizeObserver.observe(container);
      const thread = container.firstElementChild;
      if (thread) resizeObserver.observe(thread);
    }

    return () => {
      container.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      resizeObserver?.disconnect();
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [scrollContainerRef, turns, scheduleSync]);

  useEffect(() => {
    return () => cancelPendingHide();
  }, [cancelPendingHide]);

  // 同步悬停预览卡的垂直位置（CSSOM 写入自定义变量，避免越界裁切且 100% 合规 CSP）
  const positionPopoverForIndex = useCallback(
    (index: number) => {
      const turn = turns[index];
      const viewportEl = viewportRef.current;
      const popEl = popoverRef.current;
      if (!turn || !viewportEl || !popEl) return;

      const dotEl = dotButtonRefs.current.get(turn.key);
      if (!dotEl) return;

      const vpRect = viewportEl.getBoundingClientRect();
      const dotRect = dotEl.getBoundingClientRect();
      const popHeight = popEl.offsetHeight || POPOVER_ESTIMATED_HEIGHT;

      const dotCenterY = dotRect.top - vpRect.top + dotRect.height / 2;
      const desiredTop = dotCenterY - popHeight / 2;
      const maxTop = Math.max(POPOVER_EDGE_PADDING, vpRect.height - popHeight - POPOVER_EDGE_PADDING);
      const clampedTop = Math.max(POPOVER_EDGE_PADDING, Math.min(maxTop, Math.round(desiredTop)));

      popEl.style.setProperty("--turn-pop-y", `${clampedTop}px`);
    },
    [turns, viewportRef],
  );

  useEffect(() => {
    if (hoveredIndex === null) return;
    if (hoveredIndex >= turns.length) {
      setHoveredIndex(null);
      return;
    }
    positionPopoverForIndex(hoveredIndex);
    const id = window.requestAnimationFrame(() => positionPopoverForIndex(hoveredIndex));
    return () => window.cancelAnimationFrame(id);
  }, [hoveredIndex, turns.length, positionPopoverForIndex]);

  const jumpToTurn = useCallback(
    (turn: ChatTurn, index: number) => {
      const container = scrollContainerRef.current;
      const targetEl = document.getElementById(`msg-${turn.anchorMessageId}`);
      if (!container || !targetEl) return;

      const containerRect = container.getBoundingClientRect();
      const targetRect = targetEl.getBoundingClientRect();
      const desiredTop = Math.max(
        0,
        container.scrollTop + (targetRect.top - containerRect.top) - CLICK_SCROLL_TOP_MARGIN,
      );

      scrollLockRef.current = { index, until: Date.now() + 520 };
      setActiveIndex(index);
      onNavigate(desiredTop);
      container.scrollTo({ top: desiredTop, behavior: "smooth" });
    },
    [onNavigate, scrollContainerRef],
  );

  if (turns.length === 0) return null;

  const hoveredTurn = hoveredIndex !== null ? turns[hoveredIndex] ?? null : null;
  const densityClass =
    turns.length > 36 ? "v2-turn-rail ultra-dense" : turns.length > 20 ? "v2-turn-rail dense" : "v2-turn-rail";

  return (
    <>
      <nav
        className={densityClass}
        aria-label="对话轮次定位刻度"
        onMouseLeave={scheduleHide}
      >
        {turns.map((turn, idx) => {
          const isActive = idx === activeIndex;
          const isHovered = idx === hoveredIndex;
          return (
            <button
              key={turn.key}
              ref={(node) => {
                if (node) dotButtonRefs.current.set(turn.key, node);
                else dotButtonRefs.current.delete(turn.key);
              }}
              type="button"
              className={
                isActive
                  ? isHovered
                    ? "v2-turn-dot-btn active hovered"
                    : "v2-turn-dot-btn active"
                  : isHovered
                    ? "v2-turn-dot-btn hovered"
                    : "v2-turn-dot-btn"
              }
              aria-label={`定位到第 ${turn.turnNumber} 轮对话：${turn.userPreview}`}
              aria-current={isActive ? "location" : undefined}
              onMouseEnter={() => {
                cancelPendingHide();
                setHoveredIndex(idx);
              }}
              onFocus={() => {
                cancelPendingHide();
                setHoveredIndex(idx);
              }}
              onBlur={scheduleHide}
              onClick={() => jumpToTurn(turn, idx)}
            >
              <span className="v2-turn-dot" />
            </button>
          );
        })}
      </nav>

      {hoveredTurn ? (
        <div
          ref={popoverRef}
          className="v2-turn-preview-card"
          role="tooltip"
          onMouseEnter={cancelPendingHide}
          onMouseLeave={scheduleHide}
          onClick={() => {
            if (hoveredIndex !== null) {
              jumpToTurn(hoveredTurn, hoveredIndex);
              setHoveredIndex(null);
            }
          }}
        >
          <p className="v2-turn-preview-user">{hoveredTurn.userPreview}</p>
          <p className="v2-turn-preview-assistant">{hoveredTurn.assistantPreview}</p>
          <div className="v2-turn-preview-foot">
            <span>
              {hoveredTurn.turnNumber} / {hoveredTurn.totalTurns}
            </span>
            {hoveredTurn.timestampLabel ? (
              <span>{hoveredTurn.timestampLabel}</span>
            ) : hoveredTurn.streaming ? (
              <span>生成中…</span>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}
