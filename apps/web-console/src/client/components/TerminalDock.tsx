/** 多 CLI Agent 终端坞。折叠仅暂停读取，明确关闭标签才结束系统进程。 */
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { fetchDesktopPtySessions, killDesktopPtySession, spawnDesktopPtySession } from "../lib/api.ts";
import type { PtyPreset, PtySessionInfo, WorkspaceInfo } from "../lib/types.ts";
import type { Theme, UiLanguage } from "../lib/theme.ts";

const TerminalView = lazy(() => import("./TerminalView.tsx"));
const presets = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode", kimi: "Kimi", dsh: "DSH" };

interface TerminalDockProps {
  open: boolean;
  onClose: () => void;
  workspaces: WorkspaceInfo[];
  activeWorkspaceId?: string;
  theme: Theme;
  language: UiLanguage;
}

export function TerminalDock({ open, onClose, workspaces, activeWorkspaceId, theme, language }: TerminalDockProps) {
  const en = language === "en";
  const [sessions, setSessions] = useState<PtySessionInfo[]>([]);
  const [selected, select] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [expanded, expand] = useState(false);
  const [height, setHeight] = useState(35);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [closing, setClosing] = useState("");
  const revision = useRef(0);
  const active = sessions.find(s => s.session_id === selected) ?? sessions[0];
  const target = workspaces.find(w => w.id === (workspace || activeWorkspaceId));
  const newShell = en ? "New terminal" : "新建终端";
  const hide = en ? "Hide panel (keep sessions)" : "收起面板，保留会话";
  const zoom = expanded ? (en ? "Restore" : "还原面板") : (en ? "Expand" : "放大面板");
  const resizeLabel = en ? "Resize terminal" : "调整终端高度";
  function resize(percent: number) {
    expand(false);
    setHeight(Math.min(80, Math.max(25, Math.round(percent / 5) * 5)));
  }

  useEffect(() => { setWorkspace(""); }, [activeWorkspaceId]);
  useEffect(() => {
    if (!open) return;
    const current = ++revision.current;
    setLoading(true);
    setError("");
    fetchDesktopPtySessions().then(list => {
      if (current === revision.current) setSessions(list);
    }).catch(err => {
      if (current === revision.current) setError(err.message);
    }).finally(() => {
      if (current === revision.current) setLoading(false);
    });
    return () => { revision.current++; };
  }, [open]);

  async function spawn(preset: PtyPreset) {
    if (busy || loading || !target) return;
    setBusy(true);
    setError("");
    try {
      const session = await spawnDesktopPtySession({ workspace_id: target.id, preset, cols: 96, rows: 16 });
      setSessions(prev => [...prev.filter(s => s.session_id !== session.session_id), session]);
      select(session.session_id);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  async function terminate(id: string) {
    setBusy(true);
    setError("");
    try {
      await killDesktopPtySession(id);
      setSessions(prev => prev.filter(s => s.session_id !== id));
      setClosing("");
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  const stop = sessions.find(s => s.session_id === closing);
  const agents = en ? "Start CLI…" : "启动 CLI…";
  const folder = en ? "Working directory" : "工作目录";
  const disabled = busy || loading || !target;
  return (
    <section hidden={!open} className="v2-term-dock" data-height={expanded ? 80 : height}
      aria-label={en ? "Terminal" : "终端"}>
      <div className="v2-term-splitter" role="separator" tabIndex={0}
        aria-label={resizeLabel} aria-orientation="horizontal" aria-valuemin={25} aria-valuemax={80}
        aria-valuenow={expanded ? 80 : height}
        onPointerDown={e => {
          if (e.button === 0) e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={e => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
          const frame = e.currentTarget.closest(".v2-center-view")?.getBoundingClientRect();
          if (frame?.height) resize(100 * (frame.bottom - e.clientY) / frame.height);
        }}
        onDoubleClick={() => resize(35)}
        onKeyDown={e => {
          if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
          e.preventDefault();
          resize((expanded ? 80 : height) + (e.key === "ArrowUp" ? 5 : -5));
        }} />
      <header className="v2-term-head">
        <strong><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m3 5 5 5-5 5M10 15h7"/></svg>
          {en ? "Terminal" : "终端"}</strong>
        <select title={target?.root_path ?? target?.path ?? folder} aria-label={folder}
          value={target?.id ?? ""} onChange={e => setWorkspace(e.target.value)}>
          <option value="" disabled>{en ? "Select workspace" : "选择工作区"}</option>
          {workspaces.map(w => <option key={w.id} value={w.id}>{w.name || w.id}</option>)}
        </select>
        <button disabled={disabled} aria-label={newShell} title={newShell} onClick={() => void spawn("shell")}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3v14M3 10h14"/></svg>
        </button>
        <select aria-label={agents} value="" disabled={disabled} onChange={e => void spawn(e.target.value as PtyPreset)}>
          <option disabled value="">{agents}</option>
          {Object.entries(presets).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
        <button aria-label={zoom} title={zoom} onClick={() => expand(!expanded)}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d={expanded ? "M3 8h5V3m9 9h-5v5" : "M8 3H3v5m9 9h5v-5"}/></svg>
        </button>
        <button aria-label={hide} title={hide} onClick={onClose}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m4 7 6 6 6-6"/></svg>
        </button>
      </header>
      {sessions.length > 0 && <div className="v2-term-tabs">
        {sessions.map((s, i) => (
          <div className={active === s ? "current" : ""} key={s.session_id}>
            <button aria-pressed={active === s} title={s.cwd} onClick={() => select(s.session_id)}>
              <i className={"v2-term-dot" + (s.alive ? " live" : "")}/>{s.title} · {i + 1}
            </button>
            <button disabled={busy || loading} aria-label={(en ? "Close " : "关闭 ") + s.title}
              onClick={() => s.alive ? setClosing(s.session_id) : void terminate(s.session_id)}>×</button>
          </div>
        ))}
      </div>}
      {stop && <div className="v2-term-notice">
        {en ? "End session and running processes?" : "结束会话及运行中的进程？"} {stop.title} · {sessions.indexOf(stop) + 1}
        <button disabled={busy} onClick={() => void terminate(stop.session_id)}>{en ? "End" : "结束"}</button>
        <button onClick={() => setClosing("")}>{en ? "Cancel" : "取消"}</button>
      </div>}
      {error && <div role="alert" className="v2-term-notice">{error}<button onClick={() => setError("")}>×</button></div>}
      {!active && !loading && <div className="v2-term-empty">
        <button disabled={disabled} onClick={() => void spawn("shell")}>＋ {newShell}</button>
        <span>{target ? (target.root_path ?? target.path ?? target.name) :
          (en ? "Choose a private workspace" : "请选择私人工作区")}</span>
      </div>}
      <Suspense fallback={null}>
        {sessions.map(s => <TerminalView key={s.session_id} id={s.session_id}
          visible={open && active === s} paused={closing === s.session_id} alive={s.alive} theme={theme} en={en}
          onExit={code => setSessions(prev => prev.map(p => p.session_id === s.session_id ?
            { ...p, alive: false, exit_code: code } : p))} />)}
      </Suspense>
      {active && <footer title={active.cwd}>
        <span>{active.cwd}</span>
        {active.alive ? (en ? "Local" : "本机") : (en ? "Exited " : "已退出 ") + (active.exit_code ?? "")}
      </footer>}
    </section>
  );
}
