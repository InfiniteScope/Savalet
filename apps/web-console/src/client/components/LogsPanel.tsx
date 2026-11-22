/**
 * 诊断日志面板（主人工作台专用）。
 *
 * 按级别、来源（server / savaletd / embed-bridge / launcher / webui）与关键词实时检索
 * 结构化脱敏日志，支持一键复制片段用于故障溯源。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, fetchAdminLogs } from "../lib/api.ts";
import type { LogEntry, LogLevel, LogSource } from "../lib/types.ts";
import { RefreshIcon } from "./icons.tsx";

export interface LogsPanelProps {
  canManage: boolean;
}

const LEVEL_LABEL: Record<LogLevel, string> = {
  error: "ERROR",
  warn: "WARN",
  info: "INFO",
  debug: "DEBUG",
};

function levelTagClass(level: LogLevel): string {
  if (level === "error") return "tag tag-rejected";
  if (level === "warn") return "tag tag-draft";
  if (level === "info") return "tag tag-jade";
  return "tag";
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString("zh-CN", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function LogsPanel({ canManage }: LogsPanelProps) {
  const [level, setLevel] = useState<LogLevel | "">("");
  const [source, setSource] = useState<LogSource | "">("");
  const [q, setQ] = useState("");
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [logFile, setLogFile] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const reqRef = useRef(0);

  const loadLogs = useCallback(async () => {
    if (!canManage) return;
    const reqId = reqRef.current + 1;
    reqRef.current = reqId;
    setLoading(true);
    setError("");
    try {
      const result = await fetchAdminLogs({ level, source, q, limit: 150 });
      if (reqRef.current !== reqId) return;
      setEntries(result.entries);
      setTotal(result.total);
      setLogFile(result.log_file);
    } catch (caught) {
      if (reqRef.current !== reqId) return;
      const msg =
        caught instanceof ApiError
          ? `读取日志失败（HTTP ${caught.status} · ${caught.code}）`
          : caught instanceof Error
            ? `读取日志失败：${caught.message}`
            : "读取日志失败";
      setError(msg);
    } finally {
      if (reqRef.current === reqId) setLoading(false);
    }
  }, [canManage, level, source, q]);

  useEffect(() => {
    if (!canManage) return;
    const timer = window.setTimeout(() => void loadLogs(), q.length > 0 ? 220 : 0);
    return () => window.clearTimeout(timer);
  }, [canManage, loadLogs, q]);

  const copyLogs = async () => {
    const text = entries
      .slice(0, 60)
      .map(
        (entry) =>
          `${entry.ts} [${entry.level.toUpperCase()}] [${entry.source}] ${entry.event}: ${entry.message}${
            entry.meta ? ` ${JSON.stringify(entry.meta)}` : ""
          }`,
      )
      .join("\n");
    try {
      await navigator.clipboard.writeText(text || "（当前筛选条件下无日志）");
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // 忽略剪贴板不可用。
    }
  };

  if (!canManage) {
    return <p className="drawer-empty">需要主人身份才能查看系统诊断日志。</p>;
  }

  return (
    <section className="logs-panel">
      <div className="panel-head">
        <h3 className="panel-title">运行与诊断日志</h3>
        <div className="korg-btn-row">
          <button type="button" className="ghost-btn korg-mini-btn" onClick={() => void copyLogs()}>
            {copied ? "已复制" : "复制片段"}
          </button>
          <button
            type="button"
            className="ghost-btn korg-mini-btn"
            onClick={() => void loadLogs()}
            disabled={loading}
          >
            <RefreshIcon />
            {loading ? "读取中…" : "刷新"}
          </button>
        </div>
      </div>

      <p className="panel-hint">
        自动记录目录选择、分区入库、Rust 数据面索引进度、HTTP 异常与前端错误（已自动脱敏密钥）。
      </p>

      {logFile ? (
        <p className="korg-root-path" title={logFile}>
          落盘文件：{logFile}
        </p>
      ) : null}

      <div className="catalog-filters">
        <select
          className="select-input"
          aria-label="按日志级别筛选"
          value={level}
          onChange={(event) => setLevel(event.target.value as LogLevel | "")}
        >
          <option value="">全部级别</option>
          <option value="error">仅错误 (ERROR)</option>
          <option value="warn">警告 (WARN)</option>
          <option value="info">信息 (INFO)</option>
          <option value="debug">调试 (DEBUG)</option>
        </select>
        <select
          className="select-input"
          aria-label="按组件来源筛选"
          value={source}
          onChange={(event) => setSource(event.target.value as LogSource | "")}
        >
          <option value="">全部组件</option>
          <option value="server">控制面 (server)</option>
          <option value="savaletd">数据面 (savaletd)</option>
          <option value="launcher">启动器 (launcher)</option>
          <option value="embed-bridge">向量桥 (embed-bridge)</option>
          <option value="webui">前端 (webui)</option>
        </select>
        <input
          className="text-input"
          type="search"
          value={q}
          placeholder="搜索事件或关键词（如 folder / timeout / 学校）"
          aria-label="搜索日志关键词"
          onChange={(event) => setQ(event.target.value)}
        />
      </div>

      <div className="catalog-stats">
        <span className="tag tag-jade">命中 {total} 条</span>
        {entries.length < total ? <span className="tag">展示最新 {entries.length} 条</span> : null}
      </div>

      {error ? <p className="answer-error">{error}</p> : null}

      {!loading && entries.length === 0 && !error ? (
        <p className="drawer-empty">当前筛选条件下暂无日志记录。</p>
      ) : null}

      <ul className="logs-list">
        {entries.map((entry) => (
          <li key={entry.id} className="log-card">
            <div className="log-card-head">
              <span className={levelTagClass(entry.level)}>{LEVEL_LABEL[entry.level]}</span>
              <span className="tag">{entry.source}</span>
              <span className="log-event">{entry.event}</span>
              <span className="log-time">{formatTime(entry.ts)}</span>
            </div>
            <p className="log-message">{entry.message}</p>
            {entry.meta && Object.keys(entry.meta).length > 0 ? (
              <details className="log-meta-details">
                <summary>详情字段</summary>
                <pre className="log-meta-pre">{JSON.stringify(entry.meta, null, 2)}</pre>
              </details>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
