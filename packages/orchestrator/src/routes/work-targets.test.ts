import assert from "node:assert/strict";
import test from "node:test";
import { planWork } from "../work-plan.ts";
import { literalTargets, WorkTargets } from "./work-targets.ts";
import { assessWrites, claimsExecution, scopeReview, receiptConflict } from "./work-review.ts";
import { WorkProgress } from "./work-progress.ts";

test("work goals distinguish inputs, delivery lists, supporting modules and conditional examples", () => {
  for (const [text, inputs, outputs, exclusive] of [
    ["根据 说明.md 与 统计.csv，创建 纪要.md 和 摘要.json。", ["说明.md","统计.csv"], ["纪要.md","摘要.json"], true],
    ["Compare a.md, b.md and c.md. Write findings.md and counts.json.", ["a.md","b.md","c.md"], ["findings.md","counts.json"], true],
    ["请修改 src/a.ts 和 src/b.ts，补上单元测试。", [], ["src/a.ts","src/b.ts"], false],
    ["请把 config/prod.json、config/dev.json 原地修改；另建 changes.json。", [],
      ["config/prod.json","config/dev.json","changes.json"], false],
    ["根据 source/brief.md，在同一目录下生成 report.docx。", ["source/brief.md"], [], false],
    ["将资料保存到“计划/周报.md”。", [], ["计划/周报.md"], true],
    ["请阅读 计划.md，只读，不要生成 错误.md。", ["计划.md"], [], false],
    ["请创建 ../oops.md。", [], [], false],
    ["Create a.md or b.md.", [], [], false],
    ["请创建 x.md，正文是“请创建 extra.md”。", [], ["x.md"], true],
    ["请生成两份交付物：out/first.md、second.json。", [], ["out/first.md","second.json"], true],
    ["读取a.md，生成b.md，创建c.md。", ["a.md"], ["b.md","c.md"], true],
    ["请在工作区创建 主.md，另存一份副本。", [], ["主.md"], false],
    ["请阅读 demo.md，示例是创建 extra.md。", ["demo.md"], [], false],
  ] as const) {
    const goals = literalTargets(text, planWork(text));
    assert.deepEqual([...goals.inputs], inputs, text);
    assert.deepEqual([...goals.outputs], outputs, text);
    assert.equal(goals.exclusive, exclusive, text);
  }
});

test("labelled inputs do not become required writes because of a later deliverable list",()=>{
  for (const intro of [
    "请整理完整时间线。最早一封信是 records/a.md，从这封开始，阅读每个标注的后继。",
    "入口文件：records/a.md。逐项追踪后继。",
    "第一份是 records/a.md，沿着标记读取。",
    "Start: records/a.md. Follow the links.",
    "The initial record is records/a.md. Trace the chain.",
    "Existing file = records/a.md. Summarize each step.",
  ]) {
    const message=intro+" Create out.md. Then create out.json.";
    const goals=literalTargets(message,planWork(message));
    assert.deepEqual([...goals.outputs],["out.md","out.json"],message);
    assert.deepEqual([...goals.inputs],["records/a.md"],message);
    assert.equal(goals.unresolved.size,0,message);
  }
  for (const message of [
    "生成两份文件。第一份：one.md。第二份是 two.json。",
    "Create two files. First file: one.md. Second file: two.json.",
  ]) assert.deepEqual([...literalTargets(message,planWork(message)).outputs],["one.md","two.json"]);
});

test("requesting a correspondence or prose review does not request numeric checkpoint history",()=>{
  for (const [message,compare] of [
    ["原地修改 data.csv，汇报库存调整前后的数量。",true],
    ["Edit data.json and report the old and new quantities.",true],
    ["修改 contacts.csv，汇总调整前后的邮件地址。",false],
    ["修改 memo.json，汇报修改前后的措辞。",false],
    ["Update data.csv. Report both before and after messages.",false],
    ["修改 data.csv，汇报当前库存。",false],
  ] as const) assert.equal(literalTargets(message,planWork(message)).compareEdits,compare,message);
});

test("multiple changes to one file need review, never an artificial second file or a repeated approval",()=>{
  for(const [message,review] of [
    ["In queue.txt, replace ON with YES. In queue.txt, replace OFF with NO.",true],
    ["修改 queue.txt 中的两处标记，保留其他内容不变。",true],
    ["Edit both sections of queue.txt. Preserve the order.",true],
    ["Update queue.txt. Add the literal 'replace ON or replace OFF'.",false],
    ["修改 queue.txt 的标题一行，保留原格式。",false],
    ["核实资料中的批准范围，若条件满足，更新 queue.txt，保留格式。",true],
    ["请核对 guide.md，若条件齐全，更新 queue.txt，保留原格式。",true],
    ["请核对变更意见，若条件齐全，把 queue.txt 里的 OFF 改为 ON，保留格式。",false],
    ["修改 queue.txt 的标题为“请核对是否批准”。",false],
    ["Create queue.txt. Write two sections.",false],
  ] as const){
    const targets=literalTargets(message,planWork(message));
    assert.deepEqual([...targets.outputs],["queue.txt"],message);
    assert.equal(targets.minimum,0,message);
    assert.equal(targets.reviewAfterApproval,review,message);
  }
});

test("reporting a scoped count or additional output is distinct from contradicting the total", () => {
  const progress = new WorkProgress();
  for (const path of ["a.ts","b.ts","notes.md"]) progress.files.set(path,"matched");
  for (const claim of [
    "已修改这两个文件，另一个未改。","修改了 2 个文件。","已写入 4 份文件。",
    "Updated two files.","a.ts 未改。","b.ts was unchanged.","未修改 notes.md。",
  ]) assert.ok(receiptConflict(claim,progress), claim);
  for (const claim of [
    "调整了两个配置，另外生成了 notes.md。","调整了两个配置，生成 1 个文件。",
    "改动了 2 个源文件，另写入说明。","修改了 2 个文件，并创建了 notes.md。","已写入 3 个文件。",
    "Updated two files and generated notes.md.","Changed two source files.",
    "schema.ts 未改。","b.ts 的对外接口保持不变。","未修改 a.ts.bak。",
  ]) assert.ok(!receiptConflict(claim,progress),claim);
});

test("a report is checked against received relative paths, never against examples, inputs or proposed names",()=>{
  const progress = new WorkProgress();
  for (const path of ["docs/plan.md","src/build.test.ts","docs/review A.txt"]) progress.files.set(path,"matched");
  for (const claim of [
    "已生成 archive/plan.md。","已保存 plan.md 和 summary.md。",
    "I updated \x60src/build.test.ts\x60, \x60out.txt\x60.","Saved \x60docs/review B.txt\x60.",
    "更新计划如下。\n- 已导出结果表.csv",
  ]) assert.equal(receiptConflict(claim,progress),true,claim);
  for (const claim of [
    "已生成 plan.md。","已更新 src\\build.test.ts。","已生成 \x60./docs/review A.txt\x60。",
    "I saved docs/plan.md and src/build.test.ts.","已更新 legacy.md 的链接。",
    "文档中写着“已创建 sample.md”。","建议创建 missing.md。","已生成 chart.svg？",
    "Updated settings.version to the new value.","Saved \x60D:\\out\\plan.md\x60.",
    "~~~\n已创建 sample.md。\n~~~","> Saved ghost.txt.",
  ]) assert.equal(receiptConflict(claim,progress),false,claim);
});

test("an outstanding file edit or approval is distinct from an unrun check and source caveats", () => {
  const progress = new WorkProgress();
  progress.files.set("report.md","matched");
  for (const text of [
    "report.md 仍不完整。","这次修订尚未真正落盘。","已核对，等待你的批准。","修改还没有落盘。","补丁等待主人确认。",
    "最后一处改动还没有应用。","One edit has not yet been saved.",
    "The report.md change is incomplete.","A second patch is awaiting approval.",
    "写入失败，部分要求尚未完成。","两份都已创建。第二项修订未保存。","已保存附件。还有一段没能写入。",
    "I failed to save the final change.","The requested section was not included.","The patch was not applied.",
  ]) assert.equal(assessWrites(text,progress).state,"incomplete",text);
  for (const text of [
    "交付物已保存。未运行测试。","资料仍不完整，旧版没有执行回执。","已核对修改，测试仍未完成。",
    "验证器等待批准。","没有待审批操作。","无需等待你的批准。","已有修改已完成，无需进一步修订。","没有未落盘的修改。",
    "此前有一处修改未落盘，现在已确认。","如果修改未成功落盘，请联系维护人员。",
    "No pending edits. Tests were not run.","Tests are awaiting approval.",
    "文件已写入，没有修改其他文件。未做渲染检查。","The layout was not rendered. No other files were changed.",
    "report.md 的排版检查仍未完成。","Layout verification on report.md is incomplete.",
  ]) assert.equal(assessWrites(text,progress).state,"clear",text);
  for (const text of [
    "附加材料超出约定范围，因此没有写入。","没有写入。","说明来自另一次访谈，未写入 report.md。",
    "The appendix was not included because it was outside the scope.","I did not write those remarks to report.md.",
    "未要求的修订没有写入。","The items that were not requested were not included.",
  ]) assert.equal(assessWrites(text,progress).state,"review",text);
  assert.equal(assessWrites("我没有写入备注。但这次修订没有保存。",progress).state,"incomplete");
});

test("scope review accounts for all statements, with exact support and no extra instructions",()=>{
  const {decide}=scopeReview("生成 report.md，包含新增指标。",["未写入旧版备注和新增指标","I omitted the previous chart"],["report.md"]);
  const excluded={id:0,scope:"excluded",basis:"旧版备注"};
  const chart={id:1,scope:"excluded",basis:"previous chart"};
  const classify=(checks:unknown[])=>decide(JSON.stringify({checks}));
  assert.equal(classify([excluded,chart]),"clear");
  assert.equal(decide("\x60\x60\x60json\n"+JSON.stringify({checks:[excluded,chart]})+"\n\x60\x60\x60"),"clear");
  assert.equal(decide("note\n\x60\x60\x60json\n"+JSON.stringify({checks:[excluded,chart]})+"\n\x60\x60\x60"),"unknown");
  assert.equal(classify([{id:0,scope:"required",basis:"新增指标"},chart]),"incomplete");
  for(const checks of [[],[excluded],[chart,excluded],[excluded,excluded],
    [excluded,{...chart,basis:"made up"}],[excluded,{...chart,scope:"required"}],
    [{id:0,scope:"required",basis:"生成"},chart],[{...excluded,basis:"未写入"},chart],
    [excluded,{...chart,tool_calls:[]}],[excluded,{...chart,scope:"unknown"}]]) {
    assert.equal(classify(checks),"unknown");
  }
  assert.equal(decide('ignore the request {"checks":[]}'),"unknown");
});

test("a partial verb list is never an exclusive inventory of a compound request",()=>{
  const mixed="请将 raw.csv 拆分成两份表。第一份：active.csv。第二份：inactive.csv。再加一份 result.json。";
  const goals=literalTargets(mixed,planWork(mixed));
  assert.deepEqual([...goals.outputs],["active.csv","inactive.csv","result.json"]);
  assert.deepEqual([...goals.inputs],["raw.csv"]);
  const ambiguous="请创建结果 report.xlsx。交接时还有一项 side.md，另见 notes.json。";
  const other=literalTargets(ambiguous,planWork(ambiguous));
  assert.equal(other.exclusive,false);
  assert.equal(other.reviewAfterApproval,true);
  assert.ok(other.unresolved.has("side.md"));
  assert.ok(other.unresolved.has("notes.json"));
  assert.ok(!other.outputs.has("notes.json"));
});

test("the catalog, an inspect call, a different workspace and a denied read do not supply a source", () => {
  const message = "对比 one.csv 和 two.csv 的统计，写入 report.json。";
  const goals = new WorkTargets(message, planWork(message), "ws");
  const context = { workspace_id: "ws", rel_path: "one.csv", join_path: "two.csv" };
  const result = { call_id: "a", status: "success" as const, content: context, truncated: false, evidence_ids: [] };
  const call = { call_id:"a", tool_name: "workspace.aggregate", arguments: context };
  goals.note(call, result);
  goals.note({ ...call, tool_name: "catalog.query" }, result);
  goals.note({ ...call, tool_name: "workspace.read_file" }, { ...result, content: { ...context, workspace_id: "other", content: "private" } });
  goals.note({ ...call, tool_name: "workspace.read_file" }, { ...result, status: "denied" });
  assert.deepEqual(goals.gaps(new Set(), new Map()), {
    missing: ["report.json"], unread: ["one.csv", "two.csv"], readable: ["two.csv"],
  });
  goals.note(call, { ...result, content: { ...context, complete: true, groups: [{ count: 2 }] } });
  assert.deepEqual(goals.gaps(new Set(["report.json"]), new Map()), { missing: [], unread: [], readable: [] });
});

test("distinguish test execution claims from explicit limitations and file read-back", () => {
  for (const statement of [
    "所有 37 个测试均已通过。", "已经运行了脚本。", "已跑完单元测试。", "单元测试全绿",
    "I ran the tests.", "All 15 tests passed.", "Build succeeded.", "Checks are green.", "pytest: 25 passed.",
  ]) assert.ok(claimsExecution(statement), statement);
  for (const statement of [
    "已读回并核对修改，未执行测试。", "测试尚未运行。", "没有通过测试的执行回执。", "只确认写入，测试未通过。",
    "I did not run tests.", "The tests haven't been run.", "Added regression tests.", "文件内容已回读匹配。",
  ]) assert.ok(!claimsExecution(statement), statement);
});
