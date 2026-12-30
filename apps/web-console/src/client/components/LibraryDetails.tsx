import { useState, type ReactNode } from "react";
import type { KnowledgeGroup, KnowledgePartitionInfo, PartitionRagOverrides } from "../lib/types.ts";
import { indexLabel } from "../lib/library-list.ts";
import { activityExplanation, allFrozen, folderLabel } from "../lib/folder-activity.ts";
import { FolderNotice, folderActions, type FolderControls } from "./FolderActivity.tsx";
import { usePathActions } from "./PathActions.tsx";
import { ActionMenu, ConfirmAction, type ActionItem } from "./ActionMenu.tsx";
import {
  ChatFolderIcon, CheckIcon, ChevronDownIcon, ChevronLeftIcon, EditIcon, FolderIcon, MoreIcon,
  PlusIcon, RefreshIcon, SearchIcon, TrashIcon,
} from "./icons.tsx";

export interface LibraryActions {
  folderControls: FolderControls;
  groups: KnowledgeGroup[];
  canManageLocal: boolean;
  onSelectChatPartition: (partitionId: string) => void;
  onOpenRecallTestForPartition?: (partitionId: string) => void;
  onUpdatePartition: (
    partitionId: string,
    patch: { name?: string; group_id?: string | null; rag_overrides?: PartitionRagOverrides | null },
  ) => Promise<void>;
  onDeletePartition: (partitionId: string) => Promise<void>;
  onRemovePartitionRoot: (partitionId: string, workspaceId: string) => Promise<void>;
  onToggleRootWritePolicy?: (workspaceId: string, allowOwnerWrite: boolean) => Promise<void>;
  onOpenDefaultNotesSettings?: () => void;
  onScanPartition: (partitionId: string, mode?: "incremental" | "full") => Promise<void>;
  onScanWorkspace: (workspaceId: string) => Promise<void>;
}

interface Props extends LibraryActions {
  item: KnowledgePartitionInfo;
  initiallyExpanded: boolean;
  en: boolean;
  active: boolean;
  busy: boolean;
  onBack: () => void;
  addFolder: () => void;
  togglePath: () => void;
  manualForm: ReactNode;
  run: (key: string, fn: () => Promise<void>, message?: string) => Promise<void>;
}

type Confirming =
  | { action: "rebuild" | "unlink" }
  | { action: "write" | "detach"; workspaceId: string; path: string };

export function libraryPaths(item: KnowledgePartitionInfo) {
  return item.roots.map(root => root.resolved_path || root.path).filter(Boolean).join("\n");
}

export function disconnectDetails(item: KnowledgePartitionInfo, en: boolean) {
  const many = item.roots.length > 1;
  return {
    title: many ? (en ? "Disconnect library?" : "解绑这个知识库？") : (en ? "Remove folder?" : "移除目录？"),
    explanation: many
      ? en ? "Disconnect all " + item.roots.length + " folders in “" + item.name + "”. Originals stay on disk."
        : "将解绑「" + item.name + "」下的全部 " + item.roots.length + " 个目录，保留磁盘原件。"
      : en ? "Stop indexing " + libraryPaths(item) + ". Originals stay on disk."
        : "将停止索引 " + libraryPaths(item) + "，保留磁盘原件。",
    confirm: many ? (en ? "Disconnect" : "确认解绑") : (en ? "Remove folder" : "确认移除"),
  };
}

export function LibraryDetails({
  folderControls, initiallyExpanded,
  item, en, active, busy, groups, canManageLocal, onSelectChatPartition, onOpenRecallTestForPartition,
  onUpdatePartition, onDeletePartition, onScanPartition, onScanWorkspace, onRemovePartitionRoot,
  onToggleRootWritePolicy, onOpenDefaultNotesSettings, onBack, run, addFolder, togglePath, manualForm,
}: Props) {
  const paths = usePathActions(en);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [rename, setRename] = useState<string | null>(null);
  const [prompt, setPrompt] = useState<Confirming | null>(null);
  const [showFolders, setShowFolders] = useState(initiallyExpanded);
  const { id, roots } = item;
  const frozen = allFrozen(roots);
  const onDemandOnly = roots.length > 0 && roots.every(folder => folder.default_depth === "catalog-only");
  const mixed = !frozen && roots.some(root => root.frozen);
  const status = folderLabel(roots, en);
  const local = canManageLocal && !item.protected;
  const hasDefault = roots.some(root => root.is_default_notes);
  const canUnlink = local && !hasDefault;
  const canWrite = roots.some(root => root.allow_owner_write);
  const allPaths = libraryPaths(item);
  const copyLabel = roots.length > 1 ? (en ? "Copy all paths" : "复制全部路径") : (en ? "Copy path" : "复制路径");
  const items: ActionItem[] = [];
  if (canManageLocal) items.push({
    label: en ? "Rename" : "重命名", icon: <EditIcon width={16} height={16}/>, select: () => setRename(item.name),
  });
  if (!frozen && !onDemandOnly && onOpenRecallTestForPartition) items.push({
    label: en ? "Test retrieval" : "召回测试", icon: <SearchIcon width={16} height={16}/>,
    select: () => onOpenRecallTestForPartition(id),
  });
  if (canManageLocal && !busy) items.push(...folderActions(folderControls, roots, en, () => setShowFolders(true)));
  if (!frozen && !onDemandOnly) items.push({
    label: en ? "Rebuild index" : "全量重建索引", icon: <RefreshIcon width={16} height={16}/>,
    select: () => setPrompt({ action: "rebuild" }),
  });
  if (canUnlink) items.push({
    label: en ? "Disconnect library" : "解绑知识库", icon: <TrashIcon width={16} height={16}/>,
    danger: true, select: () => setPrompt({ action: "unlink" }),
  });

  // Resolve IDs against the current list, including the path that was shown when the user clicked.
  const root = prompt && "workspaceId" in prompt
    ? roots.find(r => r.workspace_id === prompt.workspaceId && r.path === prompt.path) : undefined;
  function confirmation() {
    if (!prompt) return null;
    if (prompt.action === "unlink" && canUnlink) return {
      ...disconnectDetails(item, en), destructive: true,
      execute: async () => { await onDeletePartition(id); onBack(); },
    };
    if (prompt.action === "rebuild" && !frozen && !onDemandOnly) return {
      title: en ? "Rebuild the entire index?" : "重建全部索引？",
      explanation: (mixed ? (en ? "Frozen folders will be skipped. " : "将跳过已冻结的目录。") : "") +
        (roots.some(folder => folder.default_depth === "catalog-only")
          ? (en ? "Folders read on demand will only refresh their file lists. " : "按需读取的目录仅刷新文件清单。") : "") +
        (en ? "Reprocess " + item.file_count + " files in “" + item.name +
        "”. Remote parsing or embedding may send content to your provider and incur fees."
        : "将按当前设置重新处理「" + item.name + "」中的 " + item.file_count.toLocaleString() +
          " 个文件。启用远程解析或向量模型时，文档内容会发送到所选服务，可能产生费用。"),
      confirm: en ? "Rebuild" : "确认重建", destructive: false,
      execute: () => onScanPartition(id, "full"), message: en ? "Rebuild queued." : "已提交重建任务。",
    };
    if (!root || !local || root.is_default_notes) return null;
    if (prompt.action === "detach" && roots.length > 1) return {
      title: en ? "Disconnect folder?" : "移除这个目录？",
      explanation: en ? "This removes " + (root.resolved_path || root.path) + " from this library. Local files stay in place."
        : "将从当前知识库移除 " + (root.resolved_path || root.path) + "。原文件保留在本机。",
      confirm: en ? "Disconnect" : "移除目录", destructive: true,
      execute: () => onRemovePartitionRoot(id, root.workspace_id),
    };
    if (prompt.action === "write" && !root.allow_owner_write && onToggleRootWritePolicy) return {
      title: en ? "Allow edits to this folder?" : "允许修订这个目录？",
      explanation: en ? "Savalet can propose new files and edits in " + root.path +
        ". Changes require approval unless you explicitly enable automatic writing for the current scope."
        : "允许 Savalet 在 " + root.path + " 中提出新建和修订文件。默认逐次确认，只有你对当前范围开启自动写入后才会免确认。",
      confirm: en ? "Allow edits" : "允许修订", destructive: false,
      execute: () => onToggleRootWritePolicy(root.workspace_id, true),
    };
    return null;
  }
  const action = confirmation();
  const back = en ? "Library" : "知识库";
  const groupName = groups.find(group => group.id === item.group_id)?.name;
  return <>
    {paths.menu}
    <div className="korg-detail-bar">
      <button type="button" className="sv-folder-back" onClick={onBack}>
        <ChevronLeftIcon width={16} height={16}/>{back}
      </button>
      <button type="button" className="sv-folder-use" aria-pressed={active} disabled={!active && frozen}
        title={active ? (en ? "Search all libraries" : "恢复检索全部知识库") : (en ? "Limit chat to this library" : "限定对话的检索范围")}
        onClick={() => onSelectChatPartition(active ? "" : id)}>
        {active ? <CheckIcon width={15} height={15}/> : <ChatFolderIcon width={15} height={15}/>}
        {active ? (en ? "In chat" : "当前范围") : (en ? "Use in chat" : "用于对话")}
      </button>
      <button type="button" className="korg-more" disabled={busy} aria-haspopup="menu" aria-expanded={!!anchor}
        onClick={event => setAnchor(anchor ? null : event.currentTarget)}
        aria-label={en ? "Library actions" : "管理知识库"} title={en ? "Library actions" : "管理知识库"}>
        <MoreIcon/>
      </button>
    </div>
    <div className="sv-folder-heading">
      {rename === null ? <h3 tabIndex={0} {...(allPaths && paths.bind(allPaths, () => items, copyLabel))}>{item.name}</h3> : <form className="korg-inline-form" onSubmit={event => {
        event.preventDefault();
        const name = rename.trim();
        if (name && !busy) void run("rename", async () => { await onUpdatePartition(id, { name }); setRename(null); });
      }}>
        <input type="text" autoFocus className="text-input" value={rename} onFocus={event => event.currentTarget.select()}
          aria-label={en ? "New library name" : "新知识库名称"} onChange={event => setRename(event.target.value)}
          onKeyDown={event => {
            if (!event.nativeEvent.isComposing && event.key === "Escape") { event.preventDefault(); setRename(null); }
          }}/>
        <button type="submit" disabled={busy || !rename.trim()} className="primary-btn korg-mini-btn">{en ? "Save" : "保存"}</button>
        <button type="button" onClick={() => setRename(null)} className="ghost-btn korg-mini-btn">{en ? "Cancel" : "取消"}</button>
      </form>}
      <div>{status && <span className="sv-folder-status">{status}{!frozen && " · "}</span>}
        {!frozen && indexLabel(item, en)}{groupName && <span> · {groupName}</span>}
        {item.protected && <span> · {en ? "Public" : "公开"}</span>}
      </div>
    </div>

    <FolderNotice controls={folderControls} roots={roots} en={en}/>
    <div className="sv-folder-access">
      <button type="button" className="korg-rag-toggle" aria-expanded={showFolders} onClick={() => setShowFolders(!showFolders)}>
        <span className="korg-rag-toggle-title"><ChevronDownIcon width={14} height={14}/>{en ? "Folders & access" : "目录与权限"}</span>
        <small>{roots.length}{en ? (roots.length === 1 ? " folder" : " folders") : " 个目录"} · {canWrite
          ? (roots.every(root => root.allow_owner_write) ? (en ? "Writable" : "可写") : (en ? "Mixed" : "部分可写"))
          : (en ? "Read only" : "只读")}</small>
      </button>
      {showFolders && <div className="sv-folder-sources">
        {canManageLocal && <div className="korg-kv-row">
          <label htmlFor="detail-group-select" className="korg-small-label">{en ? "Group" : "所属分组"}</label>
          <select id="detail-group-select" className="select-input korg-detail-select" value={item.group_id ?? ""}
            disabled={busy} onChange={event => {
              const group_id = event.target.value || null;
              void run("move", () => onUpdatePartition(id, { group_id }));
            }}>
            <option value="">{en ? "Ungrouped" : "未分组"}</option>
            {groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
          </select>
        </div>}
        <div className="sv-folder-actions">
          <button type="button" disabled={busy || frozen} onClick={() => void run("scan", () => onScanPartition(id),
            en ? "Scan complete." : "已完成增量扫描。")}>
            <RefreshIcon width={14} height={14}/>{mixed ? (en ? "Scan active" : "扫描未冻结目录") : en ? "Scan all" : "增量扫描"}
          </button>
          {local && <>
            <button type="button" onClick={addFolder} disabled={busy} title={en ? "Add folder to this library" : "向此分区添加目录"}>
              <PlusIcon width={14} height={14}/>{en ? "Add folder" : "添加目录"}
            </button>
            <button type="button" disabled={busy} onClick={togglePath} aria-expanded={!!manualForm}>
              {en ? "Paste path" : "粘贴路径"}
            </button>
          </>}
        </div>
        {local && manualForm}
        {roots.map(folder => {
          const workspaceId = folder.workspace_id;
          const path = folder.path;
          const editable = local && !folder.is_default_notes;
          const fullPath = folder.resolved_path || path;
          const scan = () => void run("scan-one", () => onScanWorkspace(workspaceId),
            en ? "Scan complete." : "已完成增量扫描。");
          const folderItems = () => {
            const choices: ActionItem[] = [];
            if (busy) return choices;
            if (!folder.frozen) choices.push({ label: en ? "Scan folder" : "扫描此目录", icon: <RefreshIcon width={15} height={15}/>, select: scan });
            if (canManageLocal) choices.push(...folderActions(folderControls, [folder], en));
            if (canManageLocal && folder.is_default_notes && onOpenDefaultNotesSettings) choices.push({
              label: en ? "Change location" : "更改位置", icon: <FolderIcon width={15} height={15}/>, select: onOpenDefaultNotesSettings,
            });
            if (editable) choices.push({
              label: en ? "Remove folder" : "移除目录", icon: <TrashIcon width={15} height={15}/>, danger: true,
              select: () => setPrompt(roots.length > 1 ? { action: "detach", workspaceId, path } : { action: "unlink" }),
            });
            return choices;
          };
          return <section key={workspaceId} className="sv-folder-source" tabIndex={0} {...paths.bind(fullPath, folderItems)}>
            <div>
              <strong>{folder.name}</strong>
              <small>{folder.is_default_notes ? (en ? "Default notes" : "默认笔记")
                : folder.allow_owner_write ? (en ? "Writable" : "可写") : (en ? "Read only" : "只读")}</small>
            </div>
            <p dir="auto">{fullPath}</p>
            {roots.length > 1 && !folder.frozen && <small>{indexLabel(folder, en)}</small>}
            {folder.default_depth === "catalog-only" && <small>
              {en ? "Specify the file path in chat to read it. Scanning updates the file list only."
                : "对话中指定路径即可按需读取原件。扫描只更新文件清单。"}
              {local && (en
                ? " For keyword search, set this folder’s default_depth to metadata in the local configuration, restart Savalet and scan. Check remote parser settings first."
                : "如需全文检索，先核对远程解析设置，再将本机配置中该目录的 default_depth 改为 metadata，重启后扫描。")}
            </small>}
            {canManageLocal && <small>{activityExplanation(folder, en)}</small>}
            <div className="sv-folder-actions">
              {canManageLocal && <button type="button" disabled={busy}
                aria-label={(en ? "Folder actions · " : "目录操作 · ") + folder.name}
                {...paths.trigger(fullPath, folderItems)}><MoreIcon width={16} height={16}/></button>}
              {roots.length > 1 && !folder.frozen && <button type="button" disabled={busy}
                onClick={scan}>{en ? "Scan folder" : "扫描此目录"}</button>}
              {canManageLocal && folder.is_default_notes && onOpenDefaultNotesSettings &&
                <button type="button" disabled={busy} onClick={onOpenDefaultNotesSettings}>{en ? "Change location" : "更改位置"}</button>}
              {editable && onToggleRootWritePolicy && <button type="button" disabled={busy}
                onClick={() => {
                  if (folder.allow_owner_write) void run("read-only", () => onToggleRootWritePolicy(workspaceId, false));
                  else setPrompt({ action: "write", workspaceId, path });
                }}>
                {folder.allow_owner_write ? (en ? "Set read only" : "设为只读") : (en ? "Allow edits" : "允许修订")}
              </button>}
              {editable && roots.length > 1 && <button type="button" disabled={busy} data-danger
                onClick={() => setPrompt({ action: "detach", workspaceId, path })}>{en ? "Remove" : "移除目录"}</button>}
            </div>
          </section>;
        })}
        <small className="sv-folder-scope">{en ? "Scope ID" : "范围标识"} · <code>{item.scope}</code></small>
      </div>}
    </div>
    {anchor && <ActionMenu anchor={anchor} label={en ? "Library actions" : "管理知识库"} items={allPaths ? [paths.copyAction(allPaths, copyLabel), ...items] : items} onClose={() => setAnchor(null)}/>}
    {action && <ConfirmAction title={action.title} explanation={action.explanation}
      destructive={action.destructive} cancel={en ? "Cancel" : "取消"} confirm={action.confirm}
      onCancel={() => setPrompt(null)} onConfirm={() => {
        setPrompt(null);
        if (!busy) void run(prompt!.action, action.execute, action.message);
      }}/>}
  </>;
}
