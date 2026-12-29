import { useCallback, useEffect, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import { createPortal } from "react-dom";
import { ActionMenu } from "./ActionMenu.tsx";
import type { ActionItem } from "./ActionMenu.tsx";
import { CopyIcon } from "./icons.tsx";

interface Menu {
  anchor: HTMLElement;
  point?: { x: number; y: number };
  path: string;
  actions: ActionItem[];
}

export type PathMenuBindings = ReturnType<ReturnType<typeof usePathActions>["bind"]>;

export function usePathActions(en: boolean) {
  const [current, setCurrent] = useState<Menu | null>(null);
  const [notice, setNotice] = useState<{ failed?: string } | null>(null);
  useEffect(() => {
    if (!notice || notice.failed) return;
    const timer = window.setTimeout(() => setNotice(null), 1600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const copy = useCallback(async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setNotice({});
    } catch {
      setNotice({ failed: value });
    }
  }, []);
  const copyAction = useCallback((value: string, label: string): ActionItem => ({
    label, icon: <CopyIcon width={15} height={15}/>, select: () => void copy(value),
  }), [copy]);

  const bind = useCallback((path: string, actions?: () => ActionItem[], label?: string) => {
    function show(anchor: HTMLElement, point?: Menu["point"]) {
      setNotice(null);
      setCurrent({ anchor, path, point, actions: [
        copyAction(path, label ?? (en ? "Copy path" : "复制路径")),
        ...(actions?.() ?? []),
      ] });
    }
    return {
      title: path,
      "data-path-menu": "",
      "aria-haspopup": "menu" as const,
      onContextMenu(event: MouseEvent<HTMLElement>) {
        event.preventDefault();
        event.stopPropagation();
        show(event.currentTarget, event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined);
      },
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
        if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
        event.preventDefault();
        event.stopPropagation();
        show(event.currentTarget);
      },
    };
  }, [copyAction, en]);

  const menu = <>
    {current && <ActionMenu anchor={current.anchor} point={current.point} description={current.path}
      label={en ? "Path actions" : "路径操作"} items={current.actions} onClose={() => setCurrent(null)}/>}
    {notice && createPortal(
      <div className="sv-path-notice" role="status">
        {notice.failed ? <>
          <label>{en ? "Copy manually" : "无法访问剪贴板，请手动复制"}
            <textarea readOnly value={notice.failed} onFocus={e => e.target.select()}/>
          </label>
          <button type="button" onClick={() => setNotice(null)}>{en ? "Close" : "关闭"}</button>
        </> : en ? "Copied" : "已复制"}
      </div>, document.body)}
  </>;
  const trigger = useCallback((path: string, actions: () => ActionItem[], label?: string) => ({
    "aria-haspopup": "menu" as const,
    "aria-expanded": current?.anchor.dataset.menuPath === path,
    "data-menu-path": path,
    onClick(event: MouseEvent<HTMLButtonElement>) {
      const anchor = event.currentTarget;
      setNotice(null);
      setCurrent(current?.anchor === anchor ? null : { anchor, path, actions: [
        copyAction(path, label ?? (en ? "Copy path" : "复制路径")), ...actions(),
      ] });
    },
  }), [copyAction, current, en]);
  return { bind, trigger, copyAction, copy, menu };
}
