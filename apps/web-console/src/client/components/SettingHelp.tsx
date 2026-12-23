import { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { HelpCircleIcon } from "./icons.tsx";

const helpOpened = "savalet-setting-help-open";

/** Short, optional explanations only. Keep permissions, costs and errors in the form. */
export function SettingHelp({ label, children }: { label: string; children: string }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const bubble = useRef<HTMLSpanElement>(null);
  const [mode, setMode] = useState<"preview" | "pinned" | null>(null);
  const open = mode !== null;
  const delay = useRef<number | undefined>(undefined);
  const cancel = () => window.clearTimeout(delay.current);
  function dismiss() { cancel(); setMode(null); }
  useLayoutEffect(() => cancel, []);
  function leave() {
    cancel();
    delay.current = window.setTimeout(() => setMode(value => value === "preview" ? null : value), 120);
  }
  useLayoutEffect(() => {
    if (!open) return;
    // A user can hover over another label without clicking outside a pinned tip.
    document.dispatchEvent(new Event(helpOpened));
    const button = trigger.current!;
    const tip = bubble.current!;
    // Use the viewport, independent of the settings pane's scroll and clipping.
    const rect = button.getBoundingClientRect();
    const x = Math.min(rect.left, innerWidth - tip.offsetWidth - 12);
    const y = rect.bottom + 5 + tip.offsetHeight <= innerHeight - 12
      ? rect.bottom + 5 : rect.top - tip.offsetHeight - 5;
    tip.style.setProperty("--help-x", Math.max(12, x) + "px");
    tip.style.setProperty("--help-y", Math.max(12, y) + "px");
    function outside(event: Event) {
      const node = event.target as Node;
      if (!button.contains(node) && !tip.contains(node)) dismiss();
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    }
    window.addEventListener("keydown", escape, true);
    document.addEventListener(helpOpened, dismiss);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("scroll", outside, true);
    window.addEventListener("resize", dismiss);
    return () => {
      cancel();
      window.removeEventListener("keydown", escape, true);
      document.removeEventListener(helpOpened, dismiss);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [open]);
  return <>
    <button ref={trigger} className="setting-help" type="button" aria-label={label}
      aria-expanded={open} aria-describedby={open ? id : undefined}
      onPointerEnter={e => {
        cancel();
        if (e.pointerType === "mouse" && !open) {
          delay.current = window.setTimeout(() => setMode("preview"), 180);
        }
      }} onPointerLeave={leave}
      onFocus={e => { if (e.currentTarget.matches(":focus-visible") && !open) { cancel(); setMode("preview"); } }}
      onClick={() => { cancel(); setMode(mode === "pinned" ? null : "pinned"); }}>
      <HelpCircleIcon width={15} height={15} />
    </button>
    {open && createPortal(<span ref={bubble} id={id} role="tooltip" className="setting-help-text"
      onPointerEnter={cancel} onPointerLeave={leave}>{children}</span>, document.body)}
  </>;
}

export function SettingLabel({ en, label, hint }: { en: boolean; label: string; hint: string }) {
  return <span className="v2-setting-label">{label}
    <SettingHelp label={en ? "About " + label : label + "说明"}>{hint}</SettingHelp>
  </span>;
}
