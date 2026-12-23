import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CompanionHotkey, DesktopCloseMode, DesktopShellEvent, DesktopShellRequest, DesktopShellState, DesktopTarget,
} from "@savalet/contracts/desktop-shell";
import { companionRestoreHint } from "../lib/companion.ts";
import { desktopShell } from "../lib/api.ts";
import { CloseIcon, SavaletMark } from "./icons.tsx";
import "./DesktopShell.css";

export function useDesktopShell(
  active: boolean, english: boolean, dark: boolean, onOpen: (target: DesktopTarget, session?: string) => void,
) {
  const [state, setState] = useState<DesktopShellState | null>(null);
  const [asking, setAsking] = useState(false);
  const [failed, setFailed] = useState(false);
  const handleOpen = useRef(onOpen);
  // Host events can arrive before an earlier connect or preference response.
  const revision = useRef(0);
  handleOpen.current = onOpen;
  const refresh = useCallback(async () => {
    const request = ++revision.current;
    try {
      const next = await desktopShell({ action: "connect", english, dark });
      if (request !== revision.current) return;
      setState(next);
      setAsking(next.asking);
      setFailed(false);
    } catch {
      if (request === revision.current) setFailed(true);
    }
  }, [english, dark]);

  useEffect(() => {
    if (!active) return;
    function receive(event: Event) {
      const data = (event as CustomEvent<DesktopShellEvent>).detail;
      if (data?.action === "closing" || data?.action === "changed") revision.current++;
      if (data?.action === "closing") setAsking(true);
      if (data?.action === "changed") {
        setFailed(false);
        setState(data.state);
        setAsking(data.state.asking);
      }
      if (data?.action === "open") handleOpen.current(data.target, data.session_id);
    }
    window.addEventListener("savalet:shell", receive);
    const timer = window.setTimeout(() => void refresh(), 0);
    return () => {
      revision.current++;
      window.clearTimeout(timer);
      window.removeEventListener("savalet:shell", receive);
    };
  }, [active, refresh]);

  const send = async (command: DesktopShellRequest) => {
    const request = ++revision.current;
    const next = await desktopShell(command);
    if (command.action === "preferences" && (
      (command.font_scale !== undefined && next.font_scale !== command.font_scale) ||
      (command.notify_on_complete !== undefined && next.notify_on_complete !== command.notify_on_complete) ||
      (command.notification_style !== undefined && next.notification_style !== command.notification_style)
    )) {
      throw new Error("DESKTOP_PREFERENCES_FAILED");
    }
    if (request !== revision.current) return;
    setFailed(false);
    setState(next);
    setAsking(next.asking);
  };
  return { active, english, state, asking: active && asking, failed, refresh, send };
}

export type DesktopController = ReturnType<typeof useDesktopShell>;

export function CloseChoice({ shell }: { shell: DesktopController }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [remember, setRemember] = useState(true);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const en = shell.english;
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  async function decide(decision: DesktopCloseMode) {
    if (pending) return;
    setPending(true);
    setFailed(false);
    try {
      await shell.send({ action: "decide", decision, remember });
    } catch {
      setFailed(true);
      setRemember(false);
      setPending(false);
    }
  }
  return (
    <dialog className="sv-close-choice" aria-labelledby="sv-close-title" aria-describedby="sv-close-detail"
      ref={dialog} onKeyDown={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); void decide("ask"); }}>
      <div className="sv-close-top">
        <SavaletMark width={30} height={30} />
        <button type="button" className="v2-icon-btn" onClick={() => void decide("ask")}
          aria-label={en ? "Cancel" : "取消关闭"} disabled={pending}><CloseIcon width={16} height={16} /></button>
      </div>
      <h2 id="sv-close-title">{en ? "Keep Savalet running?" : "关闭窗口后继续运行？"}</h2>
      <p id="sv-close-detail">{en
        ? "Keep chats, terminals and connected agents available in the background. Quitting stops local services and terminals."
        : "收到托盘后，对话、终端和外部 Agent 接入会继续工作。退出会停止本地服务和终端。"}</p>
      <label><input type="checkbox" checked={remember} disabled={pending} onChange={e => setRemember(e.target.checked)}/>
        {en ? "Remember my choice" : "记住这次选择"}
        <span>{en ? "Change in Settings → General" : "可在设置 → 常规中更改"}</span>
      </label>
      {failed && <p role="alert">{en ? "Could not save. Try again without remembering." : "操作未完成，可取消记住选择后重试。"}</p>}
      <div className="sv-close-actions">
        <button type="button" onClick={() => void decide("ask")} disabled={pending}>{en ? "Cancel" : "取消"}</button>
        <button type="button" onClick={() => void decide("exit")} disabled={pending}>{en ? "Quit" : "退出应用"}</button>
        <button type="button" onClick={() => void decide("tray")} disabled={pending}>{en ? "Keep running" : "收到托盘"}</button>
      </div>
    </dialog>
  );
}

export function DesktopPreferences({ shell, openPlugins }: { shell: DesktopController; openPlugins: () => void }) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const { english: en, state: s } = shell;
  async function update(request: DesktopShellRequest) {
    setPending(true);
    setFailed(false);
    try { await shell.send(request); }
    catch { setFailed(true); }
    finally { setPending(false); }
  }
  if (!shell.active) return null;
  if (!s || shell.failed) return shell.failed ? (
    <button type="button" className="v2-btn-pill" onClick={() => void shell.refresh()}>
      {en ? "Reconnect desktop controls" : "重新连接桌面服务"}
    </button>
  ) : null;
  const modes: [DesktopCloseMode, string][] = [
    ["ask", en ? "Ask" : "每次询问"], ["tray", en ? "Tray" : "收到托盘"], ["exit", en ? "Quit" : "退出应用"],
  ];
  const keys: [CompanionHotkey, string][] = [
    ["space", en ? "Space" : "空格"], ["j", "J"], ["off", en ? "Off" : "关闭"],
  ];
  return (
    <section className="v2-st-section sv-desktop-prefs" data-settings-draft={pending ? "saving" : undefined}>
      <div className="v2-st-section-head"><h4>{en ? "Desktop" : "桌面与后台"}</h4></div>
      <div className="v2-setting-row" data-setting="closeMode">
        <div className="v2-setting-info">
          <span className="v2-setting-label">{en ? "When closing the window" : "关闭主窗口时"}</span>
          <span className="v2-setting-desc">{!s.tray_available
            ? (en ? "No system tray detected. Closing quits the app." : "当前系统托盘不可用，关闭窗口会直接退出。")
            : (en ? "Use the tray menu or open Savalet again to return." : "可从托盘菜单或再次打开 Savalet 回到这里。")}</span>
        </div>
        {s.tray_available && <div className="v2-seg-pills" role="group" aria-label={en ? "Close behavior" : "关闭方式"}>
          {modes.map(([mode, label]) => (
            <button type="button" key={mode} disabled={pending} aria-pressed={s.close_mode === mode}
              className={s.close_mode === mode ? "v2-seg-pill active" : "v2-seg-pill"}
              onClick={() => void update({ action: "preferences", close_mode: mode })}>{label}</button>
          ))}
        </div>}
      </div>
      <div className="v2-setting-row" data-setting="companion">
        <div className="v2-setting-info">
          <span className="v2-setting-label">{en ? "Floating window" : "桌面悬浮窗"}</span>
          <span className="v2-setting-desc">{s.companion_enabled
            ? s.companion_visible
              ? (en ? "Drag the capsule to move it. You can show it again here." : "按住胶囊可拖动，隐藏后可在这里重新显示。")
              : companionRestoreHint(s.tray_available, s.mac, en)
            : (en ? "Ask a question or drop files into a note." : "随时提问、记笔记或拖入文件，默认关闭。")}</span>
        </div>
        {s.companion_enabled ? <div className="sv-floating-controls">
          <button type="button" className="v2-ghost-pill" disabled={pending}
            onClick={() => void update({ action: "reset" })}>{en ? "Reset position" : "重置位置"}</button>
          <button type="button" className="v2-btn-pill" disabled={pending}
            onClick={() => void update({ action: s.companion_visible ? "hide" : "reveal" })}>
            {s.companion_visible ? en ? "Hide" : "隐藏" : en ? "Show" : "显示"}
          </button>
        </div> : <button type="button" className="v2-btn-pill" onClick={openPlugins}>{en ? "Go to plugins" : "前往官方插件"}</button>}
      </div>
      {s.companion_enabled && <div className="v2-setting-row" data-setting="companionKey">
        <div className="v2-setting-info">
          <span className="v2-setting-label">{en ? "Global shortcut" : "全局唤起快捷键"}</span>
          <span className="v2-setting-desc">{s.hotkey !== "off" && !s.hotkey_active
            ? (en ? "Shortcut unavailable. Try another or use the tray." : "当前快捷键不可用，请换一组或用托盘打开。")
            : (en ? "Press again to collapse." : "再次按下可收起浮窗。")}</span>
        </div>
        <div className="v2-seg-pills" role="group" aria-label={en ? "Global shortcut" : "全局唤起快捷键"}>
          {keys.map(([key, label]) => <button type="button" key={key}
            disabled={pending} aria-pressed={s.hotkey === key} className={s.hotkey === key ? "v2-seg-pill active" : "v2-seg-pill"}
            onClick={() => void update({ action: "preferences", hotkey: key })}>
            {key !== "off" && (s.mac ? "⌘ ⌥ " : "Ctrl + Alt + ")}{label}</button>)}
        </div>
      </div>}
      {failed && <p role="alert">{en ? "Check desktop permissions and try again." : "没有完成更改，请检查桌面权限后再试。"}</p>}
    </section>
  );
}
