/**
 * 知识库面板：浏览已入 RAG 的文件清单，并在侧栏内翻页阅读文档切片。
 *
 * 所有网络请求都经由 `lib/api.ts`；这里只负责展示与本地交互状态。
 * 原文以纯文本渲染并手工加行号，不使用 innerHTML / 内联样式。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, fetchCatalog, fetchDocumentSlice } from "../lib/api.ts";
import type { CatalogFile, DocumentSlice, WorkspaceInfo } from "../lib/types.ts";
import { RefreshIcon } from "./icons.tsx";

export interface CatalogPanelProps {
  workspaces: WorkspaceInfo[];
  canManage: boolean;
  /** 指定分区时自动限定只浏览该分区下所有目录已入库的文档。 */
  partitionId?: string;
  /** 嵌入分区详情页时隐藏外层标题，保持布局紧凑清晰。 */
  compact?: boolean;
  /** 外部工作区变更时递增，触发重新拉取。 */
  refreshToken?: number;
}

interface PreviewState {
  file: CatalogFile;
  slice: DocumentSlice;
  loadingMore: boolean;
  error: string;
}

const PAGE_LINES = 120;

const STATE_LABEL: Record<string, string> = {
  indexed: "已索引",
  pending: "待索引",
  skipped: "已跳过",
  failed: "失败",
  deleted: "已删除",
};

function stateClass(state: string): string {
  if (state === "indexed") return "tag tag-jade";
  if (state === "pending") return "tag tag-draft";
  if (state === "failed") return "tag tag-rejected";
  return "tag";
}

function errorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) return `${fallback}：需要主人身份。`;
    return `${fallback}（HTTP ${error.status} · ${error.code}）`;
  }
  if (error instanceof Error && error.message.length > 0) return `${fallback}：${error.message}`;
  return fallback;
}

function basename(path: string): string {
  const segments = path.split(/[\\/]/).filter((segment) => segment.length > 0);
  return segments.length > 0 ? (segments[segments.length - 1] ?? path) : path;
}

function formatSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(value?: string | null): string {
  if (!value) return "—";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value.slice(0, 10);
  return parsed.toLocaleDateString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
}

function nextStartLine(slice: DocumentSlice): number {
  const cursor = slice.next_cursor ?? "";
  const match = /^(?:line:)?(\d+)$/.exec(cursor);
  if (match) {
    const numeric = Number.parseInt(match[1], 10);
    if (Number.isFinite(numeric) && numeric > slice.start_line) return numeric;
  }
  return slice.end_line + 1;
}

function SliceLines({ slice }: { slice: DocumentSlice }) {
  const lines = slice.text.split("\n");
  if (slice.text.length === 0) {
    return <p className="muted-small">该切片没有可展示的文本内容。</p>;
  }
  return (
    <div className="slice-code" role="region" aria-label="文档切片原文">
      {lines.map((line, index) => (
        <div className="slice-line" key={`slice-${slice.start_line}-${index}`}>
          <span className="slice-line-no" aria-hidden="true">
            {slice.start_line + index}
          </span>
          <span className="slice-line-text">{line.length > 0 ? line : " "}</span>
        </div>
      ))}
    </div>
  );
}

export function CatalogPanel({
  workspaces,
  canManage,
  partitionId,
  compact = false,
  refreshToken = 0,
}: CatalogPanelProps) {
  const [workspaceFilter, setWorkspaceFilter] = useState("");
  const [pathQuery, setPathQuery] = useState("");
  const [stateFilter, setStateFilter] = useState("");
  const [files, setFiles] = useState<CatalogFile[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const requestRef = useRef(0);

  useEffect(() => {
    setWorkspaceFilter("");
    setPreview(null);
  }, [partitionId]);

  const workspaceName = useCallback(
    (workspaceId: string): string => {
      const found = workspaces.find((workspace) => workspace.id === workspaceId);
      return found?.name ?? (workspaceId.length > 0 ? workspaceId : "未知工作区");
    },
    [workspaces],
  );

  const loadCatalog = useCallback(async (): Promise<void> => {
    if (!canManage) return;
    const requestId = requestRef.current + 1;
    requestRef.current = requestId;
    setLoading(true);
    setError("");
    try {
      const result = await fetchCatalog({
        ...(partitionId && !workspaceFilter ? { partition_id: partitionId } : {}),
        ...(workspaceFilter ? { workspace_id: workspaceFilter } : {}),
        ...(pathQuery.trim().length > 0 ? { path: pathQuery.trim() } : {}),
        ...(stateFilter ? { index_state: stateFilter } : {}),
        limit: 300,
      });
      if (requestRef.current !== requestId) return;
      setFiles(result.files);
      setTotal(result.total);
      setLoaded(true);
    } catch (caught) {
      if (requestRef.current !== requestId) return;
      setError(errorText(caught, "读取知识库失败"));
      setFiles([]);
      setTotal(0);
    } finally {
      if (requestRef.current === requestId) setLoading(false);
    }
  }, [canManage, partitionId, workspaceFilter, pathQuery, stateFilter]);

  useEffect(() => {
    if (!canManage) return;
    const timer = window.setTimeout(() => void loadCatalog(), pathQuery.length > 0 ? 260 : 0);
    return () => window.clearTimeout(timer);
  }, [canManage, loadCatalog, pathQuery, refreshToken]);

  useEffect(() => {
    setPreview(null);
  }, [workspaceFilter, stateFilter]);

  const openFile = useCallback(async (file: CatalogFile): Promise<void> => {
    setPreview(null);
    if (!file.doc_id) return;
    try {
      const slice = await fetchDocumentSlice({
        doc_id: file.doc_id,
        start_line: 1,
        end_line: PAGE_LINES,
      });
      setPreview({ file, slice, loadingMore: false, error: "" });
    } catch (caught) {
      setPreview({
        file,
        slice: {
          doc_id: file.doc_id,
          text: "",
          start_line: 1,
          end_line: PAGE_LINES,
        },
        loadingMore: false,
        error: errorText(caught, "读取文档切片失败"),
      });
    }
  }, []);

  const loadMore = useCallback(async (): Promise<void> => {
    if (!preview || preview.loadingMore) return;
    const start = nextStartLine(preview.slice);
    setPreview((current) => (current ? { ...current, loadingMore: true, error: "" } : current));
    try {
      const next = await fetchDocumentSlice({
        doc_id: preview.file.doc_id,
        start_line: start,
        end_line: start + PAGE_LINES - 1,
        ...(preview.slice.next_cursor ? { cursor: preview.slice.next_cursor } : {}),
      });
      setPreview((current) => {
        if (!current) return current;
        const separator =
          current.slice.text.length > 0 && !current.slice.text.endsWith("\n") ? "\n" : "";
        return {
          ...current,
          loadingMore: false,
          slice: {
            ...next,
            text: `${current.slice.text}${separator}${next.text}`,
            start_line: current.slice.start_line,
            end_line: next.end_line,
          },
        };
      });
    } catch (caught) {
      setPreview((current) =>
        current
          ? { ...current, loadingMore: false, error: errorText(caught, "加载更多行失败") }
          : current,
      );
    }
  }, [preview]);

  const indexedCount = files.filter((file) => file.index_state === "indexed").length;

  if (!canManage) {
    return (
      <p className="drawer-empty">
        需要主人身份才能浏览 RAG 知识库。
        <br />
        公开访客只能看到回答中经过审核的证据摘要。
      </p>
    );
  }

  if (preview) {
    return (
      <section className="catalog-preview">
        <div className="catalog-preview-head">
          <button type="button" className="ghost-btn" onClick={() => setPreview(null)}>
            ← 返回知识库
          </button>
          <button
            type="button"
            className="ghost-btn"
            onClick={() => void openFile(preview.file)}
            disabled={preview.loadingMore}
          >
            <RefreshIcon />
            重新读取
          </button>
        </div>
        <h3 className="catalog-preview-title">{preview.file.rel_path || preview.file.doc_id}</h3>
        <div className="evidence-footer">
          <span className="tag">{workspaceName(preview.file.workspace_id)}</span>
          <span className={stateClass(preview.file.index_state)}>
            {STATE_LABEL[preview.file.index_state] ?? preview.file.index_state}
          </span>
          <span className="tag">
            行 {preview.slice.start_line}–{preview.slice.end_line}
          </span>
        </div>
        {preview.error ? <p className="answer-error">{preview.error}</p> : null}
        <SliceLines slice={preview.slice} />
        {preview.slice.next_cursor ? (
          <button
            type="button"
            className="ghost-btn catalog-more"
            onClick={() => void loadMore()}
            disabled={preview.loadingMore}
          >
            {preview.loadingMore ? "正在加载…" : "加载更多行"}
          </button>
        ) : (
          <p className="muted-small catalog-more">已到达该切片末尾。</p>
        )}
      </section>
    );
  }

  return (
    <section className="catalog-panel">
      <div className="korg-sec-head">
        <div className="korg-sec-title-wrap">
          <h3 className={compact ? "korg-section-title" : "panel-title"}>
            {compact ? "已入库文档" : "RAG 知识库"}
          </h3>
          <span className="korg-count-pill" title={`共 ${total} 个文件，已索引 ${indexedCount} 个`}>
            {indexedCount}/{total}
          </span>
        </div>
        <button
          type="button"
          className="ghost-btn korg-mini-btn"
          onClick={() => void loadCatalog()}
          disabled={loading}
        >
          <RefreshIcon />
          {loading ? "读取中…" : "刷新"}
        </button>
      </div>
      {!compact ? (
        <p className="panel-hint">已入索引的目录文件。点击任意文件可在侧栏内阅读带行号的原文切片。</p>
      ) : null}

      <div className="catalog-filters">
        {workspaces.length > 1 || !compact ? (
          <select
            className="select-input"
            aria-label="按目录筛选"
            value={workspaceFilter}
            onChange={(event) => setWorkspaceFilter(event.target.value)}
          >
            <option value="">{compact ? "本分区全部目录" : "全部工作区"}</option>
            {workspaces.map((workspace) => (
              <option key={workspace.id} value={workspace.id}>
                {workspace.name}
              </option>
            ))}
          </select>
        ) : null}
        <div className="catalog-filter-row">
          <input
            className="text-input catalog-search-input"
            type="search"
            value={pathQuery}
            placeholder="搜索文件名或路径…"
            aria-label="按路径关键词过滤"
            onChange={(event) => setPathQuery(event.target.value)}
          />
          <select
            className="select-input catalog-state-select"
            aria-label="按索引状态筛选"
            value={stateFilter}
            onChange={(event) => setStateFilter(event.target.value)}
          >
            <option value="">全部状态</option>
            <option value="indexed">已索引</option>
            <option value="pending">待索引</option>
            <option value="skipped">已跳过</option>
            <option value="failed">失败</option>
          </select>
        </div>
      </div>

      {loading ? <p className="muted-small catalog-syncing">正在同步索引清单…</p> : null}

      {error ? <p className="answer-error">{error}</p> : null}

      {!loading && loaded && files.length === 0 && !error ? (
        <p className="korg-empty-card">当前筛选条件下还没有已入库文件。</p>
      ) : null}

      <ul className="catalog-list">
        {files.map((file) => (
          <li key={file.doc_id || `${file.workspace_id}:${file.rel_path}`}>
            <button
              type="button"
              className="catalog-item"
              onClick={() => void openFile(file)}
              title={file.error_message ? `${file.rel_path}\n${file.error_message}` : file.rel_path}
            >
              <span className="catalog-item-main">
                <span className="catalog-item-name">{basename(file.rel_path)}</span>
                <span className="catalog-item-path">{file.rel_path}</span>
              </span>
              <span className="catalog-item-tags">
                <span className="tag">{workspaceName(file.workspace_id)}</span>
                <span className={stateClass(file.index_state)}>
                  {STATE_LABEL[file.index_state] ?? file.index_state}
                </span>
              </span>
              <span className="catalog-item-meta">
                <span>{formatDate(file.source_updated_at ?? file.indexed_at)}</span>
                <span>{formatSize(file.size_bytes)}</span>
              </span>
              {file.error_message &&
              (file.index_state === "skipped" || file.index_state === "failed") ? (
                <span
                  className={
                    file.index_state === "failed"
                      ? "catalog-item-reason catalog-item-reason-failed"
                      : "catalog-item-reason"
                  }
                >
                  {file.error_message}
                </span>
              ) : null}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
