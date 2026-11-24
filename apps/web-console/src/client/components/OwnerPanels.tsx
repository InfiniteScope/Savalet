/**
 * 主人态受控面板：工作区索引与局部用户画像。
 *
 * 这里只负责展示与发起请求；身份与权限始终由服务端校验，
 * 前端切换视图不会提升任何权限。本机目录的选择、注册与移除入口
 * 只在 `local` 部署模式且主人已鉴权时出现。
 */

import { useEffect, useRef, useState } from "react";
import type {
  AuthMode,
  FolderPickResult,
  ManualProfileInput,
  ProfileEntry,
  WorkspaceInfo,
} from "../lib/types.ts";
import { ChevronDownIcon, PlusIcon, RefreshIcon, TrashIcon } from "./icons.tsx";

export interface WorkspaceAddInput {
  root_path: string;
  name: string;
  allow_owner_write: boolean;
}

export interface WorkspaceAddResult {
  scanned_files?: number;
  changes_count?: number;
}

export interface WorkspaceSectionProps {
  workspaces: WorkspaceInfo[];
  workspaceId: string;
  onWorkspaceChange: (workspaceId: string) => void;
  onScan: () => void;
  scanning: boolean;
  scanStatus: string;
  canManage: boolean;
  deploymentMode: AuthMode;
  onPickFolder: () => Promise<FolderPickResult>;
  onRequestConfirmWorkspace: (input: {
    root_path: string;
    name?: string;
    allow_owner_write?: boolean;
  }) => Promise<void>;
  onRemoveWorkspace: (workspaceId: string) => Promise<void>;
  onScanWorkspace: (workspaceId: string) => Promise<void>;
}

const PROTECTED_WORKSPACE_IDS = new Set(["ws_blog_public"]);

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

function basename(path: string): string {
  const segments = path.split(/[\\/]/).filter((segment) => segment.length > 0);
  return segments.length > 0 ? (segments[segments.length - 1] ?? "") : "";
}

function isProtectedWorkspace(workspace: WorkspaceInfo): boolean {
  return (
    PROTECTED_WORKSPACE_IDS.has(workspace.id) ||
    workspace.visibility === "blog-public" ||
    workspace.id.startsWith("ws_blog")
  );
}

export function WorkspaceSection({
  workspaces,
  workspaceId,
  onWorkspaceChange,
  onScan,
  scanning,
  scanStatus,
  canManage,
  deploymentMode,
  onPickFolder,
  onRequestConfirmWorkspace,
  onRemoveWorkspace,
  onScanWorkspace,
}: WorkspaceSectionProps) {
  const [path, setPath] = useState("");
  const [name, setName] = useState("");
  const [allowOwnerWrite, setAllowOwnerWrite] = useState(false);
  const [picking, setPicking] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addStatus, setAddStatus] = useState("");
  const [addError, setAddError] = useState("");
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [cardStatus, setCardStatus] = useState<Record<string, string>>({});

  const localMode = deploymentMode === "local";

  const pickFolder = async (): Promise<void> => {
    setPicking(true);
    setAddError("");
    setAddStatus("");
    try {
      const picked = await onPickFolder();
      if (picked.path.length === 0) {
        if (picked.cancelled) {
          setAddStatus("已取消选择。");
        } else {
          setAddError(
            picked.message.length > 0
              ? `${picked.message}；可直接粘贴本机路径。`
              : "当前环境无法打开文件夹选择器，可直接粘贴本机路径。",
          );
        }
        return;
      }
      setPath(picked.path);
      const suggested = name.trim().length > 0 ? name.trim() : picked.name || basename(picked.path);
      if (name.trim().length === 0 && suggested) setName(suggested);
      setAddStatus("正在预览所选目录，请确认是否允许 Savalet 开始阅读…");
      await onRequestConfirmWorkspace({
        root_path: picked.path,
        name: suggested,
        allow_owner_write: allowOwnerWrite,
      });
      setAddStatus("");
    } catch (error) {
      setAddError(messageOf(error, "无法打开本机文件夹选择器或读取所选目录，可直接粘贴路径。"));
    } finally {
      setPicking(false);
    }
  };

  const submitAdd = async (): Promise<void> => {
    const rootPath = path.trim();
    if (rootPath.length === 0) {
      setAddError("请先选择或输入本机文件夹路径。");
      return;
    }
    const displayName = name.trim().length > 0 ? name.trim() : basename(rootPath) || rootPath;
    setAdding(true);
    setAddError("");
    setAddStatus("正在检查目录并生成确认预览…");
    try {
      await onRequestConfirmWorkspace({
        root_path: rootPath,
        name: displayName,
        allow_owner_write: allowOwnerWrite,
      });
      setAddStatus("");
    } catch (error) {
      setAddError(messageOf(error, "无法检查该目录，请确认路径存在且不是磁盘根或家目录"));
      setAddStatus("");
    } finally {
      setAdding(false);
    }
  };

  const removeWorkspace = async (workspace: WorkspaceInfo): Promise<void> => {
    if (isProtectedWorkspace(workspace)) {
      setAddError("公开博客工作区受保护，不能从前端移除。");
      setConfirmingId(null);
      return;
    }
    setRemovingId(workspace.id);
    setAddError("");
    try {
      await onRemoveWorkspace(workspace.id);
      setConfirmingId(null);
      setCardStatus((current) => ({ ...current, [workspace.id]: "已移除" }));
    } catch (error) {
      setAddError(messageOf(error, `移除工作区 ${workspace.name} 失败`));
    } finally {
      setRemovingId(null);
    }
  };

  const scanOne = async (workspace: WorkspaceInfo): Promise<void> => {
    setCardStatus((current) => ({ ...current, [workspace.id]: "正在扫描…" }));
    try {
      await onScanWorkspace(workspace.id);
      setCardStatus((current) => ({ ...current, [workspace.id]: "扫描已提交" }));
    } catch (error) {
      setCardStatus((current) => ({
        ...current,
        [workspace.id]: messageOf(error, "扫描失败"),
      }));
    }
  };

  return (
    <section className="panel-section">
      <div className="panel-head">
        <h3 className="panel-title">受控工作区</h3>
        <button type="button" className="ghost-btn" onClick={onScan} disabled={!canManage || scanning}>
          <RefreshIcon />
          {scanning ? "扫描中…" : "刷新索引"}
        </button>
      </div>
      <p className="panel-hint">
        统一检索范围随工作区切换；路径规范化和工作区边界由服务端与 Rust 安全核校验。
      </p>
      {!canManage ? (
        <p className="muted-small">需要主人身份才能查看工作区列表。</p>
      ) : (
        <>
          <label className="field-label" htmlFor="workspace-select">
            当前工作区
          </label>
          <select
            id="workspace-select"
            className="select-input"
            value={workspaceId}
            onChange={(event) => onWorkspaceChange(event.target.value)}
          >
            <option value="">全部允许范围</option>
            {workspaces.map((workspace) => (
              <option key={workspace.id} value={workspace.id}>
                {workspace.name}（{workspace.id} · {workspace.visibility}）
              </option>
            ))}
          </select>
          {scanStatus ? (
            <p className="muted-small" role="status">
              {scanStatus}
            </p>
          ) : null}

          {localMode ? (
            <div className="workspace-add">
              <div className="panel-head">
                <h4 className="panel-title">添加本机目录</h4>
              </div>
              <p className="panel-hint">
                只登记你明确选择的目录；服务端会再次校验路径边界、敏感文件与软链接。
              </p>
              <div className="scan-row">
                <button type="button" className="ghost-btn" onClick={() => void pickFolder()} disabled={picking || adding}>
                  {picking ? "正在打开…" : "选择本机文件夹"}
                </button>
              </div>
              <label className="field-label" htmlFor="workspace-path">
                本机文件夹路径
              </label>
              <input
                id="workspace-path"
                className="text-input"
                type="text"
                value={path}
                placeholder="例如 D:\\Notes 或 /Users/you/notes"
                onChange={(event) => setPath(event.target.value)}
              />
              <label className="field-label" htmlFor="workspace-name">
                显示名称
              </label>
              <input
                id="workspace-name"
                className="text-input"
                type="text"
                value={name}
                placeholder="留空则使用文件夹名"
                onChange={(event) => setName(event.target.value)}
              />
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={allowOwnerWrite}
                  onChange={(event) => setAllowOwnerWrite(event.target.checked)}
                />
                允许受控写笔记（每次写入仍需人工确认）
              </label>
              <div className="scan-row">
                <button
                  type="button"
                  className="primary-btn"
                  onClick={() => void submitAdd()}
                  disabled={adding || path.trim().length === 0}
                >
                  <PlusIcon />
                  {adding ? "正在读取目录预览…" : "预览并确认添加"}
                </button>
              </div>
              {addStatus ? (
                <p className="muted-small" role="status">
                  {addStatus}
                </p>
              ) : null}
              {addError ? <p className="answer-error">{addError}</p> : null}
            </div>
          ) : (
            <p className="workspace-mode-hint">
              服务器版不提供本机目录选择与移除；工作区由服务端配置维护，WebUI 仅展示受控只读清单。
            </p>
          )}

          <div className="workspace-cards">
            {workspaces.length === 0 ? (
              <p className="muted-small">暂无已注册工作区。</p>
            ) : (
              workspaces.map((workspace) => {
                const protectedWorkspace = isProtectedWorkspace(workspace);
                const confirming = confirmingId === workspace.id;
                const removing = removingId === workspace.id;
                return (
                  <article className="workspace-card" key={workspace.id}>
                    <div className="workspace-card-top">
                      <div>
                        <h4 className="workspace-card-name">{workspace.name}</h4>
                        <p className="workspace-card-id">{workspace.id}</p>
                      </div>
                      <div className="workspace-card-tags">
                        <span className="tag">{workspace.visibility}</span>
                        <span className={workspace.allow_owner_write ? "tag tag-jade" : "tag"}>
                          {workspace.allow_owner_write ? "允许受控写笔记" : "只读"}
                        </span>
                        {protectedWorkspace ? <span className="tag tag-draft">受保护</span> : null}
                      </div>
                    </div>
                    {workspace.root_path ? (
                      <p className="workspace-card-path" title={workspace.root_path}>
                        {workspace.root_path}
                      </p>
                    ) : null}
                    <div className="scan-row">
                      <button
                        type="button"
                        className="ghost-btn"
                        onClick={() => void scanOne(workspace)}
                        disabled={scanning}
                      >
                        <RefreshIcon />
                        单独扫描
                      </button>
                      {localMode && !protectedWorkspace ? (
                        confirming ? (
                          <>
                            <button
                              type="button"
                              className="danger-btn"
                              onClick={() => void removeWorkspace(workspace)}
                              disabled={removing}
                            >
                              {removing ? "正在移除…" : "确认移除"}
                            </button>
                            <button
                              type="button"
                              className="ghost-btn"
                              onClick={() => setConfirmingId(null)}
                              disabled={removing}
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="ghost-btn"
                            onClick={() => setConfirmingId(workspace.id)}
                          >
                            移除
                          </button>
                        )
                      ) : null}
                    </div>
                    {confirming ? (
                      <p className="workspace-confirm">移除后该目录的文件会从索引中删除，但不会删除磁盘文件。</p>
                    ) : null}
                    {cardStatus[workspace.id] ? (
                      <p className="muted-small" role="status">
                        {cardStatus[workspace.id]}
                      </p>
                    ) : null}
                  </article>
                );
              })
            )}
          </div>
        </>
      )}
    </section>
  );
}

export interface ProfileSectionProps {
  entries: ProfileEntry[];
  loading: boolean;
  synthesizing?: boolean;
  canManage: boolean;
  workspaces: WorkspaceInfo[];
  onRefresh: () => void;
  onSynthesizeFromKnowledge?: () => void;
  onReview: (entryId: string, action: "confirm" | "reject") => void;
  onDeleteEntry?: (entryId: string) => void;
  reviewingId: string | null;
  onAddEntry: (input: ManualProfileInput) => Promise<void>;
  exportScope: string;
  onExportScopeChange: (scope: string) => void;
  includeDrafts: boolean;
  onIncludeDraftsChange: (include: boolean) => void;
  onExport: (format: "json" | "markdown", mode?: "preview" | "download") => void;
  onCloseExportPreview?: () => void;
  exportPreview: { format: "json" | "markdown"; text: string } | null;
  exporting: boolean;
}

const STATUS_LABEL: Record<ProfileEntry["status"], string> = {
  active: "已生效",
  draft: "待审核",
  rejected: "已驳回",
};

const CATEGORY_OPTIONS: { value: string; label: string }[] = [
  { value: "communication", label: "沟通风格" },
  { value: "coding_style", label: "编码习惯" },
  { value: "interest", label: "关注领域" },
  { value: "workflow", label: "工作流" },
  { value: "constraint", label: "约束红线" },
];

function statusClass(status: ProfileEntry["status"]): string {
  if (status === "draft") return "tag tag-draft";
  if (status === "rejected") return "tag tag-rejected";
  return "tag tag-jade";
}

export function ProfileSection({
  entries,
  loading,
  synthesizing = false,
  canManage,
  workspaces,
  onRefresh,
  onSynthesizeFromKnowledge,
  onReview,
  onDeleteEntry,
  reviewingId,
  onAddEntry,
  exportScope,
  onExportScopeChange,
  includeDrafts,
  onIncludeDraftsChange,
  onExport,
  onCloseExportPreview,
  exportPreview,
  exporting,
}: ProfileSectionProps) {
  const [copied, setCopied] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [scope, setScope] = useState("global");
  const [category, setCategory] = useState("communication");
  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formStatus, setFormStatus] = useState("");
  const [formError, setFormError] = useState("");
  const [exportMenu, setExportMenu] = useState<null | "preview" | "download">(null);
  const exportBarRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!exportMenu) return;
    const onDocClick = (event: MouseEvent) => {
      if (exportBarRef.current && !exportBarRef.current.contains(event.target as Node)) {
        setExportMenu(null);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setExportMenu(null);
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [exportMenu]);

  const copyPreview = async (): Promise<void> => {
    if (!exportPreview) return;
    try {
      await navigator.clipboard.writeText(exportPreview.text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  const seenScopes = new Set<string>(["global"]);
  const scopeOptions: Array<{ value: string; label: string }> = [
    { value: "global", label: "global · 跨分区通用" },
  ];
  for (const workspace of workspaces) {
    const vis = workspace.visibility;
    if (!vis || vis.startsWith("blog-public") || workspace.id.startsWith("ws_blog")) continue;
    if (seenScopes.has(vis)) continue;
    seenScopes.add(vis);
    scopeOptions.push({
      value: vis,
      label: `${vis} · ${workspace.name}`,
    });
  }

  const submitPreference = async (): Promise<void> => {
    const trimmedKey = key.trim();
    const trimmedValue = value.trim();
    if (trimmedKey.length === 0 || trimmedValue.length === 0) {
      setFormError("键名与偏好描述都不能为空。");
      return;
    }
    setSubmitting(true);
    setFormError("");
    setFormStatus("正在提交偏好…");
    try {
      await onAddEntry({
        scope,
        category,
        key: trimmedKey,
        value: trimmedValue,
      });
      setFormStatus("已新增偏好并刷新画像列表。");
      setKey("");
      setValue("");
    } catch (error) {
      setFormStatus("");
      setFormError(messageOf(error, "新增偏好失败"));
    } finally {
      setSubmitting(false);
    }
  };

  const counts = {
    draft: entries.filter((entry) => entry.status === "draft").length,
    active: entries.filter((entry) => entry.status === "active").length,
    rejected: entries.filter((entry) => entry.status === "rejected").length,
  };

  return (
    <section className="panel-section">
      <div className="panel-head">
        <h3 className="panel-title">局部用户画像</h3>
        <div className="profile-head-actions">
          {onSynthesizeFromKnowledge ? (
            <button
              type="button"
              className="primary-btn"
              onClick={onSynthesizeFromKnowledge}
              disabled={!canManage || synthesizing || loading}
              title="扫描已索引私有目录与代表文档，自动归纳研究领域、技术栈与工作习惯草稿"
            >
              {synthesizing ? "正在分析知识库…" : "从知识库归纳画像"}
            </button>
          ) : null}
          <button type="button" className="ghost-btn" onClick={onRefresh} disabled={!canManage || loading}>
            <RefreshIcon />
            {loading ? "读取中…" : "刷新"}
          </button>
        </div>
      </div>
      <p className="panel-hint">
        支持从对话偏好与已索引私有知识库自动归纳用户画像；所有推断条目先进入草稿，经你人工确认后才生效，公开访客永远不可见。
      </p>
      {!canManage ? (
        <p className="muted-small">需要主人身份才能查看、审核或导出画像。</p>
      ) : (
        <>
          <div className="evidence-footer">
            <span className="tag tag-draft">待审核 {counts.draft}</span>
            <span className="tag tag-jade">已生效 {counts.active}</span>
            <span className="tag">已驳回 {counts.rejected}</span>
          </div>

          <div className="profile-manual">
            <button
              type="button"
              className={formOpen ? "profile-manual-toggle profile-manual-toggle-open" : "profile-manual-toggle"}
              aria-expanded={formOpen}
              onClick={() => setFormOpen((current) => !current)}
            >
              <span aria-hidden="true">{formOpen ? "▾" : "▸"}</span>
              手动新增偏好
            </button>
            {formOpen ? (
              <div className="profile-manual-form">
                <label className="field-label" htmlFor="profile-scope">
                  作用域
                </label>
                <select
                  id="profile-scope"
                  className="select-input"
                  value={scope}
                  onChange={(event) => setScope(event.target.value)}
                >
                  {scopeOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <label className="field-label" htmlFor="profile-category">
                  分类
                </label>
                <select
                  id="profile-category"
                  className="select-input"
                  value={category}
                  onChange={(event) => setCategory(event.target.value)}
                >
                  {CATEGORY_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}（{option.value}）
                    </option>
                  ))}
                </select>
                <label className="field-label" htmlFor="profile-key">
                  键名
                </label>
                <input
                  id="profile-key"
                  className="text-input"
                  type="text"
                  maxLength={80}
                  value={key}
                  placeholder="例如 preferred_stack"
                  onChange={(event) => setKey(event.target.value)}
                />
                <label className="field-label" htmlFor="profile-value">
                  偏好描述
                </label>
                <textarea
                  id="profile-value"
                  className="text-input profile-value-input"
                  rows={3}
                  maxLength={800}
                  value={value}
                  placeholder="例如：代码示例优先使用 TypeScript，并保持函数式风格。"
                  onChange={(event) => setValue(event.target.value)}
                />
                <div className="scan-row">
                  <button
                    type="button"
                    className="primary-btn"
                    onClick={() => void submitPreference()}
                    disabled={submitting}
                  >
                    {submitting ? "正在提交…" : "保存偏好"}
                  </button>
                </div>
                {formStatus ? (
                  <p className="muted-small" role="status">
                    {formStatus}
                  </p>
                ) : null}
                {formError ? <p className="answer-error">{formError}</p> : null}
              </div>
            ) : null}
          </div>

          <div>
            {entries.length === 0 ? (
              <p className="muted-small" role="status">
                {loading ? "正在读取画像…" : "暂无画像条目。"}
              </p>
            ) : (
              entries.map((entry) => (
                <article key={entry.entry_id} className="profile-card">
                  <div className="profile-meta">
                    <span className={statusClass(entry.status)}>{STATUS_LABEL[entry.status]}</span>
                    <span className="tag">{entry.scope}</span>
                    <span className="profile-key">
                      {entry.category}/{entry.key}
                    </span>
                    {onDeleteEntry ? (
                      <button
                        type="button"
                        className="v2-icon-btn danger profile-del-btn"
                        title="删除该画像条目"
                        aria-label={`删除画像条目 ${entry.key}`}
                        disabled={reviewingId === entry.entry_id}
                        onClick={() => onDeleteEntry(entry.entry_id)}
                      >
                        <TrashIcon width={14} height={14} />
                      </button>
                    ) : null}
                  </div>
                  <p className="profile-value">{entry.value}</p>
                  {entry.evidence?.excerpt ? (
                    <p className="profile-excerpt">
                      {entry.evidence.source_session_id === "knowledge_synthesis"
                        ? `知识库归纳依据：${entry.evidence.excerpt}`
                        : `来源会话 ${entry.evidence.source_session_id ?? "-"}：${entry.evidence.excerpt}`}
                    </p>
                  ) : null}
                  {entry.status === "draft" ? (
                    <div className="profile-actions">
                      <button
                        type="button"
                        className="primary-btn"
                        disabled={reviewingId === entry.entry_id}
                        onClick={() => onReview(entry.entry_id, "confirm")}
                      >
                        确认
                      </button>
                      <button
                        type="button"
                        className="ghost-btn"
                        disabled={reviewingId === entry.entry_id}
                        onClick={() => onReview(entry.entry_id, "reject")}
                      >
                        驳回
                      </button>
                    </div>
                  ) : null}
                </article>
              ))
            )}
          </div>

          <div className="profile-export-card" ref={exportBarRef}>
            <div className="profile-export-head">
              <div>
                <div className="profile-export-title">画像预览与导出</div>
                <div className="profile-export-sub">
                  选择作用域后，可先在线预览，或直接导出为本地 JSON / Markdown 文件供其他 Agent 使用。
                </div>
              </div>
            </div>

            <div className="profile-export-controls">
              <label className="profile-export-scope-wrap" htmlFor="export-scope">
                <span className="field-label">导出作用域</span>
                <select
                  id="export-scope"
                  className="select-input"
                  value={exportScope}
                  onChange={(event) => onExportScopeChange(event.target.value)}
                >
                  <option value="">全部私有允许范围</option>
                  {scopeOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="checkbox-row profile-export-drafts">
                <input
                  type="checkbox"
                  checked={includeDrafts}
                  onChange={(event) => onIncludeDraftsChange(event.target.checked)}
                />
                包含待审核草稿
              </label>
            </div>

            <div className="profile-export-actions">
              <div className="v2-pop-wrap">
                <button
                  type="button"
                  className={exportMenu === "preview" ? "ghost-btn profile-split-btn open" : "ghost-btn profile-split-btn"}
                  aria-haspopup="menu"
                  aria-expanded={exportMenu === "preview"}
                  disabled={exporting}
                  onClick={() => setExportMenu(exportMenu === "preview" ? null : "preview")}
                >
                  <span>{exporting ? "生成中…" : "预览"}</span>
                  <ChevronDownIcon width={13} height={13} />
                </button>
                {exportMenu === "preview" ? (
                  <div className="profile-format-menu" role="menu" aria-label="选择预览格式">
                    <button
                      type="button"
                      role="menuitem"
                      className="profile-format-item"
                      onClick={() => {
                        setExportMenu(null);
                        onExport("markdown", "preview");
                      }}
                    >
                      <span className="profile-format-title">预览 Markdown</span>
                      <span className="profile-format-desc">按分类整理的可读偏好清单</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="profile-format-item"
                      onClick={() => {
                        setExportMenu(null);
                        onExport("json", "preview");
                      }}
                    >
                      <span className="profile-format-title">预览 JSON</span>
                      <span className="profile-format-desc">含完整结构、置信度与来源元数据</span>
                    </button>
                  </div>
                ) : null}
              </div>

              <div className="v2-pop-wrap">
                <button
                  type="button"
                  className={exportMenu === "download" ? "primary-btn profile-split-btn open" : "primary-btn profile-split-btn"}
                  aria-haspopup="menu"
                  aria-expanded={exportMenu === "download"}
                  disabled={exporting}
                  onClick={() => setExportMenu(exportMenu === "download" ? null : "download")}
                >
                  <span>{exporting ? "导出中…" : "导出"}</span>
                  <ChevronDownIcon width={13} height={13} />
                </button>
                {exportMenu === "download" ? (
                  <div className="profile-format-menu" role="menu" aria-label="选择导出文件格式">
                    <button
                      type="button"
                      role="menuitem"
                      className="profile-format-item"
                      onClick={() => {
                        setExportMenu(null);
                        onExport("markdown", "download");
                      }}
                    >
                      <span className="profile-format-title">导出为 Markdown（.md）</span>
                      <span className="profile-format-desc">下载 .md 文件，便于粘贴到其他工具</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="profile-format-item"
                      onClick={() => {
                        setExportMenu(null);
                        onExport("json", "download");
                      }}
                    >
                      <span className="profile-format-title">导出为 JSON（.json）</span>
                      <span className="profile-format-desc">下载结构化 JSON 备份或程序导入</span>
                    </button>
                  </div>
                ) : null}
              </div>
            </div>

            {exportPreview ? (
              <div className="profile-preview-box">
                <div className="profile-preview-bar">
                  <span className="muted-small">
                    {exportPreview.format === "json" ? "JSON 预览" : "Markdown 预览"}
                  </span>
                  <div className="profile-preview-bar-actions">
                    <button type="button" className="ghost-btn" onClick={copyPreview}>
                      {copied ? "已复制" : "复制内容"}
                    </button>
                    {onCloseExportPreview ? (
                      <button type="button" className="ghost-btn" onClick={onCloseExportPreview}>
                        收起预览
                      </button>
                    ) : null}
                  </div>
                </div>
                <pre className="export-preview">{exportPreview.text}</pre>
              </div>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}
