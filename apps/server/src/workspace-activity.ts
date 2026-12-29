import { IpcClientError, type SavaletdClient, type WorkspaceActivity } from "@savalet/contracts";
import type { PersistedMessage } from "./sessions.ts";

// The daemon owns both flags. Never reuse the previous answer after a timeout,
// and never infer an active workspace from a failed or incomplete response.
type ActivitySnapshot = Map<string, WorkspaceActivity> | "unsupported" | "unavailable";
const knownClients = new WeakSet<SavaletdClient>();

export async function workspaceActivity(ipc: SavaletdClient, id?: string): Promise<ActivitySnapshot> {
  if (!ipc.workspaceActivity) return knownClients.has(ipc) ? "unavailable" : "unsupported";
  try {
    const { workspaces } = await ipc.workspaceActivity(id ? { workspace_id: id } : {});
    knownClients.add(ipc);
    const rows = new Map<string, WorkspaceActivity>();
    for (const row of workspaces) {
      if (!row?.workspace_id || (id && row.workspace_id !== id) || rows.has(row.workspace_id) ||
          typeof row.frozen !== "boolean" || typeof row.auto_update !== "boolean") return "unavailable";
      rows.set(row.workspace_id, row);
    }
    return rows;
  } catch (error) {
    return !knownClients.has(ipc) && error instanceof IpcClientError && error.code === "METHOD_NOT_FOUND"
      ? "unsupported" : "unavailable";
  }
}

export function activityFields(status: ActivitySnapshot, id: string) {
  const row = status instanceof Map && status.get(id);
  return row ? { frozen: row.frozen, auto_update: row.auto_update }
    : { activity_error: status === "unsupported" ? "unsupported" : "unavailable" };
}

export function activityBlock(status: ActivitySnapshot, id: string) {
  if (status === "unsupported") return;
  const row = status instanceof Map && status.get(id);
  if (!row) return "WORKSPACE_ACTIVITY_UNAVAILABLE";
  if (row.frozen) return "WORKSPACE_FROZEN";
}

// A mount can complete just after the list request. Recheck missing entries
// individually, with a bounded fanout. A second miss still fails closed.
export async function activityForFolders(ipc: SavaletdClient, ids: readonly string[]) {
  if (!ids.length) return new Map<string, WorkspaceActivity>();
  const snapshot = await workspaceActivity(ipc, ids.length === 1 ? ids[0] : undefined);
  if (!(snapshot instanceof Map) || ids.length <= 1) return snapshot;
  const missing = ids.filter(id => !snapshot.has(id)).slice(0, 8);
  await Promise.all(missing.map(async id => {
    const fresh = await workspaceActivity(ipc, id);
    const row = fresh instanceof Map && fresh.get(id);
    if (row) snapshot.set(id, row);
  }));
  return snapshot;
}

// An answer can also be based on uncited observations. For new receipts keep
// a conservative upper bound on their source folders, never a private path.
export function needsSourceScope(message: Pick<PersistedMessage, "route" | "trace" | "evidences" | "evidence_ids" | "evidence_refs">) {
  const cited = message.evidences ?? [];
  return cited.some(item => item.source_type !== "web" && !item.locator?.workspace_id) ||
    message.trace?.some(step => step.status === "success" &&
      (/^(workspace\.|catalog\.|profile\.corpus\.|annotation\.)/.test(step.tool_name) ||
        (!cited.length && /^(knowledge\.|document\.)/.test(step.tool_name)))) ||
    (!cited.length && !!(message.evidence_refs?.length || message.evidence_ids?.length ||
      message.route === "LOCAL_RAG" || message.route === "CORPUS_PROFILE"));
}

// null means that an old receipt did not identify the individual source.
export function* historySources(message: PersistedMessage): Generator<string | null> {
  if (message.role !== "assistant" || message.exclude_from_context) return;
  if (message.file_receipt) yield message.file_receipt.workspace_id;
  const sources = message.evidences ?? [];
  for (const item of sources) {
    if (item.source_type !== "web" && item.locator?.workspace_id) yield item.locator.workspace_id;
  }
  if (needsSourceScope(message)) {
    if (message.source_folders) yield* message.source_folders;
    else yield null;
  }
}

// Checkpoints and later unquoted paraphrases can carry the same material.
// Keep only the contiguous suffix generated without that part of history.
// The stored conversation stays intact, so unfreezing restores normal recall.
export function historyStart(messages: readonly PersistedMessage[], blocked: ReadonlySet<string>): number {
  if (!blocked.size) return 0;
  let start = 0;
  for (const [i, message] of messages.entries()) {
    if (message.role !== "assistant" || message.exclude_from_context) continue;
    if (start && (message.context_start ?? 0) < start) {
      start = i + 1;
      continue;
    }
    for (const source of historySources(message)) {
      if (!source || blocked.has(source)) { start = i + 1; break; }
    }
  }
  return start;
}
