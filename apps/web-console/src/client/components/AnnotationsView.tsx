/**
 * 跨 Agent 知识批注与漂移中心（D024）：
 * - 集中审阅外部 Agent（Claude Code / OpenCode 等）提交的批注草稿；
 * - 管理已生效批注、按类型（洞见 / 踩坑 / 摘要 / 勘误 / 待办）与漂移状态筛选；
 * - 原文件 content_hash 变动时标黄提示「原文已更新 · 可能过时」，支持一键「核实仍有效」同步最新哈希；
 * - 独立于原文件存储，绝不修改任何 PDF、源码或笔记。
 */

import { useEffect, useRef, useState } from "react";
import {
  ApiError,
  approveAnnotation,
  archiveAnnotation,
  deleteAnnotation,
  fetchAnnotations,
  fetchDocumentSlice,
  rejectAnnotation,
  reverifyAnnotation,
  updateAnnotation,
} from "../lib/api.ts";
import type {
  AnnotationKind,
  AnnotationStats,
  DocumentSlice,
  EnrichedDocumentAnnotation,
} from "../lib/types.ts";
import { CheckIcon, RefreshIcon } from "./icons.tsx";
import { PageNav } from "./PageNav.tsx";

export interface AnnotationsViewProps {
  en?: boolean;
  publicAccess?: boolean;
  onBackToChat: () => void;
  onStatsLoaded?: (stats: AnnotationStats) => void;
  onNotify?: (message: string) => void;
}

type FilterTab = "all" | "draft" | "active" | "stale";
type Edit = Pick<EnrichedDocumentAnnotation, "title" | "body" | "kind">;

const ENGLISH_KINDS: Record<AnnotationKind, string> = {
  insight: "Insight",
  pitfall: "Pitfall",
  summary: "Summary",
  correction: "Correction",
  todo: "To-do",
};

const CHINESE_KINDS: Record<AnnotationKind, string> = {
  insight: "洞见",
  pitfall: "踩坑",
  summary: "摘要",
  correction: "勘误",
  todo: "待办",
};

function formatAnchor(ann: EnrichedDocumentAnnotation): string {
  const base = ann.rel_path || ann.doc_id;
  if (ann.anchor_start_line !== null) {
    const range =
      ann.anchor_end_line !== null && ann.anchor_end_line !== ann.anchor_start_line
        ? `L${ann.anchor_start_line}-L${ann.anchor_end_line}`
        : `L${ann.anchor_start_line}`;
    return `${base}:${range}`;
  }
  return ann.anchor_heading ? `${base} § ${ann.anchor_heading}` : base;
}

function formatTime(iso: string, en: boolean): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16);
  return date.toLocaleString(en ? "en" : "zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const PAGE_SIZE = 24;

function AnnotationSource({ annotation, busy, verify, en }: {
  en: boolean;
  annotation: EnrichedDocumentAnnotation;
  busy: boolean;
  verify: (version: string) => void;
}) {
  const [slice, setSlice] = useState<DocumentSlice | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const version = slice?.content_version;
  const { doc_id, anchor_start_line, anchor_end_line } = annotation;
  useEffect(() => {
    const controller = new AbortController();
    setSlice(null);
    setUnavailable(false);
    const start = Math.max(1, (anchor_start_line ?? 1) - 4);
    const end = Math.min(start + 79, (anchor_end_line ?? anchor_start_line ?? 16) + 8);
    void fetchDocumentSlice({ doc_id, start_line: start, end_line: end }, controller.signal)
      .then(result => {
        if (controller.signal.aborted) return;
        if (result.doc_id !== doc_id || !result.text.trim()) setUnavailable(true);
        else setSlice(result);
      }, () => { if (!controller.signal.aborted) setUnavailable(true); });
    return () => controller.abort();
  }, [doc_id, anchor_start_line, anchor_end_line, attempt]);

  return (
    <section className="v2-ann-source" aria-label={en ? "Source excerpt" : "原文片段"}>
      <div className="v2-ann-source-bar">
        <span role="status">{unavailable ? (en ? "Could not load this excerpt" : "暂时读不到这段原文") : slice
          ? en ? `Source · Lines ${slice.start_line}–${slice.end_line}` : `当前原文 · 第 ${slice.start_line}–${slice.end_line} 行` : (en ? "Loading excerpt…" : "正在读取原文…")}</span>
        {(unavailable || slice) && <button type="button" className="v2-ghost-pill" disabled={busy}
          onClick={() => setAttempt(value => value + 1)}><RefreshIcon/>{en ? "Reload" : "重新读取"}</button>}
      </div>
      {slice && <pre tabIndex={0}>{slice.text}</pre>}
      {annotation.status === "active" && annotation.drift_status === "stale" && version && (
        <button type="button" className="v2-btn-pill primary" disabled={busy}
          onClick={() => verify(version)}>
          <CheckIcon width={14} height={14}/>{en ? "Confirm still valid" : "核实仍有效"}
        </button>
      )}
    </section>
  );
}

export function AnnotationsView({
  en = false,
  publicAccess = false,
  onBackToChat,
  onStatsLoaded,
  onNotify,
}: AnnotationsViewProps) {
  const kinds = en ? ENGLISH_KINDS : CHINESE_KINDS;
  const kindOptions = Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{label}</option>);
  const [tab, setTab] = useState<FilterTab>("all");
  const [kindFilter, setKindFilter] = useState<AnnotationKind | "">("");
  const [items, setItems] = useState<EnrichedDocumentAnnotation[]>([]);
  const [stats, setStats] = useState<AnnotationStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // Keep drafts in this owner view only. Filtering or saving another row
  // must never discard a draft or apply its fields to a different annotation.
  const [edits, setEdits] = useState(() => new Map<string, Edit>());

  const [page, setPage] = useState(0);
  const [total, setTotal] = useState(0);
  const [sourceId, setSourceId] = useState("");
  const [deleteId, setDeleteId] = useState("");
  const [revision, setRevision] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setTotal(0);
    setSourceId("");
    setDeleteId("");
    setItems([]);
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [tab, kindFilter, page]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    const load = async () => {
      try {
        const res = await fetchAnnotations({
          status: tab === "draft" ? "draft" : tab === "active" || tab === "stale" ? "active" : "all",
          ...(tab === "stale" ? { drift: "stale" } : {}),
          ...(kindFilter ? { kind: kindFilter } : {}),
          limit: PAGE_SIZE, offset: page * PAGE_SIZE,
        }, controller.signal);
        if (controller.signal.aborted) return;
        setTotal(res.total);
        setStats(res.stats);
        onStatsLoaded?.(res.stats);
        if (page && page * PAGE_SIZE >= res.total) {
          setPage(Math.max(0, Math.ceil(res.total / PAGE_SIZE) - 1));
          return;
        }
        setItems(res.annotations);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : (en ? "Could not load annotations" : "加载知识批注失败"));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [page, tab, kindFilter, revision, onStatsLoaded, en]);

  function reload() {
    setDeleteId("");
    setRevision(value => value + 1);
  }

  async function runAction(id: string, fn: () => Promise<{ annotation: EnrichedDocumentAnnotation } | { deleted: boolean }>, toast: string) {
    if (busyId) return;
    setBusyId(id);
    try {
      const result = await fn();
      // The follow-up list request may fail. Reflect the acknowledged change immediately.
      setItems(rows => "annotation" in result
        ? rows.map(row => row.annotation_id === id ? { ...row, ...result.annotation } : row)
        : rows.filter(row => row.annotation_id !== id));
      finishEdit(id);
      onNotify?.(toast);
      reload();
    } catch (err) {
      if (err instanceof ApiError && err.status === 412) {
        setSourceId("");
        onNotify?.((en ? "The source changed again. Review the latest version first." : "原文已再次更新，请重新查看后核实。"));
        reload();
      } else {
        onNotify?.(err instanceof Error ? err.message : (en ? "Action failed. Try again." : "操作失败，请重试"));
      }
    } finally {
      setBusyId(null);
    }
  }

  const pagination = (
    <PageNav label={en ? "Annotation pages" : "批注分页"} page={page} size={PAGE_SIZE} total={total}
      disabled={loading || !!busyId} onPage={setPage}/>
  );
  function setEdit(id: string, value: Edit) {
    setDeleteId("");
    setEdits(previous => new Map(previous).set(id, value));
  }

  function finishEdit(id: string) {
    setEdits(previous => {
      if (!previous.has(id)) return previous;
      const next = new Map(previous);
      next.delete(id);
      return next;
    });
  }

  async function saveEdit(id: string, edit: Edit) {
    if (!edit.title.trim() || !edit.body.trim()) return;
    await runAction(
      id,
      () =>
        updateAnnotation(id, {
          title: edit.title.trim(),
          body: edit.body.trim(),
          kind: edit.kind,
        }),
      (en ? "Annotation updated" : "已更新知识批注"),
    );
  }

  return (
    <div className="v2-subview">
      <div className="v2-stage-header">
        <div className="v2-stage-header-left">
          <span className="v2-stage-title">{en ? "Annotations" : "知识批注"}</span>
          <span className="v2-scope-pill">{en ? "Read-only source" : "原文只读"}</span>
        </div>
        <div className="v2-stage-header-actions">
          <button
            type="button"
            className="v2-ghost-pill"
            onClick={reload}
            disabled={loading || !!busyId}
          >
            <RefreshIcon width={13} height={13} />
            <span>{loading ? (en ? "Refreshing…" : "同步中…") : (en ? "Refresh" : "刷新")}</span>
          </button>
          <button type="button" className="v2-ghost-pill" onClick={onBackToChat}>
            {en ? "Back to chat" : "返回对话"}
          </button>
        </div>
      </div>

      <div className="v2-page-scroll" ref={scroll}>
        <div className="v2-page-inner v2-ann-wrap">
          <div className="v2-ann-summary-bar">
            <div className="v2-ann-metric">
              <span className="v2-ann-metric-label">{en ? "Drafts" : "待审草稿"}</span>
              <strong className={stats && stats.draft > 0 ? "v2-ann-metric-val warn" : "v2-ann-metric-val"}>
                {stats?.draft ?? 0}
              </strong>
            </div>
            <div className="v2-ann-metric">
              <span className="v2-ann-metric-label">{en ? "Active" : "已生效批注"}</span>
              <strong className="v2-ann-metric-val">{stats?.active ?? 0}</strong>
            </div>
            <div className="v2-ann-metric">
              <span className="v2-ann-metric-label">{en ? "Source updated" : "原文有更新"}</span>
              <strong className={stats && stats.stale > 0 ? "v2-ann-metric-val amber" : "v2-ann-metric-val"}>
                {stats?.stale ?? 0}
              </strong>
            </div>
            <div className="v2-ann-metric">
              <span className="v2-ann-metric-label">{en ? "Total" : "全部批注"}</span>
              <strong className="v2-ann-metric-val">{stats?.total ?? 0}</strong>
            </div>
          </div>

          <div className="v2-ann-toolbar">
            <div className="v2-seg-pills" role="tablist" aria-label={en ? "Filter by status" : "批注状态筛选"}>
              {(
                [
                  ["all", (en ? "All" : "全部")],
                  ["draft", `${en ? "Drafts" : "待审草稿"} (${stats?.draft ?? 0})`],
                  ["active", `${en ? "Active" : "已生效"} (${stats?.active ?? 0})`],
                  ["stale", `${en ? "Possibly outdated" : "可能过时"} (${stats?.stale ?? 0})`],
                ] as Array<[FilterTab, string]>
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={tab === id}
                  className={tab === id ? "v2-seg-pill active" : "v2-seg-pill"}
                  onClick={() => { setTab(id); setPage(0); }}
                >
                  {label}
                </button>
              ))}
            </div>

            <select
              className="select-input v2-ann-kind-select"
              aria-label={en ? "Filter by type" : "按批注类型筛选"}
              value={kindFilter}
              onChange={(e) => { setKindFilter(e.target.value as AnnotationKind | ""); setPage(0); }}
            >
              <option value="">{en ? "All types" : "全部类型"}</option>
              {kindOptions}
            </select>
          </div>

          {error ? <p className="answer-error" role="alert">{error} <button type="button" className="v2-ghost-pill"
            disabled={loading || !!busyId} onClick={reload}>{en ? "Retry" : "重试"}</button></p> : null}

          {pagination}
          {!error && !loading && items.length === 0 ? (
            <div className="v2-ann-empty">
              <h4>{stats?.total ? (en ? "No matching annotations" : "没有符合条件的批注") : (en ? "No annotations yet" : "还没有批注")}</h4>
              <p>{stats?.total ? (en ? "Try a different type or status." : "试试其他类型或状态。") : (en ? "Open a document to add a note. Annotations from other agents also appear here." : "打开知识库中的文档即可添加批注。外部 Agent 提交的批注也会出现在这里。")}</p>
            </div>
          ) : null}

          <div className="v2-ann-list">
            {items.map((ann) => {
              const id = ann.annotation_id;
              const edit = edits.get(id);
              const saving = busyId === id;
              const isBusy = !!busyId || loading || !!edit;
              return (
                <article
                  key={ann.annotation_id}
                  className={
                    ann.drift_status === "stale"
                      ? "v2-ann-card stale"
                      : ann.status === "draft"
                        ? "v2-ann-card draft"
                        : "v2-ann-card"
                  }
                >
                  <div className="v2-ann-card-head">
                    <div className="v2-ann-badges">
                      <span className={`v2-ann-kind kind-${ann.kind}`}>
                        {kinds[ann.kind] ?? ann.kind}
                      </span>
                      <span className="v2-ann-author">
                        {ann.origin === "owner" ? (en ? "Me" : "本人") : ann.source_agent === "unknown" ? (en ? "External agent" : "外部 Agent") : ann.source_agent}
                        {ann.origin === "agent_auto" && (en ? " · Auto-approved" : " · 自动批准")}
                      </span>
                      {ann.status === "draft" ? (
                        <span className="v2-pill-tag pending">{en ? "Pending" : "待审核"}</span>
                      ) : ann.status === "active" ? (
                        <span className="v2-pill-tag confirmed">{en ? "Active" : "已生效"}</span>
                      ) : (
                        <span className="v2-pill-tag">{ann.status === "archived" ? (en ? "Archived" : "已归档") : (en ? "Rejected" : "已拒绝")}</span>
                      )}
                      {ann.drift_status === "stale" ? (
                        <span className="v2-ann-drift-badge stale">{en ? "Source updated · Check accuracy" : "原文已更新 · 可能过时"}</span>
                      ) : ann.drift_status === "orphaned" ? (
                        <span className="v2-ann-drift-badge orphaned">{en ? "Source missing" : "未找到原文"}</span>
                      ) : null}
                      {publicAccess && ann.visibility === "blog-public" ? (
                        <span className="v2-pill-tag confirmed">{en ? "Public" : "访客可见"}</span>
                      ) : null}
                    </div>
                    <span className="v2-ann-time">{formatTime(ann.updated_at, en)}</span>
                  </div>

                  <div className="v2-ann-locator">
                    <code>{formatAnchor(ann)}</code>
                    <span className="v2-ann-scope">{ann.scope}</span>
                  </div>

                  {edit ? (
                    <div className="v2-ann-edit-box">
                      <div className="v2-ann-edit-row">
                        <input
                          type="text"
                          className="text-input"
                          value={edit.title}
                          disabled={saving}
                          aria-label={en ? "Annotation title" : "批注标题"}
                          onChange={(e) => setEdit(id, { ...edit, title: e.target.value })}
                          placeholder={en ? "Annotation title" : "批注标题"}
                        />
                        <select
                          className="select-input"
                          value={edit.kind}
                          disabled={saving}
                          aria-label={en ? "Annotation type" : "批注类型"}
                          onChange={(e) => setEdit(id, { ...edit, kind: e.target.value as AnnotationKind })}
                        >
                          {kindOptions}
                        </select>
                      </div>
                      <textarea
                        className="v2-ann-textarea"
                        rows={3}
                        value={edit.body}
                        disabled={saving}
                        aria-label={en ? "Annotation body" : "批注正文"}
                        onChange={(e) => setEdit(id, { ...edit, body: e.target.value })}
                      />
                      <div className="v2-btn-row">
                        <button
                          type="button"
                          className="v2-btn-pill primary"
                          disabled={loading || !!busyId || !edit.title.trim() || !edit.body.trim()}
                          onClick={() => void saveEdit(id, edit)}
                        >
                          {en ? "Save changes" : "保存修改"}
                        </button>
                        <button
                          type="button"
                          className="v2-btn-pill"
                          disabled={saving}
                          onClick={() => finishEdit(id)}
                        >
                          {en ? "Cancel" : "取消"}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <h4 className="v2-ann-title">{ann.title}</h4>
                      <p className="v2-ann-body">{ann.body}</p>
                    </>
                  )}

                  {ann.tags.length > 0 ? (
                    <div className="v2-ann-tags">
                      {ann.tags.map((tag) => (
                        <span key={tag} className="tag">
                          #{tag}
                        </span>
                      ))}
                    </div>
                  ) : null}

                  {sourceId === ann.annotation_id && (
                    <AnnotationSource en={en} annotation={ann} busy={isBusy} key={ann.current_content_hash ?? ann.doc_id}
                      verify={version => void runAction(ann.annotation_id,
                        () => reverifyAnnotation(ann.annotation_id, version), (en ? "Annotation verified against this version" : "已按查看的原文版本核实批注"))}/>
                  )}
                  <div className="v2-ann-actions">
                    <button type="button" className="v2-btn-pill" aria-expanded={sourceId === ann.annotation_id}
                      onClick={() => setSourceId(sourceId === ann.annotation_id ? "" : ann.annotation_id)}>
                      {sourceId === ann.annotation_id ? (en ? "Hide source" : "收起原文") : (en ? "View source" : "查看原文")}
                    </button>
                    {ann.status === "draft" ? (
                      <>
                        <button
                          type="button"
                          className="v2-btn-pill primary"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(
                              ann.annotation_id,
                              () => approveAnnotation(ann.annotation_id),
                              (en ? "Annotation approved" : "批注已生效"),
                            )
                          }
                        >
                          <CheckIcon width={13} height={13} />
                          <span>{en ? "Approve" : "批准生效"}</span>
                        </button>
                        <button
                          type="button"
                          className="v2-btn-pill"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(
                              ann.annotation_id,
                              () => rejectAnnotation(ann.annotation_id),
                              (en ? "Draft rejected" : "已拒绝该条批注草稿"),
                            )
                          }
                        >
                          {en ? "Reject" : "拒绝"}
                        </button>
                      </>
                    ) : null}

                    {!edit ? (
                      <button
                        type="button"
                        className="v2-btn-pill"
                        disabled={isBusy}
                        onClick={() => setEdit(id, { title: ann.title, body: ann.body, kind: ann.kind })}
                      >
                        {en ? "Edit" : "编辑"}
                      </button>
                    ) : null}

                    {publicAccess && ann.status === "active" && ann.scope === "blog-public" ? (
                      <button
                        type="button"
                        className="v2-btn-pill"
                        disabled={isBusy}
                        onClick={() =>
                          void runAction(
                            ann.annotation_id,
                            () =>
                              updateAnnotation(ann.annotation_id, {
                                visibility:
                                  ann.visibility === "blog-public" ? "owner-private" : "blog-public",
                              }),
                            ann.visibility === "blog-public"
                              ? (en ? "Only you can see this annotation" : "已改为仅主人可见")
                              : (en ? "Published as a read-only footnote" : "已设为公开文章注脚（访客只读可见）"),
                          )
                        }
                      >
                        {ann.visibility === "blog-public" ? (en ? "Make private" : "改为仅主人可见") : (en ? "Make public" : "对访客公开")}
                      </button>
                    ) : null}

                    {ann.status === "active" ? (
                      <button
                        type="button"
                        className="v2-btn-pill"
                        disabled={isBusy}
                        onClick={() =>
                          void runAction(
                            ann.annotation_id,
                            () => archiveAnnotation(ann.annotation_id),
                            (en ? "Annotation archived" : "已归档该条批注"),
                          )
                        }
                      >
                        {en ? "Archive" : "归档"}
                      </button>
                    ) : null}

                    {deleteId === ann.annotation_id ? (
                      <div className="v2-ann-confirm" role="group" aria-label={en ? "Confirm annotation deletion" : "确认删除这条批注"}
                        onKeyDown={event => {
                          if (event.key === "Escape") { event.preventDefault(); setDeleteId(""); }
                        }}>
                        <span>{en ? "This cannot be undone" : "删除后无法恢复"}</span>
                        <button type="button" className="v2-btn-pill" autoFocus onClick={() => setDeleteId("")}>{en ? "Cancel" : "取消"}</button>
                        <button type="button" className="v2-btn-pill danger" disabled={isBusy}
                          onClick={() => void runAction(ann.annotation_id, () => deleteAnnotation(ann.annotation_id), (en ? "Annotation deleted" : "批注已删除"))}>
                          {en ? "Confirm deletion" : "确认删除"}
                        </button>
                      </div>
                    ) : (
                      <button type="button" className="v2-btn-pill" disabled={isBusy}
                        onClick={() => setDeleteId(ann.annotation_id)}>{en ? "Delete" : "删除"}</button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
          {items.length > 3 && pagination}
        </div>
      </div>
    </div>
  );
}
