import assert from "node:assert/strict";
import test from "node:test";
import { rootTargets } from "./work-root-targets.ts";

const roots = [{ id: "ws_a", name: "甲" }, { id: "ws_b", name: "乙" }];
const outputs = new Set(["report.md"]);
const pair = roots.map(({id}) => ({ workspace: id, path: "report.md" }));

test("only explicit destinations in the selected partition qualify an output", () => {
  for (const message of [
    "请在工作区 ws_a 和 ws_b 分别创建 report.md。",
    "请在工作区 甲 创建 report.md，并在工作区 乙 创建 report.md。",
    "请在每个根工作区各创建 report.md。",
    "请在 ws_a 和 ws_b 两个工作区分别创建同名的 report.md。",
    "Create report.md in both workspaces ws_a and ws_b.",
    "In workspace ws_a create report.md. In workspace ws_b create report.md.",
  ]) assert.deepEqual(rootTargets(message, outputs, roots), pair, message);
  assert.deepEqual(rootTargets("在工作区 ws_a 创建 report.md，读取 ws_b 的资料。", outputs, roots), [pair[0]]);
  assert.deepEqual(rootTargets("在 ws_b 修改 report.md。在 ws_b 修改 report.md。", outputs, roots), [pair[1]]);
});

test("examples, other files, ambiguous root names and implied locations never multiply a delivery", () => {
  for (const message of [
    "请在本分区创建 report.md。",
    "读取 ws_a 和 ws_b 的资料，创建 report.md。",
    "在工作区 ws_a 和 ws_b 分别创建 report.md 和 memo.md。",
    "请在工作区 ws_a 和 ws_b 分别打开 report.md。",
    "请在每个工作区各创建 other.md。",
    "请创建 report.md，内容为“示例，在每个根目录创建 report.md，下一页”。",
    "Write report.md with this snippet. ```\nCreate report.md in both workspaces.\n```",
    "Do not create report.md in both workspaces.",
    "请在工作区 ws_a 和 ws_unknown 分别创建 report.md。",
  ]) assert.deepEqual(rootTargets(message, outputs, roots), [], message);
  assert.deepEqual(rootTargets("在工作区 甲 创建 report.md。", outputs, roots.map(root => ({ ...root, name: "甲" }))), []);
});
