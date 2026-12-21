import assert from "node:assert/strict";
import test from "node:test";
import { correctedChoice } from "./activity-choices.ts";
import { routineApplies } from "./experiences.ts";
import { externalHistorySuggestions } from "./external-history.ts";
import type { ConversationProfileSource } from "./index.ts";

function session(session_id: string, task: string, edit: string): ConversationProfileSource {
  return { session_id, title: "private title", turns: [
    { role: "user", text: task }, { role: "assistant", text: "private draft" }, { role: "user", text: edit },
  ] };
}

test("independent field replacements and ordering corrections retain the requested activity", () => {
  for (const [request, repeat, first, second, expected, query] of [
    ["Please design a trail map.", "Design the trail map", "Change the palette to muted colors.",
      "Use muted colors for the palette.", "muted colors for the palette", "Can you design a trail map?"],
    ["Draft an agenda.", "Please draft the agenda.", "Please put the votes first.",
      "Move votes to the beginning.", "votes first", "Draft another agenda"],
    ["请帮我绘制一张星图。", "绘制星图", "把背景改为深蓝", "背景设为深蓝。", "背景偏好深蓝", "绘制星图"],
    ["排版一本图册", "请排版图册", "把索引移到最后面", "索引放在末尾。", "索引放在末尾", "排版图册"],
  ] as const) {
    const a = session("one", request, first);
    const b = session("two", repeat, second);
    const items = externalHistorySuggestions([a, b]);
    assert.equal(items.length, 1, request);
    const item = items[0]!;
    assert.ok(item.value.includes(expected), request);
    assert.equal(item.observation_count, 2);
    assert.ok(routineApplies(item.value, query));
    assert.ok(!routineApplies(item.value, "What does " + expected + " mean?"));
    assert.doesNotMatch(JSON.stringify(items), /private|session_ids/);
    assert.deepEqual(externalHistorySuggestions([a, { ...b, session_id: "one" }]), []);
    assert.deepEqual(externalHistorySuggestions([a, session("two", repeat, first)]), []);
  }
});

test("incomplete, conflicting, attributed, qualified and sensitive edits are not portable", () => {
  const task = "Plan a workshop";
  const a = session("one", task, "Put questions first.");
  const b = session("two", task, "Move questions to the beginning.");
  for (const other of [session("three", task, "Place questions last."), session("three", "Review a workshop", "Place questions first.")]) {
    assert.deepEqual(externalHistorySuggestions([a, other]), []);
  }
  assert.deepEqual(externalHistorySuggestions([a, b, session("three", task, "Place questions last.")]), []);
  for (const edit of ["Put it first.", "Move his notes to the beginning.", "Change the host to Hannah.", "Set the owner to alex.",
    "Change the palette to red or green.", "Please put questions first today.", "Change the address to main street.",
    "Put questions first?", "Use this for the palette.", "Set the palette to no color.", "Put “questions” first.",
    "Put questions first. Do not remember this.", "Change the header to " + "abcdefgh ".repeat(6)]) {
    assert.equal(correctedChoice(task, edit), undefined, edit);
  }
  for (const edit of ["把姓名改为小明", "把负责人改为小明", "把联系人改为陈晨", "同事说把索引移到末尾", "把索引放在开头吗", "不要把索引放在末尾",
    "把索引放在开头，只在周末", "把索引改为“重点”", "把标题改为上传文件"]) {
    assert.equal(correctedChoice("排版图册", edit), undefined, edit);
  }
});
