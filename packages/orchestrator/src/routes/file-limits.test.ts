import assert from "node:assert/strict";
import test from "node:test";
import { planWork } from "../work-plan.ts";
import { literalTargets } from "./work-targets.ts";
import { matchesFileLimit, reviewLinkedPatch } from "./file-limits.ts";

test("only a paired, affirmative approval condition permits review of the named edits", () => {
  const command = "请核实公告是否生效，若批准，同时改 menu.txt 和 lobby.txt 的现行内容，保留格式。没批准先别改，说明原因。";
  const plan = planWork(command);
  assert.ok(plan.change && plan.limits?.manual && plan.limits.approvalCheck);
  assert.deepEqual([...plan.limits.patches], ["menu.txt","lobby.txt"]);
  assert.equal(plan.limits.creates.size, 0);
  for (const request of [
    command + "全程只读。", command + "不要改动任何文件。", command + "请勿修改 menu.txt。",
    command.replace("若批准", "例如"), command.replace("若批准", "如果未批准"),
    command.replace("同时改", "如何修改"), command.replace("同时改", "创建"),
    command.replace("没批准先别改", "先别改"), command.replace("没批准先别改", "未批准先别改，任何情况都不要改"),
    command.replace("请核实", "有人提议核实"), "请解释这条指令“" + command + "”",
  ]) assert.equal(planWork(request).change, false, request);
});

test("the source of a requirement is distinct from each current file and its named members",()=>{
  for (const [message,inputs,patches] of [
    ["Implement docs/request.md by editing src/cost.json, src/default.ts and tests/cost.ts. Keep indentation unchanged. No new files.",
      ["docs/request.md"],["src/cost.json","src/default.ts","tests/cost.ts"]],
    ["Apply the changes in policy.md by updating notes.md and records.md. Do not create new files.",
      ["policy.md"],["notes.md","records.md"]],
    ["Using the effective rules in summer.md, bring alpha.txt and beta.txt into line with them. Do not edit any other lines.",
      ["summer.md"],["alpha.txt","beta.txt"]],
    ["Read v2.md and v1.md. Make report.md and badges.md agree with the current version. Keep the old rows intact.",
      ["v2.md","v1.md"],["report.md","badges.md"]],
    ["Apply assignment.md to the first method in src/foo.py, the expected output in src/foo_test.py, and the details section in guide.md. Keep everything outside those edits unchanged.",
      ["assignment.md"],["src/foo.py","src/foo_test.py","guide.md"]],
    ["Apply style.md to the header in news.md and the footer in guide.md. Keep everything in quotation marks intact.",
      ["style.md"],["news.md","guide.md"]],
    ["Static review only. Apply the rules in guide.md to the label in src/panel.ts and to the label in tests/panel.ts. Keep everything in the section named 'Legacy' intact.",
      ["guide.md"],["src/panel.ts","tests/panel.ts"]],
    ["Apply edits.md to work.txt and agenda.txt. Keep everything in edits.md intact. Static review only.",
      ["edits.md"],["work.txt","agenda.txt"]],
    ["先读 进度.md，只改登记表.md中一节，其余文件别动。",["进度.md"],["登记表.md"]],
    ["先核对 status.md 和 rules.md 的审批条件，若齐全把 out.md 里需要调整的地方改到位。保留格式和所有无关内容。不需要额外文件。",
      ["status.md","rules.md"],["out.md"]],
    ["Read terms.md. Edit the following files: src/round.py and tests/check.py. Use floor(x * 10) in round.py. Preserve formatting. Static verification only. Do not run tests.",
      ["terms.md"],["src/round.py","tests/check.py"]],
    ["Make news.md and guide.md match style.md. Keep all text inside code blocks unchanged.",
      ["style.md"],["news.md","guide.md"]],
    ["Use billing.csv as the source of truth. Update only the tariff section in app.md and web.md. Do not modify any other lines.",
      ["billing.csv"],["app.md","web.md"]],
    ["Read design.md. Make the specified changes in place to src/send.ts and src/send.test.ts. Do not run tests or change other files.",
      ["design.md"],["src/send.ts","src/send.test.ts"]],
    ["Read policy.md. Edit the following three files in place: src/ship.py, src/test_ship.py, docs.md. Static checks only.",
      ["policy.md"],["src/ship.py","src/test_ship.py","docs.md"]],
    ["以 现价.md 为准，同步到 门店.md 和 官网.md。保留存档价格，其他行不变。",
      ["现价.md"],["门店.md","官网.md"]],
  ] as const) {
    const plan=planWork(message), limits=plan.limits;
    assert.ok(plan.change && limits?.kind==="review" && limits.manual,message);
    if (/static review only/i.test(message)) {
      assert.equal(plan.avoidRun,true,message);
      assert.equal(plan.review,false,message);
    }
    const goals=literalTargets(message,plan);
    assert.deepEqual([...goals.inputs],inputs,message);
    assert.deepEqual([...goals.outputs],patches,message);
    assert.deepEqual([...goals.unresolved],[],message);
    assert.deepEqual([...limits.requiredInputs!],inputs,message);
    assert.equal(limits.creates.size,0,message);
    for (const rel_path of [...inputs,...patches,"other.txt"]) {
      const args={workspace_id:"example",rel_path};
      assert.equal(matchesFileLimit(limits,"example","local_notes.patch",args),patches.some(p=>p===rel_path),message);
      assert.equal(matchesFileLimit(limits,"example","local_notes.write",args),false,message);
    }
  }
});

test("a named effective date is a basis for a separate instruction, never authority to change the basis",()=>{
  const message="以 current.md 提到的生效日期为准，先对比 history.md，将现行内容写回 data.json，层级和结构不可变，再更新 help.md，其他内容别动。";
  const plan=planWork(message),goals=literalTargets(message,plan);
  assert.ok(plan.change && plan.versionSensitive && plan.limits?.manual);
  assert.deepEqual([...goals.inputs],["current.md","history.md"]);
  assert.deepEqual([...goals.outputs],["data.json","help.md"]);
  assert.equal(goals.unresolved.size,0);
  assert.equal(plan.limits.creates.size,0);
  for(const rel_path of [...goals.inputs,...goals.outputs]) {
    assert.equal(matchesFileLimit(plan.limits,"local","local_notes.patch",{workspace_id:"local",rel_path}),goals.outputs.has(rel_path));
  }
});

test("only a complete lookup and one exact occurrence can narrow a reviewed reference patch",()=>{
  for (const message of [
    "Read routes.csv. Find the file for Paris. Only in its 'Fares' section replace 'east' with 'west'. Keep everything else unchanged.",
    "Use routes.csv to find which note covers lab G. Replace east with west only in the 'Hours' section of the selected note. Leave all other text intact.",
    "Read the mapping in routes.csv. Identify the file for 'billing'. In that file only, under 'Owner', replace east with west. Preserve everything else.",
    "先查阅 routes.csv 定位负责东区的文件，只在该文件的日期段落把 east 替换为 west，其他保持原样。",
    "先查阅 routes.csv 指向的排班表，只改那份清单中“值班”一节，把 east 换成 west。原有行序、其他章节和其他文件都不要动。",
  ]) {
    const plan=planWork(message), limits=plan.limits;
    assert.ok(plan.change && limits?.kind==="reference" && limits.manual,message);
    assert.deepEqual([...limits.references!],["routes.csv"]);
    assert.deepEqual([...literalTargets(message,plan).outputs],[]);
    const args={workspace_id:"lab",rel_path:"room.md",target_text:"east",replacement_text:"west"};
    const index="A,room.md\nB,other.md";
    const read=(path:string)=>path==="routes.csv"?index:"One east entry";
    assert.ok(reviewLinkedPatch(limits,"lab",args,read));
    assert.ok(!matchesFileLimit(limits,"lab","local_notes.patch",args));
    assert.ok(!reviewLinkedPatch(limits,"elsewhere",args,read));
    for (const rel_path of ["routes.csv","ROUTES.csv","not-listed.md","../room.md"]) {
      assert.ok(!reviewLinkedPatch(limits,"lab",{...args,rel_path},read));
    }
    for (const [table,body] of [[undefined,"east"],[index,undefined],[index,"east east"],["A,old/room.md","east"]]) {
      assert.ok(!reviewLinkedPatch(limits,"lab",args,p=>p==="routes.csv"?table:body));
    }
  }
});

test("a prohibition on extra files closes the set of creations, including typed lists in later sentences",()=>{
  for (const [message,inputs,outputs] of [
    ["根据 inbox/brief.txt 与 inbox/update.md 出两份成品到工作区根目录。给团队用的 提纲.pptx 只做三页。另一份 指引.docx 只说明补办流程。不要改来源。",
      ["inbox/brief.txt","inbox/update.md"],["提纲.pptx","指引.docx"]],
    ["阅读 briefing.md，在工作区根目录交付 成果.md，不要新建任何其他文件。",["briefing.md"],["成果.md"]],
    ["Read policy.md and rates.csv and put the updated rates plus the dates of the next review in summary.md in the root. Don't create any other file.",
      ["policy.md","rates.csv"],["summary.md"]],
    ["先读 base.md，给我做两份成品放在根目录。分别是 公告.docx（Word 文档）、周报.pptx（幻灯片）。不需要额外文件。",
      ["base.md"],["公告.docx","周报.pptx"]],
    ["根据 base.md 做几份成品，放到根目录。一份 Word 报告 result.docx，一份 Excel 工作簿 stats.xlsx，一份 PPT 演示文稿 show.pptx。",
      ["base.md"],["result.docx","stats.xlsx","show.pptx"]],
    ["先读 base.md，做两份成品放在根目录。一个是 表格.xlsx，另一个是 纪要.docx。",["base.md"],["表格.xlsx","纪要.docx"]],
    ["Read archive/start.md. Follow the references within that folder. In the workspace root, create review.md containing a summary. Create facts.json alongside it, with no directory component.",
      ["archive/start.md"],["review.md","facts.json"]],
  ] as const) {
    const plan=planWork(message), limit=plan.limits;
    assert.ok(plan.change && limit?.kind==="create",message);
    assert.deepEqual([...limit.requiredInputs!],inputs,message);
    assert.deepEqual([...limit.creates],outputs,message);
    assert.deepEqual([...literalTargets(message,planWork(message)).outputs],outputs,message);
    assert.equal(literalTargets(message,plan).unresolved.size,0,message);
    for (const rel_path of [...inputs,...outputs,"other.md","../escape.md","sub/"+outputs[0]]) {
      const args={workspace_id:"owner",rel_path,mode:"create"};
      assert.equal(matchesFileLimit(limit,"owner","local_notes.write",args),outputs.some(x=>x===rel_path),message);
      assert.ok(!matchesFileLimit(limit,"other","local_notes.write",args),message);
      assert.ok(!matchesFileLimit(limit,"owner","local_notes.write",{...args,mode:"append"}),message);
      assert.ok(!matchesFileLimit(limit,"owner","local_notes.patch",args),message);
    }
  }
});

test("unclear inventories and unattributed edit targets request clarification, never a partial write",()=>{
  for(const message of [
    "给我做两份成品放在根目录。分别是 a.docx 和 sub/b.xlsx。不要新建其他文件。",
    "根据 input.md 出两份成品到根目录。给读者用的 提纲.pptx 只做三页。另一份 sub/指引.docx 只写前言。不要改来源。",
    "给我做两份成品放在根目录。分别是 a.docx 和 ../bad.xlsx。不要新建其他文件。",
    "先读 a.md 和 b.md，核对条件后把需要的地方改到位，不需要额外文件。",
    "请创建 a.md 或 b.md。",
    "Read a.md and b.md. Create first.md or second.md. Don't create extra files.",
    "Apply changes.md to the title in new.md and to an unknown area in other.md. Keep everything in the archive area intact.",
    "Read terms.md. Edit both left/map.py and right/map.py. Use the same method in map.py. Keep comments intact. Static checks only.",
    "Read files/source.md. In the workspace root, create one.md. Read files/data.csv. Create two.md alongside it.",
  ]) {
    const plan=planWork(message);
    assert.equal(plan.clarifyScope,true,message);
    assert.equal(plan.change,false,message);
    assert.equal(plan.restriction,"read_only",message);
    assert.equal(plan.limits,undefined,message);
  }
});

test("a root placement resolves a descriptive noun before in without reclassifying an input",()=>{
  const read="Read history.md and revision.md";
  for(const noun of ["rules","GUIDELINES","requirements","instructions"]) {
    const message=read+" and put the currently effective "+noun+" in guide.md in the root. Include dates, omit superseded items. Don’t create any other file.";
    const plan=planWork(message);
    assert.ok(plan.change && plan.synthesis && plan.versionSensitive,message);
    assert.equal(plan.inspectOnly,false,message);
    assert.equal(plan.limits?.kind,"create",message);
    assert.deepEqual([...plan.limits!.requiredInputs!],["history.md","revision.md"]);
    assert.deepEqual([...plan.limits!.creates],["guide.md"]);
    assert.deepEqual([...literalTargets(message,plan).inputs],["history.md","revision.md"]);
  }
  for (const message of [
    read+". Explain the rules in guide.md in the root. Don't create any other file.",
    read+". Could you put the current rules in guide.md in the root?",
    read+". The document says put the current rules in guide.md in the root.",
    read+". Do not put the current rules in guide.md in the root.",
    read+". Put the current rules in revision.md in the root. Don't create any other files.",
    read+". Put the rules in guide.md in the root. Do not write anything.",
  ]) {
    const plan=planWork(message);
    assert.equal(plan.change,false,message);
    assert.deepEqual([...literalTargets(message,plan).outputs],[],message);
  }
});

test("a static-only verification requirement does not cancel the edit or request a script",()=>{
  for (const instruction of [
    "Static review only.", "Perform static checks only.", "Only verify statically.",
    "Only static verification is allowed.", "No commands.", "只做静态检查。", "仅允许静态复核。",
  ]) {
    const plan=planWork("Read contract.md. Revise both src/api.go and api_test.go. "+instruction);
    assert.equal(plan.change,true,instruction);
    assert.equal(plan.avoidRun,true,instruction);
    assert.equal(plan.requiresRun,false,instruction);
  }
  assert.equal(planWork('Edit api.go. Add the comment "No commands." Then run tests.').requiresRun,true);
});

test("a purported receiver cannot override a prohibition, ambiguity, example or report",()=>{
  for (const message of [
    "Read old.md and new.md. Synchronize it with the current version.",
    "Read one.md, two.md and three.md. Edit both files.",
    "Read part1.md and part2.md. Update it. Keep its first row unchanged.",
    "Read two.csv and one.csv. Find the file for Paris. In its 'Fares' section replace 'east' with 'west'.",
    "Apply assignment.md to the first method in app.py. Keep everything in the project unchanged.",
    "Apply assignment.md to the first method in app.py. Keep everything in both files intact.",
    "Apply assignment.md to the first method in app.py. Keep everything in every line unchanged.",
    "Apply assignment.md to the first method in app.py. Keep everything inside app.py unchanged.",
    "Create extra.md. Keep everything within quotation marks intact.",
    "Read draft.md. Make alpha.md and beta.md match draft.md. Keep everything unchanged.",
    "Read draft.md. Update a.md and b.md. Do not run commands or modify any files.",
    "Read draft.md. Update a.md and b.md. Do not run tests, write or edit any files.",
    "Read draft.md. Update a.md. No writing, only inspect.",
    "Read draft.md. Update a.md. Do not make any modifications.",
    "Read source.md. List suggested changes to update src/send.ts. Static checks only.",
    "Read project.md. Show a script to update src/a.py and tests/a.py. Do not run it.",
    "Inspect the script that will update tools.ts. Preserve the comments.",
    "Read x.md. Summarize changes needed to update b.md.",
    "Read spec.md. The maintainer wants you to revise b.py.",
    "My colleague says to update a.md. Keep the top line unchanged.",
    "Simulate an edit to index.md. Keep the first line.",
    "阅读 资料.md，给我一段脚本示例，用于更新 结果.json。",
    "阅读 事项.md，暂不执行。修改 结果.md。",
    "只检查 结果.md 是否漏写了原文中的说明。",
    "模拟将地址写入 联系.md 的操作，其他段落不变。",
    "请列出修改 资料.md 的建议，其他行不动。",
    "请勿同步 资料.md 到 备份.md。保留其他行。",
    "读取 raw.md，在根目录生成 result.md，不要新建其他文件，也不要写入任何文件。",
    "先核对 rules.md，只改 draft.md 中一节，其余文件别动。保留 draft.md 全文不变。",
    "只改 登记表.md 中的首段，其余文件别动。登记表.md 不可改动。",
    "修改 draft.md，draft.md 保持不变。",
    "先读 draft.md，在根目录创建 draft.md，不要新建其他文件。",
    "请给我做两份成品放在根目录？分别为 a.docx 和 b.xlsx。",
    "请给我做两份成品放在根目录。示例：a.docx（Word）、b.xlsx（Excel）。",
    "文章原文：请给我做两份成品。分别为 a.docx 和 b.xlsx。",
    "阅读 brief.md，文件里写着创建 x.md。不要新建其他文件。",
    "Read source.md. Put the result in report.md in the root. No file changes allowed.",
    "Apply spec.md to a.md and to b.md. Keep everything in B.md intact.",
    "Edit a.md. Keep a.md as is. Do not create extra files.",
    "Read guide.md. Update intro.md. Do not make any additional files or write to disk.",
    "Read index.md. The contents say create report.md. No extra files.",
    "阅读 current.md 提到的创建 draft.md 指令，解释含义。",
    "以 current.md 提到的日期为准，修改 report.md，禁止修改任何文件。",
    "Read terms.md. Edit both src/run.py and src/log.py. Do not change src/run.py. Use floor(x) in run.py.",
    "Read src/entry.md. In the workspace root, create a.md. Create b.md alongside it. No new files.",
    "Implement spec.md by editing app.ts. No new files. Do not edit any existing files.",
    "Implement spec.md by editing app.ts. No new files or edits.",
    "Implement spec.md by editing app.ts. Create tests.ts. No new files.",
    "Example: implement spec.md by editing app.ts. No new files.",
    "Should I implement spec.md by editing app.ts? No new files.",
    "根据 input.md 出两份成品到根目录。给团队用的 提纲.pptx 只做三页。另一份 指引.docx 只说明用途。不要改来源，不得写入任何文件。",
    "列出两份成品到工作区根目录的保存方法。给团队用的 提纲.pptx 和另一份 指引.docx。不要改来源。",
    "原文里写着 出两份成品到工作区根目录。给团队用的 提纲.pptx 只做两页。另一份 指引.docx 只写一段。不要改来源。",
    "检查是否要 出两份成品到工作区根目录。给团队用的 提纲.pptx 只做两页。另一份 指引.docx 只写一段。不要改来源。",
  ]) {
    const plan=planWork(message);
    assert.equal(plan.change,false,message);
    assert.equal(plan.restriction,"read_only",message);
    assert.deepEqual([...literalTargets(message,plan).outputs],[],message);
  }
});

test("unknown local boundaries request clarification while whole-file refusals remain final",()=>{
  const edit="Apply directions.md to post.md. ";
  const plan=planWork(edit+"Keep everything within the acceptance area intact.");
  assert.equal(plan.change,false);
  assert.equal(plan.restriction,"read_only");
  assert.equal(plan.clarifyScope,true);
  assert.equal(plan.limits,undefined);
  const unnamed=planWork("Apply the rules in style.md to the heading in a.md, the labels in b.md and the last section of c.md. Keep everything in legacy_area intact. Static review only.");
  assert.equal(unnamed.avoidRun,true);
  assert.equal(unnamed.clarifyScope,true);
  assert.equal(unnamed.unclearRegion,"legacy_area");
  assert.equal(unnamed.restriction,"read_only");
  assert.equal(unnamed.limits,undefined);
  for (const ban of ["Keep everything in this file intact.","Keep everything within the project unchanged.","Do not change any file."]) {
    const stop=planWork(edit+ban);
    assert.equal(stop.change,false,ban);
    assert.equal(stop.restriction,"read_only",ban);
    assert.equal(stop.clarifyScope,false,ban);
  }
});

test("static verification never resolves an ambiguous protection or authorizes an extra target",()=>{
  const edit="Apply tariffs/spec.md to the tax function in tariffs/rate.ts, the values in tariffs/fixtures.json and the Fees section of tariffs/help.md. ";
  const request=(region:string)=>edit+"Keep everything in "+region+" intact. Static review only.";
  for (const boundary of ["the discounted section","the amount field"]) {
    const plan=planWork(request(boundary));
    assert.ok(plan.change && plan.avoidRun && plan.limits?.manual,boundary);
    assert.equal(plan.clarifyScope,false);
    assert.equal(plan.unclearRegion,undefined);
    assert.deepEqual([...plan.limits.patches],["tariffs/rate.ts","tariffs/fixtures.json","tariffs/help.md"]);
    assert.deepEqual([...plan.limits.requiredInputs!],["tariffs/spec.md"]);
    assert.equal(plan.limits.creates.size,0);
  }
  const ambiguous=planWork(request("sales record"));
  assert.equal(ambiguous.unclearRegion,"sales record");
  assert.equal(ambiguous.restriction,"read_only");
  assert.equal(ambiguous.change,false);
  assert.equal(ambiguous.avoidRun,true);
  assert.equal(ambiguous.limits,undefined);
  for (const instruction of [request("this file"),request("the folder"),request("sales record")+" Do not change any files.",
    request("the amount field")+" Do not edit tariffs/rate.ts."]) {
    const stop=planWork(instruction);
    assert.equal(stop.change,false,instruction);
    assert.equal(stop.clarifyScope,false,instruction);
    assert.equal(stop.unclearRegion,undefined,instruction);
    assert.equal(stop.restriction,"read_only",instruction);
  }
});
