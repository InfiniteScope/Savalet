/**
 * 左侧历史对话的三种分组与排序策略：
 * - updated：按最近对话时间（updated_at）分时间段排列；
 * - created：按对话创建时间（created_at）分时间段排列；
 * - scope：按上一次对话所圈定的知识库范围（partition_id）归类，组内与组间均按最近活跃降序。
 */

import type { KnowledgePartitionInfo, SessionSummaryItem } from "./types.ts";

export type SessionGroupMode = "updated" | "created" | "scope";

export const SESSION_GROUP_MODE_ORDER: readonly SessionGroupMode[] = [
  "updated",
  "created",
  "scope",
];

export interface SessionGroupModeMeta {
  mode: SessionGroupMode;
  label: string;
  shortLabel: string;
  description: string;
}

export const SESSION_GROUP_MODE_META: Record<SessionGroupMode, SessionGroupModeMeta> = {
  updated: {
    mode: "updated",
    label: "按最近对话时间",
    shortLabel: "最近对话",
    description: "按每段对话最后一次互动时间分组排列",
  },
  created: {
    mode: "created",
    label: "按对话创建时间",
    shortLabel: "创建时间",
    description: "按每段对话首次发起时间分组排列",
  },
  scope: {
    mode: "scope",
    label: "按最近知识库范围",
    shortLabel: "知识库范围",
    description: "按上一次对话所圈定的知识库目录归类",
  },
};

export interface SessionGroupBucket {
  key: string;
  label: string;
  items: SessionSummaryItem[];
}

const STORAGE_KEY = "savalet.session_group_mode";

export function readSessionGroupMode(): SessionGroupMode {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === "updated" || raw === "created" || raw === "scope") return raw;
  } catch {
    // 忽略隐私模式或非浏览器环境。
  }
  return "updated";
}

export function writeSessionGroupMode(mode: SessionGroupMode): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // ignore
  }
}

export function nextSessionGroupMode(current: SessionGroupMode): SessionGroupMode {
  const idx = SESSION_GROUP_MODE_ORDER.indexOf(current);
  const nextIdx = idx < 0 ? 0 : (idx + 1) % SESSION_GROUP_MODE_ORDER.length;
  return SESSION_GROUP_MODE_ORDER[nextIdx] ?? "updated";
}

function parseTimestamp(iso: string): number {
  const ts = Date.parse(iso);
  return Number.isNaN(ts) ? 0 : ts;
}

function startOfLocalDayMs(ts: number): number {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function resolveTimeBucket(
  iso: string,
  nowMs: number = Date.now(),
): { key: string; label: string; rank: number } {
  const ts = parseTimestamp(iso);
  if (ts <= 0) {
    return { key: "earlier", label: "更早", rank: 4 };
  }
  const todayStart = startOfLocalDayMs(nowMs);
  const targetDayStart = startOfLocalDayMs(ts);
  const dayDiff = Math.round((todayStart - targetDayStart) / 86_400_000);
  if (dayDiff <= 0) return { key: "today", label: "今天", rank: 0 };
  if (dayDiff === 1) return { key: "yesterday", label: "昨天", rank: 1 };
  if (dayDiff < 7) return { key: "last7d", label: "近 7 天", rank: 2 };
  if (dayDiff < 30) return { key: "last30d", label: "近 30 天", rank: 3 };
  return { key: "earlier", label: "更早", rank: 4 };
}

export function groupSessions(
  sessions: readonly SessionSummaryItem[],
  options: {
    mode: SessionGroupMode;
    query?: string;
    partitions: readonly KnowledgePartitionInfo[];
    nowMs?: number;
  },
): SessionGroupBucket[] {
  const q = (options.query ?? "").trim().toLowerCase();
  const nowMs = options.nowMs ?? Date.now();
  const partNames = new Map(options.partitions.map((p) => [p.id, p.name]));

  const filtered = sessions.filter((item) => {
    if (!q) return true;
    const scopeName = (item.partition_id && partNames.get(item.partition_id)) || "全部知识库";
    return (
      item.title.toLowerCase().includes(q) ||
      item.preview.toLowerCase().includes(q) ||
      scopeName.toLowerCase().includes(q)
    );
  });

  if (options.mode === "scope") {
    const sorted = [...filtered].sort(
      (a, b) => parseTimestamp(b.updated_at) - parseTimestamp(a.updated_at),
    );
    const groups = new Map<string, SessionGroupBucket & { latestTs: number }>();
    for (const item of sorted) {
      const scopeName = (item.partition_id && partNames.get(item.partition_id)) || "全部知识库";
      const key = item.partition_id && partNames.has(item.partition_id)
        ? `pt:${item.partition_id}`
        : "scope:all";
      const ts = parseTimestamp(item.updated_at);
      const existing = groups.get(key);
      if (existing) {
        existing.items.push(item);
        if (ts > existing.latestTs) existing.latestTs = ts;
      } else {
        groups.set(key, { key, label: scopeName, items: [item], latestTs: ts });
      }
    }
    return [...groups.values()]
      .sort((a, b) => b.latestTs - a.latestTs)
      .map(({ key, label, items }) => ({ key, label, items }));
  }

  const timeField: "updated_at" | "created_at" =
    options.mode === "created" ? "created_at" : "updated_at";
  const sorted = [...filtered].sort(
    (a, b) => parseTimestamp(b[timeField]) - parseTimestamp(a[timeField]),
  );
  const buckets = new Map<string, SessionGroupBucket & { rank: number }>();
  for (const item of sorted) {
    const bucket = resolveTimeBucket(item[timeField], nowMs);
    const existing = buckets.get(bucket.key);
    if (existing) {
      existing.items.push(item);
    } else {
      buckets.set(bucket.key, {
        key: bucket.key,
        label: bucket.label,
        items: [item],
        rank: bucket.rank,
      });
    }
  }
  return [...buckets.values()]
    .sort((a, b) => a.rank - b.rank)
    .map(({ key, label, items }) => ({ key, label, items }));
}
