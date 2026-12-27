import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DesktopShellEvent, DesktopShellRequest, DesktopShellState, DesktopTarget } from "@savalet/contracts/desktop-shell";
import { ApiError, bootstrapAuth, desktopShell, fetchHealth, streamChat } from "../lib/api.ts";
import { completionAlert } from "../lib/completion-alert.ts";
import { replyCompleted, sessionBusy, sessionBusyMessage } from "../lib/work-status.ts";
import type { CaptureItem } from "../lib/companion.ts";
import { CAPTURE_LIMIT, companionRestoreHint, replyNote, signalWorkbench } from "../lib/companion.ts";
import { applyFontScale, applyTheme, resolveInitialFontScale } from "../lib/theme.ts";
import type { SendKeyMode } from "../lib/ui-prefs.ts";
import { applyUiPreferencesToDom, isSendKey, readUiPreferences, UI_PREFS_STORAGE_KEY } from "../lib/ui-prefs.ts";
import {
  ArrowDownIcon, ArrowOutIcon, ArrowUpIcon, BookIcon, ChevronDownIcon, FolderIcon, PlusIcon,
  SavaletMark, SearchIcon, StopIcon, WindowMinimizeIcon,
} from "./icons.tsx";
import { ConfirmAction } from "./ActionMenu.tsx";
import { CompanionNotes } from "./CompanionNotes.tsx";
import { TaskControl } from "./BackgroundTasks.tsx";
import { useBackgroundTasks } from "../lib/use-background-tasks.ts";
import "./Companion.css";

const Markdown = lazy(() => import("./Markdown.tsx").then(m => ({ default: m.Markdown })));
type Open = (target: DesktopTarget, id?: string) => void;
interface Turn { question: string; answer: string; error?: string }
const sessionKey = () => "quick_" + crypto.randomUUID();

interface ChatProps {
  active: boolean;
  notifyOnComplete?: boolean | null;
  en: boolean;
  open: Open;
  pick: () => void;
  sendKey: SendKeyMode;
  mod: string;
  queueFull: boolean;
  review: (item: CaptureItem) => void;
  setUnread: (unread: boolean) => void;
}

function QuickChat({ active, notifyOnComplete, en, open, pick, queueFull, review, setUnread, sendKey, mod }: ChatProps) {
  const [messages, setMessages] = useState<Turn[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [follow, setFollow] = useState(true);
  const [setup, setSetup] = useState(false);
  const session = useRef("");
  const input = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const stream = useRef<AbortController | null>(null);
  const viewing = useRef(active);
  const alertPreference = useRef(notifyOnComplete);
  alertPreference.current = notifyOnComplete;
  useLayoutEffect(() => {
    viewing.current = active;
    if (active) setUnread(false);
  }, [active, setUnread]);
  useEffect(() => () => stream.current?.abort(), []);
  useEffect(() => {
    if (!active) return;
    input.current?.focus({ preventScroll: true });
    let cancelled = false;
    void fetchHealth().then(info => { if (!cancelled) setSetup(info.llm?.configured === false); }).catch(() => {});
    return () => { cancelled = true; };
  }, [active]);
  useEffect(() => {
    const el = list.current;
    if (!el || !active || !follow) return;
    const bottom = () => { el.scrollTop = el.scrollHeight; };
    bottom();
    const observer = new ResizeObserver(bottom);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [active, follow, messages.length]);

  async function send() {
    const question = text.trim();
    if (!question || stream.current || setup) return;
    const controller = new AbortController();
    stream.current = controller;
    const id = session.current || (session.current = sessionKey());
    setText("");
    setBusy(true);
    setFollow(true);
    setMessages(old => [...old.slice(-15), { question, answer: "" }]);
    let frame = 0;
    let answer = "";
    let complete = false;
    let error = "";
    const render = () => {
      const current = { question, answer, error };
      setMessages(old => [...old.slice(0, -1), current]);
    };
    try {
      const result = await streamChat({
        message: question, session_id: id, page_url: location.origin + "/",
        interaction_mode: "chat", permission_mode: "read_only",
      }, {
        onDelta: part => {
          answer += part;
          if (!frame && viewing.current) frame = requestAnimationFrame(() => {
            frame = 0;
            if (viewing.current) render();
          });
        },
        onDone: done => { answer = done.answer?.text ?? answer; complete = replyCompleted(done); },
        onError: reason => { error = reason; },
        onApproval: () => { error = "APPROVAL_REQUIRED"; },
      }, controller.signal);
      if (result.interrupted) error = "INTERRUPTED";
    } catch (err) {
      error = sessionBusy(err) ? "CHAT_DELETE_PENDING" : err instanceof ApiError ? err.code : "INTERRUPTED";
    } finally {
      cancelAnimationFrame(frame);
      if (controller.signal.aborted) error = "STOPPED";
      if (!answer && !error) error = "INTERRUPTED";
      stream.current = null;
      render();
      setBusy(false);
      if (answer && !error) {
        if (!viewing.current) setUnread(true);
        if (complete && (alertPreference.current ?? readUiPreferences().notify_on_complete)) void completionAlert(true, en, "companion");
      }
      signalWorkbench("sessions");
    }
  }

  function errorLabel(code: string) {
    if (code === "CHAT_DELETE_PENDING") return sessionBusyMessage("send", en);
    if (code === "STOPPED") return en ? "Stopped" : "已停止";
    if (code === "APPROVAL_REQUIRED") return en ? "Continue in the main window for file operations." : "文件操作请在主窗口中继续。";
    if (code === "INTERRUPTED") return en ? "Reply interrupted" : "回复中断了";
    return (en ? "Could not reply · " : "回复失败 · ") + code;
  }
  const title = en ? "Ask Savalet" : "快速提问";
  const keyLabel = sendKey === "ctrl_enter" ? mod + "Enter" : "Enter";
  const latest = messages.at(-1);
  const openSession = () => session.current && open("session", session.current);
  return (
    <div className="sv-quick" hidden={!active}>
      {!messages.length ? <div className="sv-mini-empty">
        <div className="sv-mini-emblem" aria-hidden="true"><SavaletMark width={42} height={42} /></div>
        <strong>{setup ? en ? "Connect a model" : "先连接一个模型" : en ? "What’s on your mind?" : "想查点什么？"}</strong>
        <p>{setup ? en ? "You can still capture notes and files." : "现在也可以直接记笔记、收文件。" :
          en ? "Ask about your library, or drop in a file to save it." : "可以问知识库，也可以拖入文件整理成笔记。"}</p>
        <div className="sv-mini-row">
          <button className="sv-mini-soft" type="button" onClick={() => setup ? open("models") : open("search")}>
            {setup ? <BookIcon width={15} height={15}/> : <SearchIcon width={15} height={15}/>}
            {setup ? en ? "Set up" : "配置模型" : en ? "Chat history" : "搜索对话"}
          </button>
          <button className="sv-mini-soft" type="button" onClick={pick}>
            <FolderIcon width={15} height={15}/>{en ? "Save a file" : "文件入库"}
          </button>
        </div>
      </div> : (
        <div className="sv-mini-log" ref={list} role="log" aria-label={title} onScroll={e => {
          const el = e.currentTarget;
          setFollow(el.scrollHeight - el.clientHeight - el.scrollTop < 24);
        }}>
          <div>
            {messages.map((item, i) => <div key={i} className="sv-mini-turn">
              <div className="sv-mini-question">{item.question}</div>
              {busy && i === messages.length - 1
                ? <div className="sv-mini-stream">{item.answer || (en ? "Thinking…" : "正在思考…")}</div>
                : item.answer && active && <Suspense fallback={item.answer}><Markdown source={item.answer} onCitation={openSession}/></Suspense>}
              {item.error && <p className="sv-mini-error">{errorLabel(item.error)}{" "}
                <button type="button" disabled={busy || !!text} onClick={() => { setText(item.question); input.current?.focus(); }}>
                  {en ? "Edit" : "重新编辑"}</button></p>}
            </div>)}
          </div>
        </div>
      )}
      {messages.length > 0 && <div className="sv-mini-row sv-mini-follow">
        <button type="button" onClick={openSession} disabled={busy}>{en ? "Continue in Savalet" : "在主窗口继续"}
          <ArrowOutIcon width={13} height={13}/></button>
        {!busy && latest?.answer && !latest.error && <button type="button" disabled={queueFull}
          title={queueFull ? en ? "Review queued notes first" : "待处理内容已满，请先整理随手记" : en ? "Review before saving" : "先预览，确认后入库"}
          onClick={() => review(replyNote(latest.question, latest.answer))}>
          <BookIcon width={13} height={13}/>{en ? "To notes" : "转为笔记"}</button>}
        {!follow && <button type="button" onClick={() => setFollow(true)} aria-label={en ? "Latest" : "滚到最新"}>
          <ArrowDownIcon width={15} height={15}/></button>}
        <button type="button" disabled={busy} onClick={() => {
          session.current = ""; setMessages([]); setFollow(true); input.current?.focus();
        }}><PlusIcon width={13} height={13}/>{en ? "New" : "新对话"}</button>
      </div>}
      <div className="sv-mini-composer">
        <textarea ref={input} value={text} placeholder={sendKey === "ctrl_enter"
          ? title + " · " + keyLabel + (en ? " to send" : " 发送") : title} aria-label={title} rows={2} maxLength={8000}
          onChange={e => setText(e.target.value)} onKeyDown={e => {
            if (!isSendKey(e.nativeEvent, sendKey)) return;
            e.preventDefault();
            void send();
          }}/>
        <div className="sv-mini-row">
          <span>{en ? "Library · Read only" : "全部知识库 · 只读"}</span>
          {setup ? <button type="button" className="sv-mini-soft" onClick={() => open("models")}>{en ? "Set up" : "配置模型"}</button>
            : busy ? <button type="button" className="sv-mini-primary" aria-label={en ? "Stop" : "停止回答"} onClick={() => stream.current?.abort()}>
              <StopIcon width={15} height={15}/></button>
            : <button type="button" className="sv-mini-primary" aria-label={en ? "Send" : "发送"} title={keyLabel} aria-keyshortcuts={sendKey === "ctrl_enter" ? "Control+Enter Meta+Enter" : "Enter"} disabled={!text.trim()} onClick={() => void send()}>
              <ArrowUpIcon width={16} height={16}/></button>}
        </div>
      </div>
    </div>
  );
}

export function Companion() {
  const [shell, setShell] = useState<DesktopShellState | null>(null);
  const [localOwner, setLocalOwner] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [note, setNote] = useState(false);
  const [ui, setUi] = useState(readUiPreferences);
  useLayoutEffect(() => applyUiPreferencesToDom(ui), [ui]);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === UI_PREFS_STORAGE_KEY || event.key === null) setUi(readUiPreferences());
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  const [files, setFiles] = useState<CaptureItem[]>([]);
  const [unread, setUnread] = useState(false);
  const [drop, setDrop] = useState(false);
  const [offline, setOffline] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const [showHideHint, setShowHideHint] = useState(false);
  const hideExplained = useRef(false);
  const picker = useRef<HTMLInputElement>(null);
  const pointer = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const entered = useRef(0);
  const en = shell?.english ?? false;
  const expanded = !!shell?.expanded;
  const showTasks = localOwner && !!shell?.companion_enabled && shell.companion_visible;
  const tasks = useBackgroundTasks(showTasks, expanded && tasksOpen, "companion");
  const shellRevision = useRef(0);
  const update = useCallback((s: DesktopShellState) => {
    shellRevision.current++;
    applyTheme(s.dark ? "dark" : "light", false);
    applyFontScale(s.font_scale ?? resolveInitialFontScale(), false);
    document.documentElement.lang = s.english ? "en" : "zh-CN";
    if (!s.expanded) setShowHideHint(false);
    if (!s.expanded || !s.companion_enabled || !s.companion_visible) setTasksOpen(false);
    setShell(s);
    setOffline(false);
  }, []);
  const send = useCallback((command: DesktopShellRequest) => {
    const revision = ++shellRevision.current;
    void desktopShell(command)
      .then(state => { if (revision === shellRevision.current) update(state); })
      .catch(() => {
        if (revision !== shellRevision.current) return;
        setOffline(true);
        if (command.action === "expand") setTasksOpen(false);
      });
  }, []);
  const bootstrap = useCallback((command: DesktopShellRequest) => {
    void bootstrapAuth().then(({ session }) => {
      const owner = !!session?.authenticated && session.role === "owner" && session.deployment_mode === "local";
      setLocalOwner(owner);
      if (!owner) setTasksOpen(false);
      send(command);
    }).catch(() => setOffline(true));
  }, [send]);
  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<DesktopShellEvent>).detail;
      if (detail?.action === "changed") update(detail.state);
      if (detail?.action === "quick") { setTasksOpen(false); setNote(false); }
    };
    const retry = () => bootstrap({ action: "status" });
    const timer = window.setTimeout(retry, 0);
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        send({ action: "collapse" });
        return;
      }
      if (!picker.current || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (e.key === "1" || e.key === "2") setNote(e.key === "2");
      else if (e.key.toLowerCase() === "o") picker.current.click();
      else return;
      setTasksOpen(false);
      e.preventDefault();
    };
    const reset = () => { entered.current = 0; setDrop(false); };
    window.addEventListener("savalet:shell", listener);
    window.addEventListener("keydown", key);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("savalet:shell", listener);
      window.removeEventListener("keydown", key);
      window.removeEventListener("blur", reset);
      window.clearTimeout(timer);
    };
  }, [bootstrap, send, update]);

  const open: Open = (target, id) => send({ action: "show", target, ...(id && { session_id: id }) });
  const enqueue = (added: CaptureItem[]) => {
    if (!added.length) return;
    setTasksOpen(false);
    setOverflow(files.length + added.length > CAPTURE_LIMIT);
    setFiles(old => [...old, ...added].slice(0, CAPTURE_LIMIT));
    setNote(true);
    if (!expanded) send({ action: "expand" });
  };
  const addFiles = (items: FileList | null) => { if (items) enqueue(Array.from(items)); };
  const pick = () => picker.current?.click();
  const mod = shell?.mac ? "⌘ " : "Ctrl + ";
  const readyText = en ? "Reply ready" : "快问已回复";
  const toggleLabel = en ? "Open Savalet · Drag to move" : "打开悬浮窗 · 按住拖动";
  const shortcut = shell?.hotkey_active ? (shell.mac ? "⌘ ⌥ " : "Ctrl + Alt + ") +
    (shell.hotkey === "space" ? en ? "Space" : "空格" : "J") : "";
  const restoreHint = companionRestoreHint(!!shell?.tray_available, !!shell?.mac, en);
  const hide = () => {
    hideExplained.current = true;
    setShowHideHint(false);
    send({ action: "hide" });
  };
  const collapse = en ? "Collapse (Esc)" : "收起 (Esc)";
  const main = en ? "Show Savalet" : "打开主窗口";
  const indicator = showTasks && <TaskControl status={tasks} en={en} placement={expanded ? "mini" : "pill"} shellOffline={!expanded && offline}
    open={tasksOpen} onDismiss={() => setTasksOpen(false)} onOpen={() => {
      setTasksOpen(true);
      if (!expanded) send({ action: "expand" });
    }}/>;
  return (
    <main className={"sv-mini" + (drop ? " is-dropping" : "")}
      onPaste={e => {
        if (!e.clipboardData.files.length) return;
        e.preventDefault();
        addFiles(e.clipboardData.files);
      }}
      onDragEnter={e => {
        e.preventDefault();
        if (e.dataTransfer.types.includes("Files")) { entered.current++; setDrop(true); }
      }}
      onDragOver={e => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; }}
      onDragLeave={e => { e.preventDefault(); if (--entered.current <= 0) { entered.current = 0; setDrop(false); } }}
      onDrop={e => {
        e.preventDefault();
        entered.current = 0;
        setDrop(false);
        addFiles(e.dataTransfer.files);
      }}>
      {!expanded && <button className={"sv-pill" + (showTasks && !drop ? " has-tasks" : "")}
        type="button" aria-label={unread ? readyText + " · " + toggleLabel : toggleLabel}
        title={[unread && readyText, toggleLabel, shortcut].filter(Boolean).join(" · ")}
        onPointerDown={event => {
          if (event.button !== 0) return;
          pointer.current = { x: event.screenX, y: event.screenY, moved: false };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          const start = pointer.current;
          if (!(event.buttons & 1) || !start || start.moved || Math.hypot(event.screenX - start.x, event.screenY - start.y) < 4) return;
          start.moved = true;
          event.currentTarget.releasePointerCapture(event.pointerId);
          send({ action: "drag" });
        }}
        onClick={event => {
          if (!event.detail || !pointer.current?.moved) {
            if (offline && !shell) {
              bootstrap({ action: "expand" });
            } else send({ action: "expand" });
          }
          pointer.current = null;
        }}>
        {unread && !drop && <span className="sv-mini-ready" aria-hidden="true"/>}
        {drop ? <PlusIcon width={22} height={22}/> : <SavaletMark width={23} height={23}/>}
        {!showTasks && <svg width="9" height="16" viewBox="0 0 9 16" fill="currentColor" aria-hidden="true">
          {[3, 8, 13].map(y => <circle key={y} cx="4.5" cy={y} r={1.2}/>)}
        </svg>}
      </button>}
      {!expanded && !drop && indicator}
      <input hidden ref={picker} type="file" multiple
        accept=".md,.markdown,.txt,.png,.jpg,.jpeg,.pdf,.doc,.docx,.ppt,.pptx,.xlsx,.epub,.ipynb,.htm,.html,.csv,.tsv,.log,.rst,.org,.tex"
        onChange={e => { addFiles(e.target.files); e.target.value = ""; }}/>
      <section className="sv-mini-card" hidden={!expanded}>
        <header className="sv-mini-row">
          <button type="button" title={main} aria-label={main} className="sv-mini-tool" onClick={() => open("main")}>
            <SavaletMark width={22} height={22}/>
          </button>
          <div className="sv-mini-tabs" role="group" aria-label={en ? "Quick actions" : "快捷操作"}>
            <button type="button" aria-pressed={!tasksOpen && !note} title={mod + "1"} aria-keyshortcuts="Control+1 Meta+1"
              onClick={() => setNote(false)}>{en ? "Chat" : "快问"}
              {unread && <span className="sv-mini-ready" role="status" aria-label={readyText}/>}
            </button>
            <button type="button" aria-pressed={!tasksOpen && note} aria-keyshortcuts="Control+2 Meta+2" title={mod + "2"} onClick={() => setNote(true)}>{en ? "Notes" : "随手记"}
              {!!files.length && <span> · {files.length}</span>}
            </button>
          </div>
          {expanded && indicator}
          <button type="button" className="sv-mini-tool" aria-label={en ? "Hide" : "隐藏悬浮窗"} title={(en ? "Hide · " : "隐藏悬浮窗 · ") + restoreHint}
            onClick={() => hideExplained.current ? hide() : setShowHideHint(true)}><WindowMinimizeIcon width={15} height={15}/></button>
          <button type="button" className="sv-mini-tool" aria-label={collapse} title={collapse}
            onClick={() => send({ action: "collapse" })}><ChevronDownIcon width={16} height={16}/></button>
        </header>
        {showHideHint && expanded && <ConfirmAction title={en ? "Hide floating window?" : "隐藏悬浮窗？"}
          explanation={restoreHint + (shortcut ? (en ? " Or press " : "也可按 ") + shortcut + (en ? "." : " 唤起。") : "")}
          cancel={en ? "Cancel" : "取消"} confirm={en ? "Hide" : "知道了，隐藏"} destructive={false}
          onCancel={() => setShowHideHint(false)} onConfirm={hide}/>}
        {offline && <button type="button" className="sv-mini-error" onClick={() => send({ action: "status" })}>
          {en ? "Connection interrupted · Retry" : "桌面服务连接中断 · 重试"}</button>}
        {overflow && <button type="button" className="sv-mini-error" onClick={() => setOverflow(false)}>
          {en ? "Only the first 12 documents were queued." : "仅加入前 12 份，请稍后补充其余文件。"}</button>}
        <QuickChat en={en} notifyOnComplete={shell?.notify_on_complete} sendKey={ui.send_key} mod={mod}
          active={expanded && !tasksOpen && !note} open={open} pick={pick} setUnread={setUnread}
          queueFull={files.length >= CAPTURE_LIMIT} review={item => enqueue([item])}/>
        <CompanionNotes en={en} active={expanded && !tasksOpen && note} files={files} next={() => setFiles(old => old.slice(1))}
          pick={pick} mod={mod} plugins={() => open("plugins")}/>
        {drop && <div className="sv-mini-drop"><FolderIcon width={28} height={28}/>{en ? "Drop to preview" : "松开预览正文"}</div>}
      </section>
    </main>
  );
}
