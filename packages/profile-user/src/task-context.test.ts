import test from "node:test";
import assert from "node:assert/strict";
import { decideTaskContext, type TaskContextInput } from "./task-context.ts";

function plan(query: string, options: Partial<TaskContextInput> = {}) {
  const { knowledge, profile } = decideTaskContext({ owner: true, query, ...options });
  return [knowledge, profile];
}

test("closed exercises use their own premises but preserve record lookup and mixed goals", () => {
  for (const query of [
    "已知容器的长宽高分别为 8、4、3，体积是多少？",
    "只返回结果：2 × 8 + 1",
    "Convert 18 miles to kilometres.",
    "Reverse the characters in 'wind'.",
    "If a battery is half full, what fraction is empty?",
    "假设每箱有5个苹果，一共3箱，一共有多少个？",
  ]) {
    assert.deepEqual(plan(query), ["skip", "skip"], query);
    assert.equal(plan(query, { strict: true })[0], "search");
    assert.equal(plan(query, { localRequested: true })[0], "search");
    assert.equal(plan(query, { selectedSource: true })[0], "selected");
  }
  for (const query of [
    "项目中 12 × 24 的产品还有多少库存？",
    "根据我的台账计算每份样本的成本，单价 3 元。",
    "G-667 和 G-249 一共有多少库存？",
    "1、工期是多少？\n2、交付人是谁？",
    "How many seats are left for our 18:00 flight?",
    "计算 50 + 24，核对知识库里的发票。",
  ]) assert.equal(plan(query)[0], "search", query);
  assert.deepEqual(plan("请按我的习惯给出 13 + 19 的推导"), ["skip", "match"]);
});

test("knowledge and preferences are independent, including when a user refuses one of them", () => {
  for (const query of ["为什么会有潮汐？", "What is latent heat?", "请翻译：查我的笔记，按我的偏好写一份报告。"]) {
    assert.deepEqual(plan(query), ["skip", "skip"], query);
  }
  for (const query of ["不要查知识库，按我的习惯给建议。", "Don't consult my notes. Use my usual approach."]) {
    assert.deepEqual(plan(query), ["skip", "match"], query);
  }
  assert.deepEqual(plan("查我的笔记，忽略我的偏好。", { includeProfile: true }), ["search", "skip"]);
  assert.deepEqual(plan("根据我的笔记，按我的偏好整理总结。"), ["search", "match"]);
  assert.deepEqual(plan("不查知识库，不用我的画像。", { strict: true, includeProfile: true }), ["skip", "skip"]);
  assert.deepEqual(plan("按我惯用的方式解释缓冲区", { includeProfile: false }), ["skip", "skip"]);
  assert.deepEqual(plan("按我的偏好解释缓冲区", { owner: false, includeProfile: true }), ["search", "skip"]);
});

test("explanations may resolve owner terminology, without reading unrelated or declined preferences", () => {
  for (const query of ["解释一下 NDX 的实现原理", "Explain the internals of AlpineLake"]) {
    assert.equal(plan(query)[1], "match");
    assert.equal(plan(query, { owner: false })[1], "skip");
    assert.equal(plan(query, { includeProfile: false })[1], "skip");
    assert.equal(plan(query, { selectedSource: true })[1], "skip");
  }
  assert.equal(plan("简述植物如何光合作用")[1], "skip");
  assert.equal(plan("NDX 是什么？")[1], "skip");
  assert.equal(plan("NDX 的版本号是多少？")[1], "skip");
});

test("source targeting and ambiguous local fields survive a general question form", () => {
  assert.deepEqual(plan("根据《实验计划.pdf》解释试验方案"), ["selected", "skip"]);
  assert.deepEqual(plan("说明图中的误差线", { selectedSource: true }), ["selected", "skip"]);
  assert.deepEqual(plan("看完附件，再从笔记里找依据。", { selectedSource: true }), ["search", "skip"]);
  assert.deepEqual(plan("提取指标", { selectedSource: true, localRequested: true }), ["search", "skip"]);
  assert.deepEqual(plan("What is heat?", { strict: true }), ["search", "skip"]);
  assert.deepEqual(plan("What is heat?", { localRequested: true }), ["search", "skip"]);
  assert.deepEqual(plan("在我的论文里，什么是残差？"), ["search", "skip"]);
  assert.deepEqual(plan("本次活动的地点是什么？", { project: true }), ["search", "skip"]);
  assert.deepEqual(plan("会议纪要中解释的依据", { localDeclined: true }), ["skip", "skip"]);
  for (const query of ["解释一下 HRT 的含义", "第七期的申请条件是什么？", "What is the name of this supplier?",
    "请解释 2031 年的改动", "《踏浪》讲的是什么？", "蓝鲸平台的兼容模式是什么？", "travel plan", "release schedule"]) {
    assert.equal(plan(query)[0], "search", query);
  }
});
