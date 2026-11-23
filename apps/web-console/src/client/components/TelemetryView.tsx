/**
 * 外部 Agent 调用监测视图（G1）。
 *
 * 实时展示 OpenCode / Codex CLI / Antigravity / Claude Code 等外部客户端通过
 * MCP Streamable HTTP（`/mcp`）与 `/api/context/brief` 检索 Savalet 的统计与审计明细。
 * 严格遵守零内联 style CSP：占比柱条通过 SVG `<rect>` 渲染。
 */

import { useCallback, useEffect, useState } from "react";
import { ApiError, fetchAgentTelemetry } from "../lib/api.ts";
import type { AgentTelemetryRange, AgentTelemetrySummary } from "../lib/types.ts";
import { RefreshIcon } from "./icons.tsx";

export interface TelemetryViewProps {
  canManage: boolean;
  onBackToChat: () => void;
  onSummaryLoaded?: (totalCalls: number) => void;
}

const BAR_PALETTE = ["bar-teal-1", "bar-teal-2", "bar-teal-3", "bar-teal-4"];

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function statusBadge(status: string): { label: string; className: string } {
  if (status === "allowed") return { label: "允许", className: "v2-pill-tag confirmed" };
  if (status === "draft") return { label: "已暂存草稿", className: "v2-pill-tag draft" };
  if (status === "denied") return { label: "已阻断", className: "v2-pill-tag danger" };
  return { label: "失败", className: "v2-pill-tag danger" };
}

export function TelemetryView({
  canManage,
  onBackToChat,
  onSummaryLoaded,
}: TelemetryViewProps) {
  const [range, setRange] = useState<AgentTelemetryRange>("7d");
  const [data, setData] = useState<AgentTelemetrySummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(
    async (targetRange: AgentTelemetryRange) => {
      if (!canManage) return;
      setLoading(true);
      setError("");
      try {
        const res = await fetchAgentTelemetry(targetRange);
        setData(res);
        if (targetRange === "7d") onSummaryLoaded?.(res.total_calls);
      } catch (caught) {
        const msg =
          caught instanceof ApiError
            ? `读取调用监测失败（HTTP ${caught.status} · ${caught.code}）`
            : caught instanceof Error
              ? `读取调用监测失败：${caught.message}`
              : "读取调用监测失败";
        setError(msg);
      } finally {
        setLoading(false);
      }
    },
    [canManage, onSummaryLoaded],
  );

  useEffect(() => {
    void load(range);
  }, [load, range]);

  return (
    <div className="v2-subview">
      <div className="v2-stage-header">
        <div className="v2-stage-header-left">
          <span className="v2-stage-title">外部 Agent 调用监测</span>
          <span className="v2-scope-pill">MCP Streamable HTTP · Context Brief</span>
        </div>
        <div className="v2-stage-header-actions">
          <button
            type="button"
            className="v2-ghost-pill"
            onClick={() => void load(range)}
            disabled={loading}
          >
            <RefreshIcon width={14} height={14} />
            <span>{loading ? "刷新中…" : "刷新"}</span>
          </button>
          <button type="button" className="v2-ghost-pill" onClick={onBackToChat}>
            返回对话
          </button>
        </div>
      </div>

      <div className="v2-page-scroll">
        <div className="v2-page-inner">
          <div className="v2-page-head">
            <div>
              <h2 className="v2-page-title">跨端知识库调用与 Token 节省总览</h2>
              <p className="v2-page-sub">
                实时统计 OpenCode、Codex CLI、Antigravity、Claude Code 等外部客户端检索 Savalet 的频次、耗时与安全审计明细。
              </p>
            </div>
            <div className="v2-seg-pills" role="tablist" aria-label="统计时间范围">
              <button
                type="button"
                className={range === "7d" ? "v2-seg-pill active" : "v2-seg-pill"}
                onClick={() => setRange("7d")}
              >
                近 7 天
              </button>
              <button
                type="button"
                className={range === "30d" ? "v2-seg-pill active" : "v2-seg-pill"}
                onClick={() => setRange("30d")}
              >
                近 30 天
              </button>
            </div>
          </div>

          {error ? <div className="v2-inline-alert danger">{error}</div> : null}

          <div className="v2-kpi-grid">
            <div className="v2-kpi-card">
              <span className="v2-kpi-label">外部总调用次数</span>
              <span className="v2-kpi-value mono">{data ? data.total_calls : "—"}</span>
              <span className="v2-kpi-sub">窗口：{range === "7d" ? "最近 7 天" : "最近 30 天"}</span>
            </div>
            <div className="v2-kpi-card">
              <span className="v2-kpi-label">估算节省上下文 Token</span>
              <span className="v2-kpi-value mono">
                {data ? formatTokens(data.total_tokens_saved) : "—"}
              </span>
              <span className="v2-kpi-sub">打包摘要替代全库盲扫</span>
            </div>
            <div className="v2-kpi-card">
              <span className="v2-kpi-label">平均检索响应</span>
              <span className="v2-kpi-value mono">
                {data ? `${data.avg_duration_ms} ms` : "—"}
              </span>
              <span className="v2-kpi-sub">本机 SQLite + FTS 零冷启动</span>
            </div>
            <div className="v2-kpi-card">
              <span className="v2-kpi-label">拦截越权 / 草稿回流</span>
              <span className="v2-kpi-value mono">
                {data ? `${data.denied_count} / ${data.draft_count}` : "—"}
              </span>
              <span className="v2-kpi-sub">所有外部写入仅限草稿待审</span>
            </div>
          </div>

          <div className="v2-section-card">
            <div className="v2-section-card-head">
              <span className="v2-section-card-title">各外部 Agent 调用占比</span>
              <span className="v2-muted-mono">POST /mcp · POST /api/context/brief</span>
            </div>
            {data && data.by_client.length > 0 ? (
              <div className="v2-agent-bars">
                {data.by_client.map((item, idx) => {
                  const barClass = BAR_PALETTE[idx % BAR_PALETTE.length] ?? "bar-teal-1";
                  const pct = Math.max(2, Math.min(100, item.share_pct));
                  return (
                    <div key={item.client_name} className="v2-agent-bar-row">
                      <span className="v2-agent-name">
                        <span className={`v2-agent-dot ${barClass}`} />
                        <span>{item.client_name}</span>
                      </span>
                      <svg
                        className="v2-bar-svg"
                        viewBox="0 0 100 8"
                        preserveAspectRatio="none"
                        aria-label={`${item.client_name} 占比 ${item.share_pct}%`}
                      >
                        <rect className="v2-bar-track-rect" x="0" y="0" width="100" height="8" rx="4" />
                        <rect
                          className={`v2-bar-fill-rect ${barClass}`}
                          x="0"
                          y="0"
                          width={pct}
                          height="8"
                          rx="4"
                        />
                      </svg>
                      <span className="v2-bar-num mono">
                        {item.calls} 次 ({item.share_pct}%)
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="v2-empty-hint">
                当前时间窗口内尚无外部 Agent 调用记录。将 OpenCode、Codex CLI 或 Claude Code 接入本机{" "}
                <code className="md-inline-code">/mcp</code> 或{" "}
                <code className="md-inline-code">/api/context/brief</code> 后，所有调用与节省统计会自动出现在这里。
              </p>
            )}
          </div>

          <div className="v2-section-card">
            <div className="v2-section-card-head">
              <span className="v2-section-card-title">最近跨端调用审计</span>
              <span className="v2-muted-caption">仅记录脱敏摘要，不保存密钥与原文件正文</span>
            </div>
            {data && data.recent.length > 0 ? (
              <div className="md-table-wrap">
                <table className="md-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>外部客户端</th>
                      <th>调用工具</th>
                      <th>作用域</th>
                      <th>耗时 / 节省</th>
                      <th>结果</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.recent.map((row) => {
                      const badge = statusBadge(row.status);
                      return (
                        <tr key={row.id}>
                          <td className="mono">{formatTime(row.timestamp)}</td>
                          <td>{row.client_name}</td>
                          <td className="mono">{row.tool_name}</td>
                          <td className="mono">{row.scope}</td>
                          <td className="mono">
                            {row.duration_ms}ms
                            {row.estimated_tokens_saved > 0
                              ? ` · 省 ${formatTokens(row.estimated_tokens_saved)}`
                              : ""}
                          </td>
                          <td>
                            <span className={badge.className}>{badge.label}</span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="v2-empty-hint">暂无外部调用明细。</p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
