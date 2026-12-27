import { corrupt, Failure, list, object, scopeId, sessionId } from "./guard.ts";
import type { Data } from "./guard.ts";
import type { Connection } from "./transport.ts";
import { tasks } from "./turn.ts";
import type { Scope } from "./turn.ts";

export type Task = Awaited<ReturnType<typeof tasks>>[number];
const ambiguous = () => new Failure("WORKSPACE_REQUIRED",
  "无法唯一确定原工作区。请用 /workspace ID 选择原工作区，再输入 /session ID，或用 --session ID -w 工作区ID 重新进入。",
  "Use --session ID -w WORKSPACE_ID with the original workspace. In the TUI, use /workspace ID then /session ID.", 3);

// The persisted session knows the partition, not the original selected root.
// Resolve a narrower selection from server-owned receipts and checkpoints.
// Never infer a root from message content, titles, a URL or the current path.
export async function savedScope(conn: Connection, id: string, selected: Scope, mode: "open" | "restore" | "run" = "run") {
  let history: Data | undefined;
  try {
    history = object((await conn.get("/api/admin/sessions/" + id)).session);
    if (sessionId(history.session_id) !== id || !Array.isArray(history.messages)) throw corrupt();
  } catch (error) {
    if (!(error instanceof Failure && error.code === "SESSION_NOT_FOUND")) throw error;
  }
  const entries = await tasks(conn, id);
  if (!history && !entries.length) {
    if (mode === "open") throw new Failure("SESSION_NOT_FOUND", "未找到会话或工作断点。请核对 ID，或用 /new 新建会话。",
      "No session or checkpoint found. Check the ID or use /new.");
    return { scope: selected, history, entries };
  }
  const known = new Set<string>();
  function remember(value: unknown) {
    if (value !== undefined && value !== null) known.add(scopeId(value));
  }
  for (const { raw } of entries) remember(raw.workspace_id);
  // A file receipt identifies the target of one action. It does not narrow a
  // checkpoint originally opened at partition level. Require the same explicit
  // partition and no conflicting checkpoint before considering that scope.
  const partitionTask = selected.partition_id && !selected.workspace_id && !known.size && entries.length > 0 &&
    entries.every(({ raw }) => raw.partition_id === selected.partition_id) &&
    (!history || history.partition_id === selected.partition_id);
  for (const row of list(history?.messages)) remember(object(row.file_receipt).workspace_id);
  const candidate = selected.workspace_id;
  // A receipt belongs to one action. A resumable task started without a
  // selection must still send neither ID after the terminal reopens. Do not
  // infer that scope for run, mixed or capped lists, or legacy checkpoints.
  if (mode !== "run" && !candidate && !selected.partition_id && known.size === 1 &&
      (!history || history.partition_id === null) && entries.length < 20 &&
      entries.some(({ summary }) => summary.can_resume) &&
      entries.every(({ raw }) => raw.partition_id === null && raw.workspace_id === undefined &&
        typeof raw.resume_revision === "string" && /^[a-f0-9]{64}$/.test(raw.resume_revision))) {
    return { scope: {}, history, entries };
  }
  if (known.size && !partitionTask) {
    if (selected.partition_id && (history?.partition_id && selected.partition_id !== history.partition_id ||
        entries.some(({ raw }) => raw.workspace_id && raw.partition_id !== selected.partition_id))) throw ambiguous();
    if (candidate && !known.has(candidate) || !candidate && known.size !== 1) throw ambiguous();
    const workspace_id = candidate ?? [...known][0]!;
    return { scope: { workspace_id }, history, entries };
  }

  const partition = history ? history.partition_id : entries[0]!.raw.partition_id;
  if (!history && entries.some(({ raw }) => raw.partition_id !== partition)) throw ambiguous();
  if (partition === null) return { scope: selected, history, entries };
  const partition_id = scopeId(partition);
  if (selected.partition_id && selected.partition_id !== partition_id) throw ambiguous();
  const partitions = list((await conn.get("/api/admin/knowledge")).partitions);
  const roots = list(partitions.find(p => p.id === partition_id)?.roots).map(root => scopeId(root.workspace_id));
  if (partitionTask) {
    if (roots.length < 2 || [...known].some(root => !roots.includes(root))) throw ambiguous();
    return { scope: { partition_id }, history, entries };
  }
  if (candidate && roots.includes(candidate)) return { scope: { workspace_id: candidate }, history, entries };
  if (!candidate && roots.length === 1) return { scope: { workspace_id: roots[0]! }, history, entries };
  throw ambiguous();
}

export function resumeScope(task: Task, current: Scope): Scope | undefined {
  const { raw, summary } = task;
  if (!summary.can_resume) return;
  if (raw.workspace_id) {
    if (current.workspace_id === raw.workspace_id ||
        (!current.workspace_id && current.partition_id && current.partition_id === raw.partition_id)) {
      // Never send partition_id alongside a checkpoint bound to one root:
      // the server would resolve the whole partition first.
      return { workspace_id: scopeId(raw.workspace_id) };
    }
    return;
  }
  if (current.workspace_id || (raw.partition_id ?? undefined) !== current.partition_id) return;
  return { partition_id: current.partition_id };
}
