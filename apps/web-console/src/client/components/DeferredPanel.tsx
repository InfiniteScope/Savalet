import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ComponentType } from "react";
import { captureSettingsFocus } from "../lib/settings-focus.ts";

interface PanelStatusProps {
  failed: boolean;
  retry: () => void;
  close?: (() => void) | undefined;
}

function PanelStatus({ failed, retry, close }: PanelStatusProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const en = document.documentElement.lang === "en";
  const message = failed
    ? en ? "Could not load this view. Check the local service and retry." : "页面加载失败，请检查本地服务后重试。"
    : en ? "Loading…" : "正在加载…";
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node) return;
    const restore = captureSettingsFocus(node);
    node.showModal();
    return () => { node.close(); restore(); };
  }, []);

  const content = (
    <div className="v2-panel-status">
      <span role={failed ? "alert" : "status"}>{message}</span>
      {failed && <button type="button" className="v2-ghost-pill" onClick={retry}>{en ? "Retry" : "重试"}</button>}
      {close && <button type="button" className="v2-ghost-pill" onClick={close}>{en ? "Close" : "关闭"}</button>}
    </div>
  );
  return close ? (
    <dialog className="v2-panel-status-dialog" ref={dialog} aria-label={en ? "Settings" : "设置"}
      onCancel={event => { event.preventDefault(); close(); }}>{content}</dialog>
  ) : content;
}

// Keep successful imports warm. A missing chunk must not take down the chat or lose a draft.
export function deferredPanel<Props extends object>(
  load: () => Promise<ComponentType<Props>>, dismiss?: (props: Props) => void,
): ComponentType<Props> {
  let cached: ComponentType<Props> | undefined;
  return function DeferredPanel(props: Props) {
    const [View, setView] = useState(() => cached);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (View || failed) return;
      let current = true;
      void load().then(component => {
        cached = component;
        if (current) setView(() => component);
      }, () => {
        if (current) setFailed(true);
      });
      return () => { current = false; };
    }, [View, failed]);

    if (View) return <View {...props}/>;
    return <PanelStatus failed={failed} retry={() => setFailed(false)}
      close={dismiss ? () => dismiss(props) : undefined}/>;
  };
}
