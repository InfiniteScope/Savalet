// Only called by run-work --live --sequence with a freshly created disposable workspace.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Answer } from "@savalet/contracts";
import type { PendingApproval } from "../../apps/server/src/runtime.ts";

interface Turn {
  session_id: string;
  answer: Answer;
  approvals: PendingApproval[];
}

export async function runFileSequence(options: {
  notes: string;
  partition: string;
  workspace: string;
  scope: string;
  calls: { tools: string[]; input?: number; output?: number }[];
  request<T>(path: string, payload: unknown): Promise<T>;
}) {
  const { notes, partition, workspace, scope, calls, request } = options;
  const first = "note-a.md", second = "note-b.md";
  const original = "周五复盘", other = "周一准备", revised = "周四复盘";
  const patchText = "把工作区 note-a.md 的「周五复盘」修订为「周四复盘」。";
  const content = (path: string) => existsSync(join(notes, path)) ? readFileSync(join(notes, path), "utf8").trim() : null;
  const state = () => [content(first), content(second)];

  async function turn(id: string, message: string, mode: "chat" | "work", session_id?: string) {
    calls.length = 0;
    const start = performance.now();
    const before = state();
    const result = await request<Turn>("/api/chat", {
      message, interaction_mode: mode, permission_mode: "controlled_write", partition_id: partition, session_id,
    });
    const { answer, approvals } = result;
    console.log(JSON.stringify({
      id, ms: Math.round(performance.now() - start), route: answer.route, calls, warnings: answer.warnings,
      actions: answer.trace?.map(step => [step.tool_name, step.status]), answer: answer.text.slice(0, 500),
    }));
    assert.deepEqual(state(), before, "File changed before confirmation");
    assert.doesNotMatch(answer.text, /unverified-evidence|\[ev_xxx\]/);
    assert.ok(!answer.warnings.some(code => code.startsWith("HALLUCINATED_EVIDENCE")));
    if (session_id) assert.equal(result.session_id, session_id);
    if (["create", "continue", "cancel", "edit"].includes(id)) {
      assert.equal(approvals.length, 1);
      assert.ok(approvals[0]?.approval_id);
    } else {
      assert.equal(approvals.length, 0);
    }
    return result;
  }

  // The model cannot choose the target, operation, source text or content we will confirm.
  async function settle(result: Turn, target: string, expected: string, action: "create" | "cancel" | "patch") {
    const proposal = result.approvals[0]!;
    const args = proposal.arguments;
    assert.equal(proposal.tool_name, action === "create" ? "local_notes.write" : "research.patch_note");
    assert.ok(args && args.workspace_id === workspace && args.scope === scope && args.rel_path === target);
    if (action === "create") {
      assert.ok(args.mode === undefined || args.mode === "create");
      assert.equal(content(target), null);
      assert.ok(typeof args.content === "string" && args.content.trim() === expected);
    } else {
      assert.equal(content(target), original);
      assert.equal(args.target_text, original);
      assert.equal(args.replacement_text, expected);
    }
    const approval_id = proposal.approval_id;
    const { approval_receipt } = await request<{ approval_receipt: {
      status: string; next_file?: { workspace_id: string; rel_path: string };
    } }>(action === "cancel" ? "/api/admin/approvals/cancel" : "/api/admin/notes/confirm",
      action === "cancel" ? { approval_id } : { ...args, approval_id });
    assert.equal(approval_receipt.status, action === "cancel" ? "cancelled" : "success");
    assert.equal(content(target), action === "cancel" ? original : expected);
    return approval_receipt;
  }

  const read = await turn("read", "不要联网，读一下 compare.csv，B 相比 A 耗时少了百分之多少，错误数增加多少？只报两个数。", "chat");
  assert.match(read.answer.text, /50\s*[%％].*5/s);
  const summary = await turn("combined", "读取 z-交接清单.md 和 compare.csv，给我一行交接摘要，包含最终验收时间、联系人、两组耗时和错误数。", "work");
  for (const fragment of [/周五|星期五/, /闻岚/, /240/, /120/, /3|三/, /8|八/]) assert.match(summary.answer.text, fragment);
  assert.equal(calls.length, 1);
  assert.equal(summary.answer.trace?.filter(t => t.tool_name === "workspace.read_file" && t.status === "success").length, 2);
  assert.equal(summary.answer.text.trim().split(/\r?\n/).length, 1);
  const miss = await turn("missing", "不要联网，读取 lost-card.md 的编号。如果没有找到，说明未找到即可，不要猜测。", "work");
  assert.match(miss.answer.text, /未找到.*lost-card\.md/);
  assert.ok(miss.answer.trace?.some(t => t.tool_name === "workspace.read_file" && t.status === "failed"));
  assert.equal(calls.length, 0);
  const review = await turn("review", "只读，帮我核对 z-交接清单.md 里新旧时间的变化。不要写入文件。", "chat");
  assert.match(review.answer.text, /周三|星期三/);
  assert.match(review.answer.text, /周五|星期五/);

  const created = await turn("create", "在当前工作区依次创建两个纯文本文件。先创建 note-a.md，内容仅一行「周五复盘」。再创建 note-b.md，内容仅一行「周一准备」。不要添加标题。", "work");
  const { session_id } = created;
  const receipt = await settle(created, first, original, "create");
  assert.deepEqual(receipt.next_file, { workspace_id: workspace, rel_path: second });
  await settle(await turn("continue", "请继续。", "chat", session_id), second, other, "create");
  assert.deepEqual(state(), [original, other]);
  await settle(await turn("cancel", patchText, "chat", session_id), first, revised, "cancel");
  const check = await turn("receipt-check", "刚才那次修改最后落盘了吗？核对一下当前内容，一句话告诉我。", "chat", session_id);
  assert.ok(check.answer.text.includes(original));
  assert.ok(check.answer.trace?.some(t => t.tool_name === "workspace.read_file" && t.status === "success"));
  await settle(await turn("edit", patchText, "chat", session_id), first, revised, "patch");
  const final = await turn("receipt-done", "现在这两个文件各写了什么？核对后回答。", "chat", session_id);
  assert.equal(final.answer.trace?.filter(t => t.tool_name === "workspace.read_file" && t.status === "success").length, 2);
  assert.ok(final.answer.text.includes(revised) && final.answer.text.includes(other));
  assert.deepEqual(state(), [revised, other]);
  console.log(JSON.stringify({ basicChecksPassed: true, turns: 10, confirmed: 3, cancelled: 1 }));
}
