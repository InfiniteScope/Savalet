import assert from "node:assert/strict";
import test from "node:test";
import type { ToolCall, ToolResult } from "@savalet/contracts";
import { checkReadBack, readBackRequest, WorkProgress } from "./routes/work-progress.ts";
import { planWork } from "./work-plan.ts";

const location = { workspace_id: "example", rel_path: "index.ts" };
const write: ToolCall = {
  call_id: "write", tool_name: "research.patch_note",
  arguments: { ...location, target_text: "return n", replacement_text: "return n + 1" },
};
function success(content: Record<string, unknown>): ToolResult {
  return { call_id: "a", status: "success", content: { ...location, ...content }, truncated: false, evidence_ids: [] };
}
function lines(content: string): ToolResult {
  return success({ start_line: 1, end_line: 2, total_lines: 2, content });
}

test("only successful matching receipts allow read-back, verification checks the full patch", () => {
  const receipt = success({ auto_approved: true, bytes_written: 16 });
  assert.equal(readBackRequest(write, { ...receipt, status: "pending_approval" }, 1), undefined);
  assert.equal(readBackRequest(write, success({ ...receipt.content, workspace_id: "foreign" }), 1), undefined);
  assert.equal(readBackRequest(write, success({ ...receipt.content, auto_approved: false }), 1), undefined);
  const read = readBackRequest(write, receipt, 1)!;
  assert.equal(read.tool_name, "workspace.read_file");
  assert.deepEqual(read.arguments, location);
  const progress = new WorkProgress();
  progress.note(read, lines("// old\nreturn n"));
  const prior = progress.before(write);
  progress.note(write, receipt);
  assert.equal(progress.before(write), undefined);
  const good = lines("// old\nreturn n + 1");
  assert.equal(checkReadBack(write, good, prior), "matched");
  assert.equal(checkReadBack(write, good), "unverified");
  assert.equal(checkReadBack(write, success({ ...good.content, start_column: 4 }), prior), "unverified");
  assert.equal(checkReadBack(write, { ...good, truncated: true }, prior), "unverified");
  assert.equal(checkReadBack(write, lines("// also changed\nreturn n + 1"), prior), "mismatch");
  assert.equal(checkReadBack({ ...write, tool_name: "local_notes.write", arguments: {
    ...location, content: "// old\r\nreturn n + 1\r\n",
  } }, good), "matched");
});

test("review, explicit repair, and explanation have distinct delivery expectations", () => {
  assert.equal(planWork("审查 util.ts，指出问题").change, false);
  assert.equal(planWork("审查 util.ts 并修复边界错误").change, true);
  assert.equal(planWork("Review util.ts and fix the loop").change, true);
  assert.equal(planWork("怎么修复 util.ts 的边界错误？").change, false);
  assert.equal(planWork("修复建议，不要修改文件").change, false);
});

test("an explicit new Office deliverable gets writing steps, questions and existing artifacts do not", () => {
  assert.equal(planWork("请将 brief.md 整理为 Word 文档。").steps, 12);
  assert.equal(planWork("帮我做一份 Excel 工作簿。").change, true);
  assert.equal(planWork("请解释如何生成 report.docx").change, false);
  assert.equal(planWork("请读取昨天生成的文件 report.docx").change, false);
  assert.equal(planWork("只读，不要生成 report.docx").change, false);
});
