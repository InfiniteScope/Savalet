import type {
  ChatPermissionMode, DefaultPermissionMode, KnowledgeGroup, KnowledgePartitionInfo, LlmRoutingConfig,
} from "./types.ts";

export type WriteChoice = DefaultPermissionMode | { autoWriteScope: string };
export interface NewFolderOptions {
  allowWrite: boolean;
  indexIntoKb: boolean;
}

/** Mirror the server's fixed route, including older registries with no explicit default. */
export function composerModel(routing?: LlmRoutingConfig): string {
  if (!routing || routing.smart_routing_enabled) return "auto";
  return routing.default_model_id ?? routing.main_model_id ?? routing.fast_model_id ?? "auto";
}

// This key only invalidates a UI preference. Server-side authorization still applies to each call.
export function autoWriteScope(
  sessionId: string, partitionId: string, partitions: KnowledgePartitionInfo[], canManageLocal: boolean,
): string | null {
  if (!canManageLocal || !sessionId) return null;
  const targets = partitions
    .filter(partition => !partition.protected && (!partitionId || partition.id === partitionId))
    .flatMap(partition => partition.roots
      .filter(root => root.allow_owner_write && !root.frozen)
      .map(root => [root.workspace_id, root.path] as const))
    .sort(([a], [b]) => a.localeCompare(b));
  return targets.length ? JSON.stringify([sessionId, partitionId, targets]) : null;
}

export function resolveWriteChoice(
  choice: WriteChoice, scope: string | null, fallback: DefaultPermissionMode,
): ChatPermissionMode {
  if (typeof choice === "string") return choice;
  return scope && choice.autoWriteScope === scope ? "auto_write" : fallback;
}

function normalized(text: string) {
  return text.normalize("NFKC").toLowerCase().trim();
}

export function workspaceOptions(
  partitions: KnowledgePartitionInfo[], groups: KnowledgeGroup[], query: string, allLabel: string,
) {
  const terms = normalized(query).split(/\s+/).filter(Boolean);
  const groupNames = new Map(groups.map(group => [group.id, group.name]));
  const matches = (fields: string[]) => {
    if (!terms.length) return true;
    const value = normalized(fields.join(" "));
    return terms.every(term => value.includes(term));
  };
  const options: { id: string; name: string; group: string; partition?: KnowledgePartitionInfo }[] = [];
  if (matches([allLabel])) options.push({ id: "", name: allLabel, group: "" });
  for (const partition of partitions) {
    const group = groupNames.get(partition.group_id ?? "") ?? "";
    if (matches([partition.name, group, ...partition.roots.map(root => root.name)])) {
      options.push({ id: partition.id, name: partition.name, group, partition });
    }
  }
  return options;
}
