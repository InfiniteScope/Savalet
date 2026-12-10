/**
 * 桌面端多标签轻量终端坞（`harness-dock`，仅 Tauri 桌面端且管理员启用后可见）。
 *
 * 严格遵循零内联样式与严格 CSP（纯 React 文本渲染、无 WebSocket 绕过安全核），
 * 通过受控同源 `/api/admin/desktop/pty/*` 代理操作本机 Rust `portable-pty` 会话，
 * 支持一键在当前工作区启动普通终端或外部 CLI Agent（Claude Code / Codex / OpenCode / Kimi / DSH）。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import {
  fetchDesktopPtyOutput,
  fetchDesktopPtySessions,
  killDesktopPtySession,
  sendDesktopPtyInput,
  spawnDesktopPtySession,
} from "../lib/api.ts";
import type { PtyPreset, PtySessionInfo } from "../lib/types.ts";

export interface TerminalDockProps {
  open: boolean;
  onClose: () => void;
  activeWorkspaceId: string | null;
  activeWorkspaceLabel: string;
}

const AGENT_PRESETS: readonly { id: PtyPreset; label: string; title: string }[] = [
  { id: "shell", label: "+ 终端", title: "在当前工作区打开新本机终端" },
  { id: "claude", label: "Claude", title: "在当前工作区启动 Claude Code" },
  { id: "codex", label: "Codex", title: "在当前工作区启动 Codex CLI" },
  { id: "opencode", label: "OpenCode", title: "在当前工作区启动 OpenCode" },
  { id: "kimi", label: "Kimi", title: "在当前工作区启动 Kimi Code" },
  { id: "dsh", label: "DSH", title: "在当前工作区启动 DeepSeek Harness" },
];

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const MAX_DISPLAY_CHARS = 120_000;

function stripAnsi(raw: string): string {
  return raw.replace(ANSI_ESCAPE_RE, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function TerminalDock({
  open,
  onClose,
  activeWorkspaceId,
  activeWorkspaceLabel,
}: TerminalDockProps) {
  const [sessions, setSessions] = useState<PtySessionInfo[]>([]);
  const [activeId, setActiveId] = useState<string>("");
  const [outputs, setOutputs] = useState<Record<string, string>>({});
  const [commandInput, setCommandInput] = useState("");
  const [spawning, setSpawning] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const cursorsRef = useRef<Record<string, number>>({});
  const outputRef = useRef<HTMLPreElement | null>(null);

  const refreshSessions = useCallback(async () => {
    try {
      const list = await fetchDesktopPtySessions();
      setSessions(list);
      setActiveId((cur) => {
        if (cur && list.some((item) => item.session_id === cur)) return cur;
        return list[0]?.session_id ?? "";
      });
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "读取桌面终端列表失败");
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void refreshSessions();
  }, [open, refreshSessions]);

  // 轮询当前选中终端的输出增量（有界游标，零 WebSocket CSP 风险）
  useEffect(() => {
    if (!open || !activeId) return;
    let cancelled = false;
    let inFlight = false;
    let consecutiveFailures = 0;
    let timer: number | null = null;

    const scheduleNext = (delayMs: number) => {
      if (cancelled) return;
      timer = window.setTimeout(() => void poll(), delayMs);
    };

    const poll = async () => {
      if (cancelled || inFlight) return;
      if (document.hidden) {
        scheduleNext(1200);
        return;
      }
      inFlight = true;
      try {
        const cursor = cursorsRef.current[activeId] ?? 0;
        const page = await fetchDesktopPtyOutput(activeId, cursor);
        if (cancelled) return;
        consecutiveFailures = 0;
        cursorsRef.current[activeId] = page.next_cursor;
        if (page.dropped || page.chunks.length > 0) {
          const gapBanner = page.dropped ? "\n[输出过快，部分较早日志已被终端缓冲区回收]\n" : "";
          const appended = `${gapBanner}${stripAnsi(page.chunks.map((chunk) => chunk.data).join(""))}`;
          if (appended.length > 0) {
            setOutputs((prev) => {
              const merged = `${prev[activeId] ?? ""}${appended}`;
              const trimmed =
                merged.length > MAX_DISPLAY_CHARS
                  ? merged.slice(merged.length - MAX_DISPLAY_CHARS)
                  : merged;
              return { ...prev, [activeId]: trimmed };
            });
          }
        }
        setSessions((prev) =>
          prev.map((item) =>
            item.session_id === activeId
              ? { ...item, alive: page.alive, exit_code: page.exit_code }
              : item,
          ),
        );
      } catch {
        consecutiveFailures += 1;
        if (consecutiveFailures >= 3 && !cancelled) {
          setError("终端输出通道暂时断开，正在尝试重新连接…");
        }
      } finally {
        inFlight = false;
        scheduleNext(consecutiveFailures >= 3 ? 1500 : 500);
      }
    };

    const onVisibility = () => {
      if (!document.hidden && !cancelled) {
        if (timer !== null) window.clearTimeout(timer);
        void poll();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    void poll();
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [open, activeId]);

  useEffect(() => {
    const el = outputRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [outputs, activeId]);

  const handleSpawn = async (preset: PtyPreset) => {
    if (spawning) return;
    setSpawning(true);
    setErrorText(null);
    try {
      const created = await spawnDesktopPtySession({
        ...(activeWorkspaceId ? { workspace_id: activeWorkspaceId } : {}),
        preset,
        cols: 110,
        rows: 22,
      });
      setSessions((prev) => [...prev, created]);
      setActiveId(created.session_id);
      cursorsRef.current[created.session_id] = 0;
      setOutputs((prev) => ({ ...prev, [created.session_id]: "" }));
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "启动终端失败");
    } finally {
      setSpawning(false);
    }
  };

  const handleKill = async (sessionId: string) => {
    setErrorText(null);
    try {
      await killDesktopPtySession(sessionId);
      setSessions((prev) => {
        const next = prev.filter((item) => item.session_id !== sessionId);
        if (activeId === sessionId) {
          setActiveId(next[0]?.session_id ?? "");
        }
        return next;
      });
      delete cursorsRef.current[sessionId];
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "关闭终端失败");
    }
  };

  const handleSendCommand = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!activeId) return;
    const text = commandInput;
    setCommandInput("");
    setErrorText(null);
    try {
      await sendDesktopPtyInput(activeId, `${text}\r\n`);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "发送终端输入失败");
    }
  };

  const sendControlSequence = async (sequence: string) => {
    if (!activeId) return;
    try {
      await sendDesktopPtyInput(activeId, sequence);
    } catch {
      /* ignore */
    }
  };

  const handleInterrupt = async () => {
    await sendControlSequence("\u0003");
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "c" && event.ctrlKey && !window.getSelection()?.toString()) {
      event.preventDefault();
      void handleInterrupt();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      void sendControlSequence("\u001b");
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      void sendControlSequence("\t");
      return;
    }
    if (commandInput.length === 0) {
      const arrowMap: Record<string, string> = {
        ArrowUp: "\u001b[A",
        ArrowDown: "\u001b[B",
        ArrowRight: "\u001b[C",
        ArrowLeft: "\u001b[D",
      };
      const seq = arrowMap[event.key];
      if (seq) {
        event.preventDefault();
        void sendControlSequence(seq);
      }
    }
  };

  if (!open) return null;

  const activeSession = sessions.find((item) => item.session_id === activeId) ?? null;
  const activeOutput = activeId ? (outputs[activeId] ?? "") : "";

  return (
    <section className="v2-term-dock" aria-label="多 CLI Agent 终端坞">
      <div className="v2-term-head">
        <div className="v2-term-tabs" role="tablist" aria-label="终端会话标签">
          {sessions.map((session) => (
            <div
              key={session.session_id}
              className={
                session.session_id === activeId ? "v2-term-tab active" : "v2-term-tab"
              }
            >
              <button
                type="button"
                role="tab"
                aria-selected={session.session_id === activeId}
                className="v2-term-tab-btn"
                title={`${session.command} · ${session.cwd}`}
                onClick={() => setActiveId(session.session_id)}
              >
                <span
                  className={session.alive ? "v2-term-dot alive" : "v2-term-dot"}
                  aria-hidden="true"
                />
                <span>{session.title}</span>
              </button>
              <button
                type="button"
                className="v2-term-tab-close"
                aria-label={`关闭终端 ${session.title}`}
                onClick={() => void handleKill(session.session_id)}
              >
                ×
              </button>
            </div>
          ))}
        </div>

        <div className="v2-term-actions">
          {AGENT_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className={preset.id === "shell" ? "v2-term-preset primary" : "v2-term-preset"}
              disabled={spawning}
              title={`${preset.title}（工作区：${activeWorkspaceLabel}）`}
              onClick={() => void handleSpawn(preset.id)}
            >
              {preset.label}
            </button>
          ))}
          <button
            type="button"
            className="v2-term-close-btn"
            aria-label="收起终端坞"
            onClick={onClose}
          >
            收起
          </button>
        </div>
      </div>

      {errorText ? (
        <div className="v2-term-err" role="alert">
          {errorText}
        </div>
      ) : null}

      {activeSession ? (
        <>
          <div className="v2-term-meta">
            <span className="v2-term-cwd" title={activeSession.cwd}>
              {activeSession.cwd}
            </span>
            <span className="v2-term-status">
              {activeSession.alive
                ? "运行中"
                : `已退出${activeSession.exit_code !== null && activeSession.exit_code !== undefined ? ` (${activeSession.exit_code})` : ""}`}
            </span>
            <button
              type="button"
              className="v2-term-mini-btn"
              onClick={() => void handleInterrupt()}
              title="发送 Ctrl+C 中断当前命令"
            >
              Ctrl+C
            </button>
            <button
              type="button"
              className="v2-term-mini-btn"
              onClick={() => setOutputs((prev) => ({ ...prev, [activeSession.session_id]: "" }))}
            >
              清屏
            </button>
          </div>
          <pre ref={outputRef} className="v2-term-output">
            {activeOutput || "终端已就绪，输入命令并回车执行…"}
          </pre>
          <form className="v2-term-input-row" onSubmit={(event) => void handleSendCommand(event)}>
            <span className="v2-term-prompt" aria-hidden="true">
              ❯
            </span>
            <input
              type="text"
              className="v2-term-input"
              value={commandInput}
              disabled={!activeSession.alive}
              placeholder={
                activeSession.alive
                  ? "输入命令回车发送至终端（Ctrl+C 中断）…"
                  : "当前会话已退出，可点上方按钮新建终端"
              }
              aria-label="终端命令输入"
              onChange={(event) => setCommandInput(event.target.value)}
              onKeyDown={handleKeyDown}
            />
            <button
              type="submit"
              className="v2-term-send"
              disabled={!activeSession.alive}
            >
              发送
            </button>
          </form>
        </>
      ) : (
        <div className="v2-term-empty">
          <p>
            当前工作区：<strong>{activeWorkspaceLabel}</strong>。点击上方「+ 终端」或外部 Agent 快捷按钮，即可在桌面端原生 PTY 中并行运行多个任务。
          </p>
        </div>
      )}
    </section>
  );
}
