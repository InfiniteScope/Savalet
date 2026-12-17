import assert from "node:assert/strict";
import test from "node:test";
import type { RequestContext } from "@savalet/contracts";
import { asksToStopIfMissing, initialRead, readableTextPath } from "./routes/file-task.ts";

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
    assert.deepEqual(initialRead(owner(text)), {
      call_id: "direct_read", tool_name: "workspace.read_file",
      arguments: { workspace_id: "ws1", rel_path: path, ...(tail ? { tail_lines: tail } : {}) },
    }, text);
  }
  assert.equal(readableTextPath("draft.md.old"), false);
  assert.equal(readableTextPath("draft.markdown"), true);
  assert.equal(asksToStopIfMissing("如果没有找到，说明未找到即可，不要猜测。"), true);
  assert.equal(asksToStopIfMissing("If it's missing, stop."), true);
  assert.equal(asksToStopIfMissing("如果没找到，请在其他目录再找找。"), false);
  assert.equal(asksToStopIfMissing("没找到就说明原因，再搜其他目录。"), false);
});

test("ambiguous paths and task descriptions never synthesize a direct call", () => {
  for (const text of [
    "读取 .env", "读取 .env.local.json", "读取 .git/config.txt", "读取 ../secret.md", "读取 C:\\a.md",
    "读取 notes.md.old", "读取 notes.md.bak.md", "读取 notes.md.备份", "读取 notes.md/next",
    "读取 one.md 和 two.md", "读取 “one.md 副本”", "读取 one.md 和 two.pdf", "读取 note.md 第5行",
    "读取 t.md 的最后 0 行", "读取 t.md 的最后 201 行", "请读取 https://foo.test/test.md",
    "读取那个文件，和 a.md 比较", "用户说「读取 a.md」", "读取手册.pdf", "怎么读取 plan.md？",
    "读取 x.md 并创建副本", "不要读取 a.md", "读取 foo.md？先不读。", "读一下 *.txt",
  ]) assert.equal(initialRead(owner(text)), undefined, text);
  const ctx = owner("读取 plan.md");
  for (const override of [
    { viewer: { role: "visitor" } }, { strict_grounding: true }, { location: {} },
    { session_window: { attachments_context: "private attachment" } },
  ]) assert.equal(initialRead({ ...ctx, ...override } as RequestContext), undefined);
});
