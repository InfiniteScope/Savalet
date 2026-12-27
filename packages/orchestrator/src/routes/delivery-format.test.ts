import assert from "node:assert/strict";
import test from "node:test";
import { DeliveryFormat } from "./delivery-format.ts";

function checked(request: string, guide: string) {
  const format = new DeliveryFormat(request);
  format.readGuide(guide);
  return format;
}

test("a clearly requested layout can include an abstract title prefix, never its value", () => {
  const format = checked("按这份版式整理值班记录。", "以编号 GZ-153 作为标题开头，下一行是正文。");
  assert.match(format.hint(), /标题以编号开头/);
  assert.doesNotMatch(format.hint(), /GZ|153/);
  assert.ok(format.missing("夜班记录\nGZ-153 已移交。"));
  assert.ok(!format.missing("## 【AB-472】夜班\n已移交。")); // check structure only
  const ordinal = checked("请按之前的模板写一份排练记录。", "标题以序号开头，另起正文。");
  assert.ok(ordinal.missing("分组汇报" + "\n排练情况"));
  assert.ok(!ordinal.missing("第十二场\n进度"));
  const date = checked("Draft a diary entry following my template.", "Start the heading with a date. Then write the body.");
  assert.ok(date.missing("Shore birds\nThree seen."));
  assert.ok(!date.missing("2025-06-04 Shore birds\nThree seen."));
  const direct = checked("写一份周报，标题以日期开头，接下来是正文。", "以序号作为标题开头。");
  assert.match(direct.hint(), /标题以日期/);
  assert.ok(direct.missing("第十周\n继续进行。"));
  assert.ok(!direct.missing("2025年4月9日 进度\n继续进行。"));
});

test("ambiguous, sensitive, public, conflicting and multiple examples cannot impose a prefix", () => {
  const internal = "按照昨天的模板写一段备忘。";
  const shape = "用编号 ZZ-864 作为标题开头，正文另起。";
  for (const [r, g] of [
    [internal, "例如，" + shape], [internal, shape + "之后发布结果。"], [internal, "密钥。" + shape],
    [internal, shape + "用日期作为标题开头。"], [internal, "标题可以有编号，接着写正文。"],
    ["按昨天的模板写一封公开信。", shape], ["按模板拟一份发给客户的回信。", shape],
    ["按模板写一份不含编号的说明。", shape], ["整理一下这些资料。", shape],
  ] as const) {
    const format = checked(r, g);
    assert.doesNotMatch(format.hint(), /ZZ-864|标题以/);
    assert.equal(format.missing("今日记录\n完成。"), false);
  }
  const multi = checked(internal, shape);
  multi.readGuide(shape);
  assert.equal(multi.hint(), "");
  assert.equal(multi.missing("完成。"), false);
});
