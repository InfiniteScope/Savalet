import type { PartitionRootInfo } from "../lib/types.ts";
import type { ChangeFolderActivity, FolderFlag } from "../lib/folder-activity.ts";
import { activityExplanation } from "../lib/folder-activity.ts";
import type { ActionItem } from "./ActionMenu.tsx";
import { FolderIcon, RefreshIcon } from "./icons.tsx";

export interface FolderOperation {
  root: PartitionRootInfo;
  field: FolderFlag;
  value: boolean;
  error?: string;
}

export interface FolderControls {
  change: ChangeFolderActivity;
  operation?: FolderOperation;
  reload: () => Promise<void>;
}

export function folderActions(controls: FolderControls, roots: PartitionRootInfo[], en: boolean, manage?: () => void): ActionItem[] {
  const { change, operation, reload } = controls;
  if (operation && !operation.error) return [];
  const icon = <FolderIcon width={15} height={15}/>;
  const root = roots[0];
  if (!root) return [];
  if (roots.length > 1) return manage ? [{
    icon, label: en ? "Manage folders" : "管理目录",
    hint: en ? "Freeze or change auto-updates per folder" : "按目录设置冻结与自动更新", select: manage,
  }] : [];
  if (typeof root.frozen !== "boolean" || typeof root.auto_update !== "boolean") return [{
    icon: <RefreshIcon width={15} height={15}/>, label: en ? "Refresh folder status" : "刷新目录状态",
    hint: activityExplanation(root, en), select: () => void reload(),
  }];
  const automatic = en ? "Scan changes and resume monitoring. Model fees may apply." : "补扫更改并恢复监听，可能产生模型费用。";
  if (root.frozen) return [{
    icon, label: en ? "Unfreeze folder" : "解冻目录",
    hint: root.auto_update ? automatic : en ? "Resume search. Updates stay manual." : "恢复检索，仍需手动更新。",
    select: () => change(root, "frozen", false),
  }];
  return [{
    icon, label: en ? "Freeze folder" : "冻结目录",
    hint: en ? "Pause search, indexing and analysis. Keep files and permissions." : "暂停检索、索引与分析，保留文件和权限。",
    select: () => change(root, "frozen", true),
  }, {
    icon: <RefreshIcon width={15} height={15}/>,
    label: root.auto_update ? (en ? "Turn off auto-update" : "关闭自动更新") : (en ? "Turn on auto-update" : "开启自动更新"),
    hint: root.auto_update ? (en ? "Keep search and manual scans available." : "保留检索和手动扫描。") : automatic,
    select: () => change(root, "auto_update", !root.auto_update),
  }];
}

export function FolderNotice({ controls, roots, en }: {
  controls: FolderControls; roots: PartitionRootInfo[]; en: boolean;
}) {
  const op = controls.operation;
  if (!op) return null;
  const root = roots.find(item => item.workspace_id === op.root.workspace_id &&
    item.path === op.root.path && item.added_at === op.root.added_at);
  if (!root || op.error && root[op.field] === op.value) return null;
  const refresh = !!root.activity_error || op.field === "auto_update" && root.frozen;
  return <div className="sv-folder-notice" role={op.error ? "alert" : "status"}>
    <span>{roots.length > 1 && root.name + " · "}{op.error || (en ? "Saving…" : "正在保存…")}</span>
    {op.error && <button type="button" className="ghost-btn korg-mini-btn" onClick={() => {
      if (refresh) void controls.reload();
      else controls.change(root, op.field, op.value);
    }}>{refresh ? (en ? "Refresh" : "刷新") : (en ? "Retry" : "重试")}</button>}
  </div>;
}
