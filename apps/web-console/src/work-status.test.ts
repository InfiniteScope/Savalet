import assert from "node:assert/strict";
import test from "node:test";
import { chatWarnings } from "./client/lib/chatWarnings.ts";
import { canReviewInWorkbench, replyCompleted, workCompleted } from "./client/lib/work-status.ts";
import type { TraceStep, WorkTask } from "./client/lib/types.ts";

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
