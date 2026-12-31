import { test } from "node:test";
import assert from "node:assert/strict";
import { bindPreferences } from "./binding.ts";
import { consolidate, decode } from "./semantic.ts";
import { events } from "./source.ts";

type Proposal = {
  value: string | string[];
  cite: number[];
  topic?: string;
  field?: string;
  life?: string;
  owner?: string;
  exclude?: number[];
};

function choices(log: string, ...suggestions: Proposal[]) {
  const rows = events(log.split("|").map((session, index) => ({
    session_id: "chat-" + index,
    title: "",
    turns: session.split("/").map((text, offset) => ({
      role: text.startsWith("@") ? "assistant" as const : "user" as const,
      text: text.replace(/^@/u, ""),
      created_at: new Date(Date.UTC(2026, 0, 1) + 15_000 * index + offset * 1000).toISOString(),
    })),
  })));
  const p = suggestions.map(s => ({
    topic: s.topic ?? "滤纸",
    field: s.field ?? "颜色",
    life: s.life ?? "standing",
    owner: s.owner ?? "self",
    v: [s.value].flat(),
    q: 0.95,
    e: s.cite.map(id => [id, rows[id - 1]!.t]),
    x: s.exclude ?? [],
  }));
  const parsed = decode(JSON.stringify({ p }), rows, rows);
  assert.ok(parsed);
  const facts = consolidate(parsed.decisions);
  return bindPreferences(rows, facts, parsed.candidates).map(f => [f.subject, ...f.values]);
}

const natural = { value: "原色", cite: [1, 3] };
const white = { value: "漂白", cite: [1, 2] };
const heading = "滤纸/她喜欢漂白的/我一般都用原色的";

test("After an interruption only the owner's recurring choice survives, in either proposal order", () => {
  for (const pair of [[white, natural], [natural, white]]) {
    assert.deepEqual(choices(heading, ...pair), [["滤纸", "原色"]]);
    assert.deepEqual(choices(heading + "/刚才那句/是我同学的", ...pair), []);
  }
  assert.deepEqual(choices(heading, { ...natural, cite: [3] }), [["滤纸", "原色"]]);
  assert.deepEqual(choices(heading, { ...natural, cite: [3], exclude: [1] }), []);
});

test("The containing turn disambiguates a reported preference from a personal one", () => {
  const log = "滤纸/她喜欢漂白的，而我一般用原色的";
  assert.deepEqual(choices(log, white), []);
  assert.deepEqual(choices(log, { ...natural, cite: [1, 2] }), [["滤纸", "原色"]]);
  assert.deepEqual(choices("滤纸/请帮我转述/我一般用原色的", natural), []);
});

test("A subject, value and duration cannot be borrowed across people, sessions or topics", () => {
  for (const log of [
    "滤纸/她一直用漂白的/原色",
    "滤纸/每次用哪种/@我一般选原色",
    "滤纸/嗯|我一般用原色的",
    "滤纸/今天再聊/我一般选原色的信纸",
    "滤纸/我平时用什么/我不喜欢原色",
    "滤纸/你帮我看看/如果拍照我一般用原色的",
    "滤纸/嗯/我这次临时用原色的",
  ]) assert.deepEqual(choices(log, natural), [], log);
  assert.deepEqual(choices(heading, { ...natural, life: "unclear" }), []);
  assert.deepEqual(choices(heading, { ...natural, owner: "other" }), []);
});

test("An absent, temporary or negated update cannot resurrect a retracted choice", () => {
  assert.deepEqual(choices(heading + "/滤纸的颜色我撤回", natural), []);
  assert.deepEqual(choices(heading + "/滤纸以后改用漂白的", natural), []);
  assert.deepEqual(choices(heading + "|滤纸颜色/取消了", natural), []);
  assert.deepEqual(choices(heading + "/滤纸颜色不要撤回", natural), [["滤纸", "原色"]]);
  assert.deepEqual(choices(heading + "/外包装的颜色取消了", natural), [["滤纸", "原色"]]);
  assert.deepEqual(choices(heading + "/这次临时换漂白的", natural,
    { ...white, cite: [1, 4], life: "once" }), [["滤纸", "原色"]]);
});

test("Conflicting defaults stay unresolved even with a duplicate, an explicit replacement wins", () => {
  const old = { ...natural, cite: [1] };
  const next = { ...white, cite: [2] };
  const start = "滤纸我一直用原色的/";
  assert.deepEqual(choices(start + "滤纸我一直用漂白的", old, next, old), []);
  assert.deepEqual(choices(start + "滤纸以后统一改用漂白的", old,
    { ...next, life: "changed" }), [["滤纸", "漂白"]]);
});

test("An interrupted list needs the original order, including within a single turn", () => {
  const list = { topic: "借阅单", field: "顺序", value: ["书名", "日期"], cite: [1, 2, 5, 6] };
  const log = "借阅单/第一栏写书名/稍等/架签要换个颜色/再填日期/借阅单我每次都这样排";
  assert.deepEqual(choices(log, list), [["借阅单", "书名", "日期"]]);
  const reversed = { ...list, value: [...list.value].reverse() };
  assert.deepEqual(choices(log, reversed), []);
  const line = "借阅单我每次先写书名再填日期";
  assert.deepEqual(choices(line, { ...reversed, cite: [1] }), []);
  assert.deepEqual(choices(line, { ...list, cite: [1] }), [["借阅单", "书名", "日期"]]);
});

test("A near spelling or a plausible field cannot invent the object or attribute", () => {
  const log = "手冲滤纸/她喜欢漂白的/我一般都用原色的";
  assert.deepEqual(choices(log, { ...natural, topic: "手冲滤杯" }), []);
  assert.deepEqual(choices(log, { ...natural, topic: "手冲滤纸", field: "署名" }), []);
  assert.deepEqual(choices(log, { ...natural, topic: "手冲滤纸" }), [["手冲滤纸", "原色"]]);
});

test("The speaker's duration and value must be asserted, not supplied by a question or a comparison", () => {
  assert.deepEqual(choices("滤纸/她一直喜欢漂白，而我用原色", { ...natural, cite: [1, 2] }), []);
  assert.deepEqual(choices("滤纸/她喜欢漂白的/我一般都用原色的吗？", natural), []);
  assert.deepEqual(choices("滤纸/现在还没定/我一般用原色的", natural), []);
});
