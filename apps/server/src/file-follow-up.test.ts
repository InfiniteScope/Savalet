import assert from "node:assert/strict";
import test from "node:test";
import type { RequestContext } from "@savalet/contracts";
import type { PersistedMessage } from "./sessions.ts";
import { fileBinding, fileFollowUp, nextCreates, type FileReceipt } from "./file-follow-up.ts";

const binding = fileBinding("owner", "ws1", "/notes");
const receipt: FileReceipt = { binding, workspace_id: "ws1", rel_path: "a.md", action: "create", status: "success" };

test("next file hints require an ordered, safe list and an exact creation receipt", () => {
  for (const text of [
    "创建两个文件：a.md 和 b.md。", "依次新建 a.md、b.md", "先创建「a.md」，再创建「b.md」。",
    "Create two files a.md and b.md.",
  ]) assert.deepEqual(nextCreates(text, receipt), ["b.md"], text);
  for (const text of [
    "创建 a.md 再追加 b.md", "创建 b.md 和 a.md", "创建 a.md 和 A.md。",
    "创建 a.md 和 ../secret.md", "新建 a.md 和 .git/private.md。", "新建 a.md，不要新建 b.md。",
    "如果创建 a.md 和 b.md 会怎样？", "Do not create a.md and b.md.", "在 a.md 里提到 b.md。",
  ]) assert.equal(nextCreates(text, receipt), undefined, text);
  for (const status of ["cancelled", "failed"] as const) {
    assert.equal(nextCreates("创建 a.md 和 b.md", { ...receipt, status }), undefined);
  }
  const previous = { ...receipt, remaining: ["b.md", "c.md"] };
  assert.deepEqual(nextCreates("好的，请继续。", { ...receipt, rel_path: "b.md" }, previous), ["c.md"]);
  assert.equal(nextCreates("继续", { ...receipt, rel_path: "d.md" }, previous), undefined);
});

test("a plain follow-up only uses the last settled, same-root file receipt", () => {
  const ctx = { viewer: { role: "owner" }, location: { workspace_id: "ws1" }, message: "继续" } as RequestContext;
  const history = [{ role: "assistant", file_receipt: { ...receipt, remaining: ["b.md"] } }] as PersistedMessage[];
  assert.deepEqual(fileFollowUp(ctx, history, binding), { kind: "continue", workspace_id: "ws1", paths: ["b.md"] });
  assert.equal(fileFollowUp(ctx, history, fileBinding("owner", "ws1", "/remounted")), undefined);
  assert.equal(fileFollowUp(ctx, history, fileBinding("another", "ws1", "/notes")), undefined);
  assert.equal(fileFollowUp({ ...ctx, strict_grounding: true }, history, binding), undefined);
  assert.equal(fileFollowUp(ctx, [...history, { role: "assistant", text: "已创建 a.md" } as PersistedMessage], binding), undefined);
  for (const message of ["继续讨论学习计划", "谢谢", "不要读刚才的文件", "核对其他文件的内容", "查看 x.md 的内容", "现在天气如何？"]) {
    assert.equal(fileFollowUp({ ...ctx, message }, history, binding), undefined, message);
  }
});
