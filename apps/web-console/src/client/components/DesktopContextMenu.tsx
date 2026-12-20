import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { maxOfflineCharacters } from "@savalet/contracts/discovery";
import { ApiError, offlineTranslate } from "../lib/api.ts";
import { formatKeyComboCompact } from "../lib/shortcuts.ts";
import { canPasteTerminalText, terminalMenus } from "../lib/terminalMenu.ts";
import { TranslationPack, useTranslationPack } from "./TranslationPack.tsx";
import { CloseIcon, CopyIcon } from "./icons.tsx";

type TextField = HTMLInputElement | HTMLTextAreaElement;
type Props = {
  en: boolean;
  onQuote: (text: string) => void;
  onSettings: () => void;
  onSearch: () => void;
  onError: (message: string) => void;
};

export function inDesktopWindow() {
  return (window as Window & { __SAVALET_WEBVIEW__?: boolean }).__SAVALET_WEBVIEW__ === true;
}

function inspect(event: MouseEvent, target: Element) {
  const host = target.closest(".v2-term-host");
  const term = host && terminalMenus.get(host);
  if (host && (!term || (term.modes.mouseTrackingMode !== "none" && !event.shiftKey))) return null;
  const field = !term && (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement &&
    /^(text|password|search|url|tel|email)$/.test(target.type)) ? target : null;
  const start = field?.selectionStart ?? 0;
  const end = field?.selectionEnd ?? 0;
  const sensitive = field?.type === "password";
  const selection = window.getSelection();
  const text = term ? term.getSelection() : sensitive ? "" : field && field.selectionStart !== null
    ? field.value.slice(start, end) : selection?.containsNode(target, true) ? selection.toString() : "";
  const link = target.closest<HTMLAnchorElement>("a[href]");
  const code = target.closest("pre")?.querySelector("code") ?? target.closest("code");
  const rect = target.getBoundingClientRect();
  const keyboard = event.button !== 2;
  return {
    target, term, field, start, end, text, keyboard,
    x: keyboard ? Math.min(rect.right, rect.left + 24) : event.clientX,
    y: keyboard ? Math.min(rect.bottom, rect.top + 32) : event.clientY,
    link: link && /^https?:$/.test(link.protocol) ? link.href : "",
    code: code?.textContent ?? "",
    overlay: target.closest('dialog, [role="dialog"], [aria-modal="true"]'),
  };
}
type Context = NonNullable<ReturnType<typeof inspect>>;

function replace(field: TextField, start: number, end: number, text: string) {
  if (field.disabled || field.readOnly || !field.isConnected) return;
  field.focus({ preventScroll: true });
  if (field.selectionStart !== null) field.setSelectionRange(start, end);
  // Native editing preserves undo and notifies controlled React inputs.
  if (document.execCommand(text ? "insertText" : "delete", false, text)) return;
  field.setRangeText(text, start, end, "end");
  field.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
}

export function DesktopContextMenu(props: Props) {
  const [context, setContext] = useState<Context | null>(null);
  const [translating, setTranslating] = useState(false);
  const popup = useRef<HTMLDivElement>(null);
  const { en, onError } = props;
  const t = (zh: string, english: string) => en ? english : zh;

  useEffect(() => {
    const open = (e: MouseEvent) => {
      e.preventDefault();
      if (!(e.target instanceof Element) || popup.current?.contains(e.target)) return;
      setTranslating(false);
      if (e.target.closest("[data-path-menu], .sv-action-menu")) {
        setContext(null);
        return;
      }
      setContext(inspect(e, e.target));
    };
    window.addEventListener("contextmenu", open, true);
    return () => window.removeEventListener("contextmenu", open, true);
  }, []);

  useLayoutEffect(() => {
    const el = popup.current;
    if (!el || !context) return;
    if (el.showPopover && !el.matches(":popover-open")) el.showPopover();
    function position() {
      if (!el || !context) return;
      el.style.setProperty("--menu-x", Math.max(8, Math.min(context.x, innerWidth - el.offsetWidth - 8)) + "px");
      el.style.setProperty("--menu-y", Math.max(8, Math.min(context.y, innerHeight - el.offsetHeight - 8)) + "px");
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(el);
    const close = () => setContext(null);
    const outside = (e: Event) => { if (!el.contains(e.target as Node)) close(); };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
        if (context.term) context.term.focus();
        else if (context.target instanceof HTMLElement) context.target.focus({ preventScroll: true });
        return;
      }
      if (translating) {
        if (e.key === "Tab" || el.contains(document.activeElement)) e.stopPropagation();
        return;
      }
      if (e.key === "Tab") return close();
      if (!["ArrowDown", "ArrowUp", "Home", "End", "Enter", " "].includes(e.key)) return close();
      e.preventDefault();
      e.stopPropagation();
      const items = Array.from(el.querySelectorAll("button"));
      const i = items.findIndex(item => item === document.activeElement);
      if (e.key === "Enter" || e.key === " ") items[Math.max(0, i)]?.click();
      else {
        const next = e.key === "Home" ? 0 : e.key === "End" || (i < 0 && e.key === "ArrowUp") ? items.length - 1
          : (i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[next]?.focus();
      }
    };
    if (context.keyboard || translating) el.querySelector("button")?.focus({ preventScroll: true });
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("scroll", outside, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", key, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", key, true);
    };
  }, [context, translating]);

  if (!context) return null;
  const { target, term, field, text, link, code, start, end, overlay } = context;
  const editable = field && !field.disabled && !field.readOnly;
  const copy = (value: string) => navigator.clipboard.writeText(value);
  const paste = async () => {
    const value = await navigator.clipboard.readText();
    if (!value || !target.isConnected) return;
    if (term) {
      if (!canPasteTerminalText(value)) {
        onError(t("终端仅支持右键粘贴单行纯文本。", "Paste a single line of plain text in the terminal."));
        return;
      }
      if (term.options.disableStdin || terminalMenus.get(target.closest(".v2-term-host")!) !== term) return;
      term.focus();
      term.paste(value);
    } else if (editable) replace(field, start, end, value);
  };
  const items: { label: string; run: () => void | Promise<void>; shortcut?: string; keepOpen?: boolean }[] = [];
  if (text) items.push({ label: t("复制", "Copy"), run: () => copy(text), shortcut: formatKeyComboCompact("Mod+C") });
  if (text && editable) items.push({ label: t("剪切", "Cut"), shortcut: formatKeyComboCompact("Mod+X"), run: async () => {
    await copy(text);
    if (field.value.slice(start, end) === text) replace(field, start, end, "");
  } });
  if (editable || term && !term.options.disableStdin) items.push({ label: t("粘贴", "Paste"), run: paste, shortcut: term ? undefined : formatKeyComboCompact("Mod+V") });
  if (term || field) items.push({ label: t("全选", "Select all"), shortcut: term ? undefined : formatKeyComboCompact("Mod+A"), run: () => {
    if (term) { term.focus(); term.selectAll(); }
    else { field?.focus(); field?.select(); }
  } });
  if (link) items.push({ label: t("复制链接", "Copy link"), run: () => copy(link) });
  if (code) items.push({ label: t("复制代码", "Copy code"), run: () => copy(code) });
  if (text.trim() && text.length <= maxOfflineCharacters) {
    if (/[a-z]{2}/i.test(text)) items.push({ label: t("离线译为中文", "Translate offline to Chinese"), keepOpen: true, run: () => setTranslating(true) });
    if (!overlay && !field) items.push({ label: t("引用到对话", "Quote in chat"), run: () => props.onQuote(text.trim()) });
  }
  if (!items.length && !overlay) items.push(
    { label: t("搜索对话", "Search chats"), run: props.onSearch },
    { label: t("设置", "Settings"), run: props.onSettings },
  );
  if (!items.length) return null;
  return createPortal(<div ref={popup} className="desktop-context" popover="manual"
    role={translating ? "dialog" : "menu"} aria-label={translating ? t("离线翻译", "Offline translation") : "Savalet"}>
    {translating ? <SelectionTranslation text={text} en={en} close={() => setContext(null)} onError={onError}/> :
      items.map(item => <button key={item.label} type="button" role="menuitem" onMouseDown={e => e.preventDefault()}
        onClick={async () => {
          if (!item.keepOpen) setContext(null);
          try { await item.run(); } catch { onError(t("无法访问剪贴板，请使用键盘快捷键。", "Clipboard unavailable. Use a keyboard shortcut.")); }
        }}>
        {item.label}{item.shortcut && <kbd>{item.shortcut}</kbd>}
      </button>)}
  </div>, target.closest("dialog[open]") ?? document.body);
}

function SelectionTranslation({ text, en, close, onError }: Pick<Props, "en" | "onError"> & {
  text: string; close: () => void;
}) {
  const controller = useTranslationPack();
  const [result, setResult] = useState("");
  const [error, setError] = useState(false);
  const state = controller.pack?.state;
  const refresh = controller.refresh;
  useEffect(() => {
    if (state !== "ready") return;
    const abort = new AbortController();
    setError(false);
    void offlineTranslate([text], abort.signal).then(([translated]) => {
      if (!abort.signal.aborted) setResult(translated);
    }).catch(reason => {
      if (abort.signal.aborted) return;
      if (reason instanceof ApiError && ["PACK_INVALID", "PACK_REQUIRED"].includes(reason.code)) void refresh();
      else setError(true);
    });
    return () => abort.abort();
  }, [state, text, refresh]);
  return <>
    <header>
      <strong>{en ? "Offline translation" : "离线翻译"}</strong>
      {result && <button className="v2-ghost-pill" aria-label={en ? "Copy translation" : "复制译文"}
        onClick={() => void navigator.clipboard.writeText(result).then(close, () => onError(en ? "Copy failed" : "复制失败"))}>
        <CopyIcon width={15} height={15}/></button>}
      <button className="v2-ghost-pill" onClick={close} aria-label={en ? "Close" : "关闭"}><CloseIcon width={15} height={15}/></button>
    </header>
    {state !== "ready" ? <TranslationPack en={en} controller={controller}/>
      : error ? <p role="alert">{en ? "Translation unavailable. Try again shortly." : "暂时无法翻译，请稍后重试。"}</p>
      : <p role="status">{result || (en ? "Translating…" : "正在翻译…")}</p>}
  </>;
}
