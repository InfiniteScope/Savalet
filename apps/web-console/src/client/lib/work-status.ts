import type { ChatMessage, ChatStreamDone, PendingApproval, WorkTask } from "./types.ts";
import { ApiError } from "./api.ts";

// A terminal-only consultation or an unknown tool must never reach the file dialog.
const WORKBENCH_TOOLS = new Set(["local_notes.write", "local_notes.patch", "research.patch_note", "verifier.run_script"]);

export interface WorkCheckFailure {
  id: string;
  operation: "resume" | "approval";
}

// Other IPC failures can occur after a write. Only the explicit preflight
// response guarantees the requested action did not start.
export function workCheckUnavailable(error: unknown) {
  return error instanceof ApiError && error.status === 503 && error.code === "WORK_CHECK_UNAVAILABLE";
}

// A live reply holds off deletion. Conversely, a deletion holds off new turns.
// Only the matching HTTP response establishes which operation was declined.
export function sessionBusy(error: unknown) {
  return error instanceof ApiError && error.status === 409 && error.code === "WORK_TASK_BUSY";
}

export function sessionBusyMessage(action: "delete" | "send", english: boolean): string {
  if (action === "send") return english
    ? "Message not sent. This chat is being deleted. Check your history before retrying."
    : "对话正在删除，消息未发送。请先核对历史记录再重试。";
  return english
    ? "A reply, task or deletion is in progress. Wait for it to finish and review the chat before deleting."
    : "这段对话正在回复、执行任务或处理删除请求。请等操作结束后核对记录，再决定是否删除。";
}

const expired = "未能核对断点，原提案已失效。请在本地数据服务恢复后重新续做。";
const legacyExpired = "未能核对断点。本次提案未执行且已失效，请在本地数据服务恢复后重新续做。";

// A saved receipt has no HTTP metadata. Translate only the known final
// paragraph with a matching failed workbench trace, never the user's text.
export function workReceiptText(message: ChatMessage, english: boolean) {
  const suffix = message.text.endsWith(legacyExpired) ? legacyExpired : expired;
  if (message.role !== "assistant" || !message.text.endsWith(suffix) ||
      !message.trace?.some(step => step.status === "failed" && WORKBENCH_TOOLS.has(step.tool_name))) return message.text;
  const paragraphs = message.text.slice(0, -suffix.length).split("\n\n");
  const action = /^(新建|追加|修订|验证)( `[^`\n]*`)? (未完成|未通过|未执行)。$/u.exec(paragraphs.pop() ?? "");
  if (!action) return message.text;
  if (!english) return [...paragraphs, action[1] + (action[2] ?? "") + " 未执行。" + expired].join("\n\n");
  if (paragraphs.length === 1) {
    paragraphs[0] = paragraphs[0]!.replace(/^已写入 (`[^`\n]+`(?:、`[^`\n]+`)*)。$/, (_, files: string) =>
      "Already written " + files.replaceAll("`、`", "`, `") + ".");
  }
  const name = action[1] === "验证" ? "Verification" : action[1] === "新建" ? "Create" : action[1] === "追加" ? "Append" : "Edit";
  paragraphs.push(name + (action[2] ?? "") +
    " · Not run. The proposal expired because the checkpoint could not be checked. Resume after the local data service recovers.");
  return paragraphs.join("\n\n");
}

export function canReviewInWorkbench(proposal: PendingApproval) {
  return !!proposal?.tool_name && WORKBENCH_TOOLS.has(proposal.tool_name) &&
    typeof proposal.call_id === "string" && !!proposal.call_id.trim() &&
    typeof proposal.approval_id === "string" && !!proposal.approval_id.trim();
}

export function workCompleted(task: WorkTask) {
  return task.stage === "completed" && !task.can_resume &&
    (task.verification === "passed" || (!task.needs_verification && task.verification === "bytes"));
}

// The stream ends for refusals, intermediate approvals and rolled-back batches too.
const INCOMPLETE = new Set([
  "ABORTED", "APPROVAL_REQUIRED", "BUDGET_EXHAUSTED", "TOOL_CALL_LIMIT_REACHED", "TIMEOUT",
  "LLM_ERROR", "LLM_GATEWAY_NOT_CONFIGURED", "EMPTY_MODEL_RESPONSE", "TOOL_FAILED_REPEATED",
  "TOOL_DENIED_REPEATED", "READ_ONLY_TURN", "NO_WRITE_RECEIPT", "WRITE_READBACK_MISMATCH",
  "TESTS_PENDING", "UNSUPPORTED_COMPLETION",
]);
const RETRIES = new Set(["WORK_MODEL_RETRY", "WORK_SUMMARY_RETRY", "WORK_CALL_FORMAT_RETRY"]);

export function replyCompleted({ answer, approvals, work_task }: ChatStreamDone) {
  if (typeof answer?.text !== "string" || !answer.text.trim() || approvals?.length) return false;
  if (answer.trace?.some(step => step.status === "pending_approval")) return false;
  if (work_task && !workCompleted(work_task)) return false;
  return !answer.warnings?.some(code => {
    const key = code.split(":", 1)[0];
    return INCOMPLETE.has(key) || code === "TOOL_ARGS_INVALID:unstructured" ||
      (key.startsWith("WORK_") && !RETRIES.has(key));
  });
}
