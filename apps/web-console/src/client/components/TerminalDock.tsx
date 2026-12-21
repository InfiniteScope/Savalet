/** 多 CLI Agent 终端坞。对话与终端共享标签栏，后台会话继续维护各自的屏幕。 */
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { browseTerminalDirectory, fetchDesktopPtySessions, killDesktopPtySession, spawnDesktopPtySession,
  type TerminalDirectory } from "../lib/api.ts";
import type { PtyPreset, PtySessionInfo, WorkspaceInfo } from "../lib/types.ts";
import type { Theme, UiLanguage } from "../lib/theme.ts";
import "./TerminalDock.css";

const TerminalView = lazy(() => import("./TerminalView.tsx"));
const agents = { opencode: "OpenCode", claude: "Claude Code", agy: "Antigravity", codex: "Codex", dsh: "DSH", kimi: "Kimi" };
type Source = { workspace_id: string } | { root: string } | { pick: true };
type Location = TerminalDirectory & { source: Source; parts: string[] };

interface TerminalDockProps {
  open: boolean;
  chatTitle: string;
  conptyBuild?: number;
  scope: string;
  onClearScope?: () => void;
  onExport?: () => void;
  onOpen: () => void;
  onClose: () => void;
  workspaces: WorkspaceInfo[];
  activeWorkspaceId?: string;
  theme: Theme;
  language: UiLanguage;
}

function Glyph({ name }: { name: "folder" | "chat" | "term" | "plus" | "close" | "up" | "right" | "search" | "export" }) {
  const d = { folder: "M2 6a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z",
    chat: "M21 14a4 4 0 0 1-4 4H9l-6 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4Z", term: "m4 6 6 6-6 6m9 0h7",
    plus: "M5 12h14M12 5v14", close: "m6 6 12 12M18 6 6 18", up: "M12 20V4m-7 7 7-7 7 7",
    export: "M12 3v12m-5-5 5 5 5-5M5 20h14", right: "m9 6 6 6-6 6", search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6" };
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d={d[name]} /></svg>;
}

export function TerminalDock({ open, onOpen, onClose, chatTitle, conptyBuild, scope, onClearScope, onExport, workspaces, activeWorkspaceId, theme, language }: TerminalDockProps) {
  const en = language === "en";
  const [sessions, setSessions] = useState<PtySessionInfo[]>([]);
  const [selected, select] = useState("");
  const [draft, setDraft] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [closing, setClosing] = useState("");
  const [place, setPlace] = useState<Location>();
  const [recent, setRecent] = useState<Location[]>([]);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [reading, setReading] = useState(false);
  const generation = useRef(0);
  const launcherVisible = useRef(false);
  const filter = useRef<HTMLInputElement>(null);
  const tabs = useRef<HTMLDivElement>(null);
  const active = adding ? undefined : sessions.find(s => s.session_id === selected) ?? sessions[0];
  const creating = open && !active && !loading;
  launcherVisible.current = creating;
  const base = activeWorkspaceId ?? workspaces[0]?.id;
  const stop = sessions.find(s => s.session_id === closing);
  const newShell = en ? "New terminal" : "新建终端";
  const parent = en ? "Parent folder" : "上级目录";
  const folders = place?.folders.filter(n => n.toLowerCase().includes(query.trim().toLowerCase())) ?? [];
  const disabled = busy || reading || !place;
  const index = Math.min(cursor, Math.max(folders.length - 1, 0));

  useEffect(() => {
    let done = false;
    fetchDesktopPtySessions().then(list => {
      if (done) return;
      setSessions(list);
      setListError(false);
    }).catch(() => { if (!done) setListError(true); })
      .finally(() => { if (!done) setLoading(false); });
    return () => { done = true; };
  }, [retry]);

  async function browse(source: Source, parts: string[] = []) {
    if (busy) return;
    const id = ++generation.current;
    setReading(true);
    setError("");
    try {
      const result = await browseTerminalDirectory({ ...source, parts });
      if (generation.current !== id || "cancelled" in result) return;
      setPlace({ ...result, source: "pick" in source ? { root: result.root } : source, parts });
      setQuery("");
      setCursor(0);
      filter.current?.focus();
    } catch {
      if (generation.current === id) setError(en ? "Cannot open folder. Choose a private folder." : "目录不可用，请选择可访问的私人目录。");
    } finally {
      if (generation.current === id) setReading(false);
    }
  }
  useEffect(() => {
    if (!creating) return;
    setDraft(true);
    filter.current?.focus();
    if (!place && base) void browse({ workspace_id: base });
  }, [creating, base]);
  useEffect(() => {
    if (!open) setClosing("");
    const strip = tabs.current;
    if (!open || !strip) return;
    const reveal = () => strip.querySelector(".current")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [open, active?.session_id, adding, creating, sessions.length]);
  useEffect(() => {
    if (creating) document.getElementById("term-folder-" + index)?.scrollIntoView({ block: "nearest" });
  }, [index, query, place, creating]);

  function up() {
    if (place?.parts.length) void browse(place.source, place.parts.slice(0, -1));
  }
  function enter(name: string) {
    if (place && !reading) void browse(place.source, [...place.parts, name]);
  }
  function show(id: string) {
    setClosing("");
    setError("");
    setAdding(!id);
    if (id) select(id);
    onOpen();
  }
  function closeDraft() {
    generation.current++;
    setReading(false);
    setPlace(undefined);
    setQuery("");
    setDraft(false);
    setAdding(false);
    if (creating) onClose();
  }
  async function spawn(preset: PtyPreset) {
    if (disabled || !place) return;
    setBusy(true);
    setError("");
    try {
      const session = await spawnDesktopPtySession({ cwd: place.cwd, preset, cols: 96, rows: 28 });
      setSessions(prev => [...prev.filter(s => s.session_id !== session.session_id), session]);
      setRecent(prev => [place, ...prev.filter(p => p.cwd !== place.cwd)].slice(0, 5));
      setDraft(false);
      if (launcherVisible.current) show(session.session_id);
    } catch (err) { setError(String(err)); }
    finally { setBusy(false); }
  }
  async function terminate(id: string) {
    setBusy(true);
    setError("");
    try {
      await killDesktopPtySession(id);
      setSessions(prev => prev.filter(s => s.session_id !== id));
      setClosing("");
      if (sessions.length === 1 && !adding) onClose();
    } catch (err) { setError(String(err)); }
    finally { setBusy(false); }
  }

  const chatLabel = chatTitle + " · " + scope;
  return <section className={"v2-term-dock" + (open ? " is-open" : "")}
      aria-label={en ? "Workspace tabs" : "工作区标签页"}>
    <header className="v2-term-head">
      <div className="v2-term-tabs" role="tablist" aria-label={en ? "Tabs" : "标签页"}>
        <div className={"term-chat-tab" + (!open ? " current" : "")}>
          <button role="tab" title={chatLabel} aria-label={chatLabel} aria-selected={!open} onClick={onClose}>
            <Glyph name="chat"/><span>{chatTitle}</span><span className="term-tab-scope">{scope}</span>
          </button>
          {!open && onClearScope && <button title={en ? "Search all collections" : "恢复全部知识库"} onClick={onClearScope}><Glyph name="close"/></button>}
        </div>
        <div className="term-sessions" ref={tabs} onWheel={event => {
          if (event.deltaX === 0 && !event.ctrlKey) event.currentTarget.scrollLeft += event.deltaY;
        }}>
          {sessions.map(s => <div className={open && active === s ? "current" : ""} key={s.session_id}>
            <button role="tab" aria-selected={open && active === s} title={s.cwd} onClick={() => show(s.session_id)}>
              <i className={"v2-term-dot" + (s.alive ? " live" : "")}/>
              <span>{s.title} · {s.cwd.split(/[\\/]/).pop()}</span>
            </button>
            <button disabled={busy} aria-label={(en ? "Close " : "关闭 ") + s.title + " · " + s.cwd.split(/[\\/]/).pop()}
              onClick={() => { if (s.alive) { show(s.session_id); setClosing(s.session_id); } else void terminate(s.session_id); }}>
              <Glyph name="close"/>
            </button>
          </div>)}
          {(draft || creating) && <div className={creating ? "current" : ""}>
            <button role="tab" aria-selected={creating} onClick={() => { show(""); filter.current?.focus(); }}>
              <Glyph name="term"/>{newShell}</button>
            <button disabled={busy} title={en ? "Close launcher" : "关闭目录选择"} onClick={closeDraft}><Glyph name="close"/></button>
          </div>}
        </div>
      </div>
      <button aria-label={newShell} title={newShell} disabled={busy} onClick={() => { show(""); filter.current?.focus(); }}><Glyph name="plus"/></button>
      {!open && onExport && <button className="term-export" title={en ? "Export Markdown" : "导出 Markdown"} onClick={onExport}>
        <Glyph name="export"/><span>{en ? "Export" : "导出"}</span></button>}
    </header>
    {open && listError && <div className="v2-term-notice" role="alert">
      {en ? "Could not load terminal sessions." : "未能加载终端会话。"}
      <button disabled={busy || loading} onClick={() => { setLoading(true); setRetry(n => n + 1); }}>
        {en ? "Retry" : "重试"}
      </button>
    </div>}
    {open && stop && <div className="v2-term-notice" role="alert">
      {en ? "End session and running processes?" : "结束会话及运行中的进程？"} {stop.title}
      <button onClick={() => setClosing("")}>{en ? "Cancel" : "取消"}</button>
      <button disabled={busy} onClick={() => void terminate(stop.session_id)}>{en ? "End" : "结束"}</button>
    </div>}
    {open && error && <div role="alert" className="v2-term-notice">{error}
      <button aria-label={en ? "Dismiss" : "关闭提示"} onClick={() => setError("")}><Glyph name="close"/></button></div>}
    {creating && <div className="term-launch" onKeyDown={e => {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (query) setQuery("");
        else if (sessions.length) show(sessions.find(s => s.session_id === selected)?.session_id ?? sessions[0]!.session_id);
        else onClose();
        return;
      }
      if (e.target !== filter.current) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault(); setCursor(Math.max(0, Math.min(folders.length - 1, index + (e.key === "ArrowDown" ? 1 : -1))));
      } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void spawn("shell"); }
      else if (e.key === "Enter" || (e.key === "ArrowRight" && !query)) {
        e.preventDefault(); if (folders[index]) enter(folders[index]);
      } else if (!query && (e.key === "ArrowLeft" || e.key === "Backspace")) { e.preventDefault(); up(); }
    }}>
      <div className="term-location">
        <button onClick={up} disabled={!place?.parts.length || busy} title={parent} aria-label={parent}><Glyph name="up"/></button>
        <nav aria-label={en ? "Path" : "路径"} title={place?.cwd}>
          {place && [place.name, ...place.parts].map((part, i) => <button key={i}
            onClick={() => void browse(place.source, place.parts.slice(0, i))}>
            {i > 0 && <Glyph name="right"/>}{part}</button>)}
        </nav>
        <button disabled={busy} onClick={() => void browse({ pick: true })}><Glyph name="folder"/>{en ? "Browse…" : "选择文件夹"}</button>
      </div>
      <div className="term-browser">
        <aside>
          {recent.length > 0 && <strong>{en ? "Recent" : "最近使用"}</strong>}
          {recent.map(p => <button title={p.cwd} key={p.cwd} onClick={() => void browse(p.source, p.parts)}>
            <Glyph name="folder"/><span>{p.parts.at(-1) ?? p.name}</span></button>)}
          <strong>{en ? "Workspaces" : "工作区"}</strong>
          {workspaces.map(w => <button aria-pressed={place && "workspace_id" in place.source && place.source.workspace_id === w.id}
            key={w.id} title={w.name} onClick={() => void browse({ workspace_id: w.id })}>
            <Glyph name="folder"/><span>{w.name || w.id}</span></button>)}
        </aside>
        <div className="term-column">
          <label><Glyph name="search"/><input ref={filter} placeholder={en ? "Filter folders" : "筛选子目录"}
            aria-label={en ? "Filter folders" : "筛选子目录"} aria-controls="term-folders"
            aria-activedescendant={folders.length ? "term-folder-" + index : undefined}
            role="combobox" aria-expanded="true" value={query} onChange={e => { setQuery(e.target.value); setCursor(0); }}/></label>
          <div className="term-folders" role="listbox" id="term-folders" aria-busy={reading}>
            {folders.map((name, i) => <button role="option" tabIndex={-1} id={"term-folder-" + i} key={name}
              aria-selected={index === i} title={name} onClick={() => enter(name)}>
              <Glyph name="folder"/><span>{name}</span><Glyph name="right"/></button>)}
            {!folders.length && <p>{reading ? "…" : !place ? (en ? "Choose a folder" : "请选择工作目录") :
              query ? (en ? "No matches" : "没有匹配的目录") : (en ? "No subfolders" : "当前目录没有子目录")}</p>}
          </div>
          <small>{en ? "↑ ↓ Select   ← Back   → Enter   Ctrl + Enter Open" : "↑ ↓ 选择　← 上级　→ 进入　Ctrl + Enter 打开终端"}</small>
        </div>
      </div>
      <div className="term-actions">
        <span title={place?.cwd}>{place?.cwd ?? (en ? "No directory selected" : "未选择目录")}</span>
        <div>
          <button className="term-primary" disabled={disabled} onClick={() => void spawn("shell")}>
            <Glyph name="term"/>{en ? "Open terminal" : "打开终端"}</button>
          {Object.entries(agents).map(([id, name]) => <button key={id} title={id} disabled={disabled}
            onClick={() => void spawn(id as PtyPreset)}>{name}</button>)}
        </div>
      </div>
    </div>}
    <Suspense fallback={null}>
      {sessions.map(s => <TerminalView key={s.session_id} id={s.session_id} conptyBuild={conptyBuild}
        visible={open && active === s} paused={closing === s.session_id} alive={s.alive} theme={theme} en={en}
        onExit={code => setSessions(prev => prev.map(p => p.session_id === s.session_id ?
          { ...p, alive: false, exit_code: code } : p))} />)}
    </Suspense>
    {open && active && <footer>
      <button title={active.cwd} onClick={() => show("")}><Glyph name="folder"/><span>{active.cwd}</span></button>
      {active.alive ? (en ? "Local" : "本机") : (en ? "Exited " : "已退出 ") + (active.exit_code ?? "")}
    </footer>}
  </section>;
}
