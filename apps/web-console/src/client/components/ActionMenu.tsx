import { useId, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { ReactNode } from "react";
import { CheckIcon } from "./icons.tsx";

export interface ActionItem {
  label: string;
  icon: ReactNode;
  select: () => void;
  checked?: boolean;
  danger?: boolean;
}

interface ActionMenuProps {
  anchor: HTMLElement;
  label: string;
  items: ActionItem[];
  onClose: () => void;
}

// Keep the menu outside the scroll rail. It follows the trigger during layout
// changes, then dismisses if the rail scrolls or the trigger leaves the view.
export function ActionMenu({ anchor, label, items, onClose }: ActionMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    function dismiss() { close.current(); }
    function position() {
      if (!menu || !anchor.isConnected || !anchor.getClientRects().length || anchor.closest("[inert]")) {
        dismiss();
        return;
      }
      const rect = anchor.getBoundingClientRect();
      const { offsetWidth: w, offsetHeight: h } = menu;
      const left = Math.max(8, Math.min(rect.right - w, window.innerWidth - w - 8));
      const top = rect.bottom + h + 12 <= window.innerHeight ? rect.bottom + 4 : rect.top - h - 4;
      menu.style.setProperty("--menu-x", Math.round(left) + "px");
      menu.style.setProperty("--menu-y", Math.max(8, Math.round(top)) + "px");
    }
    function outside(event: Event) {
      if (!(event.target instanceof Node) || menu?.contains(event.target) || anchor.contains(event.target)) return;
      dismiss();
    }
    function onScroll(event: Event) {
      if (event.target instanceof Element && event.target.contains(anchor)) dismiss();
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(anchor);
    observer.observe(menu);
    window.addEventListener("resize", position);
    window.addEventListener("blur", dismiss);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("scroll", onScroll, true);
    (menu.querySelector<HTMLButtonElement>("[aria-checked=true]") ?? menu.querySelector("button"))?.focus({ preventScroll: true });
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("blur", dismiss);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [anchor]);
  function back() {
    onClose();
    if (anchor.isConnected) anchor.focus({ preventScroll: true });
  }
  return createPortal(
    <div className="sv-action-menu" ref={menuRef} role="menu" aria-label={label}
      onKeyDown={event => {
        if (event.key === "Tab") {
          back();
          return;
        }
        if (event.key === "Escape") {
          event.stopPropagation();
          event.preventDefault();
          back();
          return;
        }
        if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        const buttons = [...event.currentTarget.querySelectorAll("button")];
        const current = buttons.indexOf(event.target as HTMLButtonElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 :
          (current + buttons.length + (event.key === "ArrowUp" ? -1 : 1)) % buttons.length;
        buttons[next]?.focus();
      }}>
      {items.map(item => (
        <button type="button" key={item.label} role={item.checked == null ? "menuitem" : "menuitemradio"}
          aria-checked={item.checked} data-danger={item.danger} tabIndex={-1}
          onClick={() => { back(); item.select(); }}>
          {item.icon}
          <span>{item.label}</span>
          {item.checked && <CheckIcon width={16} height={16}/>}
        </button>
      ))}
    </div>,
    document.body,
  );
}

export function ConfirmAction({ title, explanation, cancel, confirm, destructive = true, onCancel, onConfirm }: {
  destructive?: boolean;
  title: string;
  explanation: string;
  cancel: string;
  confirm: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return createPortal(
    <dialog ref={ref} className="sv-removal" aria-labelledby={id} aria-describedby={id + "-details"}
      onCancel={event => { event.preventDefault(); onCancel(); }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key !== "Tab") return;
        event.preventDefault();
        const [first, last] = event.currentTarget.querySelectorAll("button");
        (document.activeElement === first ? last : first)?.focus();
      }}>
      <h2 id={id}>{title}</h2>
      <p id={id + "-details"}>{explanation}</p>
      <footer>
        <button type="button" className="v2-btn-pill" onClick={onCancel}>{cancel}</button>
        <button type="button" className={destructive ? "v2-btn-pill sv-remove" : "v2-btn-pill sv-accept"} onClick={onConfirm}>{confirm}</button>
      </footer>
    </dialog>,
    document.body,
  );
}
