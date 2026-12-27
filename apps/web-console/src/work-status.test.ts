import assert from "node:assert/strict";
import test from "node:test";
import { chatWarnings } from "./client/lib/chatWarnings.ts";
import { ApiError } from "./client/lib/api.ts";
import { canReviewInWorkbench, replyCompleted, sessionBusy, sessionBusyMessage, workCheckUnavailable, workCompleted, workReceiptText } from "./client/lib/work-status.ts";
import type { ChatMessage, TraceStep, WorkTask } from "./client/lib/types.ts";

const task: WorkTask = {
  id: "work_1", session_id: "session", goal: "Change a.md", partition_id: "docs", strict_grounding: false,
  attachment_ids: [], stage: "completed", plan: ["inspect", "write", "verify", "deliver"], inspected: [],
  files: ["a.md"], read_count: 0, verification: "bytes", needs_verification: false, requires_auto: false,
  can_resume: false, can_rollback: true,
};
const answer = { text: "All done" };
const pending: TraceStep = {
  tool_name: "agent.delegate", call_id: "1", label: "", status: "pending_approval", summary: "",
};

test("deletion and send have distinct busy messages only for explicit 409 responses", () => {
  const busy = new ApiError(409, "WORK_TASK_BUSY", "private detail");
  assert.ok(sessionBusy(busy));
  assert.match(sessionBusyMessage("delete", true), /review the chat before deleting/);
  assert.match(sessionBusyMessage("send", false), /消息未发送/);
  for (const invalid of [new Error("409 WORK_TASK_BUSY"), new ApiError(503, "WORK_TASK_BUSY"), new ApiError(409, "WORK_TASK_CONFLICT")]) {
    assert.equal(sessionBusy(invalid), false);
  }
});

test("checkpoint preflight is distinct from generic IPC loss and user messages", () => {
  assert.ok(workCheckUnavailable(new ApiError(503, "WORK_CHECK_UNAVAILABLE")));
  for (const code of ["IPC_TIMEOUT", "IPC_NETWORK_ERROR", "WORK_TASK_CONFLICT", "WORK_TASK_FORBIDDEN"]) {
    assert.equal(workCheckUnavailable(new ApiError(503, code)), false);
  }
  assert.equal(workCheckUnavailable(new ApiError(409, "WORK_CHECK_UNAVAILABLE")), false);
  const message: ChatMessage = {
    id: "a1", role: "assistant", warnings: [], evidences: [], evidenceIds: [],
    text: "已写入 `a.md`。\n\n验证 `test.js` 未通过。未能核对断点。本次提案未执行且已失效，请在本地数据服务恢复后重新续做。",
    trace: [{ ...pending, tool_name: "verifier.run_script", status: "failed" }],
  };
  const en = workReceiptText(message, true);
  assert.match(en, /^Already written `a.md`\.\n\nVerification `test.js` · Not run\./);
  assert.match(en, /proposal expired/);
  const zh = workReceiptText(message, false);
  assert.match(zh, /验证 `test.js` 未执行。/);
  assert.equal(workReceiptText({ ...message, text: zh }, true), en);
  assert.equal(workReceiptText({ ...message, role: "user" }, true), message.text);
  assert.equal(workReceiptText({ ...message, trace: [{ ...pending, status: "failed" }] }, true), message.text);
  assert.equal(workReceiptText({ ...message, trace: [] }, true), message.text);
});

test("only completed work can send a completion alert, even if the model claims success", () => {
  assert.ok(replyCompleted({ answer }));
  assert.ok(replyCompleted({ answer, work_task: task }));
  assert.ok(workCompleted({ ...task, needs_verification: true, verification: "passed" }));
  for (const stage of ["paused", "approval", "running", "verifying", "conflict", "rolled_back", "rolling_back"] as const) {
    assert.equal(replyCompleted({ answer, work_task: { ...task, stage } }), false);
  }
  assert.equal(workCompleted({ ...task, needs_verification: true }), false);
  assert.equal(workCompleted({ ...task, can_resume: true }), false);
  assert.equal(workCompleted({ ...task, verification: "failed" }), false);
  assert.equal(workCompleted({ ...task, verification: "none" }), false);
  assert.equal(replyCompleted({ answer, approvals: [{ tool_name: "local_notes.write" }] }), false);
  assert.equal(replyCompleted({ answer: { ...answer, trace: [pending] } }), false);
  assert.equal(replyCompleted({ answer: { text: "   " } }), false);
});

test("work notices explain missing receipts in both languages and distinguish retries from failures", () => {
  const retry = ["WORK_MODEL_RETRY", "WORK_SUMMARY_RETRY", "WORK_CALL_FORMAT_RETRY"];
  const incomplete = [
    "WORK_COMPARISON_UNAVAILABLE", "WORK_INCOMPLETE", "WORK_INTERRUPTED", "WORK_WRITE_FAILED",
    "WORK_TEST_EDIT_PENDING", "WORK_SOURCE_GAP", "WORK_ROLLED_BACK", "WORK_CONFLICT",
    "READ_ONLY_TURN", "NO_WRITE_RECEIPT", "UNSUPPORTED_COMPLETION", "WRITE_READBACK_MISMATCH",
    "TESTS_PENDING", "APPROVAL_REQUIRED", "TOOL_ARGS_INVALID:unstructured", "LLM_ERROR:503",
  ];
  for (const code of [...retry, ...incomplete]) {
    const result = replyCompleted({ answer: { ...answer, warnings: [code] }, work_task: task });
    assert.equal(result, retry.includes(code), code);
    const [zh] = chatWarnings([code]);
    const [en] = chatWarnings([code], [], true);
    assert.match(zh.label, /\p{Script=Han}/u);
    assert.doesNotMatch(en.label, /\p{Script=Han}/u);
    assert.notEqual(en.label, code);
    assert.equal(en.info, retry.includes(code));
  }
  const failed = { ...pending, tool_name: "local_notes.write", status: "failed" as const,
    preview: JSON.stringify({ error_detail: { stage: "checkpoint", code: "EPERM", message: "private" } }) };
  const [row] = chatWarnings(["TOOL_FAILED:local_notes.write"], [failed], true);
  assert.match(row.label, /checkpoint/i);
  assert.doesNotMatch(row.label, /private|EPERM/);
});

test("external consultation stays in the original terminal, even with file or verifier arguments", () => {
  const proposal = { approval_id: "apr_one", call_id: "one", arguments: { approval_kind: "verifier_run", mode: "create" } };
  for (const tool_name of ["agent.delegate", "", "other.write"]) {
    assert.equal(canReviewInWorkbench({ ...proposal, tool_name }), false);
  }
  assert.equal(canReviewInWorkbench({ tool_name: "local_notes.write" }), false);
  assert.equal(canReviewInWorkbench({ tool_name: "local_notes.write", approval_id: "apr_one" }), false);
  for (const tool_name of ["verifier.run_script", "local_notes.patch", "research.patch_note", "local_notes.write"]) {
    assert.ok(canReviewInWorkbench({ tool_name, approval_id: "apr_one", call_id: "one" }));
  }
  assert.match(chatWarnings(["APPROVAL_REQUIRED"], [pending])[0].label, /原终端/);
  assert.match(chatWarnings(["APPROVAL_REQUIRED"], [pending], true)[0].label, /original terminal/);
});
