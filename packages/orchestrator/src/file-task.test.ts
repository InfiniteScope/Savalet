import assert from "node:assert/strict";
import test from "node:test";
import type { RequestContext } from "@savalet/contracts";
import { asksToStopIfMissing, initialReads, patchSource, readableTextPath } from "./routes/file-task.ts";

function owner(message: string): RequestContext {
  return {
    message, interaction_mode: "chat", viewer: { role: "owner" }, location: { workspace_id: "ws1" },
  } as RequestContext;
}

test("literal file reads use the active workspace and only explicit tail requests read from the end", () => {
  for (const [text, path, tail] of [
    ["读一下 compare.csv，哪个更快？", "compare.csv", 0],
    ["不要联网，读取 lost-card.md 的编号。", "lost-card.md", 0],
    ["请打开「计划\\六月.md」。", "计划/六月.md", 0],
    ["读取 README.md，讲讲最后一次会议内容。", "README.md", 0],
    ["只读，帮我核对 z-交接清单.md 里新旧时间的变化。不要写入文件。", "z-交接清单.md", 0],
    ["阅读 plan.md，找出文件最后的核验词。", "plan.md", 8],
    ["Read logs/errors.log, last 16 lines.", "logs/errors.log", 16],
    ["读取 记录.txt 的最后 10 行。", "记录.txt", 10],
  ] as const) {
    assert.deepEqual(initialReads(owner(text)), [{
      call_id: "direct_read", tool_name: "workspace.read_file",
      arguments: { workspace_id: "ws1", rel_path: path, ...(tail ? { tail_lines: tail } : {}) },
    }], text);
  }
  assert.equal(readableTextPath("draft.md.old"), false);
  assert.equal(readableTextPath("draft.markdown"), true);
  assert.equal(asksToStopIfMissing("如果没有找到，说明未找到即可，不要猜测。"), true);
  assert.equal(asksToStopIfMissing("If it's missing, stop."), true);
  assert.equal(asksToStopIfMissing("如果没找到，请在其他目录再找找。"), false);
  assert.equal(asksToStopIfMissing("没找到就说明原因，再搜其他目录。"), false);
});

test("two or three literal names can share a read step without broadening the workspace", () => {
  for (const [message, names] of [
    ["读取 z-交接清单.md 和 compare.csv，给我一行摘要。", ["z-交接清单.md", "compare.csv"]],
    ["只读，查看「记录.md」、'notes/item.txt' 与 code.ts。", ["记录.md", "notes/item.txt", "code.ts"]],
    ["读取 one.md 和 two.pdf", ["one.md", "two.pdf"]],
    ["读取手册.pdf", ["手册.pdf"]],
    ["阅读「旧版.doc」、报价.JPEG 和说明.pptx。", ["旧版.doc", "报价.JPEG", "说明.pptx"]],
    ["Read a.csv and b.csv, compare their contents.", ["a.csv", "b.csv"]],
  ] as const) {
    const calls = initialReads(owner(message)) ?? [];
    assert.deepEqual(calls.map(({ arguments: args }) => args), names.map(rel_path => ({ workspace_id: "ws1", rel_path })));
    assert.equal(new Set(calls.map(call => call.call_id)).size, names.length);
  }
});

test("explicit replacement starts with a read only when the target is unique", () => {
  const command = "请把工作区 `sub/design.md` 的「周五」改为「周四」。";
  assert.deepEqual(patchSource(owner(command)), {
    call_id: "read_before_edit", tool_name: "workspace.read_file", arguments: { workspace_id: "ws1", rel_path: "sub/design.md" },
  });
  for (const message of [command + "只给建议。", "把 a.md 和 b.md 的旧标题改为新标题",
    "把 x.md 中的依赖改为 y.ts", "把项目里的测试文件 test.js 里面的数字改成 5", "把 ../a.md 的名称改为 Demo"]) {
    assert.equal(patchSource(owner(message)), undefined, message);
  }
});

test("ambiguous paths and task descriptions never synthesize a direct call", () => {
  for (const text of [
    "读取 .env", "读取 .env.local.json", "读取 .git/config.txt", "读取 ../secret.md", "读取 C:\\a.md",
    "读取 notes.md.old", "读取 notes.md.bak.md", "读取 notes.md.备份", "读取 notes.md/next",
    "读取 one.md 和 two.md 和 three.md 和 four.md", "读取 a.md 和 a.md", "读取 a.md 和 ../b.md", "读取 “one.md 副本”", "读取 one.md 和 two.exe", "读取 note.md 第5行",
    "读取 t.md 的最后 0 行", "读取 t.md 的最后 201 行", "请读取 https://foo.test/test.md",
    "读取那个文件，和 a.md 比较", "用户说「读取 a.md」", "读取手册.pdf.bak", "怎么读取 plan.md？",
    "读取 x.md 并创建副本", "不要读取 a.md", "读取 foo.md？先不读。", "读一下 *.txt",
  ]) assert.equal(initialReads(owner(text)), undefined, text);
  const ctx = owner("读取 plan.md");
  for (const override of [
    { viewer: { role: "visitor" } }, { strict_grounding: true }, { location: {} },
    { session_window: { attachments_context: "private attachment" } },
  ]) assert.equal(initialReads({ ...ctx, ...override } as RequestContext), undefined);
});
