import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { redactText } from "@savalet/policy-core";

/**
 * 统一结构化日志系统（内存环形缓冲 + 按天 JSONL 落盘 + 强制脱敏）。
 *
 * 目标：让 server、savaletd、embed-bridge、launcher 与前端关键故障都能按时间、
 * 级别、来源与关键词检索溯源，同时保证 API Key / Token / Cookie 绝不写入日志。
 */

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogSource = "server" | "savaletd" | "embed-bridge" | "launcher" | "webui";

export interface LogEntry {
  id: string;
  ts: string;
  level: LogLevel;
  source: LogSource;
  event: string;
  message: string;
  request_id?: string;
  meta?: Record<string, unknown>;
}

export interface LogRecordInput {
  level?: LogLevel;
  source?: LogSource;
  event: string;
  message?: string;
  request_id?: string;
  meta?: Record<string, unknown>;
}

export interface LogQuery {
  level?: LogLevel;
  source?: LogSource;
  q?: string;
  limit?: number;
}

export interface LogQueryResult {
  entries: LogEntry[];
  total: number;
  log_file: string | null;
}

export interface SavaletLoggerOptions {
  /** 日志目录；传入非空路径且 `persist !== false` 时按天写入 JSONL 文件。 */
  log_dir?: string | null;
  /** 是否写盘；单元测试默认可关，生产/本地启动器默认开启。 */
  persist?: boolean;
  /** 是否同时镜像打印 warn/error 到 stderr（或按配置）。 */
  mirror_console?: boolean;
  max_memory_entries?: number;
  max_file_bytes?: number;
  now?: () => Date;
}

export interface SavaletLogger {
  readonly log_dir: string | null;
  currentLogFile(): string | null;
  record(input: LogRecordInput): LogEntry;
  debug(source: LogSource, event: string, message: string, meta?: Record<string, unknown>): LogEntry;
  info(source: LogSource, event: string, message: string, meta?: Record<string, unknown>): LogEntry;
  warn(source: LogSource, event: string, message: string, meta?: Record<string, unknown>): LogEntry;
  error(source: LogSource, event: string, message: string, meta?: Record<string, unknown>): LogEntry;
  query(filter?: LogQuery): LogQueryResult;
}

const VALID_LEVELS: ReadonlySet<string> = new Set(["debug", "info", "warn", "error"]);
const VALID_SOURCES: ReadonlySet<string> = new Set([
  "server",
  "savaletd",
  "embed-bridge",
  "launcher",
  "webui",
]);
const SECRET_KEY_PATTERN = /(token|secret|password|passwd|api[_-]?key|authorization|cookie|credential)/i;

function sanitizeString(value: string, maxLen = 1200): string {
  const cleaned = redactText(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeString(value, 600);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 3) return "[truncated]";
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 30);
    for (const [key, nested] of entries) {
      if (SECRET_KEY_PATTERN.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = sanitizeValue(nested, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function sanitizeMeta(meta: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const cleaned = sanitizeValue(meta, 0);
  if (typeof cleaned === "object" && cleaned !== null && !Array.isArray(cleaned)) {
    const record = cleaned as Record<string, unknown>;
    return Object.keys(record).length > 0 ? record : undefined;
  }
  return undefined;
}

export function createSavaletLogger(options: SavaletLoggerOptions = {}): SavaletLogger {
  const logDir =
    typeof options.log_dir === "string" && options.log_dir.trim().length > 0
      ? options.log_dir.trim()
      : null;
  const persist = options.persist ?? Boolean(logDir);
  const mirrorConsole = options.mirror_console === true;
  const maxMemory = Math.max(50, options.max_memory_entries ?? 1000);
  const maxFileBytes = Math.max(64 * 1024, options.max_file_bytes ?? 5 * 1024 * 1024);
  const clock = options.now ?? (() => new Date());

  const buffer: LogEntry[] = [];
  let seq = 0;

  function fileForDate(date: Date): string | null {
    if (!logDir || !persist) return null;
    const day = date.toISOString().slice(0, 10);
    return join(logDir, `savalet-${day}.jsonl`);
  }

  function appendToDisk(entry: LogEntry, date: Date): void {
    const filePath = fileForDate(date);
    if (!filePath || !logDir) return;
    try {
      mkdirSync(logDir, { recursive: true });
      if (existsSync(filePath)) {
        const size = statSync(filePath).size;
        if (size >= maxFileBytes) {
          const rotated = `${filePath}.${date.getTime()}.bak`;
          try {
            renameSync(filePath, rotated);
          } catch {
            // 轮转失败时继续追加，不影响主业务。
          }
        }
      }
      appendFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf8");
    } catch {
      // 日志写盘失败绝不能拖垮请求处理。
    }
  }

  function record(input: LogRecordInput): LogEntry {
    const date = clock();
    seq += 1;
    const level: LogLevel = VALID_LEVELS.has(input.level ?? "") ? input.level! : "info";
    const source: LogSource = VALID_SOURCES.has(input.source ?? "") ? input.source! : "server";
    const event = sanitizeString(String(input.event || "log"), 80);
    const message = sanitizeString(String(input.message ?? event), 1200);
    const meta = sanitizeMeta(input.meta);
    const requestId =
      typeof input.request_id === "string" && input.request_id.trim().length > 0
        ? sanitizeString(input.request_id.trim(), 80)
        : undefined;

    const entry: LogEntry = {
      id: `log_${date.getTime().toString(36)}_${seq.toString(36)}`,
      ts: date.toISOString(),
      level,
      source,
      event,
      message,
      ...(requestId ? { request_id: requestId } : {}),
      ...(meta ? { meta } : {}),
    };

    buffer.push(entry);
    if (buffer.length > maxMemory) {
      buffer.splice(0, buffer.length - maxMemory);
    }
    appendToDisk(entry, date);

    if (mirrorConsole && (level === "warn" || level === "error")) {
      const prefix = `[${entry.ts}] [${level.toUpperCase()}] [${source}] ${event}: ${message}`;
      if (level === "error") console.error(prefix);
      else console.warn(prefix);
    }
    return entry;
  }

  function readRecentFromDisk(filePath: string): LogEntry[] {
    if (!existsSync(filePath)) return [];
    try {
      const raw = readFileSync(filePath, "utf8");
      const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
      const parsed: LogEntry[] = [];
      for (const line of lines.slice(-maxMemory)) {
        try {
          const item = JSON.parse(line) as Partial<LogEntry>;
          if (typeof item.id === "string" && typeof item.ts === "string" && typeof item.event === "string") {
            parsed.push({
              id: item.id,
              ts: item.ts,
              level: VALID_LEVELS.has(String(item.level)) ? (item.level as LogLevel) : "info",
              source: VALID_SOURCES.has(String(item.source)) ? (item.source as LogSource) : "server",
              event: item.event,
              message: typeof item.message === "string" ? item.message : item.event,
              ...(typeof item.request_id === "string" ? { request_id: item.request_id } : {}),
              ...(item.meta && typeof item.meta === "object" ? { meta: item.meta } : {}),
            });
          }
        } catch {
          // 跳过损坏行。
        }
      }
      return parsed;
    } catch {
      return [];
    }
  }

  function query(filter: LogQuery = {}): LogQueryResult {
    const filePath = fileForDate(clock());
    // 合并磁盘与内存，避免同日重启或启动器提前写入的条目丢失，按 id 去重。
    const byId = new Map<string, LogEntry>();
    if (filePath) {
      for (const entry of readRecentFromDisk(filePath)) {
        byId.set(entry.id, entry);
      }
    }
    for (const entry of buffer) {
      byId.set(entry.id, entry);
    }
    let all = [...byId.values()].sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));

    if (filter.level && VALID_LEVELS.has(filter.level)) {
      all = all.filter((entry) => entry.level === filter.level);
    }
    if (filter.source && VALID_SOURCES.has(filter.source)) {
      all = all.filter((entry) => entry.source === filter.source);
    }
    const q = typeof filter.q === "string" ? filter.q.trim().toLowerCase() : "";
    if (q.length > 0) {
      all = all.filter((entry) => {
        if (entry.event.toLowerCase().includes(q)) return true;
        if (entry.message.toLowerCase().includes(q)) return true;
        if (entry.request_id && entry.request_id.toLowerCase().includes(q)) return true;
        if (entry.meta && JSON.stringify(entry.meta).toLowerCase().includes(q)) return true;
        return false;
      });
    }

    const total = all.length;
    const limit =
      typeof filter.limit === "number" && Number.isFinite(filter.limit)
        ? Math.min(500, Math.max(1, Math.floor(filter.limit)))
        : 120;
    return {
      entries: all.slice(0, limit),
      total,
      log_file: filePath,
    };
  }

  return {
    log_dir: logDir,
    currentLogFile: () => fileForDate(clock()),
    record,
    debug: (source, event, message, meta) => record({ level: "debug", source, event, message, meta }),
    info: (source, event, message, meta) => record({ level: "info", source, event, message, meta }),
    warn: (source, event, message, meta) => record({ level: "warn", source, event, message, meta }),
    error: (source, event, message, meta) => record({ level: "error", source, event, message, meta }),
    query,
  };
}
