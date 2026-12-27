import assert from "node:assert/strict";
import test from "node:test";
import type { Evidence } from "@savalet/contracts";
import { evidenceWindow, MAX_PROMPT_EVIDENCE_CHARS } from "./evidence-window.ts";
import { formatEvidenceForPrompt, formatEvidenceList } from "./shared.ts";

const passage: Evidence = {
  evidence_id: "ev_window", doc_id: "doc_a", source_id: "notes", source_type: "note",
  title: "记录", text: "命中内容", locator: { path: "readme.md", start_line: 4, end_line: 5 },
  context_start_line: 1, context_end_line: 10, content_version: "v1", visibility: "ws:notes",
};

test("a long lead-in cannot crowd out the answer, and the nearest neighbors share what remains", () => {
  const evidence = {
    ...passage, text: "定义在这里\n" + "正文".repeat(890) + "同步周期为每周三。",
    context_before: "最早的段落" + "甲".repeat(2400) + "最接近的前文",
    context_after: "最接近的后文" + "乙".repeat(2400) + "最后的段落",
  };
  const rendered = evidenceWindow(evidence, "同步周期");
  assert.ok(rendered.text.includes(evidence.text));
  assert.match(rendered.text, /最接近的前文/);
  assert.match(rendered.text, /最接近的后文/);
  assert.doesNotMatch(rendered.text, /最早的段落|最后的段落/);
  assert.ok(rendered.text.length <= MAX_PROMPT_EVIDENCE_CHARS);
  const full = formatEvidenceForPrompt(evidence);
  assert.match(full, /\[ev_window\].*readme\.md.*L1-10/);
  assert.ok(full.includes("同步周期为每周三。"));
});

test("for an oversized passage, keep a matching identifier or phrase and cite the core lines", () => {
  const evidence = {
    ...passage, context_before: "前段", context_after: "后段",
    text: "开头无关的文字".repeat(900) + "SCHEDULE_V2 的切换条件为每月首日。" + "后续".repeat(540),
  };
  const output = formatEvidenceList([evidence], "帮我查 schedule_v2 的切换条件");
  assert.match(output, /L4-5/);
  assert.match(output, /SCHEDULE_V2 的切换条件为每月首日/);
  assert.doesNotMatch(output, /相邻前文|相邻后文/);
  assert.ok(evidenceWindow(evidence, "切换条件").text.includes("每月首日"));
  assert.ok(evidenceWindow(evidence, "").text.startsWith("开头"));
  const last = { ...passage, text: "BLUE and SKY\n" + "x".repeat(6000) + "BLUE_SKY" };
  assert.ok(evidenceWindow(last, "BLUE_SKY").text.endsWith("BLUE_SKY"));
});

test("redaction precedes cropping even for a key split across the matching and adjacent chunks", () => {
  const evidence = {
    ...passage,
    context_before: "无关".repeat(1600) + "\n-----BEGIN PRIVATE KEY-----\n",
    text: "sensitive-part\n-----END PRIVATE KEY-----\n可以引用这句",
    context_after: "private token=redact-it-entirely\n安全".repeat(120),
  };
  const output = formatEvidenceForPrompt(evidence, "可以引用");
  assert.ok(output.includes("可以引用这句"));
  assert.ok(output.includes("<redacted-secret>"));
  assert.doesNotMatch(output, /PRIVATE KEY|sensitive-part|redact-it/);
});

test("a similar identifier at the start cannot crowd out the exact record", () => {
  const text = "AB-120 retired. AB-12.2 withdrawn. " + "abc ".repeat(240) + "AB-12 approved.";
  assert.match(evidenceWindow({ ...passage, text }, "AB-12", 52).text, /AB-12 approved/);
  assert.match(evidenceWindow({ ...passage, text }, "ＡＢ-１２", 52).text, /AB-12 approved/);
});

test("all cropped bodies stay in budget and preserve UTF-16 boundaries", () => {
  for (const n of [0, 1, 8, 12, 100, 1300, 3179, 3180, 3181, 3199, 3200, 3201, 4001]) {
    for (const prefix of [0, 1, 1200, 3200]) {
      const evidence = { ...passage, context_before: "𠮷".repeat(prefix), text: "A".repeat(n), context_after: "𠮷".repeat(2200) };
      const { text } = evidenceWindow(evidence, "");
      assert.ok(text.length <= MAX_PROMPT_EVIDENCE_CHARS);
      assert.doesNotMatch(text, /[\ud800-\udfff]/u);
      if (n <= MAX_PROMPT_EVIDENCE_CHARS) assert.ok(text.includes(evidence.text));
    }
  }
  const { text } = evidenceWindow({ ...passage, text: "𠮷".repeat(2000) + "boundary-id" + "𠮷".repeat(2000) }, "boundary-id");
  assert.match(text, /boundary-id/);
  assert.doesNotMatch(text, /[\ud800-\udfff]/u);
});
