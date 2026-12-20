import assert from "node:assert/strict";
import test from "node:test";
import { externalOptOut, externalPreference, safeExternalStatement } from "./external-feedback.ts";

test("a refusal about personal memory is distinct from a task restriction", () => {
  for (const text of [
    "这段对话不要学我的偏好", "这次聊天里不要学习我的偏好。", "这段对话不用记。", "刚刚那条不要记住。",
    "请忘掉刚才那句话。", "我的偏好不希望你记录。", "我习惯先看重点，不许保存。", "请勿记录这段聊天",
    "以后写邮件时，先给结论，不希望你记住。", "不要把这段聊天记入画像。", "别将这条记录写入长期记忆。",
    "我平时喜欢先看重点，不要把这个发给 Savalet。", "请不要发给第三方", "先不要回传。",
    "Don’t remember this conversation.", "Please do not send this to Savalet.",
  ]) {
    assert.equal(externalOptOut(text), true, text);
    assert.equal(safeExternalStatement(text), false, text);
    assert.equal(externalPreference(text), null, text);
  }
  for (const text of [
    "不要记住密码。", "请不要把密码发给别人。", "不要上传这份报告", "不许保存文件",
    "不要把这个例子加进报告里", "我希望以后不要用表格。", "同事说不要记住", "“请不要学习我的偏好”",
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
