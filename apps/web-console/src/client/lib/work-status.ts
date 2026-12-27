import type { ChatStreamDone, PendingApproval, WorkTask } from "./types.ts";

// A terminal-only consultation or an unknown tool must never reach the file dialog.
const WORKBENCH_TOOLS = new Set(["local_notes.write", "local_notes.patch", "research.patch_note", "verifier.run_script"]);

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
