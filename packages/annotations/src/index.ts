import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type {
  AnnotationDriftStatus,
  AnnotationKind,
  AnnotationOrigin,
  AnnotationProposalInput,
  AnnotationStatus,
  AnnotationVisibility,
  DocumentAnnotation,
  EnrichedDocumentAnnotation,
  ViewerRole,
} from "@savalet/contracts";
import { redactText } from "@savalet/policy-core";

/**
 * Savalet 独立知识批注层与内容漂移检测引擎（D024）。
 *
 * 核心约束：
 * - 独立存储于 `<data_dir>/annotations.sqlite`（WAL 模式），绝不修改用户原文件，也与 `savaletd` 的
 *   `savalet.sqlite` 物理隔离，支持常驻服务与离线 CLI/MCP 并发安全访问；
 * - 外部 Agent 提交默认进入 `draft` 待审队列；仅在本地主人显式开启 `auto_approve_local_agent_annotations`
 *   时允许受信任本机 Agent 批注免审直接 `active`（标 `origin: "agent_auto"` 随时可退回或归档）；
 * - 公开访客（`guest`）严格只读，且仅能看到 `scope === "blog-public"` 且主人显式设为
 *   `visibility === "blog-public"` 的已生效批注；
 * - 按 `source_content_hash` 与源文档当前 `content_hash` 实时比对，自动标出 `fresh` / `stale` / `orphaned`。
 */

export const ANNOTATION_KINDS: readonly AnnotationKind[] = [
  "insight",
  "pitfall",
  "summary",
  "correction",
  "todo",
];

const VALID_KINDS = new Set<string>(ANNOTATION_KINDS);
const VALID_STATUSES = new Set<string>(["draft", "active", "rejected", "archived"]);
const VALID_ORIGINS = new Set<string>(["owner", "agent_draft", "agent_auto"]);
const VALID_VISIBILITIES = new Set<string>(["owner-private", "blog-public"]);

export const ANNOTATION_KIND_LABELS: Readonly<Record<AnnotationKind, string>> = {
  insight: "洞见",
  pitfall: "踩坑",
  summary: "摘要",
  correction: "勘误",
  todo: "待办",
};

export interface AnnotationStoreOptions {
  /** SQLite 文件路径（如 `<data_dir>/annotations.sqlite`）；传 `":memory:"` 用于内存单测。 */
  db_path: string;
  now?: () => Date;
}

export interface ProposeAnnotationOptions {
  origin?: AnnotationOrigin;
  /** 仅限本地主人显式开启信任开关时传入 `true`，外部访客绝不可传入。 */
  auto_approve?: boolean;
}

export interface AnnotationListFilter {
  viewer_role?: ViewerRole;
  visible_scopes?: readonly string[];
  annotation_ids?: readonly string[];
  doc_id?: string;
  doc_ids?: readonly string[];
  status?: AnnotationStatus | "all";
  kind?: AnnotationKind;
  limit?: number;
}

export interface AnnotationPatchInput {
  title?: string;
  body?: string;
  kind?: AnnotationKind;
  tags?: string[];
  anchor_start_line?: number | null;
  anchor_end_line?: number | null;
  anchor_heading?: string | null;
  visibility?: AnnotationVisibility;
}

export interface AnnotationStats {
  total: number;
  draft: number;
  active: number;
  rejected: number;
  archived: number;
  stale: number;
  orphaned: number;
  by_kind: Record<AnnotationKind, number>;
}

export type AnnotationIndexRow = Pick<DocumentAnnotation,
  "annotation_id" | "doc_id" | "source_content_hash" | "status" | "kind">;

export function annotationDrift(
  row: Pick<AnnotationIndexRow, "doc_id" | "source_content_hash">,
  hashes: ReadonlyMap<string, string>,
): AnnotationDriftStatus {
  const hash = hashes.get(row.doc_id);
  if (hash === undefined) return hashes.size ? "orphaned" : "fresh";
  return hash && row.source_content_hash && row.source_content_hash !== hash ? "stale" : "fresh";
}

export interface AnnotationStore {
  propose(input: AnnotationProposalInput, options?: ProposeAnnotationOptions): DocumentAnnotation;
  list(filter?: AnnotationListFilter): DocumentAnnotation[];
  getById(annotationId: string): DocumentAnnotation | null;
  approve(annotationId: string, patch?: AnnotationPatchInput): DocumentAnnotation | null;
  reject(annotationId: string): DocumentAnnotation | null;
  archive(annotationId: string): DocumentAnnotation | null;
  update(annotationId: string, patch: AnnotationPatchInput): DocumentAnnotation | null;
  reverify(annotationId: string, currentContentHash: string): DocumentAnnotation | null;
  remove(annotationId: string): boolean;
  enrichWithDrift(
    entries: readonly DocumentAnnotation[],
    hashByDocId: ReadonlyMap<string, string>,
  ): EnrichedDocumentAnnotation[];
  reviewIndex(visibleScopes: readonly string[]): AnnotationIndexRow[];
  stats(hashByDocId?: ReadonlyMap<string, string>, rows?: readonly AnnotationIndexRow[]): AnnotationStats;
  reviewQueue(visibleScopes: readonly string[], includePreviews?: boolean): {
    pending_count: number;
    active_count: number;
    pending: DocumentAnnotation[];
    active_anchors: Array<{ doc_id: string; source_content_hash: string; count: number }>;
  };
  close(): void;
}

function cleanText(raw: string, maxChars: number): string {
  return redactText(typeof raw === "string" ? raw : "")
    .replace(/\r\n/g, "\n")
    .trim()
    .slice(0, maxChars);
}

function normalizeKind(raw: unknown, fallback: AnnotationKind = "insight"): AnnotationKind {
  return typeof raw === "string" && VALID_KINDS.has(raw) ? (raw as AnnotationKind) : fallback;
}

function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const tag = redactText(item).trim().replace(/^#+/, "").slice(0, 32);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= 8) break;
  }
  return out;
}

function normalizeLine(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num) || num < 1) return null;
  return Math.floor(num);
}

function rowToAnnotation(row: Record<string, unknown>): DocumentAnnotation {
  let tags: string[] = [];
  if (typeof row.tags_json === "string" && row.tags_json.length > 0) {
    try {
      const parsed: unknown = JSON.parse(row.tags_json);
      tags = normalizeTags(parsed);
    } catch {
      tags = [];
    }
  }
  const kind = normalizeKind(row.kind, "insight");
  const status: AnnotationStatus =
    typeof row.status === "string" && VALID_STATUSES.has(row.status)
      ? (row.status as AnnotationStatus)
      : "draft";
  const origin: AnnotationOrigin =
    typeof row.origin === "string" && VALID_ORIGINS.has(row.origin)
      ? (row.origin as AnnotationOrigin)
      : "agent_draft";
  const visibility: AnnotationVisibility =
    typeof row.visibility === "string" && VALID_VISIBILITIES.has(row.visibility)
      ? (row.visibility as AnnotationVisibility)
      : "owner-private";

  return {
    annotation_id: String(row.annotation_id ?? ""),
    doc_id: String(row.doc_id ?? ""),
    workspace_id: String(row.workspace_id ?? ""),
    rel_path: String(row.rel_path ?? ""),
    scope: String(row.scope ?? ""),
    visibility,
    anchor_start_line: normalizeLine(row.anchor_start_line),
    anchor_end_line: normalizeLine(row.anchor_end_line),
    anchor_heading:
      typeof row.anchor_heading === "string" && row.anchor_heading.trim().length > 0
        ? row.anchor_heading.trim()
        : null,
    source_content_hash: String(row.source_content_hash ?? ""),
    kind,
    title: String(row.title ?? ""),
    body: String(row.body ?? ""),
    tags,
    status,
    origin,
    source_agent: String(row.source_agent ?? "unknown"),
    created_at: String(row.created_at ?? ""),
    updated_at: String(row.updated_at ?? ""),
    verified_at:
      typeof row.verified_at === "string" && row.verified_at.length > 0 ? row.verified_at : null,
  };
}

// Export logical rows in a single SQLite read snapshot, including committed
// WAL entries. Never copy a source database, its triggers, or its WAL over a live store.
const transferColumns = [
  "annotation_id", "doc_id", "workspace_id", "rel_path", "scope", "visibility",
  "anchor_start_line", "anchor_end_line", "anchor_heading", "source_content_hash",
  "kind", "title", "body", "tags_json", "status", "origin", "source_agent",
  "created_at", "updated_at", "verified_at",
];

export function exportAnnotationRows(path: string): string {
  // Opening a closed WAL database in ordinary read-only mode can create
  // -shm/-wal files beside it. Only immutable readers of a clean DB avoid this.
  // For a live WAL use SQLite's normal snapshot to include committed pages.
  const hasWal = () => (statSync(path + "-wal", { throwIfNoEntry: false })?.size ?? 0) > 0;
  const live = hasWal();
  if (live && !existsSync(path + "-shm")) throw new Error("请先正常打开并退出旧版，再迁移批注。");
  const before = statSync(path, { bigint: true }).mtimeNs;
  const db = new DatabaseSync(live ? path : pathToFileURL(path).href + "?immutable=1", { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='annotations'").get()) {
      throw new Error("无法识别知识批注数据库");
    }
    const rows = db.prepare("SELECT " + transferColumns.join(",") + " FROM annotations ORDER BY annotation_id LIMIT 50001").all();
    if (rows.length > 50000) throw new Error("批注数量超出单次备份上限");
    if (!live && (hasWal() || statSync(path, { bigint: true }).mtimeNs !== before)) throw new Error("批注已变化，请重试。");
    return JSON.stringify(rows);
  } finally { db.close(); }
}

export function restoreAnnotationRows(path: string, serialized: string): void {
  const rows: unknown = JSON.parse(serialized);
  if (!Array.isArray(rows) || rows.length > 50000) throw new Error("批注备份格式无效");
  createAnnotationStore({ db_path: path }).close();
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE; DELETE FROM annotations");
    const statement = db.prepare("INSERT INTO annotations (" + transferColumns.join(",") + ") VALUES (" +
      transferColumns.map(() => "?").join(",") + ")");
    for (const item of rows) {
      if (!item || typeof item.annotation_id !== "string" || !Array.isArray(JSON.parse(item.tags_json))) {
        throw new Error("批注备份格式无效");
      }
      statement.run(...transferColumns.map(key => {
        const value: unknown = item[key];
        if (typeof value === "string" || typeof value === "number" || value === null) return value;
        throw new Error("批注字段无效");
      }));
    }
    db.exec("COMMIT");
  } finally { db.close(); }
}

export function createAnnotationStore(options: AnnotationStoreOptions): AnnotationStore {
  const clock = options.now ?? (() => new Date());
  const dbPath = options.db_path;
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  if (dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;");
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS annotations (
      annotation_id TEXT PRIMARY KEY,
      doc_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      scope TEXT NOT NULL,
      visibility TEXT NOT NULL DEFAULT 'owner-private',
      anchor_start_line INTEGER,
      anchor_end_line INTEGER,
      anchor_heading TEXT,
      source_content_hash TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'insight',
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'draft',
      origin TEXT NOT NULL DEFAULT 'agent_draft',
      source_agent TEXT NOT NULL DEFAULT 'unknown',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      verified_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_annotations_doc_status ON annotations(doc_id, status);
    CREATE INDEX IF NOT EXISTS idx_annotations_status_updated ON annotations(status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_annotations_scope_status ON annotations(scope, status);
  `);

  function getById(annotationId: string): DocumentAnnotation | null {
    if (typeof annotationId !== "string" || annotationId.trim().length === 0) return null;
    const row = db
      .prepare("SELECT * FROM annotations WHERE annotation_id = ?")
      .get(annotationId.trim()) as Record<string, unknown> | undefined;
    return row ? rowToAnnotation(row) : null;
  }

  function propose(
    input: AnnotationProposalInput,
    opts: ProposeAnnotationOptions = {},
  ): DocumentAnnotation {
    const docId = String(input.doc_id ?? "").trim().slice(0, 128);
    const workspaceId = String(input.workspace_id ?? "").trim().slice(0, 128);
    const relPath = cleanText(input.rel_path, 512).replace(/\\/g, "/");
    const scope = String(input.scope ?? "").trim().slice(0, 128);
    const title = cleanText(input.title, 160);
    const body = cleanText(input.body, 4000);
    if (!docId || !scope || !title || !body) {
      throw new Error("INVALID_ANNOTATION: doc_id、scope、title 与 body 均为必填项");
    }

    const kind = normalizeKind(input.kind, "insight");
    const tags = normalizeTags(input.tags);
    const startLine = normalizeLine(input.anchor_start_line);
    const rawEnd = normalizeLine(input.anchor_end_line);
    const endLine = startLine !== null && rawEnd !== null ? Math.max(startLine, rawEnd) : rawEnd;
    const anchorHeading =
      typeof input.anchor_heading === "string" && input.anchor_heading.trim().length > 0
        ? cleanText(input.anchor_heading, 160)
        : null;
    const sourceHash = String(input.source_content_hash ?? "").trim().slice(0, 160);
    const sourceAgent = cleanText(input.source_agent ?? "external-agent", 48) || "external-agent";

    const isOwnerOrigin = opts.origin === "owner";
    const autoApprove = !isOwnerOrigin && opts.auto_approve === true;
    const origin: AnnotationOrigin = isOwnerOrigin
      ? "owner"
      : autoApprove
        ? "agent_auto"
        : "agent_draft";
    const status: AnnotationStatus = isOwnerOrigin || autoApprove ? "active" : "draft";

    // 安全约束：外部 Agent 永远只能创建 owner-private；只有主人对 blog-public 文档显式指定才允许公开。
    const visibility: AnnotationVisibility =
      isOwnerOrigin && input.visibility === "blog-public" && scope === "blog-public"
        ? "blog-public"
        : "owner-private";

    const now = clock().toISOString();
    const verifiedAt = status === "active" ? now : null;

    // 同一文档同名 pending draft 去重合并，防止外部 Agent 反复重试刷屏
    if (status === "draft") {
      const existing = db
        .prepare(
          `SELECT annotation_id FROM annotations
           WHERE doc_id = ? AND status = 'draft' AND title = ?
           LIMIT 1`,
        )
        .get(docId, title) as { annotation_id?: string } | undefined;
      if (existing?.annotation_id) {
        db.prepare(
          `UPDATE annotations
           SET body = ?, kind = ?, tags_json = ?, anchor_start_line = ?, anchor_end_line = ?,
               anchor_heading = ?, source_content_hash = ?, source_agent = ?, updated_at = ?
           WHERE annotation_id = ?`,
        ).run(
          body,
          kind,
          JSON.stringify(tags),
          startLine,
          endLine,
          anchorHeading,
          sourceHash,
          sourceAgent,
          now,
          existing.annotation_id,
        );
        return getById(existing.annotation_id)!;
      }
    }

    const annotationId = `ann_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    db.prepare(
      `INSERT INTO annotations (
        annotation_id, doc_id, workspace_id, rel_path, scope, visibility,
        anchor_start_line, anchor_end_line, anchor_heading, source_content_hash,
        kind, title, body, tags_json, status, origin, source_agent,
        created_at, updated_at, verified_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      annotationId,
      docId,
      workspaceId,
      relPath,
      scope,
      visibility,
      startLine,
      endLine,
      anchorHeading,
      sourceHash,
      kind,
      title,
      body,
      JSON.stringify(tags),
      status,
      origin,
      sourceAgent,
      now,
      now,
      verifiedAt,
    );

    return getById(annotationId)!;
  }

  function list(filter: AnnotationListFilter = {}): DocumentAnnotation[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    const isGuest = filter.viewer_role === "guest";
    if (isGuest) {
      clauses.push("status = 'active'");
      clauses.push("visibility = 'blog-public'");
      clauses.push("scope = 'blog-public'");
    } else if (filter.status && filter.status !== "all" && VALID_STATUSES.has(filter.status)) {
      clauses.push("status = ?");
      params.push(filter.status);
    }

    if (Array.isArray(filter.visible_scopes)) {
      const scopes = [
        ...new Set(
          filter.visible_scopes.filter((s): s is string => typeof s === "string" && s.length > 0),
        ),
      ];
      if (scopes.length === 0) return [];
      clauses.push(`scope IN (${scopes.map(() => "?").join(", ")})`);
      params.push(...scopes);
    }

    if (filter.annotation_ids) {
      if (!filter.annotation_ids.length) return [];
      clauses.push(`annotation_id IN (${filter.annotation_ids.map(() => "?").join(", ")})`);
      params.push(...filter.annotation_ids);
    }

    if (typeof filter.doc_id === "string" && filter.doc_id.trim().length > 0) {
      clauses.push("doc_id = ?");
      params.push(filter.doc_id.trim());
    } else if (Array.isArray(filter.doc_ids)) {
      const ids = [
        ...new Set(filter.doc_ids.filter((id): id is string => typeof id === "string" && id.length > 0)),
      ];
      if (ids.length === 0) return [];
      clauses.push(`doc_id IN (${ids.map(() => "?").join(", ")})`);
      params.push(...ids);
    }

    if (filter.kind && VALID_KINDS.has(filter.kind)) {
      clauses.push("kind = ?");
      params.push(filter.kind);
    }

    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 200)));
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db
      .prepare(
        `SELECT * FROM annotations ${whereSql} ORDER BY updated_at DESC, created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params, limit) as Array<Record<string, unknown>>;

    return rows.map(rowToAnnotation);
  }

  function applyPatch(
    existing: DocumentAnnotation,
    patch: AnnotationPatchInput | undefined,
    nextStatus?: AnnotationStatus,
  ): DocumentAnnotation {
    const title =
      typeof patch?.title === "string" && patch.title.trim().length > 0
        ? cleanText(patch.title, 160)
        : existing.title;
    const body =
      typeof patch?.body === "string" && patch.body.trim().length > 0
        ? cleanText(patch.body, 4000)
        : existing.body;
    const kind = patch?.kind ? normalizeKind(patch.kind, existing.kind) : existing.kind;
    const tags = patch?.tags !== undefined ? normalizeTags(patch.tags) : existing.tags;
    const startLine =
      patch?.anchor_start_line !== undefined
        ? normalizeLine(patch.anchor_start_line)
        : existing.anchor_start_line;
    const rawEnd =
      patch?.anchor_end_line !== undefined
        ? normalizeLine(patch.anchor_end_line)
        : existing.anchor_end_line;
    const endLine = startLine !== null && rawEnd !== null ? Math.max(startLine, rawEnd) : rawEnd;
    const anchorHeading =
      patch?.anchor_heading !== undefined
        ? typeof patch.anchor_heading === "string" && patch.anchor_heading.trim().length > 0
          ? cleanText(patch.anchor_heading, 160)
          : null
        : existing.anchor_heading;

    let visibility = existing.visibility;
    if (patch?.visibility === "owner-private") {
      visibility = "owner-private";
    } else if (patch?.visibility === "blog-public" && existing.scope === "blog-public") {
      visibility = "blog-public";
    }

    const status = nextStatus ?? existing.status;
    const now = clock().toISOString();
    const verifiedAt =
      nextStatus === "active" ? now : existing.verified_at;

    db.prepare(
      `UPDATE annotations
       SET title = ?, body = ?, kind = ?, tags_json = ?, anchor_start_line = ?,
           anchor_end_line = ?, anchor_heading = ?, visibility = ?, status = ?,
           updated_at = ?, verified_at = ?
       WHERE annotation_id = ?`,
    ).run(
      title,
      body,
      kind,
      JSON.stringify(tags),
      startLine,
      endLine,
      anchorHeading,
      visibility,
      status,
      now,
      verifiedAt,
      existing.annotation_id,
    );

    return getById(existing.annotation_id)!;
  }

  function approve(annotationId: string, patch?: AnnotationPatchInput): DocumentAnnotation | null {
    const existing = getById(annotationId);
    if (!existing) return null;
    return applyPatch(existing, patch, "active");
  }

  function reject(annotationId: string): DocumentAnnotation | null {
    const existing = getById(annotationId);
    if (!existing) return null;
    return applyPatch(existing, undefined, "rejected");
  }

  function archive(annotationId: string): DocumentAnnotation | null {
    const existing = getById(annotationId);
    if (!existing) return null;
    return applyPatch(existing, undefined, "archived");
  }

  function update(annotationId: string, patch: AnnotationPatchInput): DocumentAnnotation | null {
    const existing = getById(annotationId);
    if (!existing) return null;
    return applyPatch(existing, patch);
  }

  function reverify(annotationId: string, currentContentHash: string): DocumentAnnotation | null {
    const existing = getById(annotationId);
    if (!existing) return null;
    const hash = String(currentContentHash ?? "").trim().slice(0, 160);
    const now = clock().toISOString();
    db.prepare(
      `UPDATE annotations
       SET source_content_hash = ?, verified_at = ?, updated_at = ?
       WHERE annotation_id = ?`,
    ).run(hash, now, now, existing.annotation_id);
    return getById(existing.annotation_id)!;
  }

  function remove(annotationId: string): boolean {
    const res = db
      .prepare("DELETE FROM annotations WHERE annotation_id = ?")
      .run(annotationId.trim());
    return Number(res.changes ?? 0) > 0;
  }

  function enrichWithDrift(
    entries: readonly DocumentAnnotation[],
    hashByDocId: ReadonlyMap<string, string>,
  ): EnrichedDocumentAnnotation[] {
    return entries.map(entry => ({
      ...entry, drift_status: annotationDrift(entry, hashByDocId),
      current_content_hash: hashByDocId.get(entry.doc_id) ?? null,
    }));
  }

  // Only load titles, bodies and tags for the visible page. Match list() ordering even on timestamp ties.
  function reviewIndex(visibleScopes?: readonly string[]): AnnotationIndexRow[] {
    const scopes = [...new Set(visibleScopes)];
    if (visibleScopes && !scopes.length) return [];
    const where = visibleScopes ? `WHERE scope IN (${scopes.map(() => "?").join(", ")})` : "";
    return db.prepare(
      `SELECT annotation_id, doc_id, source_content_hash, status, kind FROM annotations ${where}
       ORDER BY updated_at DESC, created_at DESC, rowid DESC`,
    ).all(...scopes) as AnnotationIndexRow[];
  }

  function reviewQueue(visibleScopes: readonly string[], includePreviews = true): ReturnType<AnnotationStore["reviewQueue"]> {
    const scopes = [...new Set(visibleScopes)];
    if (scopes.length === 0) return { pending_count: 0, active_count: 0, pending: [], active_anchors: [] };
    const visible = `scope IN (${scopes.map(() => "?").join(", ")})`;
    const counts = db.prepare(
      `SELECT SUM(status = 'draft') AS drafts, SUM(status = 'active') AS active FROM annotations WHERE ${visible}`,
    ).get(...scopes);
    const anchors = db.prepare(
      `SELECT doc_id, source_content_hash, COUNT(*) AS count FROM annotations
       WHERE ${visible} AND status = 'active' AND source_content_hash <> ''
       GROUP BY doc_id, source_content_hash`,
    ).all(...scopes) as Array<{ doc_id: string; source_content_hash: string; count: number }>;
    return {
      pending_count: Number(counts?.drafts ?? 0),
      active_count: Number(counts?.active ?? 0),
      pending: includePreviews ? list({ visible_scopes: scopes, status: "draft", limit: 5 }) : [],
      active_anchors: anchors,
    };
  }

  function stats(hashByDocId?: ReadonlyMap<string, string>, all: readonly AnnotationIndexRow[] = reviewIndex()): AnnotationStats {
    const byKind: Record<AnnotationKind, number> = {
      insight: 0,
      pitfall: 0,
      summary: 0,
      correction: 0,
      todo: 0,
    };
    let draft = 0;
    let active = 0;
    let rejected = 0;
    let archived = 0;
    let stale = 0;
    let orphaned = 0;

    for (let i = 0; i < all.length; i += 1) {
      const item = all[i]!;
      byKind[item.kind] += 1;
      if (item.status === "draft") draft += 1;
      else if (item.status === "active") active += 1;
      else if (item.status === "rejected") rejected += 1;
      else if (item.status === "archived") archived += 1;

      const drift = hashByDocId && annotationDrift(item, hashByDocId);
      if (item.status === "active" && drift === "stale") stale += 1;
      if (item.status === "active" && drift === "orphaned") orphaned += 1;
    }

    return {
      total: all.length,
      draft,
      active,
      rejected,
      archived,
      stale,
      orphaned,
      by_kind: byKind,
    };
  }

  return {
    propose,
    list,
    getById,
    approve,
    reject,
    archive,
    update,
    reverify,
    remove,
    enrichWithDrift,
    reviewIndex,
    stats,
    reviewQueue,
    close() {
      db.close();
    },
  };
}

/**
 * 以只读模式从 `savalet.sqlite` 快速读取 `doc_id -> content_hash` 映射，供在线/离线漂移检测使用。
 */
export function loadDocContentHashMapFromSqlite(
  sqlitePath: string,
  docIds?: readonly string[],
): Map<string, string> {
  const result = new Map<string, string>();
  if (!sqlitePath || !existsSync(sqlitePath)) return result;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(sqlitePath, { readOnly: true });
    const hasFiles = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'files'")
      .get();
    if (!hasFiles) return result;

    if (Array.isArray(docIds) && docIds.length > 0) {
      const uniq = [...new Set(docIds.filter((id) => typeof id === "string" && id.length > 0))];
      if (uniq.length === 0) return result;
      const rows = db
        .prepare(
          `SELECT doc_id, content_hash FROM files
           WHERE index_state != 'deleted' AND doc_id IN (${uniq.map(() => "?").join(", ")})`,
        )
        .all(...uniq) as Array<{ doc_id?: string; content_hash?: string }>;
      for (const row of rows) {
        if (typeof row.doc_id === "string" && typeof row.content_hash === "string") {
          result.set(row.doc_id, row.content_hash);
        }
      }
      return result;
    }

    const rows = db
      .prepare("SELECT doc_id, content_hash FROM files WHERE index_state != 'deleted'")
      .all() as Array<{ doc_id?: string; content_hash?: string }>;
    for (const row of rows) {
      if (typeof row.doc_id === "string" && typeof row.content_hash === "string") {
        result.set(row.doc_id, row.content_hash);
      }
    }
  } catch {
    // SQLite 暂不可读时返回空映射，不阻塞检索主链路。
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
  return result;
}

/**
 * 读取主人是否显式开启了「允许受信任本机 Agent 批注免审直接生效」（默认严格为 false）。
 */
export function readAutoApproveAnnotationsSetting(dataDir: string): boolean {
  if (!dataDir) return false;
  const settingsPath = join(dataDir, "harness-settings.json");
  if (!existsSync(settingsPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      safety?: { auto_approve_local_agent_annotations?: unknown };
    };
    return parsed?.safety?.auto_approve_local_agent_annotations === true;
  } catch {
    return false;
  }
}

/**
 * 将已生效的相关批注渲染为紧凑 Markdown 片段（供 `savalet_brief` / `outline` / RAG 提示词复用）。
 */
export function formatAnnotationsMarkdown(
  annotations: readonly EnrichedDocumentAnnotation[],
  maxChars = 1600,
): string {
  if (annotations.length === 0) return "";
  const lines: string[] = [];
  let used = 0;

  for (const ann of annotations) {
    const kindLabel = ANNOTATION_KIND_LABELS[ann.kind] ?? ann.kind;
    const anchor =
      ann.anchor_start_line !== null
        ? ann.anchor_end_line !== null && ann.anchor_end_line !== ann.anchor_start_line
          ? `L${ann.anchor_start_line}-L${ann.anchor_end_line}`
          : `L${ann.anchor_start_line}`
        : ann.anchor_heading ?? "";
    const driftTag =
      ann.drift_status === "stale"
        ? " [原文已更新·可能过时]"
        : ann.drift_status === "orphaned"
          ? " [源文档已移除]"
          : "";
    const loc = anchor ? `${ann.rel_path}:${anchor}` : ann.rel_path;
    const block = `- **[${kindLabel}] ${ann.title}** (\`${loc}\`, 来源: ${ann.source_agent})${driftTag}\n  ${ann.body.replace(/\n+/g, " ").slice(0, 320)}`;
    if (used + block.length > maxChars && lines.length > 0) break;
    lines.push(block);
    used += block.length + 1;
  }

  return lines.join("\n");
}
