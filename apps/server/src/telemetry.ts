import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ViewerRole } from "@savalet/contracts";
import { redactText } from "@savalet/policy-core";

/**
 * 外部 Agent 调用监测持久化存储（G1）。
 *
 * 记录来自 MCP Streamable HTTP（`/mcp`）、轻量 Context API（`/api/context/brief`）
 * 及 MCP stdio 桥接的脱敏调用指标，按 JSONL 落盘并在服务端做 7d/30d 聚合。
 * 严禁记录用户凭据、完整请求原文或敏感绝对路径。
 */

export type AgentTelemetryTransport = "mcp_http" | "context_brief" | "mcp_stdio";
export type AgentTelemetryStatus = "allowed" | "draft" | "denied" | "error";
export type AgentTelemetryRange = "7d" | "30d";

export interface AgentTelemetryEvent {
  id: string;
  timestamp: string;
  transport: AgentTelemetryTransport;
  client_name: string;
  tool_name: string;
  scope: string;
  role: ViewerRole;
  status: AgentTelemetryStatus;
  duration_ms: number;
  estimated_tokens_saved: number;
}

export interface AgentTelemetryRecordInput {
  transport: AgentTelemetryTransport;
  client_name?: string;
  tool_name: string;
  scope?: string;
  role: ViewerRole;
  status: AgentTelemetryStatus;
  duration_ms: number;
  estimated_tokens_saved?: number;
  timestamp?: string;
  query?: string;
}

export interface AgentTelemetryClientStat {
  client_name: string;
  calls: number;
  share_pct: number;
  tokens_saved: number;
}

export interface AgentTelemetryToolStat {
  tool_name: string;
  calls: number;
}

export interface AgentTelemetryDailyPoint {
  date: string;
  label: string;
  calls: number;
  allowed: number;
  denied: number;
  draft: number;
  tokens_saved: number;
}

export interface AgentTelemetrySummary {
  range: AgentTelemetryRange;
  total_calls: number;
  total_tokens_saved: number;
  avg_duration_ms: number;
  p50_duration_ms: number;
  p95_duration_ms: number;
  allowed_count: number;
  denied_count: number;
  draft_count: number;
  error_count: number;
  by_client: AgentTelemetryClientStat[];
  by_tool: AgentTelemetryToolStat[];
  daily_trend: AgentTelemetryDailyPoint[];
  recent: AgentTelemetryEvent[];
}

export interface MissionControlAgent {
  client: string;
  calls_24h: number;
  calls_7d: number;
  saved_tokens_7d: number;
  last_seen_at: string;
  recent_tools: string[];
  recent_queries: string[];
}

type StoredTelemetryEvent = AgentTelemetryEvent & { query_preview?: string };

export interface AgentTelemetryStore {
  record(input: AgentTelemetryRecordInput): AgentTelemetryEvent;
  query(range?: AgentTelemetryRange, nowMs?: number): AgentTelemetrySummary;
  count(range?: AgentTelemetryRange, nowMs?: number): number;
  recentAgents(): MissionControlAgent[];
}

export interface AgentTelemetryStoreOptions {
  /** 持久化 JSONL 文件路径；缺省时仅保留内存环形缓冲（便于离线单测）。 */
  file_path?: string;
  max_events?: number;
  now?: () => number;
}

const DEFAULT_MAX_EVENTS = 2000;
const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_LIMIT = 200;

function localDayKey(ms: number): { date: string; label: string } {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return { date: `${y}-${m}-${day}`, label: `${m}/${day}` };
}

function percentile(sorted: number[], ratio: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return sorted[idx] ?? 0;
}

/** 把原始客户端标识（X-Savalet-Client / MCP clientInfo / User-Agent）归一化为可读名称。 */
export function normalizeAgentClientName(raw?: string | null): string {
  if (typeof raw !== "string") return "MCP Client";
  const cleaned = redactText(raw).trim();
  if (cleaned.length === 0) return "MCP Client";
  const lower = cleaned.toLowerCase();
  if (lower.includes("opencode")) return "OpenCode";
  if (lower.includes("antigravity") || lower.includes("agy")) return "Antigravity";
  if (lower.includes("codex")) return "Codex CLI";
  if (lower.includes("claude")) return "Claude Code";
  if (lower.includes("cursor")) return "Cursor";
  if (lower.includes("windsurf")) return "Windsurf";
  if (lower.includes("kimi")) return "Kimi Code";
  if (lower.includes("savalet-cli")) return "Savalet CLI";
  const head = cleaned.split(/[\/(\s]/)[0]?.trim() ?? "";
  return (head.length > 0 ? head : cleaned).slice(0, 40);
}

function sanitizeLabel(value: string | undefined, fallback: string, maxLen: number): string {
  if (typeof value !== "string") return fallback;
  const cleaned = redactText(value).replace(/[\r\n\t]+/g, " ").trim();
  return cleaned.length > 0 ? cleaned.slice(0, maxLen) : fallback;
}

function queryPreview(value: string | undefined): string {
  return sanitizeLabel(value, "", 80).split(/ +/).slice(0, 8).join(" ");
}

function parsePersistedEvents(filePath: string, maxEvents: number): StoredTelemetryEvent[] {
  if (!existsSync(filePath)) return [];
  try {
    const raw = readFileSync(filePath, "utf8");
    const lines = raw.split(/\r?\n/);
    const parsed: StoredTelemetryEvent[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as Partial<StoredTelemetryEvent>;
        if (
          typeof obj.id === "string" &&
          typeof obj.timestamp === "string" &&
          typeof obj.tool_name === "string" &&
          typeof obj.client_name === "string"
        ) {
          parsed.push({
            id: obj.id,
            timestamp: obj.timestamp,
            transport:
              obj.transport === "context_brief" || obj.transport === "mcp_stdio"
                ? obj.transport
                : "mcp_http",
            client_name: obj.client_name,
            tool_name: obj.tool_name,
            scope: typeof obj.scope === "string" ? obj.scope : "blog-public",
            role: obj.role === "owner" ? "owner" : "guest",
            status:
              obj.status === "draft" || obj.status === "denied" || obj.status === "error"
                ? obj.status
                : "allowed",
            duration_ms:
              typeof obj.duration_ms === "number" && Number.isFinite(obj.duration_ms)
                ? Math.max(0, Math.round(obj.duration_ms))
                : 0,
            estimated_tokens_saved:
              typeof obj.estimated_tokens_saved === "number" &&
              Number.isFinite(obj.estimated_tokens_saved)
                ? Math.max(0, Math.round(obj.estimated_tokens_saved))
                : 0,
            ...(obj.role === "owner" && obj.status === "allowed" && typeof obj.query_preview === "string"
              ? { query_preview: queryPreview(obj.query_preview) }
              : {}),
          });
        }
      } catch {
        // 忽略损坏单行，避免影响启动。
      }
    }
    return parsed.slice(-maxEvents);
  } catch {
    return [];
  }
}

export function createAgentTelemetryStore(
  options: AgentTelemetryStoreOptions = {},
): AgentTelemetryStore {
  const maxEvents =
    typeof options.max_events === "number" && options.max_events >= 10
      ? Math.floor(options.max_events)
      : DEFAULT_MAX_EVENTS;
  const now = options.now ?? (() => Date.now());
  const filePath = options.file_path;
  const events: StoredTelemetryEvent[] = filePath
    ? parsePersistedEvents(filePath, maxEvents)
    : [];

  function inRange(range: AgentTelemetryRange, time: number) {
    const cutoff = time - (range === "30d" ? 30 : 7) * DAY_MS;
    return (event: StoredTelemetryEvent) => {
      const timestamp = Date.parse(event.timestamp);
      return Number.isNaN(timestamp) || timestamp >= cutoff;
    };
  }

  return {
    count(range = "7d", nowMs = now()) {
      const include = inRange(range, nowMs);
      return events.reduce((count, event) => count + Number(include(event)), 0);
    },
    record(input: AgentTelemetryRecordInput): AgentTelemetryEvent {
      const preview = input.role === "owner" && input.status === "allowed" ? queryPreview(input.query) : "";
      const entry: AgentTelemetryEvent = {
        id: `tel_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
        timestamp: input.timestamp ?? new Date(now()).toISOString(),
        transport: input.transport,
        client_name: normalizeAgentClientName(input.client_name),
        tool_name: sanitizeLabel(input.tool_name, "unknown", 64),
        scope: sanitizeLabel(input.scope, "blog-public", 96),
        role: input.role === "owner" ? "owner" : "guest",
        status: input.status,
        duration_ms: Number.isFinite(input.duration_ms)
          ? Math.max(0, Math.round(input.duration_ms))
          : 0,
        estimated_tokens_saved:
          typeof input.estimated_tokens_saved === "number" &&
          Number.isFinite(input.estimated_tokens_saved)
            ? Math.max(0, Math.round(input.estimated_tokens_saved))
            : 0,
      };

      const stored = preview ? { ...entry, query_preview: preview } : entry;
      events.push(stored);
      if (events.length > maxEvents) {
        events.splice(0, events.length - maxEvents);
      }

      if (filePath) {
        try {
          mkdirSync(dirname(filePath), { recursive: true });
          appendFileSync(filePath, `${JSON.stringify(stored)}\n`, "utf8");
        } catch {
          // 监测落盘异常绝不阻断 MCP / Brief 主调用链路。
        }
      }
      return entry;
    },

    recentAgents(): MissionControlAgent[] {
      const current = now();
      const recent = events
        .map((event, order) => ({ event, order, ms: Date.parse(event.timestamp) }))
        .filter(({ ms, event }) => ms >= current - 7 * DAY_MS && ms <= current &&
          event.tool_name !== "auth" && event.tool_name !== "scope_check")
        .sort((a, b) => b.ms - a.ms || b.order - a.order);
      const byClient = new Map<string, MissionControlAgent>();
      for (const { event, ms } of recent) {
        const client = normalizeAgentClientName(event.client_name);
        let agent = byClient.get(client);
        if (!agent) {
          agent = {
            client, calls_24h: 0, calls_7d: 0, saved_tokens_7d: 0,
            last_seen_at: event.timestamp, recent_tools: [], recent_queries: [],
          };
          byClient.set(client, agent);
        }
        agent.calls_7d += 1;
        if (ms >= current - DAY_MS) agent.calls_24h += 1;
        agent.saved_tokens_7d += event.estimated_tokens_saved;
        const tool = sanitizeLabel(event.tool_name, "unknown", 64);
        if (agent.recent_tools.length < 4 && !agent.recent_tools.includes(tool)) {
          agent.recent_tools.push(tool);
        }
        const query = event.query_preview;
        if (query && agent.recent_queries.length < 4 && !agent.recent_queries.includes(query)) {
          agent.recent_queries.push(query);
        }
      }
      return [...byClient.values()].sort((a, b) => b.calls_7d - a.calls_7d ||
        Date.parse(b.last_seen_at) - Date.parse(a.last_seen_at) ||
        a.client.localeCompare(b.client)).slice(0, 6);
    },

    query(range: AgentTelemetryRange = "7d", nowMs?: number): AgentTelemetrySummary {
      const effectiveRange: AgentTelemetryRange = range === "30d" ? "30d" : "7d";
      const days = effectiveRange === "30d" ? 30 : 7;
      const currentMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : now();
      const filtered = events.filter(inRange(effectiveRange, currentMs));

      const anchor = new Date(currentMs);
      const dailyTrend: AgentTelemetryDailyPoint[] = [];
      const dailyMap = new Map<string, AgentTelemetryDailyPoint>();
      for (let i = days - 1; i >= 0; i -= 1) {
        const bucketDate = new Date(
          anchor.getFullYear(),
          anchor.getMonth(),
          anchor.getDate() - i,
        );
        const { date, label } = localDayKey(bucketDate.getTime());
        const point: AgentTelemetryDailyPoint = {
          date,
          label,
          calls: 0,
          allowed: 0,
          denied: 0,
          draft: 0,
          tokens_saved: 0,
        };
        dailyTrend.push(point);
        dailyMap.set(date, point);
      }

      let totalTokensSaved = 0;
      let totalDuration = 0;
      let allowedCount = 0;
      let deniedCount = 0;
      let draftCount = 0;
      let errorCount = 0;
      const durations: number[] = [];
      const clientMap = new Map<string, { calls: number; tokens_saved: number }>();
      const toolMap = new Map<string, number>();

      for (const ev of filtered) {
        totalTokensSaved += ev.estimated_tokens_saved;
        totalDuration += ev.duration_ms;
        durations.push(ev.duration_ms);
        if (ev.status === "allowed") allowedCount += 1;
        else if (ev.status === "denied") deniedCount += 1;
        else if (ev.status === "draft") draftCount += 1;
        else errorCount += 1;

        const c = clientMap.get(ev.client_name) ?? { calls: 0, tokens_saved: 0 };
        c.calls += 1;
        c.tokens_saved += ev.estimated_tokens_saved;
        clientMap.set(ev.client_name, c);

        toolMap.set(ev.tool_name, (toolMap.get(ev.tool_name) ?? 0) + 1);

        const ts = Date.parse(ev.timestamp);
        if (!Number.isNaN(ts)) {
          const { date } = localDayKey(ts);
          const dayBucket = dailyMap.get(date);
          if (dayBucket) {
            dayBucket.calls += 1;
            dayBucket.tokens_saved += ev.estimated_tokens_saved;
            if (ev.status === "allowed") dayBucket.allowed += 1;
            else if (ev.status === "denied") dayBucket.denied += 1;
            else if (ev.status === "draft") dayBucket.draft += 1;
          }
        }
      }

      durations.sort((a, b) => a - b);
      const totalCalls = filtered.length;
      const byClient: AgentTelemetryClientStat[] = [...clientMap.entries()]
        .map(([client_name, stat]) => ({
          client_name,
          calls: stat.calls,
          share_pct: totalCalls > 0 ? Math.round((stat.calls / totalCalls) * 100) : 0,
          tokens_saved: stat.tokens_saved,
        }))
        .sort((a, b) => b.calls - a.calls || a.client_name.localeCompare(b.client_name));

      const byTool: AgentTelemetryToolStat[] = [...toolMap.entries()]
        .map(([tool_name, calls]) => ({ tool_name, calls }))
        .sort((a, b) => b.calls - a.calls || a.tool_name.localeCompare(b.tool_name));

      const recent = filtered.slice(-RECENT_LIMIT).reverse().map(({ query_preview: _query, ...event }) => event);

      return {
        range: effectiveRange,
        total_calls: totalCalls,
        total_tokens_saved: totalTokensSaved,
        avg_duration_ms: totalCalls > 0 ? Math.round(totalDuration / totalCalls) : 0,
        p50_duration_ms: percentile(durations, 0.5),
        p95_duration_ms: percentile(durations, 0.95),
        allowed_count: allowedCount,
        denied_count: deniedCount,
        draft_count: draftCount,
        error_count: errorCount,
        by_client: byClient,
        by_tool: byTool,
        daily_trend: dailyTrend,
        recent,
      };
    },
  };
}
