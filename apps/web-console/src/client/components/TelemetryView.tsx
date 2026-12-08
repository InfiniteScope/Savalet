/**
 * 外部 Agent 调用监测仪表盘（G1）。
 *
 * 实时展示外部客户端通过 MCP / Context Brief 检索 Savalet 的调用趋势、
 * 客户端占比、工具分布、估算节省 Token 口径与可折叠调用日志。
 * 严格遵守零内联 style CSP：所有图表与进度条均通过 SVG 几何属性与 CSS 类渲染。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MissionControlPanel, type MissionReviewTarget } from "./MissionControlPanel.tsx";
import { ApiError, fetchAgentTelemetry } from "../lib/api.ts";
import type {
  AgentTelemetryDailyPoint,
  AgentTelemetryEvent,
  AgentTelemetryRange,
  AgentTelemetrySummary,
} from "../lib/types.ts";
import {
  ChevronDownIcon,
  CloseIcon,
  HelpCircleIcon,
  RefreshIcon,
} from "./icons.tsx";

export interface TelemetryViewProps {
  canManage: boolean;
  onBackToChat: () => void;
  onReview: (target: MissionReviewTarget) => void;
  onSummaryLoaded?: (totalCalls: number) => void;
}

type StatusFilter = "all" | "allowed" | "denied" | "draft";
type TrendMetric = "calls" | "tokens";
type HelpAnchor = "kpi" | "table" | null;

const DEFAULT_VISIBLE_LOGS = 6;
const TOP_CLIENT_LIMIT = 5;
const DONUT_RADIUS = 50;
const DONUT_CIRCUMFERENCE = 2 * Math.PI * DONUT_RADIUS;

const TOOL_LABELS: Record<string, string> = {
  savalet_brief: "知识摘要",
  savalet_get_user_profile: "用户画像",
  savalet_search_evidence: "证据检索",
  savalet_slice_evidence: "原文切片",
  savalet_propose_profile_draft: "画像草稿",
  auth: "鉴权拦截",
};

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${m}/${day} ${hh}:${mm}`;
}

function toolDisplayName(toolName: string): string {
  return TOOL_LABELS[toolName] ?? toolName;
}

function statusMeta(status: string): { label: string; className: string } {
  if (status === "allowed") return { label: "允许", className: "tel-status-pill allowed" };
  if (status === "draft") return { label: "草稿", className: "tel-status-pill draft" };
  if (status === "denied") return { label: "已阻断", className: "tel-status-pill denied" };
  return { label: "失败", className: "tel-status-pill denied" };
}

function latencyBadge(ms: number): { label: string; className: string } {
  if (ms <= 0) return { label: "待采样", className: "tel-chip neutral" };
  if (ms < 140) return { label: "极速", className: "tel-chip good" };
  if (ms < 360) return { label: "流畅", className: "tel-chip teal" };
  return { label: "偏慢", className: "tel-chip warn" };
}

function buildFallbackDailyTrend(
  range: AgentTelemetryRange,
  recent: AgentTelemetryEvent[],
): AgentTelemetryDailyPoint[] {
  const days = range === "30d" ? 30 : 7;
  const now = new Date();
  const points: AgentTelemetryDailyPoint[] = [];
  const map = new Map<string, AgentTelemetryDailyPoint>();

  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    const key = `${y}-${m}-${day}`;
    const item: AgentTelemetryDailyPoint = {
      date: key,
      label: `${m}/${day}`,
      calls: 0,
      allowed: 0,
      denied: 0,
      draft: 0,
      tokens_saved: 0,
    };
    points.push(item);
    map.set(key, item);
  }

  for (const ev of recent) {
    const d = new Date(ev.timestamp);
    if (Number.isNaN(d.getTime())) continue;
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const bucket = map.get(key);
    if (!bucket) continue;
    bucket.calls += 1;
    bucket.tokens_saved += ev.estimated_tokens_saved;
    if (ev.status === "allowed") bucket.allowed += 1;
    else if (ev.status === "denied") bucket.denied += 1;
    else if (ev.status === "draft") bucket.draft += 1;
  }

  return points;
}

interface TokenMethodPopoverProps {
  align?: "left" | "right";
  onClose: () => void;
}

function TokenMethodPopover({ align = "left", onClose }: TokenMethodPopoverProps) {
  return (
    <div
      className={align === "right" ? "tel-help-popover align-right" : "tel-help-popover"}
      role="dialog"
      aria-label="节省 Token 统计口径说明"
    >
      <div className="tel-help-popover-head">
        <span className="tel-help-popover-title">节省 Token 统计口径</span>
        <button
          type="button"
          className="tel-help-close"
          onClick={onClose}
          aria-label="关闭说明"
        >
          <CloseIcon width={13} height={13} />
        </button>
      </div>
      <div className="tel-help-popover-body">
        <div className="tel-help-item">
          <span className="tel-help-badge">计入范围</span>
          <p>仅统计放行（允许）的外部检索调用；被阻断、失败或草稿写入记为 0。</p>
        </div>
        <div className="tel-help-item">
          <span className="tel-help-badge">估算公式</span>
          <p>
            <code className="tel-formula">clamp(摘要 Token × 3, 400, 24k)</code>
            <span className="tel-help-note">
              按返回摘要字符数 ÷ 3 估算打包体积；对比外部 Agent 盲扫多份原文件约 4× 上下文开销，取净省 3×（单次下限 400、上限 24k）。
            </span>
          </p>
        </div>
        <div className="tel-help-item">
          <span className="tel-help-badge">参考说明</span>
          <p>用于衡量「一跳打包摘要」相对「多轮全库盲扫」的省流趋势，非模型账单精确计费值。</p>
        </div>
      </div>
    </div>
  );
}

const TELEMETRY_TABS = [
  { id: "mission", label: "协作驾驶舱" },
  { id: "logs", label: "调用监测与日志" },
] as const;

export function TelemetryView({ canManage, onBackToChat, onReview, onSummaryLoaded }: TelemetryViewProps) {
  const [tab, setTab] = useState<(typeof TELEMETRY_TABS)[number]["id"]>("mission");
  const [logsOpened, setLogsOpened] = useState(false);

  function selectTab(next: typeof tab) {
    setTab(next);
    if (next === "logs") setLogsOpened(true);
  }

  if (!canManage) return null;
  return (
    <div className="v2-subview">
      <header className="v2-stage-header">
        <div className="v2-seg-pills" role="tablist" aria-label="协作监测">
          {TELEMETRY_TABS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`telemetry-tab-${id}`}
              aria-controls={`telemetry-panel-${id}`}
              aria-selected={tab === id}
              tabIndex={tab === id ? 0 : -1}
              className={tab === id ? "v2-seg-pill active" : "v2-seg-pill"}
              onClick={() => selectTab(id)}
              onKeyDown={(event) => {
                if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                event.preventDefault();
                const next = event.key === "Home" ? "mission" : event.key === "End" ? "logs" :
                  id === "logs" ? "mission" : "logs";
                selectTab(next);
                document.getElementById(`telemetry-tab-${next}`)?.focus();
              }}
            >{label}</button>
          ))}
        </div>
      </header>
      <div className="v2-subview v2-mc-hub-tabpanel" id="telemetry-panel-mission" role="tabpanel"
        aria-labelledby="telemetry-tab-mission" hidden={tab !== "mission"}>
        <MissionControlPanel onReview={onReview} />
      </div>
      <div className="v2-subview v2-mc-hub-tabpanel" id="telemetry-panel-logs" role="tabpanel"
        aria-labelledby="telemetry-tab-logs" hidden={tab !== "logs"}>
        {logsOpened && <TelemetryLogs canManage={canManage} onBackToChat={onBackToChat}
          onSummaryLoaded={onSummaryLoaded} />}
      </div>
    </div>
  );
}

function TelemetryLogs({
  canManage,
  onBackToChat,
  onSummaryLoaded,
}: Omit<TelemetryViewProps, "onReview">) {
  const [range, setRange] = useState<AgentTelemetryRange>("7d");
  const [data, setData] = useState<AgentTelemetrySummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const [helpOpen, setHelpOpen] = useState<HelpAnchor>(null);
  const [hoveredClient, setHoveredClient] = useState<string | null>(null);
  const [showAllClients, setShowAllClients] = useState(false);
  const [trendMetric, setTrendMetric] = useState<TrendMetric>("calls");
  const [hoveredDayIndex, setHoveredDayIndex] = useState<number | null>(null);

  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [clientFilter, setClientFilter] = useState<string>("all");
  const [showAllLogs, setShowAllLogs] = useState(false);

  const kpiHelpRef = useRef<HTMLDivElement | null>(null);
  const tableHelpBtnRef = useRef<HTMLButtonElement | null>(null);
  const tableHelpPopoverRef = useRef<HTMLDivElement | null>(null);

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

  useEffect(() => {
    if (!helpOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        kpiHelpRef.current?.contains(target) ||
        tableHelpBtnRef.current?.contains(target) ||
        tableHelpPopoverRef.current?.contains(target)
      ) {
        return;
      }
      setHelpOpen(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setHelpOpen(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [helpOpen]);

  const totalCalls = data?.total_calls ?? 0;
  const deniedCount = data?.denied_count ?? 0;
  const draftCount = data?.draft_count ?? 0;
  const errorCount = data?.error_count ?? 0;
  const allowedCount =
    typeof data?.allowed_count === "number"
      ? data.allowed_count
      : Math.max(0, totalCalls - deniedCount - draftCount - errorCount);
  const passRatePct = totalCalls > 0 ? Math.round((allowedCount / totalCalls) * 100) : 0;
  const avgSavedPerAllowed =
    allowedCount > 0 ? Math.round((data?.total_tokens_saved ?? 0) / allowedCount) : 0;

  const dailyTrend = useMemo<AgentTelemetryDailyPoint[]>(() => {
    if (!data) return [];
    if (Array.isArray(data.daily_trend) && data.daily_trend.length > 0) {
      return data.daily_trend;
    }
    return buildFallbackDailyTrend(range, data.recent);
  }, [data, range]);

  const clientColorIndex = useMemo(() => {
    const map = new Map<string, number>();
    (data?.by_client ?? []).forEach((item, idx) => {
      map.set(item.client_name, idx < TOP_CLIENT_LIMIT ? idx : 5);
    });
    return map;
  }, [data]);

  const donutSlices = useMemo(() => {
    const clients = data?.by_client ?? [];
    if (clients.length === 0 || totalCalls === 0) return [];
    const top = clients.slice(0, TOP_CLIENT_LIMIT);
    const rest = clients.slice(TOP_CLIENT_LIMIT);
    const grouped = top.map((c, idx) => ({
      key: c.client_name,
      label: c.client_name,
      calls: c.calls,
      share_pct: c.share_pct,
      tokens_saved: c.tokens_saved,
      colorIdx: idx,
    }));
    if (rest.length > 0) {
      const restCalls = rest.reduce((acc, item) => acc + item.calls, 0);
      const restSaved = rest.reduce((acc, item) => acc + item.tokens_saved, 0);
      grouped.push({
        key: "__others__",
        label: `其他 (${rest.length})`,
        calls: restCalls,
        share_pct: Math.max(1, Math.round((restCalls / totalCalls) * 100)),
        tokens_saved: restSaved,
        colorIdx: 5,
      });
    }

    const gap = grouped.length > 1 ? 2.6 : 0;
    let cursor = 0;
    return grouped.map((item) => {
      const rawLen = (item.calls / totalCalls) * DONUT_CIRCUMFERENCE;
      const visibleLen = Math.max(2, rawLen - gap);
      const offset = cursor;
      cursor += rawLen;
      return {
        ...item,
        dashArray: `${visibleLen.toFixed(2)} ${(DONUT_CIRCUMFERENCE - visibleLen).toFixed(2)}`,
        dashOffset: -offset,
      };
    });
  }, [data, totalCalls]);

  const activeDonutSlice = useMemo(() => {
    if (!hoveredClient) return null;
    const direct = donutSlices.find((s) => s.key === hoveredClient);
    if (direct) return direct;
    const exact = data?.by_client.find((c) => c.client_name === hoveredClient);
    if (!exact) return null;
    return {
      key: exact.client_name,
      label: exact.client_name,
      calls: exact.calls,
      share_pct: exact.share_pct,
      tokens_saved: exact.tokens_saved,
      colorIdx: clientColorIndex.get(exact.client_name) ?? 5,
    };
  }, [hoveredClient, donutSlices, data, clientColorIndex]);

  const visibleClients = useMemo(() => {
    const list = data?.by_client ?? [];
    if (showAllClients || list.length <= TOP_CLIENT_LIMIT) return list;
    return list.slice(0, TOP_CLIENT_LIMIT);
  }, [data, showAllClients]);

  const toolSegments = useMemo(() => {
    const tools = data?.by_tool ?? [];
    if (tools.length === 0 || totalCalls === 0) return [];
    const totalW = 360;
    const gap = tools.length > 1 ? 2.5 : 0;
    const usableW = totalW - gap * (tools.length - 1);
    let cursorX = 0;
    return tools.map((item, idx) => {
      const ratio = item.calls / totalCalls;
      const width = Math.max(4, ratio * usableW);
      const x = cursorX;
      cursorX += width + gap;
      return {
        tool_name: item.tool_name,
        label: toolDisplayName(item.tool_name),
        calls: item.calls,
        share_pct: Math.round(ratio * 100),
        colorIdx: idx % 6,
        x,
        width: Math.min(width, Math.max(0, totalW - x)),
      };
    });
  }, [data, totalCalls]);

  const trendStats = useMemo(() => {
    const maxCalls = Math.max(1, ...dailyTrend.map((d) => d.calls));
    const maxTokens = Math.max(1, ...dailyTrend.map((d) => d.tokens_saved));
    let peakIndex = -1;
    let peakValue = 0;
    dailyTrend.forEach((d, idx) => {
      const val = trendMetric === "calls" ? d.calls : d.tokens_saved;
      if (val > peakValue) {
        peakValue = val;
        peakIndex = idx;
      }
    });
    return { maxCalls, maxTokens, peakIndex, peakValue };
  }, [dailyTrend, trendMetric]);

  const activeDay =
    hoveredDayIndex !== null
      ? (dailyTrend[hoveredDayIndex] ?? null)
      : trendStats.peakIndex >= 0
        ? (dailyTrend[trendStats.peakIndex] ?? null)
        : null;

  const filteredLogs = useMemo(() => {
    const list = data?.recent ?? [];
    return list.filter((row) => {
      if (statusFilter === "allowed" && row.status !== "allowed") return false;
      if (statusFilter === "denied" && row.status !== "denied" && row.status !== "error") {
        return false;
      }
      if (statusFilter === "draft" && row.status !== "draft") return false;
      if (clientFilter !== "all" && row.client_name !== clientFilter) return false;
      return true;
    });
  }, [data, statusFilter, clientFilter]);

  const displayedLogs = showAllLogs
    ? filteredLogs
    : filteredLogs.slice(0, DEFAULT_VISIBLE_LOGS);
  const hiddenLogsCount = Math.max(0, filteredLogs.length - DEFAULT_VISIBLE_LOGS);

  // Health bar segments (0..100 SVG coordinates)
  const healthSegments = useMemo(() => {
    if (totalCalls === 0) return [];
    const items = [
      { key: "allowed", count: allowedCount, className: "tel-health-allowed" },
      { key: "draft", count: draftCount, className: "tel-health-draft" },
      { key: "denied", count: deniedCount + errorCount, className: "tel-health-denied" },
    ].filter((seg) => seg.count > 0);
    const gap = items.length > 1 ? 1.6 : 0;
    const usable = 100 - gap * (items.length - 1);
    let cursor = 0;
    return items.map((seg) => {
      const w = Math.max(3, (seg.count / totalCalls) * usable);
      const x = cursor;
      cursor += w + gap;
      return {
        ...seg,
        x,
        width: Math.min(w, Math.max(0, 100 - x)),
      };
    });
  }, [totalCalls, allowedCount, draftCount, deniedCount, errorCount]);

  const speedInfo = latencyBadge(data?.avg_duration_ms ?? 0);
  const sparkMax = Math.max(1, ...dailyTrend.map((d) => d.calls));

  // Trend chart layout geometry (360 x 118 viewBox)
  const chartLeft = 8;
  const chartRight = 354;
  const chartTop = 18;
  const chartBottom = 94;
  const chartHeight = chartBottom - chartTop;
  const chartWidth = chartRight - chartLeft;
  const barStep = dailyTrend.length > 0 ? chartWidth / dailyTrend.length : chartWidth;
  const barWidth =
    dailyTrend.length <= 7
      ? Math.min(26, Math.max(10, barStep * 0.48))
      : Math.max(4, barStep * 0.62);

  const xTickIndices = useMemo(() => {
    const n = dailyTrend.length;
    if (n === 0) return new Set<number>();
    if (n <= 7) return new Set(dailyTrend.map((_, i) => i));
    const step = Math.max(1, Math.floor((n - 1) / 4));
    const set = new Set<number>([0, n - 1]);
    for (let i = step; i < n - 1; i += step) set.add(i);
    return set;
  }, [dailyTrend]);

  return (
    <div className="v2-subview">
      <div className="v2-stage-header">
        <div className="v2-stage-header-left">
          <span className="v2-stage-title">调用监测</span>
          <div className="v2-seg-pills tel-range-pills" role="tablist" aria-label="统计时间范围">
            <button
              type="button"
              role="tab"
              aria-selected={range === "7d"}
              className={range === "7d" ? "v2-seg-pill active" : "v2-seg-pill"}
              onClick={() => {
                setRange("7d");
                setHoveredDayIndex(null);
              }}
            >
              近 7 天
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={range === "30d"}
              className={range === "30d" ? "v2-seg-pill active" : "v2-seg-pill"}
              onClick={() => {
                setRange("30d");
                setHoveredDayIndex(null);
              }}
            >
              近 30 天
            </button>
          </div>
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
        <div className="v2-page-inner tel-page-inner">
          {error ? <div className="v2-inline-alert danger">{error}</div> : null}

          {/* 4 KPI 视觉概览卡 */}
          <div className="tel-kpi-grid">
            {/* KPI 1: 调用总量 + 迷你趋势柱 */}
            <div className="tel-kpi-card">
              <div className="tel-kpi-top">
                <span className="tel-kpi-label">调用总量</span>
                {totalCalls > 0 ? (
                  <span className="tel-chip good">放行 {passRatePct}%</span>
                ) : (
                  <span className="tel-chip neutral">{range === "7d" ? "7 天" : "30 天"}</span>
                )}
              </div>
              <div className="tel-kpi-main">
                <span className="tel-kpi-value mono">{data ? totalCalls : "—"}</span>
                <span className="tel-kpi-unit">次</span>
              </div>
              <div className="tel-kpi-visual">
                <svg
                  className="tel-spark-svg"
                  viewBox="0 0 120 20"
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  {dailyTrend.length > 0 ? (
                    dailyTrend.map((point, idx) => {
                      const slot = 120 / dailyTrend.length;
                      const w = Math.max(2, slot * 0.62);
                      const x = idx * slot + (slot - w) / 2;
                      const h =
                        point.calls > 0
                          ? Math.max(3, (point.calls / sparkMax) * 18)
                          : 2;
                      const y = 20 - h;
                      const isPeak = point.calls > 0 && point.calls === sparkMax;
                      return (
                        <rect
                          key={point.date}
                          x={x}
                          y={y}
                          width={w}
                          height={h}
                          rx={1.5}
                          className={
                            point.calls === 0
                              ? "tel-spark-bar empty"
                              : isPeak
                                ? "tel-spark-bar peak"
                                : "tel-spark-bar"
                          }
                        />
                      );
                    })
                  ) : (
                    <rect x="0" y="17" width="120" height="3" rx="1.5" className="tel-spark-bar empty" />
                  )}
                </svg>
              </div>
            </div>

            {/* KPI 2: 节省 Token + 醒目圆圈问号口径说明 */}
            <div
              className={
                helpOpen === "kpi"
                  ? "tel-kpi-card tel-kpi-featured popover-open"
                  : "tel-kpi-card tel-kpi-featured"
              }
            >
              <div className="tel-kpi-top">
                <div className="tel-kpi-label-group" ref={kpiHelpRef}>
                  <span className="tel-kpi-label">节省 Token</span>
                  <button
                    type="button"
                    className={helpOpen === "kpi" ? "tel-help-btn active" : "tel-help-btn"}
                    onClick={() => setHelpOpen((prev) => (prev === "kpi" ? null : "kpi"))}
                    aria-expanded={helpOpen === "kpi"}
                    aria-label="查看节省 Token 统计口径"
                    title="点击查看节省 Token 统计口径"
                  >
                    <HelpCircleIcon width={15} height={15} />
                  </button>
                  {helpOpen === "kpi" ? (
                    <TokenMethodPopover align="left" onClose={() => setHelpOpen(null)} />
                  ) : null}
                </div>
                <span className="tel-chip teal">估算</span>
              </div>
              <div className="tel-kpi-main">
                <span className="tel-kpi-value tel-kpi-teal mono">
                  {data ? formatTokens(data.total_tokens_saved) : "—"}
                </span>
              </div>
              <div className="tel-kpi-foot">
                <span className="tel-meta-pill mono">
                  {allowedCount > 0 ? `均省 ${formatTokens(avgSavedPerAllowed)}/次` : "暂无有效节省"}
                </span>
                {allowedCount > 0 ? (
                  <span className="tel-meta-muted mono">{allowedCount} 次计入</span>
                ) : null}
              </div>
            </div>

            {/* KPI 3: 响应耗时 + P50/P95 分位 */}
            <div className="tel-kpi-card">
              <div className="tel-kpi-top">
                <span className="tel-kpi-label">平均耗时</span>
                <span className={speedInfo.className}>{speedInfo.label}</span>
              </div>
              <div className="tel-kpi-main">
                <span className="tel-kpi-value mono">
                  {data ? data.avg_duration_ms : "—"}
                </span>
                <span className="tel-kpi-unit">ms</span>
              </div>
              <div className="tel-kpi-foot">
                <span className="tel-meta-pill mono">
                  P50 {typeof data?.p50_duration_ms === "number" ? `${data.p50_duration_ms}ms` : "—"}
                </span>
                <span className="tel-meta-pill mono">
                  P95 {typeof data?.p95_duration_ms === "number" ? `${data.p95_duration_ms}ms` : "—"}
                </span>
              </div>
            </div>

            {/* KPI 4: 安全态势 + 比例健康条 */}
            <div className="tel-kpi-card">
              <div className="tel-kpi-top">
                <span className="tel-kpi-label">放行 / 阻断</span>
                {draftCount > 0 ? (
                  <span className="tel-chip warn">草稿 {draftCount}</span>
                ) : (
                  <span className={deniedCount > 0 ? "tel-chip danger" : "tel-chip good"}>
                    {deniedCount > 0 ? `拦截 ${deniedCount}` : "零拦截"}
                  </span>
                )}
              </div>
              <div className="tel-kpi-main">
                <span className="tel-kpi-value mono">{data ? allowedCount : "—"}</span>
                <span className="tel-kpi-slash">/</span>
                <span
                  className={
                    deniedCount > 0
                      ? "tel-kpi-value-sub danger mono"
                      : "tel-kpi-value-sub mono"
                  }
                >
                  {data ? deniedCount : "—"}
                </span>
              </div>
              <div className="tel-kpi-visual">
                <svg
                  className="tel-health-svg"
                  viewBox="0 0 100 6"
                  preserveAspectRatio="none"
                  aria-label={`放行 ${allowedCount} 次，草稿 ${draftCount} 次，阻断 ${deniedCount} 次`}
                >
                  <rect x="0" y="0" width="100" height="6" rx="3" className="tel-bar-track" />
                  {healthSegments.map((seg) => (
                    <rect
                      key={seg.key}
                      x={seg.x}
                      y="0"
                      width={seg.width}
                      height="6"
                      rx="3"
                      className={seg.className}
                    />
                  ))}
                </svg>
              </div>
            </div>
          </div>

          {/* 2 列核心可视化面板 */}
          <div className="tel-viz-grid">
            {/* 左：客户端分布（环形图 + 满轨排行条） */}
            <div className="v2-section-card tel-viz-card">
              <div className="v2-section-card-head">
                <span className="v2-section-card-title">客户端分布</span>
                <span className="tel-chip neutral mono">
                  {data ? `${data.by_client.length} 个来源` : "0"}
                </span>
              </div>

              {data && data.by_client.length > 0 ? (
                <div className="tel-client-panel">
                  <div className="tel-donut-wrap">
                    <svg
                      className="tel-donut-svg"
                      viewBox="0 0 140 140"
                      role="img"
                      aria-label="各客户端调用占比环形图"
                    >
                      <circle
                        cx="70"
                        cy="70"
                        r={DONUT_RADIUS}
                        className="tel-donut-track"
                      />
                      {donutSlices.map((slice) => {
                        const isActive = hoveredClient === slice.key;
                        const isDimmed = hoveredClient !== null && !isActive;
                        return (
                          <circle
                            key={slice.key}
                            cx="70"
                            cy="70"
                            r={DONUT_RADIUS}
                            transform="rotate(-90 70 70)"
                            strokeDasharray={slice.dashArray}
                            strokeDashoffset={slice.dashOffset}
                            className={`tel-donut-seg tel-c-${slice.colorIdx}${isActive ? " active" : ""}${isDimmed ? " dimmed" : ""}`}
                            onMouseEnter={() => setHoveredClient(slice.key)}
                            onMouseLeave={() => setHoveredClient(null)}
                          />
                        );
                      })}
                    </svg>
                    <div className="tel-donut-center">
                      <span className="tel-donut-val mono">
                        {activeDonutSlice ? `${activeDonutSlice.share_pct}%` : totalCalls}
                      </span>
                      <span className="tel-donut-sub" title={activeDonutSlice?.label ?? "总调用"}>
                        {activeDonutSlice ? activeDonutSlice.label : "总调用"}
                      </span>
                    </div>
                  </div>

                  <div className="tel-rank-list">
                    {visibleClients.map((item, idx) => {
                      const colorIdx = idx < TOP_CLIENT_LIMIT ? idx : 5;
                      const pct = Math.max(3, Math.min(100, item.share_pct));
                      const isActive = hoveredClient === item.client_name;
                      return (
                        <div
                          key={item.client_name}
                          className={isActive ? "tel-rank-row active" : "tel-rank-row"}
                          onMouseEnter={() => setHoveredClient(item.client_name)}
                          onMouseLeave={() => setHoveredClient(null)}
                        >
                          <div className="tel-rank-head">
                            <span className="tel-rank-name" title={item.client_name}>
                              <span className={`tel-dot tel-c-${colorIdx}`} />
                              <span className="tel-rank-name-text">{item.client_name}</span>
                            </span>
                            <span className="tel-rank-nums mono">
                              <strong>{item.calls}</strong>
                              <span className="tel-rank-pct">{item.share_pct}%</span>
                              {item.tokens_saved > 0 ? (
                                <span className="tel-rank-saved">
                                  省{formatTokens(item.tokens_saved)}
                                </span>
                              ) : null}
                            </span>
                          </div>
                          <svg
                            className="tel-rank-bar-svg"
                            viewBox="0 0 200 6"
                            preserveAspectRatio="none"
                            aria-label={`${item.client_name} ${item.share_pct}%`}
                          >
                            <rect
                              x="0"
                              y="0"
                              width="200"
                              height="6"
                              rx="3"
                              className="tel-bar-track"
                            />
                            <rect
                              x="0"
                              y="0"
                              width={pct * 2}
                              height="6"
                              rx="3"
                              className={`tel-bar-fill tel-c-${colorIdx}`}
                            />
                          </svg>
                        </div>
                      );
                    })}

                    {data.by_client.length > TOP_CLIENT_LIMIT ? (
                      <button
                        type="button"
                        className="tel-inline-toggle"
                        onClick={() => setShowAllClients((v) => !v)}
                      >
                        {showAllClients
                          ? "收起次要来源"
                          : `查看其余 ${data.by_client.length - TOP_CLIENT_LIMIT} 个来源`}
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : (
                <p className="v2-empty-hint">
                  暂无调用数据。外部 Agent 接入 <code className="md-inline-code">/mcp</code> 后自动统计。
                </p>
              )}
            </div>

            {/* 右：每日调用趋势 + 工具占比 */}
            <div className="v2-section-card tel-viz-card">
              <div className="v2-section-card-head">
                <span className="v2-section-card-title">调用趋势</span>
                <div className="tel-mini-switch" role="tablist" aria-label="趋势指标切换">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={trendMetric === "calls"}
                    className={trendMetric === "calls" ? "tel-mini-tab active" : "tel-mini-tab"}
                    onClick={() => setTrendMetric("calls")}
                  >
                    次数
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={trendMetric === "tokens"}
                    className={trendMetric === "tokens" ? "tel-mini-tab active" : "tel-mini-tab"}
                    onClick={() => setTrendMetric("tokens")}
                  >
                    省流
                  </button>
                </div>
              </div>

              <div className="tel-trend-readout mono">
                {activeDay ? (
                  <>
                    <span className="tel-readout-date">
                      {hoveredDayIndex !== null ? activeDay.label : `峰值 ${activeDay.label}`}
                    </span>
                    <span className="tel-readout-val">
                      {activeDay.calls} 次
                      {activeDay.denied > 0 ? `（阻断 ${activeDay.denied}）` : ""}
                    </span>
                    <span className="tel-readout-saved">
                      省 {formatTokens(activeDay.tokens_saved)}
                    </span>
                  </>
                ) : (
                  <span className="tel-meta-muted">窗口内暂无活跃记录</span>
                )}
              </div>

              <svg
                className="tel-trend-svg"
                viewBox="0 0 360 118"
                role="img"
                aria-label="每日调用趋势柱状图"
              >
                {/* 柔和参考网格线 */}
                <line x1={chartLeft} y1={chartTop} x2={chartRight} y2={chartTop} className="tel-grid-line" />
                <line
                  x1={chartLeft}
                  y1={chartTop + chartHeight / 2}
                  x2={chartRight}
                  y2={chartTop + chartHeight / 2}
                  className="tel-grid-line"
                />
                <line x1={chartLeft} y1={chartBottom} x2={chartRight} y2={chartBottom} className="tel-axis-line" />

                <text x={chartLeft} y={12} className="tel-axis-label">
                  {trendMetric === "calls"
                    ? `${trendStats.maxCalls} 次`
                    : formatTokens(trendStats.maxTokens)}
                </text>

                {dailyTrend.map((point, idx) => {
                  const slotX = chartLeft + idx * barStep;
                  const bx = slotX + (barStep - barWidth) / 2;
                  const isHovered = hoveredDayIndex === idx;

                  if (trendMetric === "tokens") {
                    const h =
                      point.tokens_saved > 0
                        ? Math.max(4, (point.tokens_saved / trendStats.maxTokens) * chartHeight)
                        : 2;
                    const by = chartBottom - h;
                    return (
                      <g
                        key={point.date}
                        onMouseEnter={() => setHoveredDayIndex(idx)}
                        onMouseLeave={() => setHoveredDayIndex(null)}
                      >
                        <rect
                          x={slotX}
                          y={chartTop - 4}
                          width={barStep}
                          height={chartHeight + 8}
                          rx="4"
                          className={isHovered ? "tel-col-hit active" : "tel-col-hit"}
                        />
                        <rect
                          x={bx}
                          y={by}
                          width={barWidth}
                          height={h}
                          rx={Math.min(4, barWidth / 2)}
                          className={
                            point.tokens_saved > 0
                              ? isHovered
                                ? "tel-col-tokens active"
                                : "tel-col-tokens"
                              : "tel-col-empty"
                          }
                        />
                        {xTickIndices.has(idx) ? (
                          <text
                            x={slotX + barStep / 2}
                            y={111}
                            textAnchor="middle"
                            className={isHovered ? "tel-axis-label active" : "tel-axis-label"}
                          >
                            {point.label}
                          </text>
                        ) : null}
                      </g>
                    );
                  }

                  const totalH =
                    point.calls > 0
                      ? Math.max(4, (point.calls / trendStats.maxCalls) * chartHeight)
                      : 2;
                  const deniedH =
                    point.denied > 0 && point.calls > 0
                      ? Math.min(totalH, Math.max(3, (point.denied / point.calls) * totalH))
                      : 0;
                  const okH = Math.max(0, totalH - deniedH);
                  const topY = chartBottom - totalH;
                  const okY = chartBottom - okH;
                  const radius = Math.min(4, barWidth / 2);

                  return (
                    <g
                      key={point.date}
                      onMouseEnter={() => setHoveredDayIndex(idx)}
                      onMouseLeave={() => setHoveredDayIndex(null)}
                    >
                      <rect
                        x={slotX}
                        y={chartTop - 4}
                        width={barStep}
                        height={chartHeight + 8}
                        rx="4"
                        className={isHovered ? "tel-col-hit active" : "tel-col-hit"}
                      />
                      {point.calls === 0 ? (
                        <rect
                          x={bx}
                          y={chartBottom - 2}
                          width={barWidth}
                          height={2}
                          rx={1}
                          className="tel-col-empty"
                        />
                      ) : (
                        <>
                          {okH > 0 ? (
                            <rect
                              x={bx}
                              y={okY}
                              width={barWidth}
                              height={okH}
                              rx={deniedH > 0 ? 1.5 : radius}
                              className={isHovered ? "tel-col-ok active" : "tel-col-ok"}
                            />
                          ) : null}
                          {deniedH > 0 ? (
                            <rect
                              x={bx}
                              y={topY}
                              width={barWidth}
                              height={deniedH}
                              rx={radius}
                              className={isHovered ? "tel-col-denied active" : "tel-col-denied"}
                            />
                          ) : null}
                        </>
                      )}
                      {xTickIndices.has(idx) ? (
                        <text
                          x={slotX + barStep / 2}
                          y={111}
                          textAnchor="middle"
                          className={isHovered ? "tel-axis-label active" : "tel-axis-label"}
                        >
                          {point.label}
                        </text>
                      ) : null}
                    </g>
                  );
                })}
              </svg>

              {/* 工具调用结构（紧凑分段条 + 图例） */}
              <div className="tel-tools-section">
                <div className="tel-sub-head">
                  <span className="tel-sub-title">工具分布</span>
                  <span className="tel-meta-muted mono">
                    {toolSegments.length} 类工具
                  </span>
                </div>
                {toolSegments.length > 0 ? (
                  <>
                    <svg
                      className="tel-stack-svg"
                      viewBox="0 0 360 10"
                      preserveAspectRatio="none"
                      aria-label="工具调用占比分段条"
                    >
                      <rect x="0" y="0" width="360" height="10" rx="5" className="tel-bar-track" />
                      {toolSegments.map((seg) => (
                        <rect
                          key={seg.tool_name}
                          x={seg.x}
                          y="0"
                          width={seg.width}
                          height="10"
                          rx="4"
                          className={`tel-bar-fill tel-c-${seg.colorIdx}`}
                        />
                      ))}
                    </svg>
                    <div className="tel-tool-legend">
                      {toolSegments.map((seg) => (
                        <div
                          key={seg.tool_name}
                          className="tel-tool-item"
                          title={seg.tool_name}
                        >
                          <span className="tel-tool-label">
                            <span className={`tel-dot tel-c-${seg.colorIdx}`} />
                            <span>{seg.label}</span>
                          </span>
                          <span className="tel-tool-stat mono">
                            {seg.calls} · {seg.share_pct}%
                          </span>
                        </div>
                      ))}
                    </div>
                  </>
                ) : (
                  <span className="tel-meta-muted">暂无工具记录</span>
                )}
              </div>
            </div>
          </div>

          {/* 可折叠调用日志（默认展示最近 6 条，其余折叠入「全部调用日志」） */}
          <div className="v2-section-card tel-logs-card">
            <div className="v2-section-card-head">
              <div className="tel-logs-title-row">
                <span className="v2-section-card-title">
                  {showAllLogs ? "全部调用日志" : "最近调用"}
                </span>
                <span className="tel-chip neutral mono">
                  {filteredLogs.length} 条
                </span>
              </div>

              <div className="tel-logs-controls">
                <div className="tel-mini-switch" role="tablist" aria-label="按状态筛选日志">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={statusFilter === "all"}
                    className={statusFilter === "all" ? "tel-mini-tab active" : "tel-mini-tab"}
                    onClick={() => setStatusFilter("all")}
                  >
                    全部
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={statusFilter === "allowed"}
                    className={statusFilter === "allowed" ? "tel-mini-tab active" : "tel-mini-tab"}
                    onClick={() => setStatusFilter("allowed")}
                  >
                    允许
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={statusFilter === "denied"}
                    className={statusFilter === "denied" ? "tel-mini-tab active" : "tel-mini-tab"}
                    onClick={() => setStatusFilter("denied")}
                  >
                    已阻断
                  </button>
                  {draftCount > 0 ? (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={statusFilter === "draft"}
                      className={statusFilter === "draft" ? "tel-mini-tab active" : "tel-mini-tab"}
                      onClick={() => setStatusFilter("draft")}
                    >
                      草稿
                    </button>
                  ) : null}
                </div>

                {filteredLogs.length > DEFAULT_VISIBLE_LOGS ? (
                  <button
                    type="button"
                    className="tel-all-logs-btn"
                    onClick={() => {
                      setShowAllLogs((prev) => {
                        if (prev) setClientFilter("all");
                        return !prev;
                      });
                    }}
                  >
                    <span>{showAllLogs ? "收起日志" : "全部调用日志"}</span>
                    <ChevronDownIcon
                      width={13}
                      height={13}
                      className={showAllLogs ? "tel-chevron open" : "tel-chevron"}
                    />
                  </button>
                ) : null}
              </div>
            </div>

            {showAllLogs && data && data.by_client.length > 1 ? (
              <div className="tel-client-filter-bar" role="group" aria-label="按客户端筛选">
                <button
                  type="button"
                  className={clientFilter === "all" ? "tel-filter-chip active" : "tel-filter-chip"}
                  onClick={() => setClientFilter("all")}
                >
                  全部客户端
                </button>
                {data.by_client.slice(0, 8).map((c) => (
                  <button
                    key={c.client_name}
                    type="button"
                    className={
                      clientFilter === c.client_name ? "tel-filter-chip active" : "tel-filter-chip"
                    }
                    onClick={() => setClientFilter(c.client_name)}
                  >
                    {c.client_name}
                  </button>
                ))}
              </div>
            ) : null}

            {displayedLogs.length > 0 ? (
              <>
                {helpOpen === "table" ? (
                  <div
                    className={
                      showAllLogs && data && data.by_client.length > 1
                        ? "tel-logs-popover-anchor with-filters"
                        : "tel-logs-popover-anchor"
                    }
                    ref={tableHelpPopoverRef}
                  >
                    <TokenMethodPopover align="right" onClose={() => setHelpOpen(null)} />
                  </div>
                ) : null}
                <div
                  className={
                    showAllLogs ? "tel-table-wrap expanded" : "tel-table-wrap"
                  }
                >
                  <table className="tel-log-table">
                    <thead>
                      <tr>
                        <th>时间</th>
                        <th>客户端</th>
                        <th>工具</th>
                        <th>作用域</th>
                        <th className="tel-num-col">耗时</th>
                        <th className="tel-num-col tel-saved-th">
                          <div className="tel-th-help-wrap">
                            <span>节省</span>
                            <button
                              ref={tableHelpBtnRef}
                              type="button"
                              className={
                                helpOpen === "table"
                                  ? "tel-help-btn sm active"
                                  : "tel-help-btn sm"
                              }
                              onClick={() =>
                                setHelpOpen((prev) => (prev === "table" ? null : "table"))
                              }
                              aria-expanded={helpOpen === "table"}
                              aria-label="查看单次节省 Token 统计口径"
                              title="点击查看节省 Token 统计口径"
                            >
                              <HelpCircleIcon width={13} height={13} />
                            </button>
                          </div>
                        </th>
                        <th className="tel-status-col">状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {displayedLogs.map((row) => {
                        const badge = statusMeta(row.status);
                        const colorIdx = clientColorIndex.get(row.client_name) ?? 5;
                        return (
                          <tr key={row.id}>
                            <td className="mono tel-time-cell">{formatTime(row.timestamp)}</td>
                            <td className="tel-client-cell">
                              <span className={`tel-dot tel-c-${colorIdx}`} />
                              <span>{row.client_name}</span>
                            </td>
                            <td>
                              <span className="tel-tool-pill" title={row.tool_name}>
                                {toolDisplayName(row.tool_name)}
                              </span>
                            </td>
                            <td>
                              <span className="tel-scope-text mono" title={row.scope}>
                                {row.scope}
                              </span>
                            </td>
                            <td className="mono tel-num-col">{row.duration_ms}ms</td>
                            <td className="mono tel-num-col">
                              {row.estimated_tokens_saved > 0 ? (
                                <span className="tel-saved-val">
                                  {formatTokens(row.estimated_tokens_saved)}
                                </span>
                              ) : (
                                <span className="tel-saved-zero">—</span>
                              )}
                            </td>
                            <td className="tel-status-col">
                              <span className={badge.className}>{badge.label}</span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {!showAllLogs && hiddenLogsCount > 0 ? (
                  <div className="tel-logs-fold-bar">
                    <button
                      type="button"
                      className="tel-logs-fold-btn"
                      onClick={() => setShowAllLogs(true)}
                    >
                      <span>展开全部调用日志（已折叠其余 {hiddenLogsCount} 条）</span>
                      <ChevronDownIcon width={14} height={14} />
                    </button>
                  </div>
                ) : null}

                {showAllLogs && filteredLogs.length > DEFAULT_VISIBLE_LOGS ? (
                  <div className="tel-logs-fold-bar">
                    <button
                      type="button"
                      className="tel-logs-fold-btn"
                      onClick={() => {
                        setShowAllLogs(false);
                        setClientFilter("all");
                      }}
                    >
                      <span>收起至最近 {DEFAULT_VISIBLE_LOGS} 条</span>
                      <ChevronDownIcon width={14} height={14} className="tel-chevron open" />
                    </button>
                  </div>
                ) : null}
              </>
            ) : (
              <p className="v2-empty-hint">当前筛选条件下暂无调用记录。</p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
