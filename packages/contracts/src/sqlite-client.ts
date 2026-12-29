import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { orderedCatalogSnapshot } from "./catalog-snapshot.ts";
import { numberVariant, uniqueSpelling } from "./spelling.ts";
import { embeddingQuotaError, embeddingSpaceId, prepareEmbeddingInput, validDimensions, validEmbedding } from "./embedding.ts";
import { createHttpSavaletdClient, IpcClientError } from "./http-client.ts";
import { sourcePath } from "./source-reference.ts";
import {
  applyCachedOutlineSummaries,
  buildDocumentOutline,
  resolveDocumentOutline,
  type CachedOutlineSummary,
} from "./outline.ts";
import type {
  CatalogCount,
  CatalogListParams,
  CatalogListResult,
  ChangeRecord,
  ChangeType,
  ChangesRecentParams,
  ChangesRecentResult,
  Evidence,
  EvidenceSourceType,
  FileRecord,
  HealthResult,
  IndexOutlineParams,
  IndexOutlineResult,
  IndexSearchParams,
  IndexSearchResult,
  IndexSliceParams,
  IndexSliceResult,
  IndexState,
  ProcessingDepth,
  SavaletdClient,
  SearchDiagnostics,
  SearchMode,
  SecurityCheckPathParams,
  SecurityCheckPathResult,
  WorkspaceScanParams,
  WorkspaceScanResult,
} from "./types.ts";

/**
 * 无守护进程（Daemonless）只读 SQLite 客户端与自动降级包装器。
 *
 * 设计目标：
 * - 当本地 `savaletd` 未启动时，外部 Agent（MCP stdio 或 `savalet brief` CLI）仍可直接以
 *   `{ readOnly: true }` 打开本地 `savalet.sqlite` 完成毫秒级混合/词法检索与切片取证；
 * - 严格保持与 Rust `savalet-index` 一致的 CJK FTS5 词法化、渐进降级（AND -> 强词项 OR -> 二元组 OR）、
 *   RRF 融合、单文档块上限与相邻分块去重拼接；
 * - 安全红线不退让：只读打开 SQLite、每次查询硬校验 `visible_scopes`、切片仅读取 SQLite 内已入库
 *   的 `parsed_documents` 或 `chunks`（绝不绕过 Rust `savalet-security` 擅自读宿主机磁盘）；
 *   所有扫描/写盘/路径放行请求仍要求真实 `savaletd` 运行。
 */

export interface SqliteEmbeddingEndpoint {
  /** 本机 Ollama（`/api/embed` 或 `/v1/embeddings`）或 OpenAI 兼容 `/embeddings` 地址。 */
  url: string;
  model: string;
  /** Local vector space identity only. Never send this field to the model. */
  weights_revision?: string;
  dimensions?: number;
  api_key?: string;
  /** 单次查询向量化超时，默认 1500ms；超时平滑降级纯词法，不阻塞主链路。 */
  timeout_ms?: number;
}

export interface SqliteReadonlyClientOptions {
  sqlite_path: string;
  /** 可选查询向量化配置；未提供或不可达时自动平滑退化为纯 FTS5 词法检索。 */
  embedding?: SqliteEmbeddingEndpoint | null;
  /** 单次切片最大行数，与 Rust `DEFAULT_MAX_SLICE_LINES` 对齐（默认 200）。 */
  max_slice_lines?: number;
  /** 单测可注入 fetch。 */
  fetch_impl?: typeof fetch;
}

export type ResilientClientMode = "daemon" | "sqlite_readonly" | "none";

export interface ResilientSavaletdClient extends SavaletdClient {
  /** 最近一次成功读操作实际走的后端通道（`daemon` 或 `sqlite_readonly`）。 */
  lastMode(): ResilientClientMode;
}

export interface ResilientSavaletdClientOptions {
  /** 优先尝试的常驻 `savaletd` IPC 客户端（可传入实例或 URL 字符串）。 */
  http_client?: SavaletdClient;
  ipc_endpoint?: string;
  /** IPC 探测超时（毫秒），默认 2500ms；回环端口关闭时 `ECONNREFUSED` 仅需数毫秒即切入离线直读。 */
  http_timeout_ms?: number;
  sqlite_path: string;
  embedding?: SqliteEmbeddingEndpoint | null;
  /** 守护进程不可达后的短暂冷却时间（毫秒），默认 5000ms；冷却结束后会自动重新探测。 */
  daemon_retry_ms?: number;
  fetch_impl?: typeof fetch;
  now?: () => number;
}

// A refresh may keep serving an unchanged snapshot until its atomic replacement.
const CURRENT_CHUNK = `f.content_hash = c.content_hash AND f.workspace_id = c.workspace_id
    AND f.rel_path = c.rel_path AND f.doc_id = c.doc_id
    AND (f.index_state = 'indexed' OR (f.index_state = 'pending' AND f.indexed_at IS NOT NULL))`;
const RRF_K = 60.0;
const DENSE_VECTOR_MIN_COSINE = 0.28;
const DEFAULT_MAX_SLICE_LINES = 200;
const MAX_SIDE_CHARS = 2400;

const CN_STOP_PHRASES = [
  "有哪些", "有什么", "怎么做", "怎么用", "是什么", "能不能", "是不是", "为什么",
  "该如何", "怎么", "怎样", "如何", "什么", "很多", "大量", "里面", "里的", "里有",
  "以及", "或者", "可以", "应该", "帮我", "请问", "一下", "这个", "那个", "进行",
  "关于", "一个", "一些", "比较", "非常", "是否", "用于", "的话", "还是", "但是",
  "而且", "并且", "如果", "然后", "通过", "使用", "其中",
] as const;

const EN_STOP_WORDS = new Set([
  "the", "a", "an", "of", "in", "to", "for", "and", "or", "is", "are", "was", "were",
  "be", "been", "how", "what", "why", "where", "when", "with", "on", "at", "by", "from",
  "can", "does", "do", "this", "that", "these", "those", "into", "about",
]);

const CN_STOP_CHARS = new Set(
  "的了吗呢啊吧呀哦嘛里把被给让很都也挺咱您谁哪啥咋么哈该和与或跟及在找有多是",
);

const VALID_DEPTHS = new Set<ProcessingDepth>([
  "catalog-only",
  "metadata",
  "deep-index",
  "code-aware",
  "manifest-only",
]);

const VALID_INDEX_STATES = new Set<IndexState>([
  "pending",
  "indexed",
  "skipped",
  "failed",
  "deleted",
]);

const VALID_CHANGE_TYPES = new Set<ChangeType>([
  "added",
  "modified",
  "renamed",
  "deleted",
]);

function isCjk(codePoint: number): boolean {
  return (
    (codePoint >= 0x3040 && codePoint <= 0x30ff) ||
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff)
  );
}

function isWordChar(ch: string): boolean {
  return /[\p{L}\p{N}_]/u.test(ch);
}

function cjkPhraseFts(segment: string): string {
  const chars = [...segment];
  return `"${chars.join(" ")}"`;
}

function splitCjkSegments(chars: readonly string[]): string[] {
  let masked = chars.join("");
  for (const phrase of CN_STOP_PHRASES) {
    if (masked.includes(phrase)) {
      masked = masked.split(phrase).join(" ");
    }
  }
  const segments: string[] = [];
  let cur = "";
  for (const ch of masked) {
    if (/\s/.test(ch) || CN_STOP_CHARS.has(ch)) {
      if (cur.length > 0) {
        segments.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) segments.push(cur);
  return segments;
}

/** 与 Rust `savalet-index::build_fts_query` 对齐：第一阶段精确短语 AND。 */
export function buildSqliteFtsQuery(query: string): string | null {
  const terms: string[] = [];
  let word = "";
  let cjkRun: string[] = [];

  const flushWord = () => {
    if (word.length > 0) {
      terms.push(`"${word}"`);
      word = "";
    }
  };
  const flushCjk = () => {
    if (cjkRun.length > 0) {
      terms.push(`"${cjkRun.join(" ")}"`);
      cjkRun = [];
    }
  };

  for (const ch of query) {
    const cp = ch.codePointAt(0) ?? 0;
    if (isCjk(cp)) {
      flushWord();
      cjkRun.push(ch);
    } else if (isWordChar(ch)) {
      flushCjk();
      word += ch.toLowerCase();
    } else {
      flushWord();
      flushCjk();
    }
  }
  flushWord();
  flushCjk();

  return terms.length > 0 ? terms.join(" AND ") : null;
}

export interface RelaxedSqliteFtsQuery {
  strong_fts_expr: string | null;
  fts_expr: string;
  match_terms: string[];
  strong_terms: string[];
}

/** 与 Rust `savalet-index::build_fts_relaxed_query` 对齐：渐进降级 OR 词法检索。 */
export function buildSqliteRelaxedFtsQuery(query: string): RelaxedSqliteFtsQuery | null {
  const strongFtsTerms: string[] = [];
  const ftsTerms: string[] = [];
  const matchTerms: string[] = [];
  const strongTerms: string[] = [];

  const pushUnique = (list: string[], item: string) => {
    if (item.length > 0 && !list.includes(item)) list.push(item);
  };
  const isPureDigits = (s: string) => /^[0-9]+$/.test(s);

  let word = "";
  let cjkRun: string[] = [];

  const flushAscii = () => {
    if (word.length === 0) return;
    const token = word;
    word = "";
    if (token.length >= 2 && !EN_STOP_WORDS.has(token)) {
      const quoted = `"${token}"`;
      if (!isPureDigits(token)) pushUnique(strongFtsTerms, quoted);
      pushUnique(ftsTerms, quoted);
      pushUnique(matchTerms, token);
      pushUnique(strongTerms, token);
    }
  };

  const flushCjk = () => {
    if (cjkRun.length === 0) return;
    const segments = splitCjkSegments(cjkRun);
    cjkRun = [];
    for (const seg of segments) {
      const chars = [...seg];
      if (chars.length < 2) continue;
      if (chars.length <= 5) {
        const expr = cjkPhraseFts(seg);
        pushUnique(strongFtsTerms, expr);
        pushUnique(ftsTerms, expr);
        pushUnique(matchTerms, seg);
        pushUnique(strongTerms, seg);
      }
      if (chars.length >= 3) {
        for (let i = 0; i + 1 < chars.length; i += 1) {
          const bigram = `${chars[i]}${chars[i + 1]}`;
          pushUnique(ftsTerms, cjkPhraseFts(bigram));
          pushUnique(matchTerms, bigram);
        }
      }
    }
  };

  for (const ch of query) {
    const cp = ch.codePointAt(0) ?? 0;
    if (isCjk(cp)) {
      flushAscii();
      cjkRun.push(ch);
    } else if (isWordChar(ch)) {
      flushCjk();
      word += ch.toLowerCase();
    } else {
      flushAscii();
      flushCjk();
    }
  }
  flushAscii();
  flushCjk();

  if (ftsTerms.length === 0) {
    const fallback = buildSqliteFtsQuery(query);
    if (!fallback) return null;
    pushUnique(ftsTerms, fallback);
  }

  if (matchTerms.length <= 2 && /^[A-Za-z\s]+$/.test(query)) {
    for (const term of matchTerms) {
      const other = numberVariant(term);
      if (!other) continue;
      pushUnique(strongFtsTerms, '"' + other + '"');
      pushUnique(ftsTerms, '"' + other + '"');
    }
  }
  strongFtsTerms.sort((a, b) => b.length - a.length);
  const limitedStrong = strongFtsTerms.slice(0, 8);
  const limitedFts = ftsTerms.slice(0, 14);

  return {
    strong_fts_expr: limitedStrong.length > 0 ? limitedStrong.join(" OR ") : null,
    fts_expr: limitedFts.join(" OR "),
    match_terms: matchTerms,
    strong_terms: strongTerms,
  };
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function normalizeScopes(scopes: unknown): string[] {
  if (!Array.isArray(scopes)) return [];
  const unique: string[] = [];
  for (const scope of scopes) {
    if (typeof scope === "string" && scope.length > 0 && !unique.includes(scope)) {
      unique.push(scope);
    }
  }
  return unique;
}

function sourceTypeForPath(relPath: string): EvidenceSourceType {
  const lower = relPath.replace(/\\/g, "/").toLowerCase();
  const ext = lower.includes(".") ? lower.slice(lower.lastIndexOf(".") + 1) : "";
  if (
    [
      "ts", "tsx", "js", "jsx", "mjs", "cjs", "rs", "py", "go", "java", "kt", "c", "cc", "cpp",
      "h", "hpp", "cs", "rb", "php", "sh", "ps1", "sql", "yaml", "yml", "toml", "json", "css",
      "scss", "html", "vue", "svelte",
    ].includes(ext)
  ) {
    return "code";
  }
  if (lower.includes("/notes/") || lower.startsWith("notes/")) return "note";
  return "article";
}

function evidenceIdForChunk(chunkId: number, contentHash: string): string {
  const short = contentHash.replace(/^blake3:/, "").slice(0, 8) || "00000000";
  return `ev_${chunkId}_${short}`;
}

function evidenceIdForSlice(
  docId: string,
  startLine: number,
  endLine: number,
  contentHash: string,
): string {
  const digest = createHash("sha256")
    .update(`${docId}:${startLine}:${endLine}:${contentHash}`)
    .digest("hex")
    .slice(0, 12);
  return `ev_slice_${digest}`;
}

function chunkQualityWeight(relPath: string, text: string, query: string): number {
  const lowerPath = relPath.replace(/\\/g, "/").toLowerCase();
  const lowerQuery = query.toLowerCase();
  const wantsTests =
    lowerQuery.includes("test") ||
    lowerQuery.includes("spec") ||
    lowerQuery.includes("benchmark") ||
    lowerQuery.includes("eval") ||
    query.includes("测试");

  if (
    lowerPath.includes("/.idea/") ||
    lowerPath.startsWith(".idea/") ||
    lowerPath.includes("/.vscode/") ||
    lowerPath.startsWith(".vscode/") ||
    lowerPath.endsWith("pnpm-lock.yaml") ||
    lowerPath.endsWith("package-lock.json") ||
    lowerPath.endsWith("cargo.lock")
  ) {
    return 0.25;
  }

  if (
    !wantsTests &&
    (lowerPath.includes(".test.") ||
      lowerPath.includes(".spec.") ||
      lowerPath.includes("/__tests__/") ||
      lowerPath.includes("/eval/datasets/") ||
      lowerPath.endsWith("benchmark-v1.json") ||
      text.includes("#[test]") ||
      text.includes("#[cfg(test)]"))
  ) {
    return 0.4;
  }

  return 1.0;
}

function blobToFloat32Array(blob: unknown): Float32Array | null {
  if (!(blob instanceof Uint8Array)) return null;
  if (blob.byteLength === 0 || blob.byteLength % 4 !== 0) return null;
  const aligned =
    blob.byteOffset % 4 === 0
      ? new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4)
      : new Float32Array(blob.slice().buffer);
  return aligned;
}

function cosineSimilarity(a: Float32Array, normA: number, b: Float32Array): number {
  let dot = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normB += vb * vb;
  }
  const denom = normA * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

async function fetchQueryEmbedding(
  endpoint: SqliteEmbeddingEndpoint,
  query: string,
  fetchImpl: typeof fetch,
): Promise<Float32Array | null> {
  const timeoutMs =
    typeof endpoint.timeout_ms === "number" && endpoint.timeout_ms > 0
      ? endpoint.timeout_ms
      : 1500;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (endpoint.api_key && endpoint.api_key.trim().length > 0) {
      headers.authorization = `Bearer ${endpoint.api_key.trim()}`;
    }
    const isOllamaNative = /\/api\/embed(?:dings)?\/?$/i.test(new URL(endpoint.url).pathname);
    const input = prepareEmbeddingInput(query, "query", endpoint.model);
    const post = (dimensions?: number) => fetchImpl(endpoint.url, {
      method: "POST",
      redirect: "error",
      headers,
      body: JSON.stringify({ model: endpoint.model, input: isOllamaNative ? [input] : input, dimensions }),
      signal: controller.signal,
    });
    const dimensions = isOllamaNative ? undefined : endpoint.dimensions;
    let response = await post(dimensions);
    if (dimensions && (response.status === 400 || response.status === 422)) {
      const reason = await response.text().catch(() => "");
      if (controller.signal.aborted || embeddingQuotaError(reason)) return null;
      response = await post();
    }
    if (!response.ok) return null;
    const payload = (await response.json()) as Record<string, unknown>;
    let rawVec: unknown = null;
    if (Array.isArray(payload.embeddings) && payload.embeddings.length === 1) {
      rawVec = payload.embeddings[0];
    } else if (Array.isArray(payload.embedding)) {
      rawVec = payload.embedding;
    } else if (Array.isArray(payload.data) && payload.data.length === 1 && payload.data[0] &&
        (payload.data[0].index === undefined || payload.data[0].index === 0)) {
      rawVec = (payload.data[0] as Record<string, unknown>).embedding;
    }
    return validEmbedding(rawVec, endpoint.dimensions) ? new Float32Array(rawVec) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

interface ChunkRow {
  chunk_id: number;
  chunk_index: number;
  doc_id: string;
  start_line: number;
  end_line: number;
  title: string;
  text: string;
  rel_path: string;
  workspace_id: string;
  content_hash: string;
  visibility: string;
  file_id: string;
  heading: string;
}

interface AdjacentContext {
  before?: string;
  after?: string;
  start_line: number;
  end_line: number;
}

function asChunkRow(row: Record<string, unknown>): ChunkRow {
  return {
    chunk_id: Number(row.id ?? 0),
    chunk_index: Number(row.chunk_index ?? 0),
    doc_id: String(row.doc_id ?? ""),
    start_line: Math.max(1, Number(row.start_line ?? 1)),
    end_line: Math.max(1, Number(row.end_line ?? 1)),
    title: String(row.title ?? ""),
    text: String(row.text ?? ""),
    rel_path: String(row.rel_path ?? ""),
    workspace_id: String(row.workspace_id ?? ""),
    content_hash: String(row.content_hash ?? ""),
    visibility: String(row.visibility ?? ""),
    file_id: String(row.file_id ?? ""),
    heading: String(row.heading ?? ""),
  };
}

// Keep the offline path aligned with savalet-index::store. No duplicated
// parent text or additional embedding request. Coverage is a set, not a sum.
function parentKey(chunk: ChunkRow): string {
  return JSON.stringify([chunk.workspace_id, chunk.visibility, chunk.file_id, chunk.content_hash,
    chunk.heading.trim() || Math.floor(chunk.chunk_index / 8)]);
}

function parentSupport(chunks: ChunkRow[], terms: string[], bigrams: boolean): Map<number, number> {
  const selected = terms.slice(0, bigrams ? 14 : 8);
  const parents = new Map<string, Set<string>>();
  const masks = chunks.map(chunk => {
    const text = chunk.text.toLowerCase();
    const key = parentKey(chunk);
    const matches = selected.filter(t => text.includes(t));
    const pool = parents.get(key) ?? new Set<string>();
    for (const term of matches) pool.add(term);
    parents.set(key, pool);
    return { id: chunk.chunk_id, count: matches.length, pool };
  });
  const result = new Map<number, number>();
  for (const { id, count, pool } of masks) {
    const supported = bigrams
      ? count >= 2 && pool.size * 5 >= terms.length * 3
      : count > 0 && pool.size * 2 >= selected.length;
    if (supported && pool.size > count) result.set(id, pool.size);
  }
  return result;
}

function trimBeforeLines(
  lines: Array<[number, string]>,
  anchorStart: number,
  maxChars: number,
): { text?: string; startLine: number } {
  if (lines.length === 0) return { startLine: anchorStart };
  const keptRev: Array<[number, string]> = [];
  let chars = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const item = lines[i]!;
    const add = item[1].length + (keptRev.length > 0 ? 1 : 0);
    if (keptRev.length > 0 && chars + add > maxChars) break;
    chars += add;
    keptRev.push(item);
  }
  keptRev.reverse();
  const firstLine = keptRev[0]?.[0] ?? anchorStart;
  const text = keptRev.map(([, line]) => line).join("\n");
  if (text.trim().length === 0) return { startLine: anchorStart };
  return { text, startLine: Math.min(firstLine, anchorStart) };
}

function trimAfterLines(
  lines: Array<[number, string]>,
  anchorEnd: number,
  maxChars: number,
): { text?: string; endLine: number } {
  if (lines.length === 0) return { endLine: anchorEnd };
  const kept: Array<[number, string]> = [];
  let chars = 0;
  for (const item of lines) {
    const add = item[1].length + (kept.length > 0 ? 1 : 0);
    if (kept.length > 0 && chars + add > maxChars) break;
    chars += add;
    kept.push(item);
  }
  const lastLine = kept[kept.length - 1]?.[0] ?? anchorEnd;
  const text = kept.map(([, line]) => line).join("\n");
  if (text.trim().length === 0) return { endLine: anchorEnd };
  return { text, endLine: Math.max(lastLine, anchorEnd) };
}

function loadAdjacentContext(
  db: DatabaseSync,
  anchors: readonly ChunkRow[],
  radius: number,
): Map<number, AdjacentContext> {
  const out = new Map<number, AdjacentContext>();
  if (anchors.length === 0 || radius <= 0) return out;

  // 与 Rust 的 load_adjacent_context 保持一致。按复合索引从命中块两端
  // 各读至多 radius 块，兼容旧库中有重复或缺号的 chunk_index。
  const requested = anchors.map(() => "(?, ?, ?, ?, ?)").join(",");
  const values = anchors.flatMap(a => [a.chunk_id, a.file_id, a.content_hash, a.workspace_id, a.visibility]);
  const rows = db.prepare(
    `WITH requested(chunk_id, file_id, content_hash, workspace_id, visibility) AS (VALUES ${requested}),
     anchors AS (
       SELECT c.id, c.file_id, c.chunk_index, c.content_hash, c.workspace_id
       FROM requested r JOIN chunks c ON c.id = r.chunk_id JOIN files f ON f.file_id = c.file_id
       WHERE c.file_id = r.file_id AND c.content_hash = r.content_hash AND c.workspace_id = r.workspace_id
         AND f.workspace_id = r.workspace_id AND f.content_hash = r.content_hash
         AND f.visibility = r.visibility AND ${CURRENT_CHUNK} AND ${activeWorkspace(db, "f.")}
     )
     SELECT a.id AS anchor_id, n.id, n.start_line, n.text
     FROM anchors a CROSS JOIN chunks n
     WHERE n.id IN (
       SELECT id FROM (
         SELECT id FROM chunks WHERE file_id = a.file_id AND (chunk_index, id) < (a.chunk_index, a.id)
         ORDER BY chunk_index DESC, id DESC LIMIT ?
       )
       UNION ALL SELECT a.id
       UNION ALL SELECT id FROM (
         SELECT id FROM chunks WHERE file_id = a.file_id AND (chunk_index, id) > (a.chunk_index, a.id)
         ORDER BY chunk_index, id LIMIT ?
       )
     ) AND n.content_hash = a.content_hash AND n.workspace_id = a.workspace_id
     ORDER BY a.id, n.chunk_index, n.id`,
  ).all(...values, radius, radius) as Array<Record<string, unknown>>;

  const neighbors = new Map<number, Array<{ chunk_id: number; start_line: number; text: string }>>();
  for (const row of rows) {
    const anchorId = Number(row.anchor_id);
    const list = neighbors.get(anchorId) ?? [];
    list.push({
      chunk_id: Number(row.id),
      start_line: Math.max(1, Number(row.start_line ?? 1)),
      text: String(row.text ?? ""),
    });
    neighbors.set(anchorId, list);
  }

  for (const anchor of anchors) {
    const list = neighbors.get(anchor.chunk_id);
    if (!list) continue;
    const pos = list.findIndex((c) => c.chunk_id === anchor.chunk_id);
    if (pos < 0) continue;

    const beforeStart = Math.max(0, pos - radius);
    const beforeLines: Array<[number, string]> = [];
    let lastEmitted = 0;
    for (let i = beforeStart; i < pos; i += 1) {
      const neighbor = list[i]!;
      const split = neighbor.text.split(/\r?\n/);
      for (let offset = 0; offset < split.length; offset += 1) {
        const lineNo = neighbor.start_line + offset;
        if (lineNo <= lastEmitted || lineNo >= anchor.start_line) continue;
        lastEmitted = lineNo;
        beforeLines.push([lineNo, split[offset]!]);
      }
    }
    const before = trimBeforeLines(beforeLines, anchor.start_line, MAX_SIDE_CHARS);

    const afterEnd = Math.min(list.length, pos + 1 + radius);
    const afterLines: Array<[number, string]> = [];
    let afterLastEmitted = anchor.end_line;
    for (let i = pos + 1; i < afterEnd; i += 1) {
      const neighbor = list[i]!;
      const split = neighbor.text.split(/\r?\n/);
      for (let offset = 0; offset < split.length; offset += 1) {
        const lineNo = neighbor.start_line + offset;
        if (lineNo <= afterLastEmitted) continue;
        afterLastEmitted = lineNo;
        afterLines.push([lineNo, split[offset]!]);
      }
    }
    const after = trimAfterLines(afterLines, anchor.end_line, MAX_SIDE_CHARS);

    out.set(anchor.chunk_id, {
      ...(before.text !== undefined ? { before: before.text } : {}),
      ...(after.text !== undefined ? { after: after.text } : {}),
      start_line: before.startLine,
      end_line: after.endLine,
    });
  }
  return out;
}

function samePassage(a: ChunkRow, ctx: AdjacentContext, b: ChunkRow, other: AdjacentContext): boolean {
  if (a.file_id !== b.file_id || a.content_hash !== b.content_hash || (!ctx.before && !ctx.after) ||
      ctx.start_line !== other.start_line || ctx.end_line !== other.end_line) return false;
  const lines = (chunk: ChunkRow, window: AdjacentContext) =>
    [window.before, chunk.text, window.after]
      .filter((part): part is string => part !== undefined)
      .map(part => part.replaceAll("\r\n", "\n").replace(/\n$/, ""))
      .join("\n");
  return lines(a, ctx) === lines(b, other);
}

function asFileRecord(row: Record<string, unknown>): FileRecord {
  const depth = String(row.processing_depth ?? "deep-index") as ProcessingDepth;
  const state = String(row.index_state ?? "indexed") as IndexState;
  return {
    file_id: String(row.file_id ?? ""),
    doc_id: String(row.doc_id ?? ""),
    workspace_id: String(row.workspace_id ?? ""),
    rel_path: String(row.rel_path ?? ""),
    mime: String(row.mime ?? "text/plain"),
    size_bytes: Math.max(0, Number(row.size_bytes ?? 0)),
    content_hash: String(row.content_hash ?? ""),
    processing_depth: VALID_DEPTHS.has(depth) ? depth : "deep-index",
    visibility: String(row.visibility ?? ""),
    index_state: VALID_INDEX_STATES.has(state) ? state : "indexed",
    source_updated_at:
      typeof row.source_updated_at === "string" ? row.source_updated_at : null,
    indexed_at: typeof row.indexed_at === "string" ? row.indexed_at : null,
    error_message: typeof row.error_message === "string" ? row.error_message : null,
  };
}

function asChangeRecord(row: Record<string, unknown>): ChangeRecord {
  const changeType = String(row.change_type ?? "modified") as ChangeType;
  return {
    change_id: String(row.change_id ?? ""),
    workspace_id: String(row.workspace_id ?? ""),
    file_id: String(row.file_id ?? ""),
    rel_path: String(row.rel_path ?? ""),
    change_type: VALID_CHANGE_TYPES.has(changeType) ? changeType : "modified",
    old_hash: typeof row.old_hash === "string" ? row.old_hash : null,
    new_hash: typeof row.new_hash === "string" ? row.new_hash : null,
    source_time: typeof row.source_time === "string" ? row.source_time : null,
    detected_at: String(row.detected_at ?? ""),
    visibility: String(row.visibility ?? ""),
  };
}

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?")
    .get(name) as { ok?: number } | undefined;
  return row?.ok === 1;
}

// Early indexes have no activity table. Consult the current DB on every read,
// including both sides of any asynchronous embedding request. Never cache grants.
function activeWorkspace(db: DatabaseSync, prefix: "" | "f." = "") {
  return tableExists(db, "workspace_activity")
    ? prefix + "workspace_id NOT IN (SELECT workspace_id FROM workspace_activity WHERE frozen = 1)"
    : "1";
}

// Pre-heading indexes can still be queried by text. Never synthesize a missing
// authorization, identity, visibility or version column.
function chunkSchema(db: DatabaseSync) {
  const fields = new Set(db.prepare("PRAGMA table_info(chunks)").all().map(row => row.name));
  const ordered = fields.has("chunk_index");
  return {
    ordered,
    projection: (fields.has("heading") ? "COALESCE(c.heading, '')" : "''") + " AS heading, " +
      (ordered ? "c.chunk_index" : "c.id AS chunk_index"),
    order: ordered ? "chunk_index, id" : "id",
  };
}

/**
 * 创建直接读取本地 `savalet.sqlite` 的严格只读客户端。
 * 每次查询独立打开并关闭只读连接，绝不长期持有 Windows 文件锁。
 */
export function createSqliteReadonlySavaletdClient(
  options: SqliteReadonlyClientOptions,
): SavaletdClient {
  const sqlitePath = options.sqlite_path;
  const maxSliceLines =
    typeof options.max_slice_lines === "number" && options.max_slice_lines > 0
      ? Math.floor(options.max_slice_lines)
      : DEFAULT_MAX_SLICE_LINES;
  const fetchImpl = options.fetch_impl ?? globalThis.fetch;

  function withDb<T>(fn: (db: DatabaseSync) => T): T {
    if (!sqlitePath || !existsSync(sqlitePath)) {
      throw new IpcClientError(
        "SQLITE_UNAVAILABLE",
        `本地索引数据库不存在：${sqlitePath || "(未配置)"}`,
      );
    }
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(sqlitePath, { readOnly: true, timeout: 1500 });
      db.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;");
      return fn(db);
    } catch (cause) {
      if (cause instanceof IpcClientError) throw cause;
      if (cause instanceof Error && "errcode" in cause && typeof cause.errcode === "number" &&
          [5, 6].includes(cause.errcode & 255)) {
        // SQLite's extended error codes retain BUSY / LOCKED in the low byte.
        throw new IpcClientError("SQLITE_BUSY", "本地索引正在被占用，请稍后重试。", { cause });
      }
      throw new IpcClientError("SQLITE_READ_ERROR", "离线只读 SQLite 查询失败", { cause });
    } finally {
      db?.close();
    }
  }

  // Match savalet-index. With a single workspace/scope SQLite can choose
  // files as its outer loop and repeat MATCH once per chunk. Sample keys
  // only, in this read transaction. The result affects cost, never access.
  function lexicalPlan(db: DatabaseSync, filter: string, args: Array<string | number>) {
    if (db.prepare(`SELECT 1 FROM files f WHERE ${filter} LIMIT 1 OFFSET 1024`).get(...args)) return "wide";
    const { n } = db.prepare(`SELECT count(*) n FROM (SELECT c.id FROM files f
      JOIN chunks c ON c.file_id = f.file_id WHERE ${filter} LIMIT 32769)`).get(...args) as { n: number };
    if (n <= 64) return "small";
    return n <= 32768 ? "scoped" : "wide";
  }

  // Mirror savalet-index. Start at authorized file rows, not the FTS table:
  // the document need not mention its own filename. Rank only chunk IDs
  // until the bounded final projection, and interleave duplicate basenames.
  function runSource(db: DatabaseSync, scopes: readonly string[], workspaceId: string | undefined,
    source: string, query: string, limit: number): ChunkRow[] {
    const terms = query === source ? [] : buildSqliteRelaxedFtsQuery(query)?.match_terms.slice(0, 12) ?? [];
    const score = terms.map(() => "(instr(lower(c.text), ?) > 0)").join(" + ") || "0";
    const grants = workspaceId ? [...scopes, workspaceId] : [...scopes];
    const path = "replace(f.rel_path, char(92), '/')";
    const target = source.includes("/") ? path : "substr('/' || " + path + ", -length(?))";
    const names = source.includes("/") ? [source] : ["/" + source, "/" + source];
    return db.prepare(`WITH matches AS (
        SELECT c.id, c.file_id, c.start_line, ${score} AS relevance
        FROM files f CROSS JOIN chunks c ON c.file_id = f.file_id
        WHERE f.visibility IN (${placeholders(scopes.length)}) ${workspaceId ? "AND f.workspace_id = ?" : ""}
          AND ${target} = ? COLLATE NOCASE AND ${CURRENT_CHUNK} AND ${activeWorkspace(db, "f.")} AND trim(c.text) != ''
      ), ranked AS (
        SELECT id, relevance, row_number() OVER (
          PARTITION BY file_id ORDER BY relevance DESC, start_line, id
        ) AS pos FROM matches
      )
      SELECT c.id, c.doc_id, c.start_line, c.end_line, c.title, c.text,
             c.rel_path, c.workspace_id, c.content_hash, f.visibility,
             c.file_id, ${chunkSchema(db).projection}
      FROM ranked r JOIN chunks c ON c.id = r.id JOIN files f ON f.file_id = c.file_id
      ORDER BY r.pos, r.relevance DESC, c.start_line, c.id LIMIT ?`)
      .all(...terms, ...grants, ...names, limit).map(asChunkRow);
  }

  function runLexical(
    db: DatabaseSync,
    scopes: readonly string[],
    workspaceId: string | undefined,
    ftsQuery: string,
    limit: number,
    docCap = 0,
  ): ChunkRow[] {
    if (scopes.length === 0 || limit <= 0) return [];
    const filter = `f.visibility IN (${placeholders(scopes.length)}) AND ${activeWorkspace(db, "f.")}` + (workspaceId ? " AND f.workspace_id = ?" : "");
    const grants = workspaceId ? [...scopes, workspaceId] : [...scopes];
    const plan = workspaceId || scopes.length === 1 ? lexicalPlan(db, filter, grants) : "mixed";
    const join = plan === "small" ? "JOIN" : "CROSS JOIN";
    let sql = `SELECT c.id, c.doc_id, c.start_line, c.end_line, c.title, c.text,
                      c.rel_path, c.workspace_id, c.content_hash, f.visibility,
                      c.file_id, ${chunkSchema(db).projection}
               FROM chunk_fts
               ${join} chunks c ON c.id = chunk_fts.rowid
               ${join} files f ON f.file_id = c.file_id
               WHERE chunk_fts MATCH ?
                 AND ${CURRENT_CHUNK}
                 AND ${filter}`;
    const params: Array<string | number> = [ftsQuery, ...grants];
    if (plan === "scoped") {
      // Test membership before seeking unrelated passages. CAST keeps IN
      // from turning into thousands of individual FTS rowid probes.
      sql += ` AND CAST(chunk_fts.rowid AS INTEGER) IN (SELECT c.id FROM files f
        JOIN chunks c ON c.file_id = f.file_id WHERE ${filter})`;
      params.push(...grants);
    }
    // FTS5 can return scored matches in order without reading the content
    // of every row. On narrow grants, filtering first is usually faster.
    // Leave LIMIT after the joins, freshness and permission predicates.
    const order = plan === "wide" || (plan === "mixed" && ftsQuery.includes(" OR "))
      ? " AND chunk_fts.rank MATCH 'bm25()' ORDER BY chunk_fts.rank LIMIT ?"
      : " ORDER BY bm25(chunk_fts), c.id LIMIT ?";
    const page = (where: string, args: Array<string | number>) => {
      const rows = db.prepare(where + order)
        .all(...args, limit) as Array<Record<string, unknown>>;
      return rows.map(asChunkRow);
    };
    // A locked or damaged FTS index must not be reported as "no matches".
    const hits = page(sql, params);
    if (docCap > 0 && hits.length === limit) {
      const seen = new Set(hits.map(h => h.doc_id));
      if (seen.size * docCap < limit) {
        hits.push(...page(sql + " AND c.doc_id NOT IN (" + placeholders(seen.size) + ")", [...params, ...seen]));
      }
    }
    return hits;
  }

  function runLexicalRelaxed(
    db: DatabaseSync,
    scopes: readonly string[],
    workspaceId: string | undefined,
    relaxed: RelaxedSqliteFtsQuery,
    limit: number,
    excludeIds: ReadonlySet<number>,
    hierarchical: boolean,
  ): ChunkRow[] {
    const fetchLimit = Math.min(60, Math.max(24, limit * 3));
    const rawHits: ChunkRow[] = relaxed.strong_fts_expr
      ? runLexical(db, scopes, workspaceId, relaxed.strong_fts_expr, fetchLimit)
      : [];
    if (rawHits.length < limit && relaxed.strong_fts_expr !== relaxed.fts_expr) {
      const seen = new Set(rawHits.map((c) => c.chunk_id));
      for (const row of runLexical(db, scopes, workspaceId, relaxed.fts_expr, fetchLimit)) {
        if (!seen.has(row.chunk_id)) rawHits.push(row);
      }
    }
    if (rawHits.length === 0) return [];

    const totalTerms = relaxed.match_terms.length;
    const ascii = relaxed.match_terms.every(word => /^[\x00-\x7f]+$/.test(word));
    if (!hierarchical && ascii && totalTerms >= 1 && totalTerms <= 2) {
      return rawHits.filter(hit => !excludeIds.has(hit.chunk_id)).slice(0, limit);
    }
    const totalStrong = relaxed.strong_terms.length;
    const minMatches =
      totalTerms <= 2 ? 1 : totalTerms <= 6 ? 2 : Math.max(3, Math.ceil(totalTerms * 0.35));

    const parents = hierarchical && totalStrong >= 2
      ? parentSupport(rawHits, relaxed.strong_terms, false)
      : hierarchical && !totalStrong && totalTerms >= 5
        ? parentSupport(rawHits, relaxed.match_terms, true)
        : new Map<number, number>();
    const scored: Array<{ support: number; strong: number; distinct: number; rank: number; chunk: ChunkRow }> = [];
    rawHits.forEach((chunk, rank) => {
      if (excludeIds.has(chunk.chunk_id)) return;
      const haystack = `${chunk.title}\n${chunk.rel_path}\n${chunk.text}`.toLowerCase();
      let strongHits = 0;
      for (const term of relaxed.strong_terms) {
        if (haystack.includes(term)) strongHits += 1;
      }
      let distinctHits = 0;
      for (const term of relaxed.match_terms) {
        if (haystack.includes(term)) distinctHits += 1;
      }
      const passes =
        (totalStrong >= 2 && strongHits >= 2) ||
        (totalStrong === 1 && strongHits >= 1 && totalTerms <= 4) ||
        distinctHits >= minMatches;
      const parent = parents.get(chunk.chunk_id) ?? 0;
      if (passes || parent >= 2) {
        scored.push({ support: Math.max(parent, strongHits), strong: strongHits, distinct: distinctHits, rank, chunk });
      }
    });

    if (!ascii || hierarchical) scored.sort(
      (a, b) => b.support - a.support || b.strong - a.strong || b.distinct - a.distinct || a.rank - b.rank,
    );
    return scored.slice(0, limit).map((item) => item.chunk);
  }

  // Old databases have no way to tell apart two different models of the same width.
  function vectorFilter(
    db: DatabaseSync,
    scopes: readonly string[],
    workspaceId: string | undefined,
    spaceId: string,
    dimensions?: number,
  ) {
    if (!scopes.length || !tableExists(db, "chunks") || !tableExists(db, "files") ||
        !db.prepare("SELECT 1 FROM pragma_table_info('chunk_vectors') WHERE name='space_id'").get()) return null;
    const visible = `f.visibility IN (${placeholders(scopes.length)})`;
    const scope = workspaceId ? `likely(${visible}) AND f.workspace_id = ?` : visible;
    const labels = workspaceId ? [...scopes, workspaceId] : scopes;
    let where = `WHERE v.space_id = ? AND ${CURRENT_CHUNK} AND ${scope} AND ${activeWorkspace(db, "f.")}`;
    const args: Array<string | number> = [spaceId, ...labels];
    if (tableExists(db, "vector_binding")) {
      const active = db.prepare("SELECT space_id, dim FROM vector_binding WHERE id=1").get();
      if (active && (active.space_id !== spaceId || (dimensions !== undefined && dimensions !== active.dim))) {
        return null;
      }
      if (active && dimensions === undefined) dimensions = Number(active.dim);
    }
    if (tableExists(db, "vector_exclusions")) {
      if (workspaceId && db.prepare("SELECT 1 FROM vector_exclusions WHERE workspace_id = ?").get(workspaceId)) return null;
      where += " AND f.workspace_id NOT IN (SELECT workspace_id FROM vector_exclusions)";
    }
    if (dimensions !== undefined) {
      where += " AND v.dim = ?";
      args.push(dimensions);
    }
    // Mirror the Rust bounded probe. Large scopes benefit from a sequential
    // model scan, while tiny ones should only read their own vectors.
    const filesFirst = !db.prepare(
      `SELECT 1 FROM files f WHERE ${scope} AND f.index_state='indexed' LIMIT 1 OFFSET 256`,
    ).get(...labels);
    if (filesFirst && dimensions !== undefined && !db.prepare(
      "SELECT 1 FROM chunk_vectors WHERE space_id=? AND dim=? LIMIT 1",
    ).get(spaceId, dimensions)) return null;
    const sources = filesFirst
      ? "files f CROSS JOIN chunks c ON c.file_id = f.file_id CROSS JOIN chunk_vectors v ON v.chunk_id = c.id"
      : "chunk_vectors v JOIN chunks c ON c.id = v.chunk_id JOIN files f ON f.file_id = c.file_id";
    return { sql: `FROM ${sources} ${where}`, where, args };
  }

  function runVector(
    db: DatabaseSync,
    scopes: readonly string[],
    workspaceId: string | undefined,
    spaceId: string,
    queryVector: Float32Array,
    limit: number,
    minScoreOverride?: number,
  ): Array<{ chunk: ChunkRow; score: number }> | null {
    const filter = vectorFilter(db, scopes, workspaceId, spaceId, queryVector.length);
    if (!filter) return null;
    const { sql, args } = filter;
    const minCosine =
      typeof minScoreOverride === "number" && Number.isFinite(minScoreOverride)
        ? Math.min(0.95, Math.max(0, minScoreOverride))
        : queryVector.length >= 384
          ? DENSE_VECTOR_MIN_COSINE
          : 0.0;

    // Keep at most 3 × top_k scores (at least 12). Load text only for winners in the same read snapshot.
    const winners: Array<{ id: number; score: number }> = [];
    const norm = Math.sqrt(queryVector.reduce((sum, x) => sum + x * x, 0));
    const stmt = db.prepare(`SELECT v.chunk_id, v.vector ${sql}`);
    let available = false;
    for (const row of stmt.iterate(...args)) {
      const vec = blobToFloat32Array(row.vector);
      if (!vec || vec.length !== queryVector.length) continue;
      available = true;
      const score = cosineSimilarity(queryVector, norm, vec);
      if (!(score > minCosine)) continue;
      const id = Number(row.chunk_id);
      const last = winners[limit - 1];
      if (last && (last.score > score || (last.score === score && last.id < id))) continue;
      let lo = 0;
      let hi = winners.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const entry = winners[mid]!;
        if (entry.score > score || (entry.score === score && entry.id < id)) lo = mid + 1;
        else hi = mid;
      }
      winners.splice(lo, 0, { id, score });
      if (winners.length > limit) winners.pop();
    }
    if (!winners.length) return available ? [] : null;
    const rows = db.prepare(`SELECT c.id, c.doc_id, c.start_line, c.end_line, c.title, c.text,
                      c.rel_path, c.workspace_id, c.content_hash, f.visibility,
                      c.file_id, ${chunkSchema(db).projection}
                      FROM chunks c CROSS JOIN files f ON f.file_id = c.file_id
                      CROSS JOIN chunk_vectors v ON v.chunk_id = c.id
                      ${filter.where} AND c.id IN (${placeholders(winners.length)})`)
      .all(...args, ...winners.map(w => w.id));
    const byId = new Map(rows.map(row => [Number(row.id), asChunkRow(row)]));
    return winners.map(({ id, score }) => ({ chunk: byId.get(id)!, score }));
  }
  function daemonRequired(action: string): never {
    throw new IpcClientError(
      "DAEMON_REQUIRED",
      `当前处于离线直读 SQLite 模式，不支持 ${action}；请先启动本地 Savalet 服务（savaletd）`,
    );
  }

  return {
    async health(): Promise<HealthResult> {
      return withDb((db) => {
        const wsRow = tableExists(db, "workspaces")
          ? (db.prepare("SELECT COUNT(*) AS cnt FROM workspaces").get() as { cnt?: number })
          : { cnt: 0 };
        const pendingRow = tableExists(db, "files")
          ? (db
              .prepare("SELECT COUNT(*) AS cnt FROM files WHERE index_state = 'pending' AND " + activeWorkspace(db))
              .get() as { cnt?: number })
          : { cnt: 0 };
        return {
          version: "sqlite-readonly/0.1.0",
          workspaces_ready: Math.max(0, Number(wsRow?.cnt ?? 0)),
          index_queue_depth: Math.max(0, Number(pendingRow?.cnt ?? 0)),
        };
      });
    },

    async scanWorkspace(_params: WorkspaceScanParams): Promise<WorkspaceScanResult> {
      return daemonRequired("workspace.scan");
    },

    async workspaceActivity({ workspace_id }) {
      return withDb(db => {
        if (!tableExists(db, "workspaces")) return { workspaces: [] };
        const configured = tableExists(db, "workspace_activity");
        const columns = configured ? "COALESCE(a.frozen,0) frozen, COALESCE(a.auto_update,1) auto_update"
          : "0 frozen, 1 auto_update";
        const join = configured ? "LEFT JOIN workspace_activity a ON w.workspace_id = a.workspace_id" : "";
        const rows = db.prepare(`SELECT w.workspace_id, ${columns} FROM workspaces w ${join}
          WHERE ? IS NULL OR w.workspace_id = ? ORDER BY w.workspace_id`).all(workspace_id ?? null, workspace_id ?? null);
        return { workspaces: rows.map(row => ({
          workspace_id: String(row.workspace_id), frozen: row.frozen === 1, auto_update: row.auto_update === 1,
        })) };
      });
    },

    async setWorkspaceActivity() { return daemonRequired("workspace.set_activity"); },

    async catalogSummary(params) {
      const scopes = normalizeScopes(params.visible_scopes);
      if (!scopes.length) return { workspaces: [] };
      return withDb(db => {
        if (!tableExists(db, "files")) return { workspaces: [] };
        const values = [...scopes];
        let where = `visibility IN (${placeholders(scopes.length)}) AND index_state != 'deleted' AND ${activeWorkspace(db)}`;
        if (params.workspace_id !== undefined) {
          where += " AND workspace_id = ?";
          values.push(params.workspace_id);
        }
        db.exec("BEGIN");
        try {
          const workspaces = db.prepare(`SELECT workspace_id, visibility, COUNT(*) AS file_count,
            SUM(index_state = 'indexed') AS indexed_count FROM files WHERE ${where}
            GROUP BY workspace_id, visibility`).all(...values) as unknown as CatalogCount[];
          if (!params.include_snapshot) return { workspaces };
          const rows = db.prepare(`SELECT doc_id, content_hash FROM files WHERE ${where} ORDER BY doc_id`)
            .iterate(...values) as unknown as Iterable<{ doc_id: string; content_hash: string }>;
          return { workspaces, source_snapshot: orderedCatalogSnapshot(rows) };
        } finally {
          db.exec("ROLLBACK");
        }
      });
    },

    async listCatalog(params: CatalogListParams): Promise<CatalogListResult> {
      const scopes = normalizeScopes(params.visible_scopes);
      if (scopes.length === 0) return { files: [], total: 0 };
      const limit = Math.min(500, Math.max(1, Math.floor(params.limit || 50)));
      const offset = Math.max(0, Math.floor(params.offset || 0));

      return withDb((db) => {
        if (!tableExists(db, "files")) return { files: [], total: 0 };
        const clauses: string[] = [`visibility IN (${placeholders(scopes.length)})`, activeWorkspace(db)];
        const values: Array<string | number> = [...scopes];

        if (params.workspace_id) {
          clauses.push("workspace_id = ?");
          values.push(params.workspace_id);
        }
        if (params.filters?.extension) {
          clauses.push("lower(substr(rel_path, -length(?))) = lower(?)");
          const suffix = "." + params.filters.extension.replace(/^\.+/, "");
          values.push(suffix, suffix);
        }
        if (params.filters?.processing_depth) {
          clauses.push("processing_depth = ?");
          values.push(params.filters.processing_depth);
        }
        if (params.filters?.index_state === "deleted") {
          if (!tableExists(db, "catalog_exclusions")) return { files: [], total: 0 };
          clauses.push("file_id IN (SELECT file_id FROM catalog_exclusions)");
        } else {
          clauses.push("index_state != 'deleted'");
        }
        if (params.filters?.index_state) {
          clauses.push("index_state = ?");
          values.push(params.filters.index_state);
        }
        if (params.filters?.path_prefix) {
          const prefix = params.filters.path_prefix.replace(/\\/g, "/").replace(/[%_]/g, "\\$&");
          clauses.push("rel_path LIKE ? ESCAPE '\\'");
          values.push(`${prefix}%`);
        }
        if (params.filters?.name_contains) {
          clauses.push("instr(lower(rel_path), lower(?)) > 0");
          values.push(params.filters.name_contains.replace(/\\/g, "/"));
        }

        const whereSql = clauses.join(" AND ");
        const totalRow = db
          .prepare(`SELECT COUNT(*) AS cnt FROM files WHERE ${whereSql}`)
          .get(...values) as { cnt?: number };
        const rows = db
          .prepare(
            `SELECT file_id, doc_id, workspace_id, rel_path, mime, size_bytes, content_hash,
                    processing_depth, visibility, index_state, source_updated_at, indexed_at,
                    error_message
             FROM files
             WHERE ${whereSql}
             ORDER BY COALESCE(source_updated_at, indexed_at, '') DESC, rel_path ASC
             LIMIT ? OFFSET ?`,
          )
          .all(...values, limit, offset) as Array<Record<string, unknown>>;

        const scopeSet = new Set(scopes);
        const files = rows.map(asFileRecord).filter((file) => scopeSet.has(file.visibility));
        return {
          files,
          total: Math.max(files.length, Number(totalRow?.cnt ?? files.length)),
        };
      });
    },

    async recentChanges(params: ChangesRecentParams): Promise<ChangesRecentResult> {
      const scopes = normalizeScopes(params.visible_scopes);
      const empty: ChangesRecentResult = {
        changes: [], pending_count: 0,
        ...(params.include_total ? { total: 0, file_count: 0 } : {}),
      };
      if (scopes.length === 0) return empty;
      const limit = Math.min(200, Math.max(1, Math.floor(params.limit || 20)));

      return withDb((db) => {
        if (!tableExists(db, "changes")) return empty;
        const clauses: string[] = [`visibility IN (${placeholders(scopes.length)})`, activeWorkspace(db)];
        const values: Array<string | number> = [...scopes];
        if (params.workspace_id) {
          clauses.push("workspace_id = ?");
          values.push(params.workspace_id);
        }
        for (const [boundary, op] of [[params.since, ">="], [params.until, "<"]] as const) {
          if (!boundary) continue;
          const stamp = Date.parse(boundary);
          clauses.push("COALESCE(source_time, detected_at) " + op + " ?");
          values.push(Number.isFinite(stamp) ? new Date(stamp).toISOString().replace(".000Z", "Z") : boundary);
        }
        if (params.change_type) {
          clauses.push("change_type = ?");
          values.push(params.change_type);
        }
        if (params.extension) {
          clauses.push("lower(substr(rel_path, -length(?))) = lower(?)");
          const suffix = "." + params.extension.replace(/^\.+/, "");
          values.push(suffix, suffix);
        }
        if (params.include_total) db.exec("BEGIN");
        const counts = params.include_total ? db.prepare(
          "SELECT COUNT(*) AS total, COUNT(DISTINCT file_id) AS file_count FROM changes WHERE " + clauses.join(" AND ")
        ).get(...values) as { total: number; file_count: number } : undefined;
        const rows = db
          .prepare(
            `SELECT change_id, workspace_id, file_id, rel_path, change_type,
                    old_hash, new_hash, source_time, detected_at, visibility
             FROM changes
             WHERE ${clauses.join(" AND ")}
             ORDER BY COALESCE(source_time, detected_at) DESC, change_id DESC
             LIMIT ?`,
          )
          .all(...values, limit) as Array<Record<string, unknown>>;

        const pendingClauses = [
          activeWorkspace(db),
          `visibility IN (${placeholders(scopes.length)})`,
          "index_state = 'pending'",
        ];
        const pendingValues: Array<string | number> = [...scopes];
        if (params.workspace_id) {
          pendingClauses.push("workspace_id = ?");
          pendingValues.push(params.workspace_id);
        }
        const pendingRow = tableExists(db, "files")
          ? (db
              .prepare(`SELECT COUNT(*) AS cnt FROM files WHERE ${pendingClauses.join(" AND ")}`)
              .get(...pendingValues) as { cnt?: number })
          : { cnt: 0 };

        const scopeSet = new Set(scopes);
        return {
          ...counts,
          changes: rows.map(asChangeRecord).filter((c) => scopeSet.has(c.visibility)),
          pending_count: Math.max(0, Number(pendingRow?.cnt ?? 0)),
        };
      });
    },

    async searchIndex(params: IndexSearchParams): Promise<IndexSearchResult> {
      const started = Date.now();
      const scopes = normalizeScopes(params.visible_scopes);
      const query = typeof params.query === "string" ? params.query.trim() : "";
      const source = params.source_path === undefined ? undefined : sourcePath(params.source_path);
      if (params.source_path !== undefined && !source) return { hits: [] };
      const topK = Math.min(50, Math.max(0, Math.floor(params.top_k || 0)));
      const mode: SearchMode =
        params.mode === "lexical" || params.mode === "vector" || params.mode === "hybrid"
          ? params.mode
          : "hybrid";

      if (scopes.length === 0 || query.length === 0 || topK === 0) {
        return {
          hits: [],
          ...(params.include_diagnostics
            ? {
                diagnostics: {
                  effective_mode: mode,
                  lexical_hits: 0,
                  vector_hits: 0,
                  vector_available: Boolean(options.embedding),
                  elapsed_ms: Date.now() - started,
                },
              }
            : {}),
        };
      }

      // Check compatibility inside the requested scope before sending a query. Never hold a DB lock across fetch.
      let queryVector: Float32Array | null = null;
      let spaceId = "";
      const configured = !source && mode !== "lexical" ? options.embedding : null;
      const endpoint = configured && { ...configured };
      if (endpoint && (endpoint.dimensions === undefined || validDimensions(endpoint.dimensions))) {
        try {
          spaceId = embeddingSpaceId("openai", endpoint.url, endpoint.model, endpoint.weights_revision);
        } catch {
          // Malformed optional endpoint. Local lexical search is still usable.
        }
        if (spaceId && withDb(db => {
          const filter = vectorFilter(db, scopes, params.workspace_id, spaceId, endpoint.dimensions);
          return filter && db.prepare(`SELECT 1 ${filter.sql} LIMIT 1`).get(...filter.args);
        })) {
          queryVector = await fetchQueryEmbedding(endpoint, query, fetchImpl);
          const current = options.embedding;
          if (!current || current.url !== endpoint.url || current.model !== endpoint.model ||
              current.dimensions !== endpoint.dimensions || current.weights_revision !== endpoint.weights_revision) {
            queryVector = null;
          }
        }
      }

      return withDb((db) => {
        // Closed by withDb after the synchronous lookup, including on errors.
        db.exec("BEGIN");
        if (!tableExists(db, "chunks") || (!source && !tableExists(db, "chunk_fts")) || !tableExists(db, "files")) {
          throw new IpcClientError("SQLITE_UNAVAILABLE", "本地索引尚未就绪，请在应用中完成索引。");
        }
        const cap = params.max_chunks_per_doc ?? 0;
        const hierarchical = params.parent_child_enabled === true;
        const candidateLimit = Math.max(hierarchical || (cap > 0 && cap < topK) ? 32 : 12, topK * 3);

        const execLexical = (): ChunkRow[] => {
          if (source) return runSource(db, scopes, params.workspace_id, source, query, candidateLimit);
          const strictExpr = buildSqliteFtsQuery(query);
          let lexical = strictExpr
            ? runLexical(db, scopes, params.workspace_id, strictExpr, candidateLimit, hierarchical ? 1 : Math.min(cap, topK))
            : [];
          if (lexical.length < topK) {
            const relaxed = buildSqliteRelaxedFtsQuery(query);
            if (relaxed) {
              const exclude = new Set(lexical.map((c) => c.chunk_id));
              const needed = Math.max(topK, candidateLimit - lexical.length);
              const extra = runLexicalRelaxed(
                db,
                scopes,
                params.workspace_id,
                relaxed,
                needed,
                exclude,
                hierarchical,
              );
              lexical = [...lexical, ...extra];
            }
          }
          // Never query fts5vocab: even a spelling suggestion has to be
          // authorized. Discard an ambiguous or incomplete prefix page.
          if (!lexical.length && /^[A-Za-z][a-z]{5,31}$/.test(query)) {
            const word = query.toLowerCase();
            const prefix = word.slice(0, Math.min(6, Math.floor(word.length / 2)));
            const rows = runLexical(db, scopes, params.workspace_id, '"' + prefix + '"*', 49);
            if (rows.length && rows.length < 49) {
              const vocabulary = rows.map(row => row.text.toLowerCase().split(/[^a-z0-9_]+/));
              const match = uniqueSpelling(word, vocabulary.flat());
              if (match) return rows.filter((_row, i) => vocabulary[i]!.includes(match)).slice(0, candidateLimit);
            }
          }
          return lexical;
        };

        const compatibleHits = queryVector
          ? runVector(db, scopes, params.workspace_id, spaceId, queryVector, candidateLimit, params.vector_min_score)
          : null;
        const vectorAvailable = compatibleHits !== null;
        const vectorHits = compatibleHits ?? [];
        const useLexical = source !== undefined || mode !== "vector" ||
          (!vectorHits.length && (!vectorAvailable || params.vector_min_score === undefined));
        const lexicalHits = useLexical ? execLexical() : [];
        const effectiveMode: SearchMode = !useLexical ? "vector" : vectorHits.length ? "hybrid" : "lexical";
        const rrfWeight =
          typeof params.rrf_vector_weight === "number" && Number.isFinite(params.rrf_vector_weight)
            ? Math.min(5.0, Math.max(0.1, params.rrf_vector_weight))
            : 1.0;

        interface FusedEntry {
          chunk: ChunkRow;
          raw_score: number;
          lexical_rank?: number;
          vector_score?: number;
        }
        const fused = new Map<number, FusedEntry>();

        lexicalHits.forEach((chunk, rank) => {
          fused.set(chunk.chunk_id, {
            chunk,
            raw_score: 1.0 / (RRF_K + rank + 1),
            lexical_rank: rank + 1,
          });
        });

        vectorHits.forEach(({ chunk, score }, rank) => {
          const add = rrfWeight / (RRF_K + rank + 1);
          const existing = fused.get(chunk.chunk_id);
          if (existing) {
            existing.raw_score += add;
            existing.vector_score = score;
          } else {
            fused.set(chunk.chunk_id, {
              chunk,
              raw_score: add,
              vector_score: score,
            });
          }
        });

        const scopeSet = new Set(scopes);
        const ranked = [...fused.values()]
          .filter((entry) => scopeSet.has(entry.chunk.visibility))
          .map((entry) => {
            const qw = source ? 1 : chunkQualityWeight(entry.chunk.rel_path, entry.chunk.text, query);
            return { entry, score: entry.raw_score * qw, quality_weight: qw };
          })
          .sort(
            (a, b) => b.score - a.score || a.entry.chunk.chunk_id - b.entry.chunk.chunk_id,
          );

        if (hierarchical) {
          const documents = new Map<string, number>();
          const sections = new Map<string, number>();
          for (const item of ranked) {
            const chunk = item.entry.chunk;
            const key = parentKey(chunk);
            const doc = documents.get(chunk.doc_id) ?? 0;
            const section = sections.get(key) ?? 0;
            item.score /= 1 + 0.08 * Math.min(3, doc) + 0.05 * Math.min(3, section);
            documents.set(chunk.doc_id, doc + 1);
            sections.set(key, section + 1);
          }
          ranked.sort((a, b) => b.score - a.score);
        }
        const perDocCap =
          typeof params.max_chunks_per_doc === "number" && params.max_chunks_per_doc > 0
            ? Math.floor(params.max_chunks_per_doc)
            : 0;
        const selected: typeof ranked = [];
        const radius = typeof params.adjacent_chunks === "number" && params.adjacent_chunks > 0 && chunkSchema(db).ordered
          ? Math.min(3, Math.floor(params.adjacent_chunks))
          : 0;
        const counts = new Map<string, number>();
        const adjacentMap = new Map<number, AdjacentContext>();
        let cursor = 0;
        while (cursor < ranked.length && selected.length < topK) {
          const batch: typeof ranked = [];
          while (cursor < ranked.length && batch.length < topK) {
            const item = ranked[cursor++]!;
            if (!perDocCap || (counts.get(item.entry.chunk.doc_id) ?? 0) < perDocCap) batch.push(item);
          }
          if (radius) {
            const contexts = loadAdjacentContext(db, batch.map(item => item.entry.chunk), radius);
            for (const [id, ctx] of contexts) adjacentMap.set(id, ctx);
          }
          for (const item of batch) {
            const chunk = item.entry.chunk;
            const count = counts.get(chunk.doc_id) ?? 0;
            if (perDocCap && count >= perDocCap) continue;
            if (radius) {
              const ctx = adjacentMap.get(chunk.chunk_id);
              if (!ctx || selected.some(({ entry: { chunk: other } }) =>
                samePassage(chunk, ctx, other, adjacentMap.get(other.chunk_id)!))) continue;
            }
            if (perDocCap) counts.set(chunk.doc_id, count + 1);
            selected.push(item);
            if (selected.length >= topK) break;
          }
        }
        const hits: Evidence[] = selected.map(({ entry, score, quality_weight }) => {
          const chunk = entry.chunk;
          const adj = adjacentMap.get(chunk.chunk_id);
          return {
            evidence_id: evidenceIdForChunk(chunk.chunk_id, chunk.content_hash),
            doc_id: chunk.doc_id,
            source_type: sourceTypeForPath(chunk.rel_path),
            source_id: chunk.rel_path,
            title: chunk.title,
            locator: {
              workspace_id: chunk.workspace_id,
              path: chunk.rel_path,
              start_line: chunk.start_line,
              end_line: chunk.end_line,
            },
            text: chunk.text,
            content_version: chunk.content_hash,
            visibility: chunk.visibility,
            score,
            ...(chunk.heading.trim().length > 0 ? { heading: chunk.heading } : {}),
            ...(adj?.before ? { context_before: adj.before } : {}),
            ...(adj?.after ? { context_after: adj.after } : {}),
            ...(adj?.before || adj?.after ? { context_start_line: adj.start_line, context_end_line: adj.end_line } : {}),
            ...(params.include_diagnostics
              ? {
                  score_breakdown: {
                    fused_score: score,
                    ...(entry.lexical_rank !== undefined
                      ? { lexical_rank: entry.lexical_rank }
                      : {}),
                    ...(entry.vector_score !== undefined
                      ? { vector_score: entry.vector_score }
                      : {}),
                    quality_weight,
                  },
                }
              : {}),
          };
        });

        const diagnostics: SearchDiagnostics | undefined = params.include_diagnostics
          ? {
              effective_mode: effectiveMode,
              lexical_hits: lexicalHits.length,
              vector_hits: vectorHits.length,
              vector_available: vectorAvailable,
              elapsed_ms: Date.now() - started,
            }
          : undefined;

        return {
          hits,
          ...(diagnostics ? { diagnostics } : {}),
        };
      });
    },

    async sliceDocument(params: IndexSliceParams): Promise<IndexSliceResult> {
      const scopes = normalizeScopes(params.visible_scopes);
      if (scopes.length === 0) {
        throw new IpcClientError("SCOPE_FORBIDDEN", "当前请求没有可见作用域", {
          reason_code: "SCOPE_FORBIDDEN",
        });
      }
      const startLine = Math.max(1, Math.floor(params.start_line || 1));
      const endLine = Math.max(startLine, Math.floor(params.end_line || startLine + 79));

      return withDb((db) => {
        if (!tableExists(db, "files")) {
          throw new IpcClientError("DOCUMENT_UNAVAILABLE", `文档不可用：${params.doc_id}`);
        }
        const fileRow = db
          .prepare(
            `SELECT file_id, doc_id, workspace_id, rel_path, mime, size_bytes, content_hash,
                    processing_depth, visibility, index_state, source_updated_at, indexed_at,
                    error_message
             FROM files
             WHERE doc_id = ? AND ${activeWorkspace(db)}`,
          )
          .get(params.doc_id) as Record<string, unknown> | undefined;

        if (!fileRow) {
          throw new IpcClientError("SCOPE_FORBIDDEN", `文档不存在或无权访问：${params.doc_id}`, {
            reason_code: "SCOPE_FORBIDDEN",
          });
        }
        const file = asFileRecord(fileRow);
        if (file.index_state === "deleted" || !scopes.includes(file.visibility) ||
            (params.workspace_id && file.workspace_id !== params.workspace_id)) {
          throw new IpcClientError("SCOPE_FORBIDDEN", `文档不存在或无权访问：${params.doc_id}`, {
            reason_code: "SCOPE_FORBIDDEN",
          });
        }

        if (file.index_state !== "indexed" && !(file.index_state === "pending" && file.indexed_at)) {
          throw new IpcClientError("UNSUPPORTED_CONTENT", "当前版本尚无可读正文");
        }
        // 严格只从 SQLite 内部已解析缓存或已入库分块重构原文，绝不擅自读取宿主机磁盘路径。
        let lines: string[] = [];
        let title = file.rel_path.split(/[\\/]/).pop() ?? file.rel_path;

        if (tableExists(db, "parsed_documents")) {
          const parsedRow = db
            .prepare("SELECT text FROM parsed_documents WHERE file_id = ? AND content_hash = ?")
            .get(file.file_id, file.content_hash) as { text?: string } | undefined;
          if (typeof parsedRow?.text === "string" && parsedRow.text.length > 0) {
            lines = parsedRow.text.split(/\r?\n/);
          }
        }

        if (lines.length === 0 && tableExists(db, "chunks")) {
          const chunkRows = db
            .prepare(
              `SELECT start_line, end_line, title, text
               FROM chunks
               WHERE file_id = ? AND content_hash = ? AND workspace_id = ? AND rel_path = ?
               ORDER BY ${chunkSchema(db).order}`,
            )
            .all(file.file_id, file.content_hash, file.workspace_id, file.rel_path) as Array<Record<string, unknown>>;

          if (chunkRows.length === 0) {
            throw new IpcClientError(
              "DOCUMENT_UNAVAILABLE",
              `文档尚未生成可离线切片的索引内容：${params.doc_id}`,
            );
          }

          let maxLine = 0;
          const lineMap = new Map<number, string>();
          for (const row of chunkRows) {
            if (typeof row.title === "string" && row.title.trim().length > 0) {
              title = row.title;
            }
            const chunkStart = Math.max(1, Number(row.start_line ?? 1));
            const chunkLines = String(row.text ?? "").split(/\r?\n/);
            for (let i = 0; i < chunkLines.length; i += 1) {
              const lineNo = chunkStart + i;
              if (!lineMap.has(lineNo)) lineMap.set(lineNo, chunkLines[i]!);
              if (lineNo > maxLine) maxLine = lineNo;
            }
          }
          lines = Array.from({ length: maxLine }, (_, idx) => lineMap.get(idx + 1) ?? "");
        }

        const totalLines = lines.length;
        if (totalLines === 0 || startLine > totalLines) {
          throw new IpcClientError(
            "INVALID_RANGE",
            `行号越界：start_line=${startLine}, total_lines=${totalLines}`,
          );
        }

        const requestedEnd = Math.min(endLine, totalLines);
        const actualEnd = Math.min(requestedEnd, startLine + maxSliceLines - 1);
        const truncated = actualEnd < requestedEnd;
        const nextCursor = actualEnd < totalLines ? `line:${actualEnd + 1}` : undefined;
        const sliceText = lines.slice(startLine - 1, actualEnd).join("\n");

        return {
          total_lines: totalLines,
          evidence: {
            evidence_id: evidenceIdForSlice(file.doc_id, startLine, actualEnd, file.content_hash),
            doc_id: file.doc_id,
            source_type: sourceTypeForPath(file.rel_path),
            source_id: file.rel_path,
            title,
            locator: {
              workspace_id: file.workspace_id,
              path: file.rel_path,
              start_line: startLine,
              end_line: actualEnd,
            },
            text: sliceText,
            content_version: file.content_hash,
            visibility: file.visibility,
          },
          truncated,
          ...(nextCursor ? { next_cursor: nextCursor } : {}),
        };
      });
    },

    async getOutline(params: IndexOutlineParams): Promise<IndexOutlineResult> {
      const scopes = normalizeScopes(params.visible_scopes);
      if (scopes.length === 0) {
        throw new IpcClientError("SCOPE_FORBIDDEN", "当前请求没有可见作用域", {
          reason_code: "SCOPE_FORBIDDEN",
        });
      }

      return withDb((db) => {
        if (!tableExists(db, "files")) {
          throw new IpcClientError("DOCUMENT_UNAVAILABLE", `文档不可用：${params.doc_id}`);
        }
        const fileRow = db
          .prepare(
            `SELECT file_id, doc_id, workspace_id, rel_path, mime, size_bytes, content_hash,
                    processing_depth, visibility, index_state, source_updated_at, indexed_at,
                    error_message
             FROM files
             WHERE doc_id = ? AND ${activeWorkspace(db)}`,
          )
          .get(params.doc_id) as Record<string, unknown> | undefined;

        if (!fileRow) {
          throw new IpcClientError("SCOPE_FORBIDDEN", `文档不存在或无权访问：${params.doc_id}`, {
            reason_code: "SCOPE_FORBIDDEN",
          });
        }
        const file = asFileRecord(fileRow);
        if (file.index_state === "deleted" || !scopes.includes(file.visibility) ||
            (params.workspace_id && file.workspace_id !== params.workspace_id)) {
          throw new IpcClientError("SCOPE_FORBIDDEN", `文档不存在或无权访问：${params.doc_id}`, {
            reason_code: "SCOPE_FORBIDDEN",
          });
        }

        if (file.index_state !== "indexed" && !(file.index_state === "pending" && file.indexed_at)) {
          throw new IpcClientError("UNSUPPORTED_CONTENT", "当前版本尚无可读正文");
        }
        let fullText = "";
        let title = file.rel_path.split(/[\\/]/).pop() ?? file.rel_path;

        if (tableExists(db, "parsed_documents")) {
          const parsedRow = db
            .prepare("SELECT text FROM parsed_documents WHERE file_id = ? AND content_hash = ?")
            .get(file.file_id, file.content_hash) as { text?: string } | undefined;
          if (typeof parsedRow?.text === "string" && parsedRow.text.length > 0) {
            fullText = parsedRow.text;
          }
        }

        if (fullText.length === 0 && tableExists(db, "chunks")) {
          const chunkRows = db
            .prepare(
              `SELECT start_line, end_line, title, text
               FROM chunks
               WHERE file_id = ? AND content_hash = ? AND workspace_id = ? AND rel_path = ?
               ORDER BY ${chunkSchema(db).order}`,
            )
            .all(file.file_id, file.content_hash, file.workspace_id, file.rel_path) as Array<Record<string, unknown>>;

          if (chunkRows.length === 0) {
            throw new IpcClientError(
              "DOCUMENT_UNAVAILABLE",
              `文档尚未生成可离线导航的索引内容：${params.doc_id}`,
            );
          }

          let maxLine = 0;
          const lineMap = new Map<number, string>();
          for (const row of chunkRows) {
            if (typeof row.title === "string" && row.title.trim().length > 0) {
              title = row.title;
            }
            const chunkStart = Math.max(1, Number(row.start_line ?? 1));
            const chunkLines = String(row.text ?? "").split(/\r?\n/);
            for (let i = 0; i < chunkLines.length; i += 1) {
              const lineNo = chunkStart + i;
              if (!lineMap.has(lineNo)) lineMap.set(lineNo, chunkLines[i]!);
              if (lineNo > maxLine) maxLine = lineNo;
            }
          }
          fullText = Array.from({ length: maxLine }, (_, idx) => lineMap.get(idx + 1) ?? "").join("\n");
        }

        if (fullText.length === 0) {
          throw new IpcClientError(
            "DOCUMENT_UNAVAILABLE",
            `文档尚无已入库文本，无法生成大纲：${params.doc_id}`,
          );
        }

        let outline = buildDocumentOutline({
          doc_id: file.doc_id,
          file_id: file.file_id,
          workspace_id: file.workspace_id,
          rel_path: file.rel_path,
          title,
          mime: file.mime,
          visibility: file.visibility,
          content_hash: file.content_hash,
          text: fullText,
          ...(params.max_depth !== undefined ? { max_depth: params.max_depth } : {}),
          ...(params.max_nodes !== undefined ? { max_nodes: params.max_nodes } : {}),
        });

        // 若本地 data_dir 旁存在已缓存的快模型大纲摘要且 content_hash 匹配，则离线自动合并。
        const summaryCachePath = join(dirname(options.sqlite_path), "outline-summaries.json");
        if (existsSync(summaryCachePath)) {
          try {
            const rawCache = JSON.parse(readFileSync(summaryCachePath, "utf8")) as {
              entries?: Record<string, CachedOutlineSummary>;
            };
            const cached =
              rawCache?.entries?.[`${file.doc_id}::${file.content_hash}`] ??
              rawCache?.entries?.[file.doc_id];
            if (cached) {
              outline = applyCachedOutlineSummaries(outline, cached);
            }
          } catch {
            // 摘要缓存文件损坏时静默回退到 0-LLM 确定性大纲。
          }
        }

        return { outline };
      });
    },

    async checkPath(_params: SecurityCheckPathParams): Promise<SecurityCheckPathResult> {
      return { allowed: false, reason_code: "ACTION_FORBIDDEN" };
    },
  };
}

function isDaemonUnreachableError(error: unknown): boolean {
  if (error instanceof IpcClientError && error.http_status === undefined && !error.reason_code) {
    return error.code === "IPC_NETWORK_ERROR" || error.code === "IPC_TIMEOUT";
  }
  return false;
}

/**
 * 双模自动切换客户端：
 * 1. 优先连常驻 `savaletd` HTTP IPC（保留实时文件切片与监听）；
 * 2. 若 `savaletd` 未启动（`IPC_NETWORK_ERROR` / `IPC_TIMEOUT`），只读操作无缝切换至
 *    本地直读 SQLite（`createSqliteReadonlySavaletdClient`）；
 * 3. 权限/作用域错误绝不降级；扫描与写入操作始终要求常驻 `savaletd`。
 */
export function createResilientSavaletdClient(
  options: ResilientSavaletdClientOptions,
): ResilientSavaletdClient {
  const httpClient =
    options.http_client ??
    createHttpSavaletdClient(options.ipc_endpoint ?? "http://127.0.0.1:8788", {
      timeout_ms: options.http_timeout_ms ?? 2500,
      ...(options.fetch_impl ? { fetch_impl: options.fetch_impl } : {}),
    });
  const sqliteClient = createSqliteReadonlySavaletdClient({
    sqlite_path: options.sqlite_path,
    get embedding() { return options.embedding ?? null; },
    ...(options.fetch_impl ? { fetch_impl: options.fetch_impl } : {}),
  });
  const retryMs =
    typeof options.daemon_retry_ms === "number" && options.daemon_retry_ms >= 0
      ? options.daemon_retry_ms
      : 5000;
  const now = options.now ?? Date.now;

  let daemonUnreachableUntil = 0;
  let mode: ResilientClientMode = "none";

  async function readWithFallback<T>(
    runHttp: () => Promise<T>,
    runSqlite: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const canTryDaemon = now() >= daemonUnreachableUntil;
    if (canTryDaemon) {
      try {
        const result = await runHttp();
        signal?.throwIfAborted();
        mode = "daemon";
        daemonUnreachableUntil = 0;
        return result;
      } catch (error) {
        // A cancelled read says nothing about daemon availability. Do not
        // open the offline index or divert the next caller into the cooldown.
        signal?.throwIfAborted();
        if (!isDaemonUnreachableError(error)) throw error;
        daemonUnreachableUntil = now() + retryMs;
      }
    }
    const result = await runSqlite();
    signal?.throwIfAborted();
    mode = "sqlite_readonly";
    return result;
  }

  return {
    lastMode(): ResilientClientMode {
      return mode;
    },

    health() {
      return readWithFallback(
        () => httpClient.health(),
        () => sqliteClient.health(),
      );
    },

    ...(httpClient.catalogSummary ? {
      catalogSummary: (params) => readWithFallback(
        () => httpClient.catalogSummary!(params),
        () => sqliteClient.catalogSummary!(params),
      ),
    } : {}),

    listCatalog(params, signal) {
      return readWithFallback(
        () => httpClient.listCatalog(params, signal),
        () => sqliteClient.listCatalog(params),
        signal,
      );
    },

    recentChanges(params) {
      return readWithFallback(
        () => httpClient.recentChanges(params),
        () => sqliteClient.recentChanges(params),
      );
    },

    searchIndex(params, signal) {
      return readWithFallback(
        () => httpClient.searchIndex(params, signal),
        () => sqliteClient.searchIndex(params),
        signal,
      );
    },

    sliceDocument(params, signal) {
      return readWithFallback(
        () => httpClient.sliceDocument(params, signal),
        () => sqliteClient.sliceDocument(params),
        signal,
      );
    },

    getOutline(params, signal) {
      return readWithFallback(
        () => resolveDocumentOutline(httpClient, params, signal),
        () => sqliteClient.getOutline!(params),
        signal,
      );
    },

    scanWorkspace(params) {
      return httpClient.scanWorkspace(params);
    },

    ...(httpClient.workspaceActivity ? { workspaceActivity: (params) => httpClient.workspaceActivity!(params) } : {}),
    ...(httpClient.setWorkspaceActivity ? { setWorkspaceActivity: (params) => httpClient.setWorkspaceActivity!(params) } : {}),

    checkPath(params) {
      return httpClient.checkPath(params);
    },

    ...(httpClient.registerWorkspace
      ? { registerWorkspace: (params) => httpClient.registerWorkspace!(params) }
      : {}),
    ...(httpClient.setCatalogExcluded
      ? { setCatalogExcluded: (params) => httpClient.setCatalogExcluded!(params) }
      : {}),
    ...(httpClient.unregisterWorkspace
      ? { unregisterWorkspace: (params) => httpClient.unregisterWorkspace!(params) }
      : {}),
    ...(httpClient.configureIndex
      ? { configureIndex: (params) => httpClient.configureIndex!(params) }
      : {}),
    ...(httpClient.embeddingStatus
      ? { embeddingStatus: (params) => httpClient.embeddingStatus!(params) }
      : {}),
    ...(httpClient.indexActivity
      ? { indexActivity: () => httpClient.indexActivity!() }
      : {}),
  };
}
