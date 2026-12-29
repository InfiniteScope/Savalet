import type { FolderActivity, PartitionRootInfo, KnowledgePartitionInfo } from "./types.ts";

export type FolderFlag = "frozen" | "auto_update";
export type ChangeFolderActivity = (root: PartitionRootInfo, field: FolderFlag, value: boolean) => void;

export function allFrozen(roots: readonly FolderActivity[]) {
  return roots.length > 0 && roots.every(root => root.frozen === true);
}

// Counts change throughout a scan. Only the available roots should invalidate
// open graphs or handover snapshots when a folder is frozen or resumed.
export function folderScopeKey(partitions: readonly KnowledgePartitionInfo[]) {
  return JSON.stringify(partitions.map(p => [p.id, p.roots.filter(r => !r.frozen && r.activity_error !== "unavailable")
    .map(r => r.workspace_id)]));
}

export function folderLabel(roots: readonly FolderActivity[], en: boolean) {
  const frozen = roots.filter(root => root.frozen).length;
  const manual = roots.filter(root => !root.frozen && root.auto_update === false).length;
  const statuses: string[] = [];
  if (frozen) statuses.push(roots.length === 1 ? (en ? "Frozen" : "已冻结")
    : en ? frozen + " frozen" : frozen + " 个已冻结");
  if (manual) statuses.push(roots.length === 1 ? (en ? "Manual updates" : "手动更新")
    : en ? manual + " manual" : manual + " 个手动更新");
  if (roots.some(root => root.activity_error === "unavailable")) statuses.push(en ? "Status unavailable" : "状态未读取");
  return statuses.join(" · ");
}

export function activityExplanation(root: FolderActivity, en: boolean) {
  if (root.activity_error === "unavailable") return en ? "Cannot check status. Refresh and try again." : "状态读取失败，请刷新重试。";
  if (typeof root.frozen !== "boolean" || typeof root.auto_update !== "boolean") {
    return en ? "Update the local data service to manage folder activity." : "请更新本地数据服务以管理冻结和自动更新。";
  }
  if (root.frozen) return root.auto_update
    ? en ? "Frozen. Auto-updates resume when unfrozen." : "已冻结，解冻后恢复自动更新。"
    : en ? "Frozen. Updates stay manual when unfrozen." : "已冻结，解冻后仍需手动更新。";
  return root.auto_update ? (en ? "Auto-update on" : "自动更新已开启")
    : en ? "Manual updates. Indexed files stay searchable." : "已关闭自动更新，可检索和手动扫描。";
}
