import { useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { LEFT_SIDEBAR_MIN, RIGHT_SIDEBAR_MIN, clampSidebarWidth } from "../lib/chat-turns.ts";

type Side = "left" | "right";

function measure(sash: HTMLElement, side: Side, otherOpen: boolean) {
  const grid = sash.parentElement!;
  const other = side === "left" ? "right" : "left";
  const rail = (name: Side) => grid.querySelector<HTMLElement>(".v2-" + name + "-rail")!;
  const width = rail(side).getBoundingClientRect().width;
  const containerWidth = grid.getBoundingClientRect().width;
  const otherWidth = rail(other).getBoundingClientRect().width;
  const limit = (requestedWidth: number) => clampSidebarWidth({ side, containerWidth, otherWidth, otherOpen, requestedWidth });
  return { width, limit };
}

// Keep high-frequency pointer events local. The chat, terminal and document
// tree only need the resulting layout, not a React render for every pixel.
export function SidebarSash({ side, open, otherOpen, language }: {
  side: Side;
  open: boolean;
  otherOpen: boolean;
  language: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ start: number; id: number; size: ReturnType<typeof measure> } | null>(null);
  const [dragging, setDragging] = useState(false);
  const left = side === "left";
  const label = language === "en"
    ? "Resize " + side + " sidebar · Arrow keys to adjust, double-click or Enter to reset"
    : "调整" + (left ? "左" : "右") + "侧栏宽度 · 方向键调整，双击或回车恢复默认";
  const variable = "--" + side + "-w";
  const reset = () => ref.current?.parentElement?.style.removeProperty(variable);
  const resize = (width: number) => ref.current?.parentElement?.style.setProperty(variable, width + "px");

  useLayoutEffect(() => {
    const sash = ref.current;
    if (!sash || !open) return;
    const grid = sash.parentElement!;
    const update = () => {
      if (sash.offsetWidth === 0) return;
      const { width, limit } = measure(sash, side, otherOpen);
      sash.setAttribute("aria-valuenow", String(Math.round(width)));
      sash.setAttribute("aria-valuemax", String(limit(Number.MAX_SAFE_INTEGER)));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(grid);
    for (const rail of grid.querySelectorAll(":scope > aside")) observer.observe(rail, { box: "border-box" });
    return () => observer.disconnect();
  }, [side, open, otherOpen]);

  function keyboard(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Home" || event.key === "Enter") {
      event.preventDefault();
      reset();
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const { width, limit } = measure(event.currentTarget, side, otherOpen);
      const grow = left === (event.key === "ArrowRight");
      resize(limit(width + (grow ? 1 : -1) * (event.shiftKey ? 32 : 16)));
    }
  }

  function begin(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    const el = event.currentTarget;
    el.setPointerCapture(event.pointerId);
    drag.current = { start: event.clientX, id: event.pointerId, size: measure(el, side, otherOpen) };
    setDragging(true);
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (!active || active.id !== event.pointerId) return;
    const delta = (event.clientX - active.start) * (left ? 1 : -1);
    resize(active.size.limit(active.size.width + delta));
  }

  return <div ref={ref} className={"v2-resize-sash v2-resize-sash-" + side + (dragging ? " dragging" : "")}
    role="separator" aria-orientation="vertical" aria-label={label} title={label}
    aria-controls={"sv-" + side + "-rail"} aria-valuemin={left ? LEFT_SIDEBAR_MIN : RIGHT_SIDEBAR_MIN}
    aria-hidden={!open} tabIndex={open ? 0 : -1}
    onPointerDown={begin} onPointerMove={move} onDoubleClick={reset} onKeyDown={keyboard}
    onLostPointerCapture={() => { drag.current = null; setDragging(false); }}>
    <span className="v2-resize-sash-grip" aria-hidden="true" />
  </div>;
}
