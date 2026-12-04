/**
 * 跨 Agent 知识批注与漂移中心（D024）：
 * - 集中审阅外部 Agent（Antigravity / Claude Code / OpenCode 等）提交的批注草稿；
 * - 管理已生效批注、按类型（洞见 / 踩坑 / 摘要 / 勘误 / 待办）与漂移状态筛选；
 * - 原文件 content_hash 变动时标黄提示「原文已更新 · 可能过时」，支持一键「核实仍有效」同步最新哈希；
 * - 独立于原文件存储，绝不修改任何 PDF、源码或笔记。
 */

import { useCallback, useEffect, useState } from "react";
import {
  approveAnnotation,
  archiveAnnotation,
  deleteAnnotation,
  fetchAnnotations,
  rejectAnnotation,
  reverifyAnnotation,
  updateAnnotation,
} from "../lib/api.ts";
import type {
  AnnotationKind,
  AnnotationStats,
  EnrichedDocumentAnnotation,
} from "../lib/types.ts";
import { CheckIcon, RefreshIcon } from "./icons.tsx";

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

const ORIGIN_LABELS: Record<string, string> = {
  owner: "主人手写",
  agent_draft: "Agent 草稿",
  agent_auto: "本机信任免审",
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

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchAnnotations({
        status: tab === "draft" ? "draft" : tab === "active" || tab === "stale" ? "active" : "all",
        ...(tab === "stale" ? { drift: "stale" } : {}),
        ...(kindFilter ? { kind: kindFilter } : {}),
      });
      setItems(res.annotations);
      setStats(res.stats);
      onStatsLoaded?.(res.stats);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载知识批注失败");
    } finally {
      setLoading(false);
    }
  }, [tab, kindFilter, onStatsLoaded]);

  useEffect(() => {
    void load();
  }, [load]);

  async function runAction(id: string, fn: () => Promise<unknown>, toast: string) {
    setBusyId(id);
    try {
      await fn();
      onNotify?.(toast);
      await load();
    } catch (err) {
      onNotify?.(err instanceof Error ? `操作失败：${err.message}` : "操作失败");
    } finally {
      setBusyId(null);
    }
  }

  function startEdit(ann: EnrichedDocumentAnnotation) {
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
    setEditingId(null);
  }

  return (
    <div className="v2-subview">
      <div className="v2-stage-header">
        <div className="v2-stage-header-left">
          <span className="v2-stage-title">知识批注与漂移检测</span>
          <span className="v2-scope-pill">独立批注层 · 绝不改原文件</span>
        </div>
        <div className="v2-stage-header-actions">
          <button
            type="button"
            className="v2-ghost-pill"
            onClick={() => void load()}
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

      <div className="v2-page-scroll">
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
              <span className="v2-ann-metric-label">原文变更 · 可能过时</span>
              <strong className={stats && stats.stale > 0 ? "v2-ann-metric-val amber" : "v2-ann-metric-val"}>
                {stats?.stale ?? 0}
              </strong>
            </div>
            <div className="v2-ann-metric">
              <span className="v2-ann-metric-label">累计沉淀</span>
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
                  onClick={() => setTab(id)}
                >
                  {label}
                </button>
              ))}
            </div>

            <select
              className="select-input v2-ann-kind-select"
              aria-label="按批注类型筛选"
              value={kindFilter}
              onChange={(e) => setKindFilter(e.target.value as AnnotationKind | "")}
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

          {!loading && items.length === 0 ? (
            <div className="v2-ann-empty">
              <h4>当前筛选下暂无知识批注</h4>
              <p>
                你可以在右侧「知识库」打开任意论文或笔记后直接记一条批注，或者在 Antigravity / Claude Code /
                OpenCode 中通过 <code>savalet_propose_annotation</code> 或 <code>savalet annotate</code> 回流经验。
                已生效批注将在后续所有检索与对话中自动随原文浮现。
              </p>
            </div>
          ) : null}

          <div className="v2-ann-list">
            {items.map((ann) => {
              const isBusy = busyId === ann.annotation_id;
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
                      <span className="v2-pill-tag">{ORIGIN_LABELS[ann.origin] ?? ann.origin}</span>
                      <span className="v2-pill-tag">{ann.source_agent}</span>
                      {ann.status === "draft" ? (
                        <span className="v2-pill-tag pending">待审核</span>
                      ) : ann.status === "active" ? (
                        <span className="v2-pill-tag confirmed">已生效</span>
                      ) : (
                        <span className="v2-pill-tag">{ann.status}</span>
                      )}
                      {ann.drift_status === "stale" ? (
                        <span className="v2-ann-drift-badge stale">原文已更新 · 可能过时</span>
                      ) : ann.drift_status === "orphaned" ? (
                        <span className="v2-ann-drift-badge orphaned">源文档已移除</span>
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

                  <div className="v2-ann-actions">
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
                              "批注已生效，将在后续跨端检索时自动浮现",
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

                    {ann.status === "active" && ann.drift_status === "stale" ? (
                      <button
                        type="button"
                        className="v2-btn-pill primary"
                        disabled={isBusy}
                        onClick={() =>
                          void runAction(
                            ann.annotation_id,
                            () => reverifyAnnotation(ann.annotation_id),
                            "已核实批注仍有效并同步最新文档哈希",
                          )
                        }
                      >
                        <CheckIcon width={13} height={13} />
                        <span>核实仍有效</span>
                      </button>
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

                    <button
                      type="button"
                      className="v2-btn-pill danger"
                      disabled={isBusy}
                      onClick={() =>
                        void runAction(
                          ann.annotation_id,
                          () => deleteAnnotation(ann.annotation_id),
                          "已从批注库移除（未改动任何原文件）",
                        )
                      }
                    >
                      删除
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
