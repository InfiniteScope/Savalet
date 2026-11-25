/**
 * 知识库分区（Partition）与分组（Group）管理原型面板（借鉴 dsh-knowledge）。
 *
 * 交互心智：
 * - 分区 = 独立知识库，对应唯一作用域，内部可挂载 1 个或多个本机根目录；
 *   进入任意分区后可点击“+ 向此分区添加目录”，新目录增量扫描入库并更新统一目录画像；
 * - 分组 = 纯展示分类，用于将相似分区归类（如“开源项目”），绝不影响权限与证据来源。
 */

import { useState } from "react";
import type { FormEvent, ReactNode } from "react";
import type {
  FolderPickResult,
  KnowledgeGroup,
  KnowledgePartitionInfo,
  WorkspaceInfo,
} from "../lib/types.ts";
import type { DirectoryImportMode } from "./Dialogs.tsx";
import { CatalogPanel } from "./CatalogPanel.tsx";
import { PlusIcon, RefreshIcon } from "./icons.tsx";

export interface KnowledgeOrgPanelProps {
  groups: KnowledgeGroup[];
  partitions: KnowledgePartitionInfo[];
  loading: boolean;
  canManage: boolean;
  canManageLocal: boolean;
  activePartitionId: string;
  indexQueueDepth?: number;
  /** 内联目录预览确认卡片，直接显示在知识库面板顶部，不依赖容易被扩展拦截的全屏遮罩弹窗。 */
  importPreviewSlot?: ReactNode;
  refreshToken: number;
  onSelectChatPartition: (partitionId: string) => void;
  onRefresh: () => Promise<void>;
  onPickFolder: () => Promise<FolderPickResult>;
  onRequestImportDirectory: (input: {
    root_path: string;
    name?: string;
    defaultMode: DirectoryImportMode;
    defaultPartitionId?: string | null;
    defaultGroupId?: string | null;
  }) => Promise<void>;
  onCreateGroup: (name: string) => Promise<void>;
  onRenameGroup: (groupId: string, name: string) => Promise<void>;
  onDeleteGroup: (groupId: string) => Promise<void>;
  onUpdatePartition: (
    partitionId: string,
    patch: { name?: string; group_id?: string | null },
  ) => Promise<void>;
  onDeletePartition: (partitionId: string) => Promise<void>;
  onRemovePartitionRoot: (partitionId: string, workspaceId: string) => Promise<void>;
  onScanPartition: (partitionId: string) => Promise<void>;
  onScanWorkspace: (workspaceId: string) => Promise<void>;
}

export function KnowledgeOrgPanel({
  groups,
  partitions,
  loading,
  canManage,
  canManageLocal,
  activePartitionId,
  indexQueueDepth = 0,
  importPreviewSlot = null,
  refreshToken,
  onSelectChatPartition,
  onRefresh,
  onPickFolder,
  onRequestImportDirectory,
  onCreateGroup,
  onRenameGroup,
  onDeleteGroup,
  onUpdatePartition,
  onDeletePartition,
  onRemovePartitionRoot,
  onScanPartition,
  onScanWorkspace,
}: KnowledgeOrgPanelProps) {
  const [selectedPartitionId, setSelectedPartitionId] = useState<string | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [showNewGroup, setShowNewGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [showManualPath, setShowManualPath] = useState(false);
  const [manualPath, setManualPath] = useState("");
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editingGroupName, setEditingGroupName] = useState("");
  const [editingPartitionName, setEditingPartitionName] = useState<string | null>(null);
  const [confirmDeletePartitionId, setConfirmDeletePartitionId] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ text: string; tone: "info" | "error" } | null>(null);

  if (!canManage) {
    return (
      <p className="drawer-empty">
        需要主人身份才能管理本机知识库分区与分组。
        <br />
        公开访客仅可只读浏览 <code className="md-inline-code">blog-public</code> 范围内容。
      </p>
    );
  }

  const selectedPartition =
    selectedPartitionId !== null
      ? (partitions.find((item) => item.id === selectedPartitionId) ?? null)
      : null;

  const activeChatPartition =
    activePartitionId.length > 0
      ? (partitions.find((item) => item.id === activePartitionId) ?? null)
      : null;

  const runAction = async (key: string, fn: () => Promise<void>, successText?: string) => {
    setBusyKey(key);
    setFeedback(null);
    try {
      await fn();
      if (successText) setFeedback({ text: successText, tone: "info" });
    } catch (error) {
      setFeedback({
        text: error instanceof Error ? error.message : "操作失败",
        tone: "error",
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handlePickForMode = async (
    defaultMode: DirectoryImportMode,
    targetPartitionId: string | null = null,
    targetGroupId: string | null = null,
  ) => {
    await runAction("pick", async () => {
      const picked = await onPickFolder();
      if (picked.path.length === 0) {
        if (!picked.cancelled) {
          setShowManualPath(true);
          setFeedback({
            text: picked.message || "系统对话框不可用，请在下方手动粘贴本机目录路径。",
            tone: "info",
          });
        }
        return;
      }
      await onRequestImportDirectory({
        root_path: picked.path,
        name: picked.name,
        defaultMode,
        defaultPartitionId: targetPartitionId,
        defaultGroupId: targetGroupId,
      });
    });
  };

  const handleManualSubmit = async (
    event: FormEvent,
    defaultMode: DirectoryImportMode,
    targetPartitionId: string | null = null,
  ) => {
    event.preventDefault();
    const trimmed = manualPath.trim();
    if (!trimmed) {
      setFeedback({ text: "请先输入或粘贴本机目录绝对路径。", tone: "error" });
      return;
    }
    await runAction("inspect-manual", async () => {
      await onRequestImportDirectory({
        root_path: trimmed,
        defaultMode,
        defaultPartitionId: targetPartitionId,
      });
      setManualPath("");
      setShowManualPath(false);
    });
  };

  const handleCreateGroupSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = newGroupName.trim();
    if (!trimmed) {
      setFeedback({ text: "请输入分组名称。", tone: "error" });
      return;
    }
    await runAction(
      "create-group",
      async () => {
        await onCreateGroup(trimmed);
        setNewGroupName("");
        setShowNewGroup(false);
      },
      `已创建分组「${trimmed}」。`,
    );
  };

  // ---------- 分区详情视图 ----------
  if (selectedPartition) {
    const partitionWorkspaces: WorkspaceInfo[] = selectedPartition.roots.map((root) => ({
      id: root.workspace_id,
      name: root.name,
      visibility: selectedPartition.scope,
      allow_owner_write: root.allow_owner_write,
      path: root.path,
    }));
    const isCurrentChat = activePartitionId === selectedPartition.id;

    return (
      <section className="korg-panel">
        {importPreviewSlot}
        <div className="korg-detail-bar">
          <button
            type="button"
            className="ghost-btn korg-mini-btn"
            onClick={() => {
              setSelectedPartitionId(null);
              setEditingPartitionName(null);
              setConfirmDeletePartitionId(null);
              setShowManualPath(false);
            }}
          >
            ← 返回总览
          </button>
          <button
            type="button"
            className={isCurrentChat ? "primary-btn korg-mini-btn" : "ghost-btn korg-mini-btn"}
            onClick={() => onSelectChatPartition(isCurrentChat ? "" : selectedPartition.id)}
          >
            {isCurrentChat ? "当前对话中 · 取消" : "用于当前对话"}
          </button>
        </div>

        <div className="korg-detail-head">
          {editingPartitionName !== null ? (
            <form
              className="korg-inline-form"
              onSubmit={(event) => {
                event.preventDefault();
                const nextName = editingPartitionName.trim();
                if (!nextName) return;
                void runAction(
                  "rename-pt",
                  async () => {
                    await onUpdatePartition(selectedPartition.id, { name: nextName });
                    setEditingPartitionName(null);
                  },
                  `分区已重命名为「${nextName}」。`,
                );
              }}
            >
              <input
                className="text-input"
                type="text"
                value={editingPartitionName}
                onChange={(event) => setEditingPartitionName(event.target.value)}
                aria-label="新分区名称"
              />
              <button type="submit" className="primary-btn korg-mini-btn" disabled={busyKey !== null}>
                保存
              </button>
              <button
                type="button"
                className="ghost-btn korg-mini-btn"
                onClick={() => setEditingPartitionName(null)}
              >
                取消
              </button>
            </form>
          ) : (
            <div className="korg-title-row">
              <div className="korg-title-main">
                <h3 className="korg-detail-title" title={selectedPartition.name}>
                  {selectedPartition.name}
                </h3>
                {selectedPartition.protected ? <span className="tag tag-draft">公开</span> : null}
              </div>
              {canManageLocal ? (
                <button
                  type="button"
                  className="ghost-btn korg-mini-btn"
                  onClick={() => setEditingPartitionName(selectedPartition.name)}
                >
                  重命名
                </button>
              ) : null}
            </div>
          )}

          <div className="korg-stat-grid">
            <div className="korg-stat-cell">
              <span className="korg-stat-label">挂载目录</span>
              <strong className="korg-stat-value">{selectedPartition.roots.length} 个</strong>
            </div>
            <div className="korg-stat-cell">
              <span className="korg-stat-label">已索引文档</span>
              <strong className="korg-stat-value">
                {selectedPartition.indexed_count} / {selectedPartition.file_count}
              </strong>
            </div>
          </div>

          <div className="korg-detail-meta-list">
            <div className="korg-kv-row">
              <span className="korg-small-label">作用域</span>
              <code className="korg-scope-code" title={selectedPartition.scope}>
                {selectedPartition.scope}
              </code>
            </div>
            {canManageLocal ? (
              <div className="korg-kv-row">
                <label className="korg-small-label" htmlFor="detail-group-select">
                  所属分组
                </label>
                <select
                  id="detail-group-select"
                  className="select-input korg-detail-select"
                  value={selectedPartition.group_id ?? ""}
                  disabled={busyKey !== null}
                  onChange={(event) => {
                    const nextGroupId = event.target.value || null;
                    void runAction(
                      `move-${selectedPartition.id}`,
                      () => onUpdatePartition(selectedPartition.id, { group_id: nextGroupId }),
                      "已更新分区所属分组。",
                    );
                  }}
                >
                  <option value="">未分组</option>
                  {groups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
          </div>
        </div>

        {feedback ? (
          <p className={feedback.tone === "error" ? "answer-error" : "panel-hint"} role="status">
            {feedback.text}
          </p>
        ) : null}

        <div className="korg-section">
          <div className="korg-sec-head">
            <div className="korg-sec-title-wrap">
              <h4 className="korg-section-title">挂载目录</h4>
              <span className="korg-count-pill">{selectedPartition.roots.length}</span>
            </div>
            <button
              type="button"
              className="ghost-btn korg-mini-btn"
              disabled={busyKey !== null}
              onClick={() =>
                void runAction(
                  `scan-pt-${selectedPartition.id}`,
                  () => onScanPartition(selectedPartition.id),
                  "分区增量扫描完成，统一目录画像正在后台更新。",
                )
              }
            >
              <RefreshIcon />
              {busyKey === `scan-pt-${selectedPartition.id}` ? "扫描中…" : "扫描分区"}
            </button>
          </div>

          {canManageLocal && !selectedPartition.protected ? (
            <div className="korg-action-bar">
              <button
                type="button"
                className="primary-btn korg-mini-btn korg-action-main"
                disabled={busyKey !== null}
                onClick={() => void handlePickForMode("append_root", selectedPartition.id)}
              >
                <PlusIcon />
                向此分区添加目录
              </button>
              <button
                type="button"
                className={
                  showManualPath
                    ? "ghost-btn korg-mini-btn korg-toggle-active"
                    : "ghost-btn korg-mini-btn"
                }
                disabled={busyKey !== null}
                onClick={() => setShowManualPath((open) => !open)}
              >
                {showManualPath ? "收起路径" : "粘贴路径"}
              </button>
            </div>
          ) : null}

          {canManageLocal && !selectedPartition.protected && showManualPath ? (
            <form
              className="korg-inline-box"
              onSubmit={(event) => void handleManualSubmit(event, "append_root", selectedPartition.id)}
            >
              <div className="korg-inline-form">
                <input
                  className="text-input"
                  type="text"
                  value={manualPath}
                  placeholder="粘贴本机目录绝对路径…"
                  aria-label="要追加到当前分区的本机目录绝对路径"
                  onChange={(event) => setManualPath(event.target.value)}
                />
                <button type="submit" className="primary-btn korg-mini-btn" disabled={busyKey !== null}>
                  预览确认
                </button>
              </div>
            </form>
          ) : null}

          <ul className="korg-root-list">
            {selectedPartition.roots.map((root) => (
              <li key={root.workspace_id} className="korg-root-card">
                <div className="korg-root-head">
                  <strong className="korg-root-name" title={root.name}>
                    {root.name}
                  </strong>
                  <div className="korg-btn-row korg-nowrap-row">
                    <span className="tag">
                      {root.indexed_count}/{root.file_count} 文档
                    </span>
                    {root.allow_owner_write ? <span className="tag tag-jade">可写</span> : null}
                  </div>
                </div>
                <p className="korg-root-path" title={root.path}>
                  {root.path}
                </p>
                <div className="korg-root-actions">
                  <button
                    type="button"
                    className="ghost-btn korg-mini-btn"
                    disabled={busyKey !== null}
                    onClick={() =>
                      void runAction(
                        `scan-ws-${root.workspace_id}`,
                        () => onScanWorkspace(root.workspace_id),
                        `目录「${root.name}」增量扫描完成。`,
                      )
                    }
                  >
                    <RefreshIcon />
                    {busyKey === `scan-ws-${root.workspace_id}` ? "扫描中…" : "增量扫描"}
                  </button>
                  {canManageLocal && !selectedPartition.protected && selectedPartition.roots.length > 1 ? (
                    <button
                      type="button"
                      className="danger-btn korg-mini-btn"
                      disabled={busyKey !== null}
                      onClick={() =>
                        void runAction(
                          `rm-root-${root.workspace_id}`,
                          () => onRemovePartitionRoot(selectedPartition.id, root.workspace_id),
                          `已从分区移除目录「${root.name}」（本机磁盘文件未删除）。`,
                        )
                      }
                    >
                      移除目录
                    </button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </div>

        <div className="korg-section">
          <CatalogPanel
            workspaces={partitionWorkspaces}
            partitionId={selectedPartition.id}
            canManage={canManage}
            refreshToken={refreshToken}
            compact
          />
        </div>

        {canManageLocal && !selectedPartition.protected ? (
          <div className="korg-danger-zone">
            {confirmDeletePartitionId === selectedPartition.id ? (
              <div className="korg-confirm-bar">
                <span className="muted-small">
                  确定解绑分区「{selectedPartition.name}」及其下 {selectedPartition.roots.length}{" "}
                  个目录？（绝不删除磁盘文件）
                </span>
                <div className="korg-btn-row">
                  <button
                    type="button"
                    className="ghost-btn korg-mini-btn"
                    onClick={() => setConfirmDeletePartitionId(null)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="danger-btn korg-mini-btn"
                    disabled={busyKey !== null}
                    onClick={() =>
                      void runAction(`del-pt-${selectedPartition.id}`, async () => {
                        await onDeletePartition(selectedPartition.id);
                        setSelectedPartitionId(null);
                        setConfirmDeletePartitionId(null);
                      })
                    }
                  >
                    确认解绑
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="ghost-btn korg-mini-btn korg-danger-trigger"
                onClick={() => setConfirmDeletePartitionId(selectedPartition.id)}
              >
                解绑整个分区（仅移除记录，不删磁盘文件）
              </button>
            )}
          </div>
        ) : null}
      </section>
    );
  }

  // ---------- 总览视图（分组 + 分区列表） ----------
  const ungroupedPartitions = partitions.filter((partition) => !partition.group_id);

  const renderPartitionCard = (partition: KnowledgePartitionInfo) => {
    const isCurrentChat = activePartitionId === partition.id;
    const primaryPath = partition.roots[0]?.path ?? "";
    const extraRoots = Math.max(0, partition.roots.length - 1);
    return (
      <article
        key={partition.id}
        className={isCurrentChat ? "korg-pt-card korg-pt-card-active" : "korg-pt-card"}
      >
        <div className="korg-pt-head">
          <button
            type="button"
            className="korg-pt-title-btn"
            title={partition.name}
            onClick={() => setSelectedPartitionId(partition.id)}
          >
            {partition.name}
          </button>
          <div className="korg-btn-row korg-nowrap-row">
            {isCurrentChat ? <span className="tag tag-jade">对话中</span> : null}
            {partition.protected ? <span className="tag tag-draft">公开</span> : null}
          </div>
        </div>
        <div className="korg-pt-meta-row">
          <span className="korg-pt-meta">
            {partition.roots.length} 目录 · 已索引 {partition.indexed_count}/{partition.file_count}
          </span>
          <code className="korg-scope-code" title={partition.scope}>
            {partition.scope}
          </code>
        </div>
        {primaryPath ? (
          <p className="korg-root-path" title={primaryPath}>
            {primaryPath}
            {extraRoots > 0 ? ` 等 ${partition.roots.length} 个目录` : ""}
          </p>
        ) : null}
        <div className="korg-pt-footer">
          {canManageLocal ? (
            <select
              className="select-input korg-group-select"
              aria-label={`修改分区 ${partition.name} 所属分组`}
              value={partition.group_id ?? ""}
              disabled={busyKey !== null}
              onChange={(event) => {
                const nextGroupId = event.target.value || null;
                void runAction(
                  `move-${partition.id}`,
                  () => onUpdatePartition(partition.id, { group_id: nextGroupId }),
                  `已更新「${partition.name}」的所属分组。`,
                );
              }}
            >
              <option value="">分组：未分组</option>
              {groups.map((group) => (
                <option key={group.id} value={group.id}>
                  分组：{group.name}
                </option>
              ))}
            </select>
          ) : null}
          <div className="korg-btn-row korg-nowrap-row">
            <button
              type="button"
              className="ghost-btn korg-mini-btn"
              onClick={() => setSelectedPartitionId(partition.id)}
            >
              进入分区
            </button>
            <button
              type="button"
              className={isCurrentChat ? "primary-btn korg-mini-btn" : "ghost-btn korg-mini-btn"}
              onClick={() => onSelectChatPartition(isCurrentChat ? "" : partition.id)}
            >
              {isCurrentChat ? "取消限定" : "用于对话"}
            </button>
          </div>
        </div>
      </article>
    );
  };

  return (
    <section className="korg-panel">
      {importPreviewSlot}
      <div className="panel-head">
        <h3 className="panel-title">知识库分区与分组</h3>
        <button
          type="button"
          className="ghost-btn korg-mini-btn"
          disabled={loading || busyKey !== null}
          onClick={() => void onRefresh()}
        >
          <RefreshIcon />
          {loading ? "读取中…" : "刷新"}
        </button>
      </div>
      <p className="panel-hint">
        <strong>分区</strong>是独立知识库，可挂载多个本机目录统一检索与建画像；
        <strong>分组</strong>仅用于把相似分区归类整理，不影响权限与证据来源。
      </p>

      <div className="korg-scope-banner">
        <span>
          当前对话范围：
          <strong>
            {activeChatPartition
              ? `分区「${activeChatPartition.name}」（${activeChatPartition.roots.length} 个目录）`
              : "全部知识库分区"}
          </strong>
        </span>
        {activeChatPartition ? (
          <button
            type="button"
            className="ghost-btn korg-mini-btn"
            onClick={() => onSelectChatPartition("")}
          >
            恢复全部
          </button>
        ) : null}
      </div>

      {indexQueueDepth > 0 ? (
        <div className="korg-queue-banner" role="status">
          <span>
            后台正在索引大目录，当前仍有 <strong>{indexQueueDepth}</strong> 个文件待索引…
          </span>
          <button
            type="button"
            className="ghost-btn korg-mini-btn"
            disabled={loading}
            onClick={() => void onRefresh()}
          >
            刷新进度
          </button>
        </div>
      ) : null}

      {canManageLocal ? (
        <div className="korg-toolbar">
          <button
            type="button"
            className="primary-btn"
            disabled={busyKey !== null}
            onClick={() => void handlePickForMode("new_partition")}
          >
            <PlusIcon />
            {busyKey === "pick" ? "正在打开目录…" : "添加本机目录"}
          </button>
          <button
            type="button"
            className="ghost-btn"
            disabled={busyKey !== null}
            onClick={() => setShowNewGroup((open) => !open)}
          >
            <PlusIcon />
            新建分组
          </button>
          <button
            type="button"
            className="ghost-btn"
            disabled={busyKey !== null}
            onClick={() => setShowManualPath((open) => !open)}
          >
            粘贴路径
          </button>
        </div>
      ) : (
        <p className="muted-small">当前为服务器只读管理视图，新增本机目录或分组仅在本地版开放。</p>
      )}

      {showNewGroup && canManageLocal ? (
        <form className="korg-inline-box" onSubmit={(event) => void handleCreateGroupSubmit(event)}>
          <label className="field-label" htmlFor="new-group-name">
            新建分组名称（例如：开源项目、个人写作）
          </label>
          <div className="korg-inline-form">
            <input
              id="new-group-name"
              className="text-input"
              type="text"
              value={newGroupName}
              placeholder="输入分组名"
              onChange={(event) => setNewGroupName(event.target.value)}
            />
            <button type="submit" className="primary-btn" disabled={busyKey !== null}>
              创建
            </button>
          </div>
        </form>
      ) : null}

      {showManualPath && canManageLocal ? (
        <form
          className="korg-inline-box"
          onSubmit={(event) => void handleManualSubmit(event, "new_partition")}
        >
          <label className="field-label" htmlFor="manual-dir-path">
            手动输入本机目录绝对路径（预览确认后才开始扫描入库）
          </label>
          <div className="korg-inline-form">
            <input
              id="manual-dir-path"
              className="text-input"
              type="text"
              value={manualPath}
              placeholder="例如：D:\Notes\Articles"
              onChange={(event) => setManualPath(event.target.value)}
            />
            <button type="submit" className="primary-btn" disabled={busyKey !== null}>
              预览确认
            </button>
          </div>
        </form>
      ) : null}

      {feedback ? (
        <p className={feedback.tone === "error" ? "answer-error" : "panel-hint"} role="status">
          {feedback.text}
        </p>
      ) : null}

      {groups.map((group) => {
        const members = partitions.filter((partition) => partition.group_id === group.id);
        const collapsed = collapsedGroups[group.id] === true;
        return (
          <div key={group.id} className="korg-group-section">
            <div className="korg-group-head">
              {editingGroupId === group.id ? (
                <form
                  className="korg-inline-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const nextName = editingGroupName.trim();
                    if (!nextName) return;
                    void runAction(
                      `rename-grp-${group.id}`,
                      async () => {
                        await onRenameGroup(group.id, nextName);
                        setEditingGroupId(null);
                      },
                      `分组已重命名为「${nextName}」。`,
                    );
                  }}
                >
                  <input
                    className="text-input"
                    type="text"
                    value={editingGroupName}
                    onChange={(event) => setEditingGroupName(event.target.value)}
                    aria-label="编辑分组名称"
                  />
                  <button type="submit" className="primary-btn korg-mini-btn">
                    保存
                  </button>
                  <button
                    type="button"
                    className="ghost-btn korg-mini-btn"
                    onClick={() => setEditingGroupId(null)}
                  >
                    取消
                  </button>
                </form>
              ) : (
                <>
                  <button
                    type="button"
                    className="korg-group-toggle"
                    title={group.name}
                    onClick={() =>
                      setCollapsedGroups((prev) => ({ ...prev, [group.id]: !collapsed }))
                    }
                  >
                    <span className="korg-caret">{collapsed ? "▸" : "▾"}</span>
                    <strong className="korg-group-name">{group.name}</strong>
                    <span className="korg-count-pill">{members.length}</span>
                  </button>
                  {canManageLocal ? (
                    <div className="korg-group-actions">
                      <button
                        type="button"
                        className="ghost-btn korg-xs-btn"
                        disabled={busyKey !== null}
                        title={`选择本机目录并直接新建分区归入「${group.name}」分组`}
                        onClick={() => void handlePickForMode("new_partition", null, group.id)}
                      >
                        + 目录
                      </button>
                      <button
                        type="button"
                        className="ghost-btn korg-xs-btn"
                        onClick={() => {
                          setEditingGroupId(group.id);
                          setEditingGroupName(group.name);
                        }}
                      >
                        重命名
                      </button>
                      <button
                        type="button"
                        className="ghost-btn korg-xs-btn"
                        title="仅删除分组本身，成员分区将自动退回“未分组”，不删文件"
                        disabled={busyKey !== null}
                        onClick={() =>
                          void runAction(
                            `del-grp-${group.id}`,
                            () => onDeleteGroup(group.id),
                            `已删除分组「${group.name}」，成员分区已保留并退回未分组。`,
                          )
                        }
                      >
                        删组
                      </button>
                    </div>
                  ) : null}
                </>
              )}
            </div>
            {!collapsed ? (
              members.length > 0 ? (
                <div className="korg-pt-list">{members.map(renderPartitionCard)}</div>
              ) : (
                <p className="muted-small korg-empty-group">
                  该分组下暂无分区，可在任意分区卡片的分组下拉框中归入此组。
                </p>
              )
            ) : null}
          </div>
        );
      })}

      <div className="korg-group-section">
        <div className="korg-group-head">
          <button
            type="button"
            className="korg-group-toggle"
            onClick={() =>
              setCollapsedGroups((prev) => ({ ...prev, __ungrouped: !prev.__ungrouped }))
            }
          >
            <span className="korg-caret">{collapsedGroups.__ungrouped ? "▸" : "▾"}</span>
            <strong className="korg-group-name">未分组分区</strong>
            <span className="korg-count-pill">{ungroupedPartitions.length}</span>
          </button>
        </div>
        {!collapsedGroups.__ungrouped ? (
          ungroupedPartitions.length > 0 ? (
            <div className="korg-pt-list">{ungroupedPartitions.map(renderPartitionCard)}</div>
          ) : (
            <p className="muted-small korg-empty-group">所有分区均已归入分组。</p>
          )
        ) : null}
      </div>
    </section>
  );
}
