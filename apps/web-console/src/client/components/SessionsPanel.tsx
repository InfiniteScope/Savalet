/**
 * 「对话」侧栏面板：管理已保存的历史会话、查看当前上下文 Token 占用、
 * 自主选择自动压缩阈值（默认 64k）以及手动一键触发检查点压缩 / 导出 Markdown。
 */

import { useMemo, useState } from "react";
import type {
  CompactionCheckpoint,
  SessionContextStats,
  SessionSummaryItem,
} from "../lib/types.ts";
import { PlusIcon, RefreshIcon } from "./icons.tsx";

export interface SessionsPanelProps {
  canManage: boolean;
  sessions: SessionSummaryItem[];
  loading: boolean;
  activeSessionId: string;
  activeStats: SessionContextStats | null;
  activeCheckpoints: CompactionCheckpoint[];
  autoCompactTokens: number;
  thresholdPresets: number[];
  compacting: boolean;
  onRefresh: () => void;
  onNewSession: () => void;
  onSelectSession: (sessionId: string) => void;
  onRenameSession: (sessionId: string, title: string) => Promise<void>;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onChangeThreshold: (tokens: number) => Promise<void>;
  onCompactNow: () => Promise<void>;
  onExportMarkdown: (sessionId: string) => Promise<void>;
}

function formatTokensK(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens < 1000) return `${tokens}`;
  return `${(tokens / 1000).toFixed(tokens >= 10_000 ? 1 : 2)}k`;
}

function formatPresetLabel(tokens: number): string {
  const k = Math.round(tokens / 1000);
  return tokens === 64_000 ? `${k}k（默认）` : `${k}k`;
}

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16);
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function SessionsPanel({
  canManage,
  sessions,
  loading,
  activeSessionId,
  activeStats,
  activeCheckpoints,
  autoCompactTokens,
  thresholdPresets,
  compacting,
  onRefresh,
  onNewSession,
  onSelectSession,
  onRenameSession,
  onDeleteSession,
  onChangeThreshold,
  onCompactNow,
  onExportMarkdown,
}: SessionsPanelProps) {
  const [query, setQuery] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [savingThreshold, setSavingThreshold] = useState(false);
  const [showSummary, setShowSummary] = useState(false);

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.preview.toLowerCase().includes(q) ||
        item.session_id.toLowerCase().includes(q),
    );
  }, [query, sessions]);

  if (!canManage) {
    return (
      <p className="drawer-empty">
        需要主人身份才能查看与保存历史对话。
        <br />
        公开访客对话仅在当前页面有效，不写入本机持久化存储。
      </p>
    );
  }

  const currentTokens = activeStats?.active_tokens ?? 0;
  const currentThreshold = activeStats?.threshold_tokens ?? autoCompactTokens;
  const pct = currentThreshold > 0 ? Math.min(100, Math.round((currentTokens / currentThreshold) * 100)) : 0;
  const latestCheckpoint =
    activeCheckpoints.length > 0 ? activeCheckpoints[activeCheckpoints.length - 1] : undefined;
  const hasSavedActive = sessions.some((item) => item.session_id === activeSessionId);

  const presets = thresholdPresets.includes(autoCompactTokens)
    ? thresholdPresets
    : [...thresholdPresets, autoCompactTokens].sort((a, b) => a - b);

  const submitRename = async (sessionId: string): Promise<void> => {
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      setRenamingId(null);
      return;
    }
    setBusyId(sessionId);
    try {
      await onRenameSession(sessionId, trimmed);
      setRenamingId(null);
    } finally {
      setBusyId(null);
    }
  };

  const confirmDelete = async (sessionId: string): Promise<void> => {
    setBusyId(sessionId);
    try {
      await onDeleteSession(sessionId);
      setDeletingId(null);
    } finally {
      setBusyId(null);
    }
  };

  const handleThresholdSelect = async (rawValue: string): Promise<void> => {
    const numeric = Number.parseInt(rawValue, 10);
    if (!Number.isFinite(numeric)) return;
    setSavingThreshold(true);
    try {
      await onChangeThreshold(numeric);
    } finally {
      setSavingThreshold(false);
    }
  };

  return (
    <section className="sessions-panel">
      <div className="panel-head">
        <h3 className="panel-title">对话与上下文</h3>
        <div className="sessions-head-actions">
          <button type="button" className="ghost-btn" onClick={onNewSession}>
            <PlusIcon />
            新对话
          </button>
          <button type="button" className="ghost-btn" onClick={onRefresh} disabled={loading}>
            <RefreshIcon />
            {loading ? "同步中…" : "刷新"}
          </button>
        </div>
      </div>

      <div className="session-context-card">
        <div className="session-context-head">
          <span className="session-context-label">当前活跃上下文</span>
          <span className={pct >= 85 ? "tag tag-draft" : "tag tag-jade"}>
            {formatTokensK(currentTokens)} / {formatTokensK(currentThreshold)} ({pct}%)
          </span>
        </div>

        <progress
          className={pct >= 85 ? "session-progress session-progress-warn" : "session-progress"}
          value={Math.min(currentTokens, currentThreshold)}
          max={Math.max(1, currentThreshold)}
          aria-label="当前上下文 Token 占用"
        />

        <p className="session-context-hint">
          采用「观测遮蔽 + 检查点摘要 + 最近原文尾窗」策略：过往轮次仅保留问答与文档指针，触达阈值自动压缩且不破坏原始记录。
        </p>

        <div className="session-threshold-row">
          <label className="session-threshold-label" htmlFor="savalet-compact-threshold">
            自动压缩阈值
          </label>
          <select
            id="savalet-compact-threshold"
            className="select-input"
            value={String(autoCompactTokens)}
            disabled={savingThreshold}
            onChange={(event) => void handleThresholdSelect(event.target.value)}
          >
            {presets.map((preset) => (
              <option key={preset} value={String(preset)}>
                {formatPresetLabel(preset)}
              </option>
            ))}
          </select>
        </div>

        <div className="session-context-actions">
          <button
            type="button"
            className="primary-btn"
            disabled={compacting || !hasSavedActive || (activeStats?.tail_messages ?? 0) < 4}
            onClick={() => void onCompactNow()}
            title="保留最近原文尾窗，将更早轮次压缩为结构化检查点摘要"
          >
            {compacting ? "正在压缩…" : "立即压缩上下文"}
          </button>
          <button
            type="button"
            className="ghost-btn"
            disabled={!hasSavedActive}
            onClick={() => void onExportMarkdown(activeSessionId)}
          >
            导出 Markdown
          </button>
        </div>

        {latestCheckpoint ? (
          <div className="session-checkpoint-box">
            <button
              type="button"
              className="session-checkpoint-toggle"
              onClick={() => setShowSummary((open) => !open)}
            >
              <span>
                最近检查点：{formatTokensK(latestCheckpoint.tokens_before)} →{" "}
                {formatTokensK(latestCheckpoint.tokens_after)}（共 {activeCheckpoints.length} 次压缩）
              </span>
              <span>{showSummary ? "收起" : "查看摘要"}</span>
            </button>
            {showSummary ? (
              <pre className="session-checkpoint-summary">{latestCheckpoint.summary}</pre>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="sessions-list-head">
        <h4 className="sessions-subtitle">已保存对话（{sessions.length}）</h4>
        <input
          type="search"
          className="text-input"
          value={query}
          placeholder="搜索历史对话标题或内容"
          aria-label="搜索历史对话"
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>

      {filteredSessions.length === 0 ? (
        <p className="drawer-empty">
          {sessions.length === 0
            ? "还没有已保存的历史对话。发送第一条消息后会自动保存。"
            : "没有匹配该关键词的历史对话。"}
        </p>
      ) : (
        <ul className="sessions-list">
          {filteredSessions.map((item) => {
            const isActive = item.session_id === activeSessionId;
            const isRenaming = renamingId === item.session_id;
            const isDeleting = deletingId === item.session_id;
            const isBusy = busyId === item.session_id;
            return (
              <li
                key={item.session_id}
                className={isActive ? "session-card session-card-active" : "session-card"}
              >
                {isRenaming ? (
                  <div className="session-rename-row">
                    <input
                      type="text"
                      className="text-input"
                      value={renameDraft}
                      maxLength={64}
                      aria-label="新会话标题"
                      onChange={(event) => setRenameDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void submitRename(item.session_id);
                        if (event.key === "Escape") setRenamingId(null);
                      }}
                    />
                    <div className="session-card-actions">
                      <button
                        type="button"
                        className="primary-btn"
                        disabled={isBusy}
                        onClick={() => void submitRename(item.session_id)}
                      >
                        保存
                      </button>
                      <button
                        type="button"
                        className="ghost-btn"
                        disabled={isBusy}
                        onClick={() => setRenamingId(null)}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <button
                      type="button"
                      className="session-card-main"
                      onClick={() => onSelectSession(item.session_id)}
                    >
                      <span className="session-card-title">{item.title}</span>
                      {item.preview ? (
                        <span className="session-card-preview">{item.preview}</span>
                      ) : null}
                      <span className="session-card-meta">
                        <span>{item.turn_count} 轮</span>
                        <span>{formatTokensK(item.active_tokens)} tok</span>
                        {item.compaction_count > 0 ? (
                          <span className="tag">已压缩 {item.compaction_count} 次</span>
                        ) : null}
                        <span>{formatShortTime(item.updated_at)}</span>
                      </span>
                    </button>

                    <div className="session-card-actions">
                      {isDeleting ? (
                        <>
                          <button
                            type="button"
                            className="danger-btn"
                            disabled={isBusy}
                            onClick={() => void confirmDelete(item.session_id)}
                          >
                            确认删除
                          </button>
                          <button
                            type="button"
                            className="ghost-btn"
                            disabled={isBusy}
                            onClick={() => setDeletingId(null)}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="ghost-btn"
                            disabled={isBusy}
                            onClick={() => {
                              setRenamingId(item.session_id);
                              setRenameDraft(item.title);
                              setDeletingId(null);
                            }}
                          >
                            重命名
                          </button>
                          <button
                            type="button"
                            className="ghost-btn"
                            disabled={isBusy}
                            onClick={() => void onExportMarkdown(item.session_id)}
                          >
                            导出
                          </button>
                          <button
                            type="button"
                            className="ghost-btn"
                            disabled={isBusy}
                            onClick={() => {
                              setDeletingId(item.session_id);
                              setRenamingId(null);
                            }}
                          >
                            删除
                          </button>
                        </>
                      )}
                    </div>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
