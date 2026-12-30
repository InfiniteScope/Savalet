/**
 * 知识库面板：分页浏览目录清单，并在侧栏内阅读文档切片。
 *
 * 所有网络请求都经由 `lib/api.ts`；这里只负责展示与本地交互状态。
 * 原文以纯文本渲染并手工加行号。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  createAnnotation,
  fetchCatalog,
  fetchDocumentOutline,
  fetchDocumentSlice,
  reverifyAnnotation,
  setCatalogExcluded,
  summarizeDocumentOutline,
} from "../lib/api.ts";
import type {
  AnnotationKind,
  AttachWorkspacePdf,
  CatalogFile,
  DocumentOutline,
  DocumentOutlineNode,
  DocumentSlice,
  EnrichedDocumentAnnotation,
  WorkspaceInfo,
} from "../lib/types.ts";
import { ConfirmAction, type ActionItem } from "./ActionMenu.tsx";
import { fileDisplayPath } from "../lib/library-list.ts";
import { usePathActions } from "./PathActions.tsx";
import { BookmarkNoteIcon, CheckIcon, EyeIcon, TrashIcon, ChevronLeftIcon, OutlineTreeIcon, RefreshIcon } from "./icons.tsx";
import { PageNav } from "./PageNav.tsx";
import { PdfButton } from "./PdfReader.tsx";

export interface CatalogPanelProps {
  onAttachPdf?: AttachWorkspacePdf;
  workspaces: WorkspaceInfo[];
  canManage: boolean;
  canEditCatalog: boolean;
  en: boolean;
  onChanged: () => Promise<void>;
  /** 指定分区时自动限定只浏览该分区下所有目录已入库的文档。 */
  partitionId?: string;
  /** 嵌入分区详情页时隐藏外层标题，保持布局紧凑清晰。 */
  compact?: boolean;
  /** 外部工作区变更时递增，触发重新拉取。 */
  refreshToken?: number;
}

type PreviewTab = "outline" | "slice" | "annotations";

interface PreviewState {
  file: CatalogFile;
  slice: DocumentSlice;
  loadingMore: boolean;
  error: string;
  tab: PreviewTab;
  outline: DocumentOutline | null;
  outlineLoading: boolean;
  outlineSummarizing: boolean;
  outlineError: string;
  annotations: EnrichedDocumentAnnotation[];
}

const PAGE_LINES = 120;
const PAGE_SIZE = 50;

const KIND_LABEL: Record<AnnotationKind, string> = {
  insight: "洞见",
  pitfall: "踩坑",
  summary: "摘要",
  correction: "勘误",
  todo: "待办",
};

const STATE_LABEL: Record<string, string> = {
  indexed: "已索引",
  pending: "待索引",
  skipped: "已跳过",
  failed: "失败",
  deleted: "已移出",
};

function stateClass(state: string): string {
  if (state === "indexed") return "tag tag-jade";
  if (state === "pending") return "tag tag-draft";
  if (state === "failed") return "tag tag-rejected";
  return "tag";
}

function errorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.status === 412) return "原文已改变，请刷新后重新核对。";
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
  onAttachPdf,
  workspaces,
  canManage, canEditCatalog, en, onChanged,
  partitionId,
  compact = false,
  refreshToken = 0,
}: CatalogPanelProps) {
  const paths = usePathActions(en);
  const [change, setChange] = useState<CatalogFile | null>(null);
  const [updating, setUpdating] = useState(false);
  const [notice, setNotice] = useState("");
  const [workspaceFilter, setWorkspaceFilter] = useState("");
  const [pathQuery, setPathQuery] = useState("");
  const [stateFilter, setStateFilter] = useState("");
  const [files, setFiles] = useState<CatalogFile[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [page, setPage] = useState(0);
  const [revision, setRevision] = useState(0);
  const panel = useRef<HTMLElement>(null);
  const previewHead = useRef<HTMLButtonElement>(null);
  const returnTo = useRef("");
  const previewSeq = useRef(0);
  const lastQuery = useRef("");
  const [opening, setOpening] = useState("");

  useEffect(() => {
    if (preview) {
      previewHead.current?.focus({ preventScroll: true });
      previewHead.current?.scrollIntoView({ block: "nearest" });
    } else if (returnTo.current) {
      const target = Array.from(panel.current?.querySelectorAll<HTMLButtonElement>(".catalog-item") ?? [])
        .find(item => item.dataset.docId === returnTo.current);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest" });
      returnTo.current = "";
    }
  }, [preview?.file.doc_id]);

  useEffect(() => {
    setWorkspaceFilter("");
    setPage(0);
  }, [partitionId]);

  const workspaceName = useCallback(
    (workspaceId: string): string => {
      const found = workspaces.find((workspace) => workspace.id === workspaceId);
      return found?.name ?? (workspaceId.length > 0 ? workspaceId : "未知工作区");
    },
    [workspaces],
  );

  useEffect(() => {
    if (!canManage) return;
    const controller = new AbortController();
    const term = pathQuery.trim();
    setLoading(true);
    setError("");
    const timer = window.setTimeout(async () => {
      lastQuery.current = term;
      try {
        const result = await fetchCatalog({
          ...(partitionId ? { partition_id: partitionId } : {}),
          ...(workspaceFilter ? { workspace_id: workspaceFilter } : {}),
          ...(term ? { path: term } : {}),
          ...(stateFilter ? { index_state: stateFilter } : {}),
          limit: PAGE_SIZE, offset: page * PAGE_SIZE,
        }, controller.signal);
        if (controller.signal.aborted) return;
        setTotal(result.total);
        if (page && page * PAGE_SIZE >= result.total) {
          setPage(Math.max(0, Math.ceil(result.total / PAGE_SIZE) - 1));
          return;
        }
        setFiles(result.files);
        setLoaded(true);
      } catch (caught) {
        if (controller.signal.aborted) return;
        setError(errorText(caught, "读取知识库失败"));
        setFiles([]);
        setTotal(0);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, term && term !== lastQuery.current ? 240 : 0);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [canManage, partitionId, workspaceFilter, pathQuery, stateFilter, page, refreshToken, revision]);

  useEffect(() => {
    previewSeq.current++;
    setOpening("");
    setPreview(null);
    setFiles([]);
    setLoaded(false);
  }, [partitionId, workspaceFilter, stateFilter, pathQuery, page]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const [noteTitle, setNoteTitle] = useState("");
  const [noteBody, setNoteBody] = useState("");
  const [noteKind, setNoteKind] = useState<AnnotationKind>("insight");
  const [noteSaving, setNoteSaving] = useState(false);

  const openFile = useCallback(async (file: CatalogFile): Promise<void> => {
    const request = ++previewSeq.current;
    setOpening(file.doc_id);
    setPreview(null);
    setNoteTitle("");
    setNoteBody("");
    setNoteKind("insight");
    if (!file.doc_id) return;
    try {
      const [slice, outlineRes] = await Promise.all([
        fetchDocumentSlice({
          doc_id: file.doc_id,
          start_line: 1,
          end_line: PAGE_LINES,
        }),
        fetchDocumentOutline(file.doc_id).catch(() => null),
      ]);
      if (request !== previewSeq.current) return;
      const hasRichOutline = Boolean(outlineRes && outlineRes.outline.nodes.length >= 2);
      setPreview({
        file,
        slice,
        loadingMore: false,
        error: "",
        tab: hasRichOutline ? "outline" : "slice",
        outline: outlineRes?.outline ?? null,
        outlineLoading: false,
        outlineSummarizing: false,
        outlineError: "",
        annotations: outlineRes?.annotations ?? [],
      });
    } catch (caught) {
      if (request !== previewSeq.current) return;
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
        tab: "slice",
        outline: null,
        outlineLoading: false,
        outlineSummarizing: false,
        outlineError: "",
        annotations: [],
      });
    } finally {
      if (request === previewSeq.current) setOpening("");
    }
  }, []);

  const jumpToOutlineNode = useCallback(
    async (node: DocumentOutlineNode): Promise<void> => {
      if (!preview || preview.loadingMore) return;
      const targetEnd = Math.min(node.end_line, node.start_line + PAGE_LINES - 1);
      setPreview((cur) => (cur ? { ...cur, tab: "slice", loadingMore: true, error: "" } : cur));
      try {
        const nextSlice = await fetchDocumentSlice({
          doc_id: preview.file.doc_id,
          start_line: node.start_line,
          end_line: targetEnd,
        });
        setPreview((cur) => (cur?.slice === preview.slice ? { ...cur, slice: nextSlice, loadingMore: false } : cur));
      } catch (caught) {
        setPreview((cur) =>
          cur?.slice === preview.slice ? { ...cur, loadingMore: false, error: errorText(caught, "跳转章节切片失败") } : cur,
        );
      }
    },
    [preview],
  );

  const handleSummarizeOutline = useCallback(async (): Promise<void> => {
    if (!preview || preview.outlineSummarizing) return;
    setPreview((cur) => (cur ? { ...cur, outlineSummarizing: true, outlineError: "" } : cur));
    try {
      const res = await summarizeDocumentOutline(preview.file.doc_id);
      setPreview((cur) =>
        cur?.file.doc_id === preview.file.doc_id
          ? {
              ...cur,
              outline: res.outline,
              outlineSummarizing: false,
              outlineError:
                res.outline.summary_source === "llm"
                  ? ""
                  : "未配置快模型，显示本地大纲。",
            }
          : cur,
      );
    } catch (caught) {
      setPreview((cur) =>
        cur?.file.doc_id === preview.file.doc_id
          ? {
              ...cur,
              outlineSummarizing: false,
              outlineError: errorText(caught, "生成章节摘要失败"),
            }
          : cur,
      );
    }
  }, [preview]);

  const handleCreateDocNote = useCallback(async (): Promise<void> => {
    if (!preview || !noteTitle.trim() || !noteBody.trim() || noteSaving) return;
    const request = previewSeq.current;
    setNoteSaving(true);
    try {
      await createAnnotation({
        doc_id: preview.file.doc_id,
        title: noteTitle.trim(),
        body: noteBody.trim(),
        kind: noteKind,
        anchor_start_line: preview.slice.start_line,
        anchor_end_line: preview.slice.end_line,
        scope: preview.file.visibility,
        workspace_id: preview.file.workspace_id,
        rel_path: preview.file.rel_path,
      });
      if (request !== previewSeq.current) return;
      setNoteTitle("");
      setNoteBody("");
      const refreshed = await fetchDocumentOutline(preview.file.doc_id).catch(() => null);
      if (refreshed?.annotations) {
        setPreview((cur) => (cur?.file.doc_id === preview.file.doc_id ? { ...cur, annotations: refreshed.annotations ?? [] } : cur));
      }
    } catch (caught) {
      setPreview((cur) =>
        cur?.file.doc_id === preview.file.doc_id ? { ...cur, error: errorText(caught, "保存知识批注失败") } : cur,
      );
    } finally {
      setNoteSaving(false);
    }
  }, [preview, noteTitle, noteBody, noteKind, noteSaving]);

  const handleReverifyDocNote = useCallback(
    async (annotationId: string): Promise<void> => {
      if (!preview) return;
      try {
        if (!preview.slice.content_version) throw new Error("无法核对原文版本，请刷新后重试。");
        await reverifyAnnotation(annotationId, preview.slice.content_version);
        const refreshed = await fetchDocumentOutline(preview.file.doc_id).catch(() => null);
        if (refreshed?.annotations) {
          setPreview((cur) => (cur?.file.doc_id === preview.file.doc_id ? { ...cur, annotations: refreshed.annotations ?? [] } : cur));
        }
      } catch (caught) {
        setPreview((cur) => (cur?.file.doc_id === preview.file.doc_id ? { ...cur, error: errorText(caught, "核实批注失败") } : cur));
      }
    },
    [preview],
  );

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
        if (!current || current.slice !== preview.slice) return current;
        if (next.content_version !== current.slice.content_version) {
          return { ...current, loadingMore: false, error: "原文已更新，请刷新后继续阅读。" };
        }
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
        current?.slice === preview.slice
          ? { ...current, loadingMore: false, error: errorText(caught, "加载更多行失败") }
          : current,
      );
    }
  }, [preview]);

  function pathOf(file: CatalogFile) {
    const folder = workspaces.find(ws => ws.id === file.workspace_id);
    return fileDisplayPath(folder?.root_path, file.rel_path);
  }

  function fileActions(file: CatalogFile) {
    const path = pathOf(file);
    const removed = file.index_state === "deleted";
    const relative = en ? "Copy relative path" : "复制相对路径";
    return paths.bind(path, () => {
      const items: ActionItem[] = [];
      if (path !== file.rel_path) items.push(paths.copyAction(file.rel_path, relative));
      items.push(paths.copyAction(basename(file.rel_path), en ? "Copy file name" : "复制文件名"));
      if (!preview && file.doc_id && !removed) items.push({
        label: en ? "View document" : "查看原文", icon: <EyeIcon width={15} height={15}/>,
        select: () => void openFile(file),
      });
      if (canEditCatalog && file.file_id && file.doc_id && !updating && !loading && !opening) items.push({
        label: removed ? (en ? "Restore to library" : "恢复入库") : (en ? "Remove from library" : "从知识库移出"),
        icon: removed ? <RefreshIcon width={15} height={15}/> : <TrashIcon width={15} height={15}/>,
        danger: !removed, select: () => setChange(file),
      });
      return items;
    }, path === file.rel_path ? relative : undefined);
  }

  async function applyChange(file: CatalogFile) {
    if (updating || !canEditCatalog) return;
    setChange(null);
    setUpdating(true);
    setNotice("");
    setError("");
    try {
      const result = await setCatalogExcluded(file, file.index_state !== "deleted");
      previewSeq.current++;
      setPreview(null);
      setRevision(n => n + 1);
      setNotice(result.excluded
        ? (en ? "Removed. Filter by Removed to restore it." : "已移出。可在状态筛选中选择「已移出」恢复。")
        : result.in_catalog ? (en ? "Restored to library." : "已恢复入库。")
        : (en ? "Exclusion lifted. Check whether the file still exists." : "已取消排除。未找到文件，请检查原路径。"));
      await onChanged();
    } catch (err) {
      const text = err instanceof ApiError && err.code === "DOCUMENT_UNAVAILABLE"
        ? (en ? "File changed. Refresh and try again." : "文件已变化，请刷新后再试。")
        : errorText(err, en ? "Could not update library" : "更新知识库失败");
      setError(text);
      setPreview(prev => prev && { ...prev, error: text });
    } finally {
      setUpdating(false);
    }
  }

  const restore = change?.index_state === "deleted";
  const fileMenu = <>
    {paths.menu}
    {change && canEditCatalog && <ConfirmAction
      title={restore ? (en ? "Restore to library?" : "恢复入库？") : (en ? "Remove from library?" : "从知识库移出？")}
      explanation={pathOf(change) + (restore
        ? (en ? " — Scan this folder and include the file again if present." : "。将重新扫描所在目录，原文件存在时会重新入库。")
        : (en ? " — Keep the original on disk. Future scans will skip this path until restored."
          : "。只移除这条路径的索引，保留磁盘原件。恢复前，扫描和重建都会跳过它。"))}
      destructive={!restore} cancel={en ? "Cancel" : "取消"}
      confirm={restore ? (en ? "Restore" : "确认恢复") : (en ? "Remove" : "确认移出")}
      onCancel={() => setChange(null)} onConfirm={() => void applyChange(change)}/>}
  </>;

  const pagination = loaded && (
    <PageNav label="文件分页" page={page} size={PAGE_SIZE} total={total} disabled={loading}
      onPage={next => {
        setPage(next);
        panel.current?.scrollIntoView({ block: "start" });
      }}/>
  );

  if (!canManage) {
    return (
      <p className="drawer-empty">
        登录后可浏览知识库。
      </p>
    );
  }

  const pdfButton = (file: CatalogFile, line?: number) =>
    onAttachPdf && file.index_state !== "deleted" && !file.visibility?.startsWith("blog-public") && /\.pdf$/i.test(file.rel_path)
      ? <PdfButton en={en} label={en ? "View PDF page" : "查看 PDF 原页"} onAttach={onAttachPdf}
          source={{ workspace_id: file.workspace_id, doc_id: file.doc_id, file_name: basename(file.rel_path),
            path: file.rel_path, line }}/> : null;
  if (preview) {
    return (
      <section className="catalog-preview">
        {fileMenu}
        <div className="catalog-preview-head">
          <button type="button" ref={previewHead} className="ghost-btn" onClick={() => {
            previewSeq.current++;
            returnTo.current = preview.file.doc_id;
            setPreview(null);
          }}>
            <ChevronLeftIcon /> 返回知识库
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
        <h3 className="catalog-preview-title" tabIndex={0} {...fileActions(preview.file)}>{preview.file.rel_path || preview.file.doc_id}</h3>
        {pdfButton(preview.file, preview.slice.start_line)}
        <div className="evidence-footer">
          <span className="tag">{workspaceName(preview.file.workspace_id)}</span>
          <span className={stateClass(preview.file.index_state)}>
            {STATE_LABEL[preview.file.index_state] ?? preview.file.index_state}
          </span>
          <span className="tag">
            行 {preview.slice.start_line}–{preview.slice.end_line}
          </span>
        </div>

        <div className="v2-doc-subtabs" role="tablist" aria-label="文档查看模式">
          <button
            type="button"
            role="tab"
            aria-selected={preview.tab === "outline"}
            className={preview.tab === "outline" ? "v2-doc-subtab active" : "v2-doc-subtab"}
            onClick={() => setPreview((cur) => (cur ? { ...cur, tab: "outline" } : cur))}
          >
            <OutlineTreeIcon width={13} height={13} />
            <span>大纲 ({preview.outline?.nodes.length ?? 0})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={preview.tab === "slice"}
            className={preview.tab === "slice" ? "v2-doc-subtab active" : "v2-doc-subtab"}
            onClick={() => setPreview((cur) => (cur ? { ...cur, tab: "slice" } : cur))}
          >
            <span>原文切片</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={preview.tab === "annotations"}
            className={preview.tab === "annotations" ? "v2-doc-subtab active" : "v2-doc-subtab"}
            onClick={() => setPreview((cur) => (cur ? { ...cur, tab: "annotations" } : cur))}
          >
            <BookmarkNoteIcon width={13} height={13} />
            <span>批注 ({preview.annotations.length})</span>
          </button>
        </div>

        {preview.error ? <p className="answer-error">{preview.error}</p> : null}

        {preview.tab === "outline" ? (
          <div className="v2-outline-pane">
            {preview.outline ? (
              <>
                <div className="v2-outline-l0">
                  <div className="v2-outline-l0-head">
                    <span className="v2-pill-tag">
                      {preview.outline.summary_source === "llm" ? "章节摘要" : "本地大纲"}
                    </span>
                    <button
                      type="button"
                      className="ghost-btn korg-mini-btn"
                      disabled={preview.outlineSummarizing}
                      onClick={() => void handleSummarizeOutline()}
                    >
                      {preview.outlineSummarizing ? "生成摘要中…" : "AI 补全摘要"}
                    </button>
                  </div>
                  <p className="v2-outline-l0-text">{preview.outline.l0_summary}</p>
                </div>
                {preview.outlineError ? (
                  <p className="muted-small">{preview.outlineError}</p>
                ) : null}
                <ul className="v2-outline-tree">
                  {preview.outline.nodes.map((node) => {
                    const depthClass = `v2-outline-depth-${Math.max(1, Math.min(4, node.level))}`;
                    const desc = node.summary || node.preview;
                    return (
                      <li key={node.node_id} className={depthClass}>
                        <button
                          type="button"
                          className="v2-outline-node-btn"
                          onClick={() => void jumpToOutlineNode(node)}
                          title={`点击精读 L${node.start_line}-L${node.end_line}`}
                        >
                          <span className="v2-outline-node-head">
                            <span className="v2-outline-node-title">{node.title}</span>
                            <span className="v2-outline-node-lines">
                              L{node.start_line}-{node.end_line}
                            </span>
                          </span>
                          {desc ? <span className="v2-outline-node-desc">{desc}</span> : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : (
              <p className="muted-small">当前文档暂无结构大纲，可切换至「原文切片」阅读。</p>
            )}
          </div>
        ) : null}

        {preview.tab === "slice" ? (
          <>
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
          </>
        ) : null}

        {preview.tab === "annotations" ? (
          <div className="v2-doc-ann-pane">
            <div className="v2-doc-ann-form">
              <div className="v2-doc-ann-form-head">
                <span>为本文档新增批注（独立存储，不修改原文件）</span>
              </div>
              <div className="v2-doc-ann-row">
                <input
                  type="text"
                  className="text-input"
                  value={noteTitle}
                  onChange={(e) => setNoteTitle(e.target.value)}
                  placeholder="一句话标题（如：公式 4 坑点）"
                />
                <select
                  className="select-input v2-doc-ann-kind"
                  aria-label="批注类型"
                  value={noteKind}
                  onChange={(e) => setNoteKind(e.target.value as AnnotationKind)}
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
                value={noteBody}
                onChange={(e) => setNoteBody(e.target.value)}
                placeholder="记下你的架构理解、踩坑结论或阅读要点；下次任何外部 Agent 或 WebUI 检索到本文档时都会自动浮现。"
              />
              <button
                type="button"
                className="primary-btn v2-doc-ann-submit"
                disabled={noteSaving || !noteTitle.trim() || !noteBody.trim()}
                onClick={() => void handleCreateDocNote()}
              >
                {noteSaving ? "保存中…" : "保存批注（立即生效）"}
              </button>
            </div>

            {preview.annotations.length === 0 ? (
              <p className="muted-small">本文档暂未记录知识批注。</p>
            ) : (
              <div className="v2-doc-ann-list">
                {preview.annotations.map((ann) => (
                  <div
                    key={ann.annotation_id}
                    className={
                      ann.drift_status === "stale" ? "v2-doc-ann-item stale" : "v2-doc-ann-item"
                    }
                  >
                    <div className="v2-doc-ann-item-head">
                      <span className={`v2-ann-kind kind-${ann.kind}`}>
                        {KIND_LABEL[ann.kind] ?? ann.kind}
                      </span>
                      <span className="v2-pill-tag">{ann.source_agent}</span>
                      {ann.drift_status === "stale" ? (
                        <span className="v2-ann-drift-badge stale">可能过时</span>
                      ) : null}
                    </div>
                    <strong className="v2-doc-ann-item-title">{ann.title}</strong>
                    <p className="v2-doc-ann-item-body">{ann.body}</p>
                    {ann.drift_status === "stale" ? (
                      <button
                        type="button"
                        className="ghost-btn korg-mini-btn"
                        onClick={() => void handleReverifyDocNote(ann.annotation_id)}
                      >
                        <CheckIcon width={12} height={12} />
                        <span>核实仍有效</span>
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}
      </section>
    );
  }

  return (
    <section className="catalog-panel" ref={panel}>
      {fileMenu}
      <div className="korg-sec-head">
        <div className="korg-sec-title-wrap">
          <h3 className={compact ? "korg-section-title" : "panel-title"}>
            {compact ? "文件" : "知识库文件"}
          </h3>
          {loaded && <span className="korg-count-pill" title="符合当前筛选的全部文件">{total.toLocaleString("zh-CN")}</span>}
        </div>
        <button
          type="button"
          className="ghost-btn korg-mini-btn"
          onClick={() => setRevision(value => value + 1)}
          disabled={loading}
        >
          <RefreshIcon />
          {loading ? "读取中…" : "刷新"}
        </button>
      </div>
      {!compact ? (
        <p className="panel-hint">选择文件查看带行号的原文。</p>
      ) : null}

      <div className="catalog-filters">
        {workspaces.length > 1 || !compact ? (
          <select
            className="select-input"
            aria-label="按目录筛选"
            value={workspaceFilter}
            onChange={(event) => { setWorkspaceFilter(event.target.value); setPage(0); }}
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
            maxLength={200}
            onChange={(event) => { setPathQuery(event.target.value); setPage(0); }}
          />
          <select
            className="select-input catalog-state-select"
            aria-label="按索引状态筛选"
            value={stateFilter}
            onChange={(event) => { setStateFilter(event.target.value); setPage(0); }}
          >
            <option value="">全部状态</option>
            <option value="indexed">已索引</option>
            <option value="pending">待索引</option>
            <option value="skipped">已跳过</option>
            <option value="failed">失败</option>
            {canEditCatalog && <option value="deleted">{en ? "Removed" : "已移出"}</option>}
          </select>
        </div>
      </div>

      {notice && <p className="panel-hint" role="status">{notice}</p>}
      {updating && <p className="muted-small" role="status">{en ? "Updating library…" : "正在更新知识库…"}</p>}
      {loading ? <p className="muted-small catalog-syncing">正在读取文件…</p> : null}

      {error ? <p className="answer-error">{error}</p> : null}

      {!loading && loaded && files.length === 0 && !error ? (
        <p className="korg-empty-card">没有符合条件的文件。</p>
      ) : null}

      {pagination}
      <ul className="catalog-list" aria-busy={loading}>
        {files.map((file) => {
          const name = basename(file.rel_path);
          const parent = file.rel_path.slice(0, -(name.length + 1));
          const workspace = workspaces.length > 1 ? workspaceName(file.workspace_id) : "";
          const location = [workspace, parent].filter(Boolean).join(" / ");
          const pending = opening === file.doc_id && !!opening;
          return (
            <li key={file.file_id || file.doc_id || `${file.workspace_id}:${file.rel_path}`}>
              <button type="button" className="catalog-item" {...fileActions(file)}
                onClick={() => {
                  if (pending || !file.doc_id || updating) return;
                  if (file.index_state === "deleted") setChange(file);
                  else void openFile(file);
                }}
                data-doc-id={file.doc_id} aria-disabled={pending || !file.doc_id || updating} aria-busy={pending}>
                <span className="catalog-item-name">{name}</span>
                <span className={stateClass(file.index_state)}>
                  {file.index_state === "deleted" ? (en ? "Restore" : "恢复入库") : pending ? "打开中…" : STATE_LABEL[file.index_state] ?? file.index_state}
                </span>
                {location && <span className="catalog-item-path">{location}</span>}
                <span className="catalog-item-meta">
                  <span>{formatDate(file.source_updated_at ?? file.indexed_at)}</span>
                  <span>{formatSize(file.size_bytes)}</span>
                </span>
                {file.error_message && (file.index_state === "skipped" || file.index_state === "failed") && (
                  <span className={file.index_state === "failed" ? "catalog-item-reason catalog-item-reason-failed" : "catalog-item-reason"}>
                    {file.error_message}
                  </span>
                )}
              </button>
              {pdfButton(file)}
            </li>
          );
        })}
      </ul>
      {files.length > 8 && pagination}
    </section>
  );
}
