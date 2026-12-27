import assert from "node:assert/strict";
import { test } from "node:test";
import type { LlmGateway } from "@savalet/llm-gateway";
import type { ConversationProfileSource } from "./index.ts";
import { reviewHistory } from "./history-review.ts";
import { historyWindow, type HistorySnippet } from "./history-window.ts";

function spoken(...lines: string[]): ConversationProfileSource {
  return { session_id: "private-session", title: "", turns: ["要不要换个做法？", ...lines].map((text, i) => ({
    role: i ? "user" : "assistant", text, created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, i * 4)).toISOString(),
  })) };
}

test("spoken headings and an explicit second step travel together with three user citations", async () => {
  for (const [topic, ...lines] of [
    ["初学摄影", "初学摄影的时候呀", "我还是习惯先看一遍构图", "再自己试拍两张"],
    ["试一道新菜", "试一道新菜的时候嘛", "我依然喜欢先看完整流程", "然后亲自练一遍"],
    ["校对", "校对的时候啊", "我还是习惯先看整体结构", "随后自己核对段落"],
  ]) {
    const source = spoken(...lines);
    for (const mode of ["hybrid", "deep"] as const) {
      const sent: HistorySnippet[][] = [];
      const model: LlmGateway = { async generate(envelope) {
        const rows: HistorySnippet[] = JSON.parse(envelope.dynamic_suffix[0]!);
        sent.push(rows);
        const cite = Object.fromEntries(rows.map(r => [r.id, r.user]));
        return { text: JSON.stringify({ rules: [{ kind: "habit", topic, axis: "步骤", value: lines.join("，"), cite }] }),
          usage: { model_calls: 1, model_tier: "fast", input_tokens: 92, output_tokens: 48, cached_tokens: 0, latency_ms: 1 } };
      } };
      const options = { mode, model, maxBatches: 1 };
      const result = await reviewHistory([source], options);
      assert.deepEqual(sent[0]?.map(r => r.user), lines);
      assert.doesNotMatch(JSON.stringify(sent), /private-session|要不要换个做法/);
      assert.deepEqual(result.drafts.map(d => d.value), [lines.join("，") + "。"]);
      const repeat = await reviewHistory([source], { ...options, memory: result.memory });
      assert.equal(repeat.usage.requests, 0);
      assert.equal(sent.length, 1);
    }
  }
});

test("a previously read choice, change of speaker or unverified boundary cannot admit extra speech", () => {
  const topic = "初学摄影的时候呀", habit = "我还是习惯先看一遍构图", last = "再自己试拍两张";
  const source = spoken(topic, habit, last);
  const previous = historyWindow([spoken(habit)], "hybrid").rows[0]!;
  assert.ok(!historyWindow([source], "hybrid", new Set([previous.fingerprint])).rows.some(r => r.fragment));
  const missing = spoken(topic, habit, last);
  delete missing.turns[2]!.created_at;
  const delayed = spoken(topic, habit, last);
  delayed.turns[3]!.created_at = "2026-01-01T00:00:25Z";
  const interrupted = spoken(topic, habit, "明白了", last);
  interrupted.turns[3]!.role = "assistant";
  for (const sample of [missing, delayed, interrupted, spoken(topic, habit, "", last),
    spoken(topic, habit, last, "我反悔了"), spoken(topic, habit, last, "撤回"),
    spoken(topic, habit, "再自己告诉同事先试拍"), spoken(topic, "我整理笔记时习惯先看结构", last),
    spoken(topic, habit, "再自己试着修改权限"), spoken(topic, habit, last, "别记录这段对话")]) {
    assert.ok(!historyWindow([sample], "hybrid").rows.some(r => r.fragment), JSON.stringify(sample.turns));
  }
});
