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
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, RefreshIcon } from "./icons.tsx";

export interface AnnotationsViewProps {
  onBackToChat: () => void;
  onStatsLoaded?: (stats: AnnotationStats) => void;
  onNotify?: (message: string) => void;
}

type FilterTab = "all" | "draft" | "active" | "stale";

const KIND_LABELS: Record<AnnotationKind, string> = {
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

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16);
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const PAGE_SIZE = 24;

function AnnotationSource({ annotation, busy, verify }: {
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
    <section className="v2-ann-source" aria-label="原文片段">
      <div className="v2-ann-source-bar">
        <span role="status">{unavailable ? "暂时读不到这段原文" : slice
          ? `当前原文 · 第 ${slice.start_line}–${slice.end_line} 行` : "正在读取原文…"}</span>
        {(unavailable || slice) && <button type="button" className="v2-ghost-pill" disabled={busy}
          onClick={() => setAttempt(value => value + 1)}><RefreshIcon/>重新读取</button>}
      </div>
      {slice && <pre tabIndex={0}>{slice.text}</pre>}
      {annotation.status === "active" && annotation.drift_status === "stale" && version && (
        <button type="button" className="v2-btn-pill primary" disabled={busy}
          onClick={() => verify(version)}>
          <CheckIcon width={14} height={14}/>核实仍有效
        </button>
      )}
    </section>
  );
}

export function AnnotationsView({
  onBackToChat,
  onStatsLoaded,
  onNotify,
}: AnnotationsViewProps) {
  const [tab, setTab] = useState<FilterTab>("all");
  const [kindFilter, setKindFilter] = useState<AnnotationKind | "">("");
  const [items, setItems] = useState<EnrichedDocumentAnnotation[]>([]);
  const [stats, setStats] = useState<AnnotationStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editBody, setEditBody] = useState("");
  const [editKind, setEditKind] = useState<AnnotationKind>("insight");

  const [page, setPage] = useState(0);
  const [total, setTotal] = useState(0);
  const [sourceId, setSourceId] = useState("");
  const [deleteId, setDeleteId] = useState("");
  const [revision, setRevision] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setEditingId(null);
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
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "加载知识批注失败");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [page, tab, kindFilter, revision, onStatsLoaded]);

  function reload() {
    setDeleteId("");
    setRevision(value => value + 1);
  }

  async function runAction(id: string, fn: () => Promise<unknown>, toast: string) {
    if (busyId) return;
    setBusyId(id);
    try {
      await fn();
      setEditingId(null);
      onNotify?.(toast);
      reload();
    } catch (err) {
      if (err instanceof ApiError && err.status === 412) {
        setSourceId("");
        onNotify?.("原文已再次更新，请重新查看后核实。");
        reload();
      } else {
        onNotify?.(err instanceof Error ? err.message : "操作失败，请重试");
      }
    } finally {
      setBusyId(null);
    }
  }

  const pagination = total > PAGE_SIZE && (
    <nav aria-label="批注分页" className="v2-ann-pages">
      <span aria-live="polite">{page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, total)} / {total}</span>
      <button type="button" className="v2-ghost-pill" disabled={!page || loading || !!busyId}
        onClick={() => setPage(page - 1)}><ChevronLeftIcon/>上一页</button>
      <button type="button" className="v2-ghost-pill" disabled={(page + 1) * PAGE_SIZE >= total || loading || !!busyId}
        onClick={() => setPage(page + 1)}>下一页<ChevronRightIcon/></button>
    </nav>
  );

  function startEdit(ann: EnrichedDocumentAnnotation) {
    setDeleteId("");
    setEditingId(ann.annotation_id);
    setEditTitle(ann.title);
    setEditBody(ann.body);
    setEditKind(ann.kind);
  }

  async function saveEdit(ann: EnrichedDocumentAnnotation) {
    if (!editTitle.trim() || !editBody.trim()) return;
    await runAction(
      ann.annotation_id,
      () =>
        updateAnnotation(ann.annotation_id, {
          title: editTitle.trim(),
          body: editBody.trim(),
          kind: editKind,
        }),
      "已更新知识批注",
    );
  }

  return (
    <div className="v2-subview">
      <div className="v2-stage-header">
        <div className="v2-stage-header-left">
          <span className="v2-stage-title">知识批注</span>
          <span className="v2-scope-pill">原文只读</span>
        </div>
        <div className="v2-stage-header-actions">
          <button
            type="button"
            className="v2-ghost-pill"
            onClick={reload}
            disabled={loading}
          >
            <RefreshIcon width={13} height={13} />
            <span>{loading ? "同步中…" : "刷新"}</span>
          </button>
          <button type="button" className="v2-ghost-pill" onClick={onBackToChat}>
            返回对话
          </button>
        </div>
      </div>

      <div className="v2-page-scroll" ref={scroll}>
        <div className="v2-page-inner v2-ann-wrap">
          <div className="v2-ann-summary-bar">
            <div className="v2-ann-metric">
              <span className="v2-ann-metric-label">待审草稿</span>
              <strong className={stats && stats.draft > 0 ? "v2-ann-metric-val warn" : "v2-ann-metric-val"}>
                {stats?.draft ?? 0}
              </strong>
            </div>
            <div className="v2-ann-metric">
              <span className="v2-ann-metric-label">已生效批注</span>
              <strong className="v2-ann-metric-val">{stats?.active ?? 0}</strong>
            </div>
            <div className="v2-ann-metric">
              <span className="v2-ann-metric-label">原文有更新</span>
              <strong className={stats && stats.stale > 0 ? "v2-ann-metric-val amber" : "v2-ann-metric-val"}>
                {stats?.stale ?? 0}
              </strong>
            </div>
            <div className="v2-ann-metric">
              <span className="v2-ann-metric-label">全部批注</span>
              <strong className="v2-ann-metric-val">{stats?.total ?? 0}</strong>
            </div>
          </div>

          <div className="v2-ann-toolbar">
            <div className="v2-seg-pills" role="tablist" aria-label="批注状态筛选">
              {(
                [
                  ["all", "全部"],
                  ["draft", `待审草稿 (${stats?.draft ?? 0})`],
                  ["active", `已生效 (${stats?.active ?? 0})`],
                  ["stale", `可能过时 (${stats?.stale ?? 0})`],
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
              aria-label="按批注类型筛选"
              value={kindFilter}
              onChange={(e) => { setKindFilter(e.target.value as AnnotationKind | ""); setPage(0); }}
            >
              <option value="">全部类型</option>
              <option value="pitfall">踩坑</option>
              <option value="insight">洞见</option>
              <option value="summary">摘要</option>
              <option value="correction">勘误</option>
              <option value="todo">待办</option>
            </select>
          </div>

          {error ? <p className="answer-error">{error}</p> : null}

          {pagination}
          {!error && !loading && items.length === 0 ? (
            <div className="v2-ann-empty">
              <h4>{stats?.total ? "没有符合条件的批注" : "还没有批注"}</h4>
              <p>{stats?.total ? "试试其他类型或状态。" : "打开知识库中的文档即可添加批注。外部 Agent 提交的批注也会出现在这里。"}</p>
            </div>
          ) : null}

          <div className="v2-ann-list">
            {items.map((ann) => {
              const isBusy = !!busyId || loading;
              const isEditing = editingId === ann.annotation_id;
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
                        {KIND_LABELS[ann.kind] ?? ann.kind}
                      </span>
                      <span className="v2-ann-author">
                        {ann.origin === "owner" ? "本人" : ann.source_agent === "unknown" ? "外部 Agent" : ann.source_agent}
                        {ann.origin === "agent_auto" && " · 自动批准"}
                      </span>
                      {ann.status === "draft" ? (
                        <span className="v2-pill-tag pending">待审核</span>
                      ) : ann.status === "active" ? (
                        <span className="v2-pill-tag confirmed">已生效</span>
                      ) : (
                        <span className="v2-pill-tag">{ann.status === "archived" ? "已归档" : "已拒绝"}</span>
                      )}
                      {ann.drift_status === "stale" ? (
                        <span className="v2-ann-drift-badge stale">原文已更新 · 可能过时</span>
                      ) : ann.drift_status === "orphaned" ? (
                        <span className="v2-ann-drift-badge orphaned">未找到原文</span>
                      ) : null}
                      {ann.visibility === "blog-public" ? (
                        <span className="v2-pill-tag confirmed">访客可见</span>
                      ) : null}
                    </div>
                    <span className="v2-ann-time">{formatTime(ann.updated_at)}</span>
                  </div>

                  <div className="v2-ann-locator">
                    <code>{formatAnchor(ann)}</code>
                    <span className="v2-ann-scope">{ann.scope}</span>
                  </div>

                  {isEditing ? (
                    <div className="v2-ann-edit-box">
                      <div className="v2-ann-edit-row">
                        <input
                          type="text"
                          className="text-input"
                          value={editTitle}
                          onChange={(e) => setEditTitle(e.target.value)}
                          placeholder="批注标题"
                        />
                        <select
                          className="select-input"
                          value={editKind}
                          onChange={(e) => setEditKind(e.target.value as AnnotationKind)}
                        >
                          <option value="insight">洞见</option>
                          <option value="pitfall">踩坑</option>
                          <option value="summary">摘要</option>
                          <option value="correction">勘误</option>
                          <option value="todo">待办</option>
                        </select>
                      </div>
                      <textarea
                        className="v2-ann-textarea"
                        rows={3}
                        value={editBody}
                        onChange={(e) => setEditBody(e.target.value)}
                      />
                      <div className="v2-btn-row">
                        <button
                          type="button"
                          className="v2-btn-pill primary"
                          disabled={isBusy}
                          onClick={() => void saveEdit(ann)}
                        >
                          保存修改
                        </button>
                        <button
                          type="button"
                          className="v2-btn-pill"
                          onClick={() => setEditingId(null)}
                        >
                          取消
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
                    <AnnotationSource annotation={ann} busy={isBusy} key={ann.current_content_hash ?? ann.doc_id}
                      verify={version => void runAction(ann.annotation_id,
                        () => reverifyAnnotation(ann.annotation_id, version), "已按查看的原文版本核实批注")}/>
                  )}
                  <div className="v2-ann-actions">
                    <button type="button" className="v2-btn-pill" aria-expanded={sourceId === ann.annotation_id}
                      onClick={() => setSourceId(sourceId === ann.annotation_id ? "" : ann.annotation_id)}>
                      {sourceId === ann.annotation_id ? "收起原文" : "查看原文"}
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
                              "批注已生效",
                            )
                          }
                        >
                          <CheckIcon width={13} height={13} />
                          <span>批准生效</span>
                        </button>
                        <button
                          type="button"
                          className="v2-btn-pill"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(
                              ann.annotation_id,
                              () => rejectAnnotation(ann.annotation_id),
                              "已拒绝该条批注草稿",
                            )
                          }
                        >
                          拒绝
                        </button>
                      </>
                    ) : null}

                    {!isEditing ? (
                      <button
                        type="button"
                        className="v2-btn-pill"
                        disabled={isBusy}
                        onClick={() => startEdit(ann)}
                      >
                        编辑
                      </button>
                    ) : null}

                    {ann.status === "active" && ann.scope === "blog-public" ? (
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
                              ? "已改为仅主人可见"
                              : "已设为公开文章注脚（访客只读可见）",
                          )
                        }
                      >
                        {ann.visibility === "blog-public" ? "改为仅主人可见" : "对访客公开"}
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
                            "已归档该条批注",
                          )
                        }
                      >
                        归档
                      </button>
                    ) : null}

                    {deleteId === ann.annotation_id ? (
                      <div className="v2-ann-confirm" role="group" aria-label="确认删除这条批注"
                        onKeyDown={event => {
                          if (event.key === "Escape") { event.preventDefault(); setDeleteId(""); }
                        }}>
                        <span>删除后无法恢复</span>
                        <button type="button" className="v2-btn-pill" autoFocus onClick={() => setDeleteId("")}>取消</button>
                        <button type="button" className="v2-btn-pill danger" disabled={isBusy}
                          onClick={() => void runAction(ann.annotation_id, () => deleteAnnotation(ann.annotation_id), "批注已删除")}>
                          确认删除
                        </button>
                      </div>
                    ) : (
                      <button type="button" className="v2-btn-pill" disabled={isBusy}
                        onClick={() => setDeleteId(ann.annotation_id)}>删除</button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
          {pagination}
        </div>
      </div>
    </div>
  );
}
