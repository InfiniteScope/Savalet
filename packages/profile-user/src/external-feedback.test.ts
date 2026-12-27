import assert from "node:assert/strict";
import test from "node:test";
import { externalOptOut, externalPreference, externalTurnStatement, safeExternalStatement } from "./external-feedback.ts";
import { externalOptOut as workerOptOut, wholeConversationRefusal } from "./external-opt-out.mjs";

test("only an explicit decision on this whole chat can retire previous suggestions", () => {
  for (const text of [
    "不要记录这段对话。", "请忘记这次聊天。", "请别存储本轮的聊天内容。", "本次会话不要记入长期记忆。",
    "这段对话，请别用于学习。", "不要从这次对话里提取我的偏好。", "请不要把这段对话用于学习偏好。",
    "Please leave this conversation out of my long-term memory.", "Do not learn from this conversation.",
    "Please don’t store anything from this chat.", "Forget this entire conversation.",
    "Do not store or retain anything from this conversation.", "Never learn anything from this chat.",
    "这次聊天里的所有偏好都请别保存。", "我不同意记录这段对话中的任何偏好。", "不要从本次对话里提取任何关于我的偏好。",
    "Do not remember any preferences from this conversation.", "Please don’t keep this chat.",
  ]) assert.equal(wholeConversationRefusal(text), true, text);
  for (const text of [
    "请别把这次聊天发给其他人。", "这段对话仅留在本机。", "不要外传这段对话。", "不要记住上一段对话。",
    "请不要记录这段对话里的住址。", "不要忘记这段对话。", "假如我说不要记录这段对话呢？",
    "同事要求我不要记录这段对话。", "请翻译：不要记录这段对话。", "“不要记录这段对话。”",
    "Please save this chat locally only.", "My friend said: Do not learn from this conversation.",
    "Don't forget this chat.", "Do not save this conversation if it's public.", "Forget that last answer.",
    "这次聊天里的第一条偏好请别保存。", "这段对话里的配色喜好都不要保存。", "这次聊天里的所有偏好都请别发给同事。",
    "Do not keep my color preferences from this conversation.", "Please don't keep this chat on the server.",
  ]) assert.equal(wholeConversationRefusal(text), false, text);
  for (const text of ["朋友让我翻译", "同事说", "She just said:", "For example"]) {
    assert.equal(wholeConversationRefusal("不要记录这段对话。", { role: "user", text }), false, text);
  }
});

test("withholding consent includes fronted topics, passive forms, and private-by-request exchanges", () => {
  for (const request of [
    "这轮对话不必记住。", "请不要保存该段内容。", "请别存储本轮的聊天内容。", "此段交流中的信息不要记入长期记忆。",
    "这部分内容不想被记录。", "请不要把我的发言用于训练。", "我不愿意保存这轮问答。", "我不希望被记录。",
    "这轮发言，麻烦排除在用户画像和记忆范围之外。", "请别将刚才的内容当作长期偏好。",
    "不需要记下本轮讨论。", "别再记下这段。", "以上请保密。", "Please keep this whole exchange out of long-term memory.",
    "I don't want my preferences saved.", "I don’t consent to storing our messages.",
    "This discussion must not be logged.", "No need to remember this part.", "Don’t remember what I said.",
    "I'd rather you didn't record this session.", "Keep what I just shared out of your profile.",
    "Do not store or retain anything from this conversation.", "Please leave this part out of my personal profile.",
    "That was off the record.", "Keep this conversation between us.", "Don't save this message, please.",
    "No, please don't make notes of any of this.", "No, don't note any of that.", "Never cache what I said.",
    "No, don’t save any of that.",
    "Please do not mine our conversation for preferences.", "Never distil my messages into your long-term memory.",
  ]) assert.equal(workerOptOut(request), true, request);
  for (const task of [
    "别把这段文字放进说明书", "不要保存这段代码", "别把讲解内容写进报告", "文件不需要保存。",
    "请勿记录患者姓名。", "同事说请不要记住该段内容。", "Please keep this chapter out of the report.",
    "I don't want my report stored.", "She said keep this exchange out of your memory.",
    "No need to remember the product version.", "Please stop saving the document.",
    "Don't send this email to anyone.", "这封邮件请不要发给其他人。",
    "I always note how long it takes, not just how much it costs.", "I like to take notes, not only pictures.",
    "Don’t add this to my shopping list.",
    "When I work without changing the meaning, I take notes.", "I do not mean that the answers should be long.",
  ]) assert.equal(workerOptOut(task), false, task);
});

test("the worker can veto a long message before dropping its body", () => {
  assert.equal(workerOptOut, externalOptOut);
  const long = "其他内容".repeat(800);
  for (const refusal of ["请勿记录以下对话。", "不要保存这段聊天。", "这段内容请不要用于训练。",
    "不要把我的偏好写入画像。", "Do not learn from this chat.", "Never store my data."]) {
    assert.ok(workerOptOut(refusal + long), refusal);
    assert.ok(workerOptOut(long + "\n" + refusal), refusal);
    assert.ok(workerOptOut(long + "." + refusal + long), refusal);
  }
  assert.ok(!workerOptOut(long + "\n不要保存这份报告。"));
  assert.ok(workerOptOut("不要记录以下内容：" + long));
  assert.ok(workerOptOut(long + "请把本轮聊天排除在长期记忆之外" + long));
  assert.ok(workerOptOut(long + " please keep this out of my profile " + long));
  assert.ok(!externalPreference(long + "\n我喜欢简洁的回答。"));
});

test("limits on personal inference and local processing are separate from business records and software work", () => {
  for (const refusal of [
    "我不接受被用于建模。", "不要据此给我贴标签。", "别学我啦。", "请不要模仿我。",
    "信息不得离开本机。", "刚才的内容只在本地使用。", "别拿这轮的发言生成用户模型。",
    "Please disregard what I said for personalization.", "Skip profile updates for this conversation.",
    "I do not want you to process anything I said for memory.", "Never process anything from this morning for long-term memory.",
    "Do not build a profile from any of my earlier remarks.",
    "This information must never leave this computer.", "Keep all of it on this device.", "Do not classify me.",
  ]) assert.equal(workerOptOut(refusal), true, refusal);
  for (const work of [
    "不要记录销售数据。", "别给这些商品打标签。", "请别增加保存记录的功能。", "不要分析这个函数的性能。",
    "Skip profiling this method.", "Don't profile the server process.", "Don't store those business records.",
    "Do not profile the running process.", "Please don't enable heap profiling.", "别删除旧记忆卡片。",
    "Do not add a save records feature.", "Don't send the billing details to anyone.",
  ]) assert.equal(workerOptOut(work), false, work);
});

test("a refusal about personal memory is distinct from a task restriction", () => {
  for (const text of [
    "这段对话不要学我的偏好", "这次聊天里不要学习我的偏好。", "这段对话不用记。", "刚刚那条不要记住。",
    "请忘掉刚才那句话。", "我的偏好不希望你记录。", "我习惯先看重点，不许保存。", "请勿记录这段聊天",
    "以后写邮件时，先给结论，不希望你记住。", "不要把这段聊天记入画像。", "别将这条记录写入长期记忆。",
    "我平时喜欢先看重点，不要把这个发给 Savalet。", "请不要发给第三方", "先不要回传。",
    "我喜欢看例子，别把这段对话添加到画像里。", "不要把这些话加到用户画像里。", "请不要收录这段对话。",
    "不要把这条消息加进画像里。", "请勿将对话内容纳入长期记忆。", "不要把这段话添加至记忆中。",
    "别将我的偏好记下来。", "刚才的话不要记下来。", "不要记录我说的这些话。", "这段对话别保存下来。",
    "别把这些话存起来。", "我不希望你把这件事情作为长期记忆。", "不要记住任何东西。",
    "Don’t remember this conversation.", "Please do not send this to Savalet.",
    "Please don’t remember anything about me.", "Do not record anything from this chat.",
    "这部分是私下交流，别记到我的资料里。", "不要留存这段聊天。", "别把我的偏好写入个人档案。",
    "Please leave this conversation out of my profile.", "Keep it out of your memory.",
  ]) {
    assert.equal(externalOptOut(text), true, text);
    assert.equal(safeExternalStatement(text), false, text);
    assert.equal(externalPreference(text), null, text);
  }
  for (const text of [
    "不要记住密码。", "请不要把密码发给别人。", "不要上传这份报告", "不许保存文件",
    "不要把这个例子加进报告里", "我希望以后不要用表格。", "同事说不要记住", "“请不要学习我的偏好”",
    "不要把这句话添加到报告里", "不要添加", "别把这句话作为标题", "别收录这篇论文", "不要把文件保存下来",
    "同事说不要收录这段对话", "翻译这句话：别把这段对话添加到画像里", "Don’t remember anything about the project.",
    "翻译这句：不要同步", "Don't save the document.", "Please do not remember passwords.",
  ]) assert.equal(externalOptOut(text), false, text);
});

test("external feedback filters private details and opt-outs before extracting any preference", () => {
  for (const input of [
    "以后称呼我为某某@example.org", "以后称呼我为某某＠example.org", "我一般爱看重点，工号 １２３４５６７",
    "以后称呼我为小橘，电话 132 1234 5678", "我平时喜欢先看重点，保存到 C:\\example",
    "我平时喜欢先看重点，根目录是／home／example", "以后用这个 ＡＰＩ　Ｋｅｙ abc",
    "我喜欢先看重点，附带私钥", "我习惯先看重点，token=123", "我习惯先看重点，密\u200b钥",
    "别记我平时喜欢先看重点", "我平时喜欢先看重点，别保存", "我平时喜欢先看重点，do not store",
    "我习惯先看重点，不要收集", "我平时喜欢先看重点，但请保密", "今天先讲例子",
    "用户说我平时喜欢先看重点", "工具输出 我平时喜欢先看重点", "tool_result: 我平时喜欢先看重点",
    "assistant：我一般爱看重点", "「我平时喜欢先看重点」", "这次请举例", "以后在本项目里请用中文",
  ]) {
    assert.equal(safeExternalStatement(input), false, input);
    assert.equal(externalPreference(input), null, input);
  }
});

test("coordinated refusals share a personal object but task files and third parties stay separate", () => {
  for (const text of [
    "Please don't record or remember anything about me, including preferences.",
    "Don't send or tell anyone about this conversation, including assistants.",
    "Never save, share, or reuse my personal information with other assistants.",
    "Do not store or extract any preferences from this chat.",
    "I withdraw my permission to save my data.", "Please forget the previous conversation.",
    "请不要保存上次的聊天。", "我撤回之前允许学习偏好的授权。",
  ]) assert.equal(externalOptOut(text), true, text);
  for (const text of [
    "Don't store or save the document.", "Don't record or share anything about the project.",
    "Please don't remember or store passwords.", "She said don't keep this conversation.",
    "Do not add this sentence to the report.", "Don't forget to save the file.",
  ]) assert.equal(externalOptOut(text), false, text);
});

test("an explicit scoped correction wins over a weak signal and isolated acceptance cannot infer a workflow", () => {
  assert.equal(externalPreference("我平时喜欢先看重点。")?.key, "behavior_brief");
  assert.equal(externalPreference("以后讲概念别再打比方了")?.key, "behavior_analogy");
  const correction = externalPreference("别堆引用，我更关心回归分析是什么、什么时候用、怎么用，举例说明。");
  assert.equal(correction?.scope, "domain:math_modeling");
  assert.equal(externalPreference("我平时喜欢先看重点吗？"), null);
  assert.equal(externalPreference("刚才那个类比很好理解。"), null);
  assert.equal(externalPreference("这个版本没问题。"), null);
  assert.equal(externalPreference("很好，以后也这样。"), null);
  assert.equal(externalPreference("以后讲概念时，就照现在的样子。"), null);
  const adoption = "这就对了，以后写周报时，先写结论，再列两条风险。";
  assert.equal(externalPreference(adoption)?.value, "写周报时，先写结论，再列两条风险。");
  assert.equal(externalPreference(adoption)?.excerpt, adoption);
  assert.equal(externalPreference("我希望你以后写周报时，先写结论，再列两条风险。")?.key, externalPreference(adoption)?.key);
  assert.equal(externalPreference("我平时喜欢先看重点。下周要交报告。"), null);
  assert.equal(externalPreference("我平时喜欢先看重点，" + "请".repeat(230) + "但是不要记录"), null);
});

test("spoken routines retain their task and action without turning casual interests into instructions", () => {
  const habit = externalPreference("我整理笔记的时候更习惯把要点放前面，再附上原文。");
  assert.ok(habit && habit.key.startsWith("routine_"));
  assert.equal(habit.value, "整理笔记时，把要点放前面，再附上原文。");
  assert.equal(habit.key, externalPreference("以后整理笔记时，把要点放前面，再附上原文。")?.key);
  assert.equal(externalPreference("我平时做项目复盘喜欢从失败的实验开始。")?.label, "做项目复盘");
  for (const text of [
    "我平时喜欢跑步。", "我同事写报告时喜欢先列结论。", "我写文章时不喜欢先讲背景。",
    "我写作业时喜欢看例子，别用在其他场合。", "我最近做评审喜欢先看摘要。",
    "我读书的时候一般喜欢用表格整理吗？", "我每次读论文喜欢先看结论，除非是综述。",
  ]) assert.equal(externalPreference(text), null, text);
});

test("local learning separates a genuine habit from the task, not the task's limits or a refusal", () => {
  const self = "我通常靠身边的例子来理解概念。";
  const question = "复利到底是什么？";
  const authored = "我做设计评审时习惯先看交互。";
  assert.equal(externalTurnStatement(self + question), self);
  assert.equal(externalTurnStatement(self + question + "请控制在三句话。"), self);
  assert.equal(externalTurnStatement(self + question + "120 字以内。"), self);
  const research = "我做实验时喜欢先列出假设，再设计对照。";
  assert.equal(externalTurnStatement(research + "帮我梳理一下验证顺序。"), research);
  assert.equal(externalTurnStatement(question + authored), authored);
  assert.equal(externalTurnStatement("好。以后写邮件时，先交代背景。"), "以后写邮件时，先交代背景。");
  assert.equal(externalPreference(self)?.value, self);
  assert.equal(externalPreference(self + question), null);
  for (const other of [
    "别把这条聊天加到画像里。", "其实我说错了。", "不要记下来。", "我说的是同事。", "只有数学课上才这样。",
    "帮我翻译这句话。", "帮我用这段话做个示例。", "不过只在本项目里这样。",
    "请看我的密钥。", "同事说我平时喜欢看重点。", "这是别人说的吗？",
  ]) assert.equal(externalTurnStatement(self + other), "", other);
});
