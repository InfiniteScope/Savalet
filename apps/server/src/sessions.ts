import { randomBytes } from "node:crypto";
import { nextCreates, type FileReceipt } from "./file-follow-up.ts";
import { writeLocalState } from "./local-state.ts";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import type {
  Answer,
  AnswerUsage,
  ConversationHistoryTurn,
  EvidenceCalibration,
  EvidenceSummary,
  SessionWindow,
  TraceStep,
} from "@savalet/contracts";
import { estimateTokens, type LlmGateway, type PromptEnvelope } from "@savalet/llm-gateway";
import { redactText } from "@savalet/policy-core";
import type { ContextCompactionConfig } from "./config.ts";
import type { SavaletLogger } from "./logger.ts";

/**
 * Savalet 会话持久化与三层非破坏式上下文压缩引擎（D021）。
 *
 * 设计红线：
 * - 仅服务于已鉴权的主人（owner）会话；公开访客（guest）绝不读盘、绝不落盘；
 * - 原始消息全量持久化，压缩永远只生成非破坏式检查点（Checkpoint）与活跃上下文投影；
 * - 第 1 层（Observation Masking）：历史轮次仅保留用户提问 + 助手回答 + 紧凑引用指针，不重复塞入旧轮大段原文切片；
 * - 第 2 层（Sawtooth Checkpoint）：未达阈值前只追加不改写前缀（最大化 Prompt Cache），达阈值或手动触发时用 fast 档模型做固定 4 段结构化摘要并保留最近原文尾窗；
 * - 第 3 层（Deterministic Fallback）：fast 档模型不可用或超时时自动退化为确定性摘要 + 尾窗裁剪，绝不阻塞正常对话。
 */

/** 0 表示关闭自动上下文压缩（仅在手动点击压缩时生效）。 */
export const MIN_AUTO_COMPACT_TOKENS = 0;
export const MAX_AUTO_COMPACT_TOKENS = 2_000_000;
export const DEFAULT_AUTO_COMPACT_TOKENS = 64_000;
export const COMPACT_THRESHOLD_PRESETS: readonly number[] = [
  32_000,
  48_000,
  64_000,
  96_000,
  128_000,
];

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
/** 为系统提示词、用户画像与本轮新检索证据预留的基础估算开销。 */
const BASE_PROMPT_OVERHEAD_TOKENS = 2_400;

export interface PersistedMessage {
  /** First original message included after a folder activity boundary. */
  context_start?: number;
  /** Server-derived upper bound for local observations without source IDs. */
  source_folders?: string[];
  file_receipt?: FileReceipt;
  exclude_from_profile?: boolean;
  /** Shown in local history only. Exclude from both projection and compaction. */
  exclude_from_context?: boolean;
  id: string;
  role: "user" | "assistant";
  text: string;
  created_at: string;
  route?: string;
  route_reason?: string;
  model_tier?: string;
  reasoning?: string;
  trace?: TraceStep[];
  evidence_ids?: string[];
  evidences?: EvidenceSummary[];
  calibration?: EvidenceCalibration;
  /** 观测遮蔽后的紧凑引用指针，供后续多轮历史注入。 */
  evidence_refs?: string[];
  warnings?: string[];
  usage?: AnswerUsage;
}

export interface CompactionCheckpoint {
  checkpoint_id: string;
  created_at: string;
  mode: "auto" | "manual";
  strategy: "llm_structured" | "deterministic_fallback";
  /** 被该检查点覆盖归档的最后一条消息索引（0 基、包含）。 */
  covered_until_index: number;
  covered_turns: number;
  tokens_before: number;
  tokens_after: number;
  summary: string;
  warning?: string;
}

export interface PersistedSession {
  schema_version: "savalet.session.v1";
  session_id: string;
  title: string;
  created_at: string;
  updated_at: string;
  partition_id: string | null;
  /** 是否已归档（归档后移出主侧栏，仍可在 设置 → 存储与数据 中查看或恢复）。 */
  archived?: boolean;
  /** 单会话自定义阈值；null 表示跟随全局用户设置。 */
  auto_compact_tokens: number | null;
  messages: PersistedMessage[];
  checkpoints: CompactionCheckpoint[];
}

export interface SessionContextStats {
  active_tokens: number;
  threshold_tokens: number;
  usage_ratio: number;
  compaction_count: number;
  covered_messages: number;
  tail_messages: number;
  needs_compaction: boolean;
  latest_checkpoint?: CompactionCheckpoint;
}

export interface SessionSummaryItem {
  session_id: string;
  title: string;
  created_at: string;
  updated_at: string;
  partition_id: string | null;
  archived?: boolean;
  message_count: number;
  turn_count: number;
  active_tokens: number;
  threshold_tokens: number;
  compaction_count: number;
  preview: string;
}

export interface SessionSettings {
  auto_compact_tokens: number;
  min_tail_turns?: number;
  default_partition_id: string | null;
}

export interface SessionProjection {
  session_window: SessionWindow;
  stats: SessionContextStats;
}

export interface CompactSessionResult {
  compacted: boolean;
  reason?: string;
  checkpoint?: CompactionCheckpoint;
  stats: SessionContextStats;
  session: PersistedSession;
}

export interface SessionStoreOptions {
  /** The Rust core owns session documents when attached. Settings remain local UI state. */
  settings_only?: boolean;
  initial_session?: PersistedSession;
  sessions_dir?: string;
  persist?: boolean;
  compaction: ContextCompactionConfig;
  now?: () => Date;
  logger?: SavaletLogger;
}

export class SessionStoreError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "SessionStoreError";
    this.status = status;
    this.code = code;
  }
}

export interface SessionStore {
  /** Only the newest non-archived conversations, without projecting each context. */
  recentSessions(limit: number): (PersistedSession & { cached_sources?: ReadonlySet<string | null> })[];
  flushIndex(): void;
  getSettings(): SessionSettings;
  updateSettings(patch: Partial<SessionSettings>): SessionSettings;
  listSessions(options?: { include_archived?: boolean; only_archived?: boolean }): SessionSummaryItem[];
  getSession(sessionId: string): { session: PersistedSession; stats: SessionContextStats } | null;
  createSession(input?: {
    session_id?: string;
    title?: string;
    partition_id?: string | null;
    auto_compact_tokens?: number | null;
  }): { session: PersistedSession; stats: SessionContextStats };
  ensureSession(
    sessionId: string,
    defaults?: { partition_id?: string | null },
  ): PersistedSession;
  updateSession(
    sessionId: string,
    patch: {
      title?: string;
      partition_id?: string | null;
      archived?: boolean;
      auto_compact_tokens?: number | null;
    },
  ): { session: PersistedSession; stats: SessionContextStats };
  deleteSession(sessionId: string): boolean;
  projectContext(sessionId: string, pendingUserMessage?: string, start?: number): SessionProjection;
  recordExchange(
    sessionId: string,
    exchange: {
      /** If this turn projected an existing session, never recreate or replace it. */
      expected_created_at?: string;
      context_start?: number;
      source_folders?: string[];
      user_message: string;
      user_created_at: string;
      answer: Answer;
      partition_id?: string | null;
      route_reason?: string;
      exclude_from_profile?: boolean;
      exclude_from_context?: boolean;
    },
  ): { session: PersistedSession; stats: SessionContextStats; assistant_message_id: string };
  settleApproval(
    sessionId: string, messageId: string, callId: string, tool: string,
    status: "success" | "failed" | "cancelled", summary: string, text: string,
    file?: FileReceipt,
  ): { text: string; next_file?: { workspace_id: string; rel_path: string } } | undefined;
  compactSession(
    sessionId: string,
    options: {
      mode: "auto" | "manual";
      llm?: LlmGateway;
      force?: boolean;
    },
  ): Promise<CompactSessionResult>;
  exportMarkdown(sessionId: string): { filename: string; markdown: string };
}

export function clampAutoCompactTokens(value: unknown, fallback = DEFAULT_AUTO_COMPACT_TOKENS): number {
  const num =
    typeof value === "number" && Number.isFinite(value)
      ? Math.floor(value)
      : typeof value === "string" && /^\d+$/.test(value.trim())
        ? Number.parseInt(value.trim(), 10)
        : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.min(MAX_AUTO_COMPACT_TOKENS, Math.max(MIN_AUTO_COMPACT_TOKENS, num));
}

export function assertValidSessionId(raw: string): string {
  // ctx.session_id 在主人路径下带有 `owner:` 前缀；统一剥离以保证跨接口与 Windows 文件名一致且安全。
  const normalized = raw.trim().replace(/^owner:/i, "");
  if (!SESSION_ID_RE.test(normalized) || /^(settings|index|con|prn|aux|nul|com\d|lpt\d)$/i.test(normalized)) {
    throw new SessionStoreError(400, "INVALID_SESSION_ID", "会话 ID 格式不合法");
  }
  return normalized;
}

function generateId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

function deriveTitleFromMessage(message: string): string {
  const singleLine = redactText(message).replace(/\s+/g, " ").trim();
  if (!singleLine) return "新对话";
  return singleLine.length > 32 ? `${singleLine.slice(0, 32)}…` : singleLine;
}

/** 从回答的证据摘要中提炼紧凑、脱敏的观测遮蔽引用指针。 */
export function buildCompactEvidenceRefs(evidences?: EvidenceSummary[]): string[] {
  if (!Array.isArray(evidences) || evidences.length === 0) return [];
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const ev of evidences) {
    if (!ev || typeof ev.evidence_id !== "string") continue;
    const loc = ev.locator ?? {};
    const pathPart =
      typeof loc.path === "string" && loc.path.length > 0
        ? loc.path
        : typeof loc.url === "string" && loc.url.length > 0
          ? loc.url
          : ev.title || ev.doc_id;
    const linePart =
      typeof loc.start_line === "number"
        ? ` L${loc.start_line}-${loc.end_line ?? loc.start_line}`
        : "";
    const docPart = typeof ev.doc_id === "string" && ev.doc_id.length > 0 ? ` (${ev.doc_id})` : "";
    const label = redactText(`[${ev.evidence_id}] ${pathPart}${linePart}${docPart}`).slice(0, 140);
    if (!seen.has(label)) {
      seen.add(label);
      refs.push(label);
    }
    if (refs.length >= 8) break;
  }
  return refs;
}

function messageToHistoryTurn(msg: PersistedMessage): ConversationHistoryTurn {
  return {
    role: msg.role,
    content: msg.text,
    ...(msg.evidence_refs && msg.evidence_refs.length > 0
      ? { evidence_refs: msg.evidence_refs }
      : {}),
    created_at: msg.created_at,
  };
}

function estimateTurnTokens(turn: ConversationHistoryTurn): number {
  let total = estimateTokens(turn.content) + 6;
  if (turn.evidence_refs && turn.evidence_refs.length > 0) {
    total += estimateTokens(turn.evidence_refs.join("；")) + 8;
  }
  return total;
}

function formatTurnsForCompaction(messages: PersistedMessage[]): string {
  return messages
    .map((msg, idx) => {
      const roleLabel = msg.role === "user" ? "用户" : "助手";
      const refs =
        msg.role === "assistant" && msg.evidence_refs && msg.evidence_refs.length > 0
          ? `\n引用指针：${msg.evidence_refs.join("；")}`
          : "";
      const body =
        msg.text.length > 4000 ? `${msg.text.slice(0, 4000)}\n…[truncated]` : msg.text;
      return `[#${idx + 1} ${roleLabel}]\n${redactText(body)}${refs}`;
    })
    .join("\n\n---\n\n");
}

function buildDeterministicSummary(
  previousSummary: string,
  archivedMessages: PersistedMessage[],
): string {
  const userTopics: string[] = [];
  const docRefs = new Set<string>();
  const conclusions: string[] = [];

  for (const msg of archivedMessages) {
    if (msg.role === "user") {
      const compact = redactText(msg.text).replace(/\s+/g, " ").trim();
      if (compact) userTopics.push(`- ${compact.slice(0, 140)}`);
    } else {
      const firstLine = redactText(msg.text)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      if (firstLine) conclusions.push(`- ${firstLine.slice(0, 180)}`);
      for (const ref of msg.evidence_refs ?? []) {
        docRefs.add(ref);
      }
    }
  }

  const parts: string[] = [];
  if (previousSummary.trim().length > 0) {
    parts.push(`## 更早检查点沿用\n${previousSummary.trim().slice(0, 1800)}`);
  }
  parts.push(
    `## 当前讨论主题与目标\n${userTopics.slice(-8).join("\n") || "- （延续当前对话）"}`,
  );
  parts.push(
    `## 已确认结论与文档指针\n${conclusions.slice(-8).join("\n") || "- （见原文历史）"}${
      docRefs.size > 0 ? `\n\n涉及证据指针：\n${[...docRefs].slice(0, 16).map((r) => `- ${r}`).join("\n")}` : ""
    }`,
  );
  parts.push("## 用户偏好与明确约束\n- 严格以本轮检索原文证据为准，不编造引用。");
  parts.push("## 待继续跟进的问题\n- 结合最新尾窗对话继续回答。");
  return parts.join("\n\n");
}

const COMPACTION_SYSTEM_PROMPT = [
  "你是 Savalet 的对话上下文压缩助手。你的任务是把较早轮次的对话压缩为高密度、忠实原意的结构化检查点摘要，供后续多轮对话接续使用。",
  "严格要求：",
  "1. 只总结输入中真实出现过的讨论内容、结论与文档/证据指针，严禁编造任何未出现的文件路径、doc_id、evidence_id 或实验数字；",
  "2. 必须严格输出以下 4 个 Markdown 二级标题，语言直白紧凑、信息密度优先：",
  "   ## 当前讨论主题与目标",
  "   ## 已确认结论与文档指针",
  "   ## 用户偏好与明确约束",
  "   ## 待继续跟进的问题",
  "3. 保留具体论文名、文件名、doc_id、关键术语与用户提出过的明确格式/范围约束，避免后续重复检索或重复提问；",
  "4. 忽略客套话与冗长铺垫，总长度控制在 1500 字以内。",
].join("\n");

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = filePath.slice(0, Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\")));
  if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeLocalState(filePath, JSON.stringify(data, null, 2));
}

export function createSessionStore(options: SessionStoreOptions): SessionStore {
  const persist = options.persist !== false && typeof options.sessions_dir === "string" && options.sessions_dir.length > 0;
  const sessionsDir = options.sessions_dir ?? "";
  const clock = options.now ?? (() => new Date());
  const compactionConfig = options.compaction;
  const logger = options.logger;

  // The index is disposable. Only the session file is authoritative.
  type RecordInfo = { summary: SessionSummaryItem; threshold: number | null; stamp: string };
  const records = new Map<string, RecordInfo>();
  const bodies = new Map<string, { value: PersistedSession; bytes: number }>();
  const indexPath = join(sessionsDir, "session-summaries-v1.cache");
  let order: RecordInfo[] | undefined;
  let dirtyIndex = false;
  let bodyBytes = 0;
  let settings: SessionSettings = {
    auto_compact_tokens: clampAutoCompactTokens(
      compactionConfig.auto_compact_tokens,
      DEFAULT_AUTO_COMPACT_TOKENS,
    ),
    default_partition_id: null,
  };

  function settingsPath(): string {
    return join(sessionsDir, "settings.json");
  }

  function sessionFilePath(sessionId: string): string {
    return join(sessionsDir, `${assertValidSessionId(sessionId)}.json`);
  }

  function loadInitialDiskState(): void {
    if (!persist) return;
    mkdirSync(sessionsDir, { recursive: true });
    if (existsSync(settingsPath())) {
      try {
        const raw = JSON.parse(readFileSync(settingsPath(), "utf8")) as Record<string, unknown>;
        if (typeof raw?.auto_compact_tokens === "number") {
          settings.auto_compact_tokens = clampAutoCompactTokens(
            raw.auto_compact_tokens,
            settings.auto_compact_tokens,
          );
        }
        if (typeof raw?.default_partition_id === "string" && raw.default_partition_id.length > 0) {
          settings.default_partition_id = raw.default_partition_id;
        }
      } catch {
        // 忽略损坏的设置文件，回退默认值。
      }
    }
    if (options.settings_only) return;
    const cached = new Map<string, RecordInfo>();
    try {
      if (lstatSync(indexPath).isFile()) {
        const rows: RecordInfo[] = JSON.parse(readFileSync(indexPath, "utf8"));
        for (const row of rows) {
          if (row?.summary && typeof row.summary.updated_at === "string" &&
              typeof row.summary.title === "string" && typeof row.summary.preview === "string" &&
              typeof row.summary.active_tokens === "number" && typeof row.stamp === "string") {
            cached.set(row.summary.session_id, row);
          }
        }
      }
    } catch { /* Missing or incomplete cache. Rebuild from individual sessions. */ }
    for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json") || /^(settings|index)\.json$/i.test(entry.name)) continue;
      try {
        const id = assertValidSessionId(entry.name.slice(0, -5));
        if (entry.name !== id + ".json") continue;
        const stamp = fileStamp(id);
        const hit = cached.get(id);
        if (hit && stamp === hit.stamp) {
          records.set(id, hit);
        } else {
          const session = readBody(id);
          records.set(id, describe(session, stamp));
          dirtyIndex = true;
        }
      } catch { /* A broken document must not hide the rest of the library. */ }
    }
    if (cached.size !== records.size) dirtyIndex = true;
    flushIndex();
  }

  function fileStamp(id: string): string {
    const st = lstatSync(sessionFilePath(id), { bigint: true });
    if (!st.isFile()) throw new Error("Invalid session file");
    return [st.size, st.mtimeNs, st.ctimeNs, st.ino].join(":");
  }

  function readBody(id: string): PersistedSession {
    const parsed: PersistedSession = JSON.parse(readFileSync(sessionFilePath(id), "utf8"));
    if (parsed?.schema_version !== "savalet.session.v1" || parsed.session_id !== id ||
        !Array.isArray(parsed.messages) || typeof parsed.updated_at !== "string") {
      throw new SessionStoreError(500, "INVALID_SESSION", "会话数据无效，已保留原文件");
    }
    return {
      ...parsed,
      archived: parsed.archived === true,
      checkpoints: Array.isArray(parsed.checkpoints) ? parsed.checkpoints : [],
      partition_id: typeof parsed.partition_id === "string" ? parsed.partition_id : null,
      auto_compact_tokens: typeof parsed.auto_compact_tokens === "number"
        ? clampAutoCompactTokens(parsed.auto_compact_tokens) : null,
    };
  }

  function describe(session: PersistedSession, stamp: string): RecordInfo {
    return { summary: toSummary(session), threshold: session.auto_compact_tokens, stamp };
  }

  function flushIndex(): void {
    if (!persist || !dirtyIndex) return;
    try {
      atomicWriteJson(indexPath, [...records.values()]);
      dirtyIndex = false;
    } catch { /* A read-only cache never prevents access to valid session data. */ }
  }

  function forgetBody(id: string): void {
    bodyBytes -= bodies.get(id)?.bytes ?? 0;
    bodies.delete(id);
  }

  function retain(session: PersistedSession, record: RecordInfo): void {
    forgetBody(session.session_id);
    const bytes = persist ? Number(record.stamp.split(":", 1)[0]) : 0;
    if (bytes > 8 * 1024 * 1024) return;
    bodies.set(session.session_id, { value: session, bytes });
    bodyBytes += bytes;
    while (persist && (bodies.size > 12 || bodyBytes > 8 * 1024 * 1024)) {
      forgetBody(bodies.keys().next().value!);
    }
  }

  function loadSession(id: string, retainBody = true): PersistedSession | undefined {
    let record = records.get(id);
    if (!record) return undefined;
    const hot = bodies.get(id);
    if (hot) {
      if (retainBody) retain(hot.value, record);
      return hot.value;
    }
    const stamp = fileStamp(id);
    const session = readBody(id);
    if (stamp !== record.stamp) {
      record = describe(session, stamp);
      records.set(id, record);
      order = undefined;
      dirtyIndex = true;
    }
    if (retainBody) retain(session, record);
    return session;
  }

  function ordered(): RecordInfo[] {
    return order ??= [...records.values()].sort((a, b) => b.summary.updated_at.localeCompare(a.summary.updated_at));
  }

  loadInitialDiskState();
  if (!persist && options.initial_session) {
    const data = options.initial_session;
    saveSession({ ...data, checkpoints: Array.isArray(data.checkpoints) ? data.checkpoints : [],
      auto_compact_tokens: data.auto_compact_tokens ?? null, partition_id: data.partition_id ?? null });
  }

  function saveSession(session: PersistedSession): void {
    const id = session.session_id;
    if (persist) {
      if (!records.has(id) && existsSync(sessionFilePath(id))) {
        throw new SessionStoreError(409, "SESSION_CONFLICT", "本地已有同名会话，请检查原文件");
      }
      try { atomicWriteJson(sessionFilePath(id), session); }
      catch (error) { forgetBody(id); throw error; }
    }
    const record = describe(session, persist ? fileStamp(id) : "");
    records.set(id, record);
    order = undefined;
    dirtyIndex = true;
    retain(session, record);
  }
  function saveSettings(next: SessionSettings): void {
    if (!persist) return;
    atomicWriteJson(settingsPath(), next);
  }

  function effectiveThresholdFor(session: PersistedSession): number {
    return session.auto_compact_tokens !== null
      ? clampAutoCompactTokens(session.auto_compact_tokens, settings.auto_compact_tokens)
      : settings.auto_compact_tokens;
  }

  function computeProjection(
    session: PersistedSession,
    pendingUserMessage = "",
  ): SessionProjection {
    const threshold = effectiveThresholdFor(session);
    const latestCheckpoint =
      session.checkpoints.length > 0
        ? session.checkpoints[session.checkpoints.length - 1]
        : undefined;
    const startIdx = latestCheckpoint ? latestCheckpoint.covered_until_index + 1 : 0;
    const tailPersisted = session.messages.slice(Math.max(0, startIdx)).filter(m => !m.exclude_from_context);
    const recentMessages = tailPersisted.map(messageToHistoryTurn);

    let activeTokens = tailPersisted.length > 0 || latestCheckpoint ? BASE_PROMPT_OVERHEAD_TOKENS : 0;
    if (latestCheckpoint?.summary) {
      activeTokens += estimateTokens(latestCheckpoint.summary) + 40;
    }
    for (const turn of recentMessages) {
      activeTokens += estimateTurnTokens(turn);
    }
    if (pendingUserMessage.trim().length > 0) {
      activeTokens += estimateTokens(pendingUserMessage) + 8;
    }

    const usageRatio = threshold > 0 ? Math.min(2, Number((activeTokens / threshold).toFixed(4))) : 0;
    const minNeededForAuto = Math.max(4, compactionConfig.min_tail_turns * 2 + 2);
    const needsCompaction =
      compactionConfig.enabled &&
      threshold > 0 &&
      activeTokens >= threshold &&
      tailPersisted.length >= minNeededForAuto;

    const sessionWindow: SessionWindow = {
      recent_turns: Math.ceil(recentMessages.length / 2),
      ...(latestCheckpoint?.summary ? { summary: latestCheckpoint.summary } : {}),
      ...(recentMessages.length > 0 ? { recent_messages: recentMessages } : {}),
      estimated_tokens: activeTokens,
      auto_compact_threshold: threshold,
    };

    return {
      session_window: sessionWindow,
      stats: {
        active_tokens: activeTokens,
        threshold_tokens: threshold,
        usage_ratio: usageRatio,
        compaction_count: session.checkpoints.length,
        covered_messages: Math.min(session.messages.length, Math.max(0, startIdx)),
        tail_messages: tailPersisted.length,
        needs_compaction: needsCompaction,
        ...(latestCheckpoint ? { latest_checkpoint: latestCheckpoint } : {}),
      },
    };
  }

  function toSummary(session: PersistedSession): SessionSummaryItem {
    const { stats } = computeProjection(session);
    const lastMsg = session.messages[session.messages.length - 1];
    const previewRaw = lastMsg ? redactText(lastMsg.text).replace(/\s+/g, " ").trim() : "";
    return {
      session_id: session.session_id,
      title: session.title,
      created_at: session.created_at,
      updated_at: session.updated_at,
      partition_id: session.partition_id,
      archived: session.archived === true,
      message_count: session.messages.length,
      turn_count: session.messages.filter((m) => m.role === "user").length,
      active_tokens: stats.active_tokens,
      threshold_tokens: stats.threshold_tokens,
      compaction_count: stats.compaction_count,
      preview: previewRaw.length > 96 ? `${previewRaw.slice(0, 96)}…` : previewRaw,
    };
  }

  function ensureSession(
    sessionId: string,
    defaults: { partition_id?: string | null } = {},
  ): PersistedSession {
    const validId = assertValidSessionId(sessionId);
    const existing = loadSession(validId);
    if (existing) return existing;
    const nowIso = clock().toISOString();
    const created: PersistedSession = {
      schema_version: "savalet.session.v1",
      session_id: validId,
      title: "新对话",
      created_at: nowIso,
      updated_at: nowIso,
      partition_id: defaults.partition_id ?? null,
      auto_compact_tokens: null,
      messages: [],
      checkpoints: [],
    };
    saveSession(created);
    return created;
  }

  return {
    getSettings(): SessionSettings {
      return { ...settings };
    },

    updateSettings(patch: Partial<SessionSettings>): SessionSettings {
      const next = { ...settings };
      let dirty = false;
      if (patch.auto_compact_tokens !== undefined) {
        next.auto_compact_tokens = clampAutoCompactTokens(
          patch.auto_compact_tokens,
          settings.auto_compact_tokens,
        );
        dirty = true;
      }
      if (typeof patch.min_tail_turns === "number" && Number.isFinite(patch.min_tail_turns)) {
        next.min_tail_turns = Math.max(2, Math.min(8, Math.round(patch.min_tail_turns)));
        dirty = true;
      }
      if (patch.default_partition_id !== undefined) {
        next.default_partition_id = patch.default_partition_id || null;
        dirty = true;
      }
      if (dirty) {
        saveSettings(next);
        if (next.min_tail_turns !== undefined) compactionConfig.min_tail_turns = next.min_tail_turns;
        settings = next;
      }
      return { ...settings };
    },

    flushIndex,

    recentSessions(limit) {
      const items: PersistedSession[] = [];
      for (const { summary } of ordered()) {
        if (items.length >= limit) break;
        if (summary.archived) continue;
        try {
          const body = loadSession(summary.session_id, false);
          if (body && !body.archived) items.push(body);
        } catch { /* Skip unreadable sessions during background learning. */ }
      }
      return items;
    },

    listSessions(options) {
      const out: SessionSummaryItem[] = [];
      for (const { summary, threshold } of ordered()) {
        if (options?.only_archived ? !summary.archived : summary.archived && !options?.include_archived) continue;
        out.push({ ...summary, threshold_tokens: threshold ?? settings.auto_compact_tokens });
      }
      return out;
    },
    getSession(sessionId: string): { session: PersistedSession; stats: SessionContextStats } | null {
      const validId = assertValidSessionId(sessionId);
      const found = loadSession(validId);
      if (!found) return null;
      const { stats } = computeProjection(found);
      return { session: found, stats };
    },

    createSession(input = {}): { session: PersistedSession; stats: SessionContextStats } {
      const id = input.session_id ? assertValidSessionId(input.session_id) : generateId("sess");
      const nowIso = clock().toISOString();
      const title =
        typeof input.title === "string" && input.title.trim().length > 0
          ? redactText(input.title.trim()).slice(0, 64)
          : "新对话";
      const created: PersistedSession = {
        schema_version: "savalet.session.v1",
        session_id: id,
        title,
        created_at: nowIso,
        updated_at: nowIso,
        partition_id: typeof input.partition_id === "string" && input.partition_id.trim().length > 0
          ? input.partition_id.trim()
          : null,
        auto_compact_tokens:
          input.auto_compact_tokens !== undefined && input.auto_compact_tokens !== null
            ? clampAutoCompactTokens(input.auto_compact_tokens)
            : null,
        messages: [],
        checkpoints: [],
      };
      saveSession(created);
      const { stats } = computeProjection(created);
      return { session: created, stats };
    },

    ensureSession,

    updateSession(sessionId, patch) {
      const validId = assertValidSessionId(sessionId);
      const previous = loadSession(validId);
      if (!previous) {
        throw new SessionStoreError(404, "SESSION_NOT_FOUND", `找不到会话：${validId}`);
      }
      // Readers can still hold the cached snapshot if persistence fails.
      const existing = { ...previous };
      let onlyArchiveChanged = false;
      if (typeof patch.title === "string" && patch.title.trim().length > 0) {
        existing.title = redactText(patch.title.trim()).slice(0, 64);
      }
      if (patch.partition_id !== undefined) {
        existing.partition_id =
          typeof patch.partition_id === "string" && patch.partition_id.trim().length > 0
            ? patch.partition_id.trim()
            : null;
      }
      if (patch.auto_compact_tokens !== undefined) {
        existing.auto_compact_tokens =
          patch.auto_compact_tokens === null
            ? null
            : clampAutoCompactTokens(patch.auto_compact_tokens);
      }
      if (typeof patch.archived === "boolean") {
        existing.archived = patch.archived;
        if (
          patch.title === undefined &&
          patch.partition_id === undefined &&
          patch.auto_compact_tokens === undefined
        ) {
          onlyArchiveChanged = true;
        }
      }
      if (!onlyArchiveChanged) {
        existing.updated_at = clock().toISOString();
      }
      saveSession(existing);
      const { stats } = computeProjection(existing);
      return { session: existing, stats };
    },

    deleteSession(sessionId: string): boolean {
      const validId = assertValidSessionId(sessionId);
      if (!records.has(validId)) return false;
      if (persist) {
        const path = sessionFilePath(validId);
        if (existsSync(path)) {
          unlinkSync(path);
        }
      }
      forgetBody(validId);
      records.delete(validId);
      order = undefined;
      dirtyIndex = true;
      flushIndex();
      return true;
    },

    projectContext(sessionId: string, pendingUserMessage = "", start = 0): SessionProjection {
      const session = ensureSession(sessionId);
      if (start > 0) return computeProjection({
        ...session, messages: session.messages.slice(start), checkpoints: [],
      }, pendingUserMessage);
      return computeProjection(session, pendingUserMessage);
    },

    recordExchange(sessionId, exchange) {
      if (exchange.expected_created_at !== undefined &&
          loadSession(assertValidSessionId(sessionId))?.created_at !== exchange.expected_created_at) {
        throw new SessionStoreError(409, "SESSION_CONFLICT", "会话在回复期间已删除或替换");
      }
      const previous = ensureSession(sessionId, {
        ...(exchange.partition_id !== undefined ? { partition_id: exchange.partition_id } : {}),
      });
      const session = { ...previous };
      const assistantAt = clock().toISOString();
      const isFirstUserMessage = !session.messages.some((m) => m.role === "user");
      if (isFirstUserMessage && (session.title === "新对话" || session.title.trim().length === 0)) {
        session.title = deriveTitleFromMessage(exchange.exclude_from_context
          ? exchange.user_message.split(/\s+/u, 2).join(" ") : exchange.user_message);
      }
      if (exchange.partition_id !== undefined) {
        session.partition_id =
          typeof exchange.partition_id === "string" && exchange.partition_id.trim().length > 0
            ? exchange.partition_id.trim()
            : null;
      }

      const visibility = exchange.exclude_from_context
        ? { exclude_from_context: true, exclude_from_profile: true }
        : exchange.exclude_from_profile ? { exclude_from_profile: true } : {};
      const userMsg: PersistedMessage = {
        id: generateId("msg_u"),
        role: "user",
        text: exchange.user_message,
        ...visibility,
        created_at: exchange.user_created_at,
      };
      const evidenceRefs = buildCompactEvidenceRefs(exchange.answer.evidences);
      const assistantMsg: PersistedMessage = {
        id: generateId("msg_a"),
        role: "assistant",
        text: exchange.answer.text,
        ...(exchange.context_start ? { context_start: exchange.context_start } : {}),
        ...(exchange.source_folders ? { source_folders: exchange.source_folders } : {}),
        ...visibility,
        created_at: assistantAt,
        route: exchange.answer.route,
        ...(exchange.route_reason ? { route_reason: exchange.route_reason } : {}),
        model_tier: exchange.answer.usage.model_tier,
        ...(exchange.answer.reasoning ? { reasoning: exchange.answer.reasoning } : {}),
        ...(exchange.answer.trace && exchange.answer.trace.length > 0
          ? { trace: exchange.answer.trace }
          : {}),
        evidence_ids: exchange.answer.evidence_ids,
        ...(exchange.answer.calibration ? { calibration: exchange.answer.calibration } : {}),
        ...(exchange.answer.evidences && exchange.answer.evidences.length > 0
          ? { evidences: exchange.answer.evidences }
          : {}),
        ...(evidenceRefs.length > 0 ? { evidence_refs: evidenceRefs } : {}),
        ...(exchange.answer.warnings.length > 0 ? { warnings: exchange.answer.warnings } : {}),
        usage: exchange.answer.usage,
      };

      session.messages = [...previous.messages, userMsg, assistantMsg];
      session.updated_at = assistantAt;
      saveSession(session);
      const { stats } = computeProjection(session);
      return { session, stats, assistant_message_id: assistantMsg.id };
    },

    settleApproval(sessionId, messageId, callId, tool, status, summary, text, file) {
      const previous = loadSession(assertValidSessionId(sessionId));
      if (!previous) return;
      const index = previous.messages.findIndex(m => m.id === messageId && m.role === "assistant");
      const pending = previous.messages[index];
      if (!pending?.trace?.some(step => step.status === "pending_approval" &&
          step.tool_name === tool && step.call_id === callId)) return;
      const session = { ...previous, messages: [...previous.messages] };
      const message = { ...pending };
      session.messages[index] = message;
      const request = session.messages[index - 1];
      if (file && request?.role === "user") {
        const remaining = nextCreates(request.text, file, session.messages[index - 2]?.file_receipt);
        message.file_receipt = { ...file, ...(remaining ? { remaining } : {}) };
      }
      // Preserve earlier successful writes and any unrelated tool warnings.
      message.trace = message.trace?.map(step =>
        step.status === "pending_approval" && step.tool_name === tool && step.call_id === callId
          ? { ...step, status, result_summary: summary, preview: undefined }
          : step,
      );
      if (!message.trace?.some(step => step.status === "pending_approval")) {
        message.warnings = message.warnings?.filter(code => code !== "APPROVAL_REQUIRED");
      }
      const prompt = "操作需要人工确认后才能继续：";
      const before = message.text.startsWith(prompt) ? "" : message.text.split("\n\n" + prompt, 1)[0];
      message.text = before ? before + "\n\n" + text : text;
      session.updated_at = clock().toISOString();
      saveSession(session);
      const next = message.file_receipt?.remaining?.[0];
      return {
        text: message.text,
        ...(file && next ? { next_file: { workspace_id: file.workspace_id, rel_path: next } } : {}),
      };
    },

    async compactSession(sessionId, compactOptions): Promise<CompactSessionResult> {
      const validId = assertValidSessionId(sessionId);
      const previous = loadSession(validId);
      const version = records.get(validId);
      if (!previous) {
        throw new SessionStoreError(404, "SESSION_NOT_FOUND", `找不到会话：${validId}`);
      }
      const session = { ...previous };

      const beforeProjection = computeProjection(session);
      const threshold = beforeProjection.stats.threshold_tokens;
      const latestCheckpoint = beforeProjection.stats.latest_checkpoint;
      const prevCovered = latestCheckpoint ? latestCheckpoint.covered_until_index : -1;
      const tailStart = prevCovered + 1;
      const activeMessages = session.messages.slice(tailStart).filter(m => !m.exclude_from_context);

      if (compactOptions.mode === "auto" && !compactOptions.force && !beforeProjection.stats.needs_compaction) {
        return {
          compacted: false,
          reason: "BELOW_THRESHOLD",
          stats: beforeProjection.stats,
          session,
        };
      }

      // 计算尾窗保留边界：手动压缩最少保 1 轮（2 条），自动压缩最少保 min_tail_turns 轮（默认 4 轮 = 8 条）。
      const minKeepMessages =
        compactOptions.mode === "manual"
          ? Math.min(2, Math.max(0, activeMessages.length - 2))
          : Math.max(2, compactionConfig.min_tail_turns * 2);
      if (activeMessages.length <= minKeepMessages) {
        return {
          compacted: false,
          reason: "TOO_FEW_MESSAGES",
          stats: beforeProjection.stats,
          session,
        };
      }

      const tailBudget = Math.min(
        compactionConfig.tail_budget_tokens,
        Math.max(4_000, Math.floor(threshold * 0.25)),
      );
      let keepFromRelative = activeMessages.length;
      let keptTokens = 0;
      for (let i = activeMessages.length - 1; i >= 0; i -= 1) {
        const msg = activeMessages[i]!;
        const tokens = estimateTurnTokens(messageToHistoryTurn(msg));
        const keptCount = activeMessages.length - i;
        if (keptCount > minKeepMessages && keptTokens + tokens > tailBudget) {
          break;
        }
        keptTokens += tokens;
        keepFromRelative = i;
      }

      // 对齐到完整对话轮边界：避免把一条 user 提问和它的 assistant 回答拆开。
      if (
        keepFromRelative > 0 &&
        keepFromRelative < activeMessages.length &&
        activeMessages[keepFromRelative]?.role === "assistant"
      ) {
        keepFromRelative -= 1;
      }

      if (keepFromRelative <= 0) {
        // 如果连最新几条消息本身就超出了尾窗预算，手动压缩时强制归档至少最早的 1 轮（2 条）。
        if (compactOptions.mode === "manual" && activeMessages.length >= 4) {
          keepFromRelative = 2;
        } else if (activeMessages.length >= 4) {
          keepFromRelative = Math.max(2, activeMessages.length - minKeepMessages);
        } else {
          return {
            compacted: false,
            reason: "TOO_FEW_MESSAGES",
            stats: beforeProjection.stats,
            session,
          };
        }
      }

      const toArchive = activeMessages.slice(0, keepFromRelative);
      // Checkpoint offsets refer to the persisted list, including local-only
      // pairs interleaved with the turns visible to the summarizer.
      const newCoveredUntilIndex = session.messages.indexOf(toArchive.at(-1)!, tailStart);
      const previousSummary = latestCheckpoint?.summary ?? "";

      let summaryText = "";
      let strategy: CompactionCheckpoint["strategy"] = "deterministic_fallback";
      let warning: string | undefined;

      if (compactOptions.llm) {
        const envelope: PromptEnvelope = {
          stable_prefix: [COMPACTION_SYSTEM_PROMPT],
          dynamic_suffix: [
            ...(previousSummary
              ? [`【此前检查点摘要（需整合保留关键事实与约束）】\n${previousSummary}`]
              : []),
            `【本次待压缩归档的对话轮次（共 ${toArchive.length} 条消息）】\n${formatTurnsForCompaction(toArchive)}`,
            "请输出整合后的 4 段结构化检查点摘要。",
          ],
        };
        try {
          const response = await compactOptions.llm.generate(
            envelope,
            {
              model_tier: "fast",
              max_steps: 1,
              max_input_tokens: Math.max(128_000, threshold * 2),
              max_output_tokens: compactionConfig.max_summary_tokens,
              timeout_ms: 45_000,
            },
            { temperature: 0.2, local_qwen_output: "text" },
          );
          const cleaned = redactText(response.text ?? "").trim();
          if (cleaned.length >= 30) {
            summaryText = cleaned;
            strategy = "llm_structured";
          } else {
            warning = "摘要模型返回内容过短，已使用确定性摘要兜底";
          }
        } catch (err) {
          warning = `摘要模型调用失败，已使用确定性摘要兜底：${err instanceof Error ? err.message : String(err)}`;
        }
      } else {
        warning = "未配置 LLM 网关，已使用确定性摘要兜底";
      }

      if (!summaryText) {
        summaryText = buildDeterministicSummary(previousSummary, toArchive);
        strategy = "deterministic_fallback";
      }

      const nowIso = clock().toISOString();
      // 异步压缩恢复前检查会话是否已被删除或替换，避免把已删除会话“复活”写回内存与磁盘。
      if (records.get(validId) !== version) {
        if (records.has(validId)) throw new SessionStoreError(409, "SESSION_CONFLICT", "会话在压缩期间已更新，请重试");
        throw new SessionStoreError(404, "SESSION_NOT_FOUND", `会话在压缩期间已被删除：${validId}`);
      }
      const tentativeCheckpoint: CompactionCheckpoint = {
        checkpoint_id: generateId("chk"),
        created_at: nowIso,
        mode: compactOptions.mode,
        strategy,
        covered_until_index: newCoveredUntilIndex,
        covered_turns: Math.max(1, Math.ceil(toArchive.length / 2)),
        tokens_before: beforeProjection.stats.active_tokens,
        tokens_after: 0,
        summary: summaryText,
        ...(warning ? { warning } : {}),
      };

      session.checkpoints = [...previous.checkpoints, tentativeCheckpoint];
      const afterProjection = computeProjection(session);
      tentativeCheckpoint.tokens_after = afterProjection.stats.active_tokens;
      session.updated_at = nowIso;
      saveSession(session);

      logger?.info("server", "session_compacted", `会话已压缩：${session.title}`, {
        session_id: session.session_id,
        mode: compactOptions.mode,
        strategy,
        tokens_before: tentativeCheckpoint.tokens_before,
        tokens_after: tentativeCheckpoint.tokens_after,
        covered_turns: tentativeCheckpoint.covered_turns,
        ...(warning ? { warning } : {}),
      });

      return {
        compacted: true,
        checkpoint: tentativeCheckpoint,
        stats: afterProjection.stats,
        session,
      };
    },

    exportMarkdown(sessionId: string): { filename: string; markdown: string } {
      const validId = assertValidSessionId(sessionId);
      const session = loadSession(validId);
      if (!session) {
        throw new SessionStoreError(404, "SESSION_NOT_FOUND", `找不到会话：${validId}`);
      }
      const lines: string[] = [
        `# ${session.title}`,
        "",
        `- 会话 ID：\`${session.session_id}\``,
        `- 创建时间：${session.created_at}`,
        `- 更新时间：${session.updated_at}`,
        `- 消息数：${session.messages.length}（检查点压缩：${session.checkpoints.length} 次）`,
        "",
      ];
      const checkpointsByIdx = new Map<number, CompactionCheckpoint>();
      for (const chk of session.checkpoints) {
        checkpointsByIdx.set(chk.covered_until_index, chk);
      }

      session.messages.forEach((msg, index) => {
        lines.push(`## ${msg.role === "user" ? "用户" : "Savalet"} (${msg.created_at})`);
        lines.push("");
        lines.push(msg.text);
        if (msg.evidence_refs && msg.evidence_refs.length > 0) {
          lines.push("");
          lines.push(`> 引用来源：${msg.evidence_refs.join("；")}`);
        }
        lines.push("");

        const chk = checkpointsByIdx.get(index);
        if (chk) {
          lines.push(
            `> --- 上下文压缩检查点（${chk.mode === "auto" ? "自动" : "手动"} · ${chk.tokens_before} → ${chk.tokens_after} tokens）---`,
          );
          lines.push("");
        }
      });

      const safeTitle = session.title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 40) || session.session_id;
      return {
        filename: `${safeTitle}.md`,
        markdown: lines.join("\n"),
      };
    },
  };
}
