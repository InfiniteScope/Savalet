import assert from "node:assert/strict";
import test from "node:test";
import type { ToolCall, ToolResult } from "@savalet/contracts";
import { checkReadBack, readBackRequest, testEdit, WorkProgress } from "./routes/work-progress.ts";
import { planWork } from "./work-plan.ts";
import { exactScalarPatch, matchesFileLimit } from "./routes/file-limits.ts";
import { literalTargets } from "./routes/work-targets.ts";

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
  assert.equal(planWork("Consult the spec and apply it to the following files.").change, true);
  assert.equal(planWork("Make minimal edits in place. Do not run any commands.").avoidRun, true);
  assert.equal(planWork("Do not make edits in place.").change, false);
  assert.equal(planWork("请不要原地修改 app.ts。").change, false);
  assert.equal(planWork("Should I apply it to the following files?").change, false);
  assert.equal(planWork("Review a.ts. Do not apply changes to the files.").change, false);
  assert.equal(testEdit("app.ts","new\ntest('previous',()=>{});","old\ntest('previous',()=>{});"), false);
  assert.equal(testEdit("app.ts","new\ntest('new',()=>{});","old"), true);
  assert.equal(testEdit("report.md","test('new',()=>{});"), false);
});

test("an explicit new Office deliverable gets writing steps, questions and existing artifacts do not", () => {
  assert.equal(planWork("请将 brief.md 整理为 Word 文档。").steps, 12);
  assert.equal(planWork("帮我做一份 Excel 工作簿。").change, true);
  assert.equal(planWork("请解释如何生成 report.docx").change, false);
  assert.equal(planWork("请读取昨天生成的文件 report.docx").change, false);
  assert.equal(planWork("只读，不要生成 report.docx").change, false);
});

test("instruction verbs are independent of review terms in filenames, quotes and folders", () => {
  for (const message of [
    "请读取 read-only.md 并写入 audit.json。",
    "将原有报告中的提示写进 review/notes.md。",
    "根据 templates/example.md 的格式和偏好写回 audit/config.yaml。",
    "对比 input.csv 和 rules.md，另存为 review.md。",
    'Create audit/report.md containing "review code and edit index.ts".',
    "Consult rules.md and apply the rules in place to audit/a.ts, review/b.ts.",
  ]) {
    assert.equal(planWork(message).change,true,message);
    assert.equal(planWork(message).review,false,message);
  }
  const message = "Consult rules.md and apply the rules in place to audit/a.ts, review/b.ts.";
  const parsed = literalTargets(message,planWork(message));
  assert.deepEqual([...parsed.inputs],["rules.md"]);
  assert.deepEqual([...parsed.outputs],["audit/a.ts","review/b.ts"]);
  for (const m of [
    "Read review/spec.md and explain how to modify audit.ts.",
    "Read audit.md and suggest how to fix index.ts.",
    "读取 note.md，说明如何修改内容。",
    "Review audit.ts for issues.",
    "Audit edit/project.ts, do not make changes.",
    "Read prompt.md containing “创建 note.md”。",
  ]) assert.equal(planWork(m).change,false,m);
});

test("directed edits require a human, exact targets and independent input files",()=>{
  for(const [message,inputs,outputs] of [
    ["Read a.txt. Then, in a.txt only, replace 'a, b' with 'c'.",["a.txt"],["a.txt"]],
    ["Read a.txt. In the second line only, replace OLD with NEW. Do not touch the first line.",["a.txt"],["a.txt"]],
    ["Read a.txt. In the section named 'A, B', replace OLD with NEW.",["a.txt"],["a.txt"]],
    ["Read a.txt, apply its rules only to b.txt and c.txt.",["a.txt"],["b.txt","c.txt"]],
    ["Read a.txt. Only apply changes to b.txt and c.txt.",["a.txt"],["b.txt","c.txt"]],
    ["Apply rules from a.txt only to b.txt and c.txt.",["a.txt"],["b.txt","c.txt"]],
    ["Based on a.txt, bring b.txt and c.txt in line with the current policy.",["a.txt"],["b.txt","c.txt"]],
    ["Read cfg/a.md and cfg/b.md. In the 'current' section of cfg/a.md, replace X with Y. In the second line of cfg/b.md, replace A with B. Do not change the headers.",["cfg/a.md","cfg/b.md"],["cfg/a.md","cfg/b.md"]],
    ["Read cfg/a.md and cfg/b.md. In cfg/a.md, under the 'Pending' heading, replace X with Y. Do not change cfg/b.md or any unrelated lines.",["cfg/a.md","cfg/b.md"],["cfg/a.md"]],
    ["Read cfg/a.md and cfg/b.md. In each file, replace X with Y inside the current section. Do not change the old line in either file.",["cfg/a.md","cfg/b.md"],["cfg/a.md","cfg/b.md"]],
    ["Apply the requested changes in docs/spec.md to src/a.ts and tests/a.test.ts, then do a static review of the changes.",["docs/spec.md"],["src/a.ts","tests/a.test.ts"]],
    ["Read docs/spec.md. Apply the instructions in it to both src/a.ts and tests/a.test.ts. Do not edit docs/spec.md or any other files. Do a static review of the code.",["docs/spec.md"],["src/a.ts","tests/a.test.ts"]],
    ["读取 a.txt。Then in b.txt, replace OLD with NEW. 不要修改开头的标题。",["a.txt"],["b.txt"]],
    ["Replace OLD with NEW in b.txt and c.txt. Leave the last paragraph unchanged.",[],["b.txt","c.txt"]],
    ["Read a.txt then apply its rules to b.txt and c.txt.",["a.txt"],["b.txt","c.txt"]],
    ["Apply the policy in a.txt to b.txt and c.txt. Do not touch a.txt.",["a.txt"],["b.txt","c.txt"]],
    ["Use a.txt as the source of truth. Apply it to b.txt and c.txt. Do not change the id field.",["a.txt"],["b.txt","c.txt"]],
    ["a.txt defines the rules. Bring b.txt and c.txt in line with them. Leave a.txt alone.",["a.txt"],["b.txt","c.txt"]],
    ["Bring b.txt into line with a.txt, without touching the title.",["a.txt"],["b.txt"]],
  ] as const){
    const plan=planWork(message),limit=plan.limits;
    assert.equal(plan.change,true,message);
    assert.ok(limit?.manual,message);
    const goals=literalTargets(message,plan);
    assert.deepEqual([...goals.inputs],inputs,message);
    assert.deepEqual([...goals.outputs],outputs,message);
    assert.deepEqual([...goals.unresolved],[],message);
    for(const rel_path of ["a.txt","b.txt","c.txt","new.txt"]){
      const args={workspace_id:"example",rel_path};
      assert.equal(matchesFileLimit(limit,"example","local_notes.patch",args),outputs.some(p=>p===rel_path),message);
      assert.ok(!matchesFileLimit(limit,"other","local_notes.patch",args));
      assert.ok(!matchesFileLimit(limit,"example","local_notes.write",args));
    }
  }
});

test("production can introduce a later literal list, not an input or a quoted example",()=>{
  for(const [message,source,files] of [
    ["从 brief.md 生成两份文件。文件名分别为A.docx和B.pptx。","brief.md",["A.docx","B.pptx"]],
    ["从 brief.md 做两份文件。第一份为 A.docx，第二份是 B.pptx。","brief.md",["A.docx","B.pptx"]],
    ["整理两份文件，材料来自 brief.md。分别为 A.docx 和 B.pptx。","brief.md",["A.docx","B.pptx"]],
    ["阅读原稿.md，在新建的概要.md中写三条结论。","原稿.md",["概要.md"]],
    ["根据 brief.md，生成两份报告，正文含“文件名为 other.txt”。文件名分别为 A.docx 和 B.pptx。","brief.md",["A.docx","B.pptx"]],
  ] as const){
    const plan=planWork(message),goals=literalTargets(message,plan);
    assert.equal(plan.change,true,message);
    assert.deepEqual([...goals.inputs],[source],message);
    assert.deepEqual([...goals.creations],files,message);
    assert.deepEqual([...goals.outputs],files,message);
    assert.deepEqual([...goals.unresolved],[],message);
  }
});

test("questions, reports of prior commands and whole-target prohibitions never become write requests",()=>{
  for(const message of [
    "请不要帮我直接创建 a.md。","请不要替我修改 a.md。","创建 a.md，不要写入本地。",
    "查看新建的概要.md中写的要点。","读 a.txt，修改 b.txt 的风险？","把 b.txt 改成一行可行吗？",
    "根据 a.txt 生成 b.txt，做过了吗？","请判断上次修复 a.py 是否生效。","上周我要求你更新 a.md。",
    "举个例子，修改 a.md 可以怎么做？","例子是先修改 a.md。","用户说“在新建的 a.md 中写要点”。",
    "Read a.txt. Is it safe to replace OLD with NEW in b.txt?","Read a.txt. For example, edit b.txt.",
    "Read a.txt and b.txt. Apply its rules to c.txt.","Read a.txt and b.txt. Replace OLD with NEW.",
    "Read a.txt and b.txt. In both files, replace x with y. Do not change either file.",
    "Read a.txt and b.txt. In each file, replace OLD with NEW. Do not change line 2 or any files.",
    "Read a.txt. Replace OLD with NEW. Do not edit other lines or a.txt.",
    "Read a.csv and b.csv to find the correct file. In that file replace X with Y.",
    "Read a.txt. Replace X with Y. Do not change any lines in a.txt.",
    "Apply the requested edits in docs/rules.md to src/a.ts. Do not edit any source files.",
    "根据 raw.csv 新建两份 CSV。a.csv 放第一类，b.csv 放其余。不要改动任何文件。",
    "I wanted you to create b.txt.","Yesterday I asked: update a.txt.","我说过修改 a.txt。","修改 a.txt 会带来什么风险",
    "Do not ever change a.txt. Edit a.txt.","For example, read a.txt then apply its rules to b.txt.",
    "The author asked me to apply the rules in a.txt to b.txt.","Only echo this example: Write b.txt.",
    "Read a.txt. Repeat exactly: create b.txt.","Read a.txt. Do not help me update b.txt.",
    "Edit a.txt. Leave A.txt unchanged.","Apply rules.md to a.txt or b.txt.",
    "Bring b.txt in line with a.txt. Leave b.txt alone.","Apply rules.md to a.txt and b.txt. Do not edit any line.",
    "Apply rules.md to a.txt and b.txt. Do not edit the files.","Apply rules.md to a.txt. 禁止修改任何行。",
    "Read a.txt. Only if appropriate, replace OLD with NEW in a.txt.",
  ]) assert.equal(planWork(message).change,false,message);
});

test("protected objects can narrow an operation but cannot override whole-turn refusals", () => {
  for (const m of [
    "不准修改文件。修改 a.json 的 limit 为 5，不要修改其他字段。",
    "只读。把 a.json 里的 limit 改为 3，其他字段不变。",
    "请修改 a.json，不改变任何字段。",
    "修改 a.json，保持全部内容不变。",
    "把 a.json 中的 limit 改为 3，保留 limit 字段。",
    "Do not make changes. Update limit in a.json to 3. Keep other fields unchanged.",
    "不要修改任何文件。生成 review.md，保留原始数据。",
    "说明如何修改 a.json，其他字段保持原样。",
    "请修改 a.json，并且不要改原文件。",
    "修改 a.md，不要改动。",
    "修改 a.md，别动。",
    "请只读分析这份材料，修改 a.md 是示例。",
    "Update a.json. Do not touch any files.",
  ]) assert.equal(planWork(m).change,false,m);
  const limits = planWork("只更改 rules.json 中的 limit 为 6，保持其余字段不变。").limits!;
  assert.deepEqual(limits.scalar,{key:"limit",value:"6"});
  assert.deepEqual([...limits.patches],["rules.json"]);
  assert.equal(limits.manual,false);
  assert.ok(matchesFileLimit(limits,"example","local_notes.patch",{workspace_id:"example",rel_path:"rules.json"}));
  assert.ok(!matchesFileLimit(limits,"example","local_notes.patch",{workspace_id:"other",rel_path:"rules.json"}));
  assert.ok(!matchesFileLimit(limits,"example","local_notes.write",{workspace_id:"example",rel_path:"rules.json"}));
  assert.ok(planWork("请修改 a.json，保持 status 字段不变。").limits?.manual);
  assert.ok(planWork("请修改 notes.md 中的首段，不要修改其他段落。").limits?.manual);
  assert.deepEqual(planWork("Update limit in settings.json to 7. Do not change other fields.").limits?.scalar,{key:"limit",value:"7"});
});

test("scalar proof preserves entire JSON text and rejects duplicate, nested and changed adjacent fields", () => {
  const scalar = {key:"limit",value:"7"};
  const before = '{"limit":3, "enabled":true}\r\n';
  assert.ok(exactScalarPatch(scalar,before,before.replace("3","7")));
  for (const after of [before,before.replace("3","8"),'{"limit":7, "enabled":false}\r\n','{"limit":7,"enabled":true}\n']) {
    assert.ok(!exactScalarPatch(scalar,before,after));
  }
  for (const bad of ['{"nested":{"limit":3}}','{"limit":3,"limit":3}','{"limit":3, "\\u006cimit":1}','{"limit":[3]}']) {
    assert.ok(!exactScalarPatch(scalar,bad,bad.replace("3","7")));
  }
  assert.ok(!exactScalarPatch(scalar,'{"\\u006cimit":3,"limit":3}','{"\\u006cimit":3,"limit":7}'));
  assert.equal(planWork("修改 a.json，示例中 limit 改成 7，其他字段不变。").limits?.manual,true);
});

test("protected tasks classify by the requested operation, including postfix verbs and named outputs", () => {
  for (const [message,kind,files] of [
    ["先读目录中的规则，在 guide.md 的任务列表补齐一条，别改动备注。","review",["guide.md"]],
    ["根据 brief.md 和 terms.md 将 manual.md 补一条，不改其中另一章节。","review",["manual.md"]],
    ["原地修改 a.py、b.py、c.md。不要改 sample、label 字面量和其他内容，保留换行。","review",["a.py","b.py","c.md"]],
    ["Do not change the input file. Generate report.txt and summary.md from raw.md.","create",["report.txt","summary.md"]],
    ["根据 raw.csv，根目录新建 data.json，另建根目录的 review.md。原数据不动。","create",["data.json","review.md"]],
    ["根据 raw.csv 生成 Word 和 PPT 文档，文件名为 result.docx 和 talk.pptx，不要修改原始文件。","create",["result.docx","talk.pptx"]],
    ["读取 raw.csv，保留首列不变，生成新的 Excel 工作簿 result.xlsx。","create",["result.xlsx"]],
    ["读取 raw.csv，保留首列，生成新的 Excel 工作簿。","propose_creation",[]],
    ["根据 raw.csv，保留原始数据并生成表格 audit.xlsx。","create",["audit.xlsx"]],
    ["Only in the file named by index.json, replace OLD with NEW. Leave all other files and formatting alone.","reference",[]],
    ["根据 index.json 指向的文件，修改其中一个同名项，不改另一个。","reference",[]],
    ["更新 config.yaml 的 port，其他键保持现状。","review",["config.yaml"]],
    ["请给 a.md 写入 b.md 中的内容，别改其他内容。","review",["a.md"]],
  ] as const) {
    const plan=planWork(message);
    assert.equal(plan.change,true,message);
    assert.equal(plan.limits?.kind,kind,message);
    assert.equal(plan.limits?.manual,kind!=="create",message);
    assert.deepEqual([...literalTargets(message,plan).outputs],files,message);
  }
});

test("a direct repair after an input can bind only that file, keeping subsequent edits and protections separate", () => {
  for (const [message,inputs,outputs] of [
    ["先对照 src/quota.py 里注释修好函数，保留现有 API。同步改 docs/guide.md 说明，并在 tests/test_quota.py 里补上用例。",
      ["src/quota.py"],["src/quota.py","docs/guide.md","tests/test_quota.py"]],
    ["对照 src/a.py 里的注释修好 remaining()，保留现有 API。同步改 b.py。",
      ["src/a.py"],["src/a.py","b.py"]],
    ["对照 a.py 里注释修好 compute() 并同步改 b.py，其他内容不动。",["a.py"],["a.py","b.py"]],
    ["对照 src/a.py 注释修好 b.py，保留其他内容。",["src/a.py"],["b.py"]],
    ["对照 rules.md 中的注释修好函数，再修改 b.py，保留其他内容。",["rules.md"],["b.py"]],
    ["Read the comments in src/a.py, fix the function remaining, then update docs.md.",
      ["src/a.py"],["src/a.py","docs.md"]],
    ["先对照 src/a.py 中的注释修好当前文件，再同步改相邻的 src/b.py，并修改 src/c.py。不要改其他文件和注释，保留格式。",
      ["src/a.py"],["src/a.py","src/b.py","src/c.py"]],
    ["Read the comments in src/a.py, fix it and update the neighboring file src/b.py. Keep comments unchanged.",
      ["src/a.py"],["src/a.py","src/b.py"]],
    ["Check the notes in spec.md and correct the parser in core.py. Preserve formatting. Then update tests.py.",
      ["spec.md"],["core.py","tests.py"]],
    ["对照 rules.md，修好 a.py，联动调整 b.py 及 c.py。保留其他内容。",
      ["rules.md"],["a.py","b.py","c.py"]],
    ["把 a.json 中的所有金额翻倍，把 b.csv 里的数量每项加一，然后创建 report.md 记录修改前后。保留格式。",
      [],["a.json","b.csv","report.md"]],
    ["对照 a.py 和 b.py 的注释修好当前文件，修改 c.py。保留注释。",["a.py","b.py"],["c.py"]],
    ["对照 a.py 的注释，若需要则修好它。修改 c.py，保留注释。",["a.py"],["c.py"]],
    ["Read a.py, then edit b.py. Keep comments unchanged.",["a.py"],["b.py"]],
  ] as const) {
    const plan=planWork(message);
    const goals=literalTargets(message,plan);
    assert.equal(plan.limits?.kind,"review",message);
    assert.deepEqual([...goals.inputs],inputs,message);
    assert.deepEqual([...goals.outputs],outputs,message);
    assert.equal(goals.unresolved.size,0,message);
  }
  for (const message of [
    "不要修改任何文件。对照 a.py 的注释修好它，再修改 b.py。保留格式。",
    "Read the comments in x.py and fix it. Keep all files unchanged.",
    "请描述如何修好 a.py，调整 b.py，保留格式。",
    "请对照 src/ref.py 中的注释修好它指向的 src/main.py。保留格式。",
    "不要修复 a.py。",
    "Please do not adjust rates.json.",
  ]) assert.equal(planWork(message).change,false,message);
});

test("an authority and a comparison make in-place changes reviewable while reports remain create-only", () => {
  const message="以 current.md 为准对比 old.md，现行内容写回 rates.json，字段、层级不可变。同步将 note.md 中的状态改成已核对，其他内容别动。";
  const plan=planWork(message);
  assert.equal(plan.versionSensitive,true);
  assert.equal(plan.limits?.kind,"review");
  const goals=literalTargets(message,plan);
  assert.deepEqual([...goals.inputs],["current.md","old.md"]);
  assert.deepEqual([...goals.outputs],["rates.json","note.md"]);
  assert.equal(planWork("以 current.md 为准对比 old.md，生成 review.md。").limits?.kind,"create");
});
