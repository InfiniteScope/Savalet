import assert from "node:assert/strict";
import test from "node:test";
import { interestDaysLeft, isLegacyQuestion, matchesProfileFilter, preferenceSource, profileTab, selectedEntries, selectedSuggestions } from "./client/lib/profile-browser.ts";
import type { ProfileEntry } from "./client/lib/types.ts";

const suggestion: ProfileEntry = {
  entry_id: "first", category: "communication", scope: "global", key: "explanation_style",
  value: "先举个例子，再解释公式。", label: "讲解方式", status: "draft", origin: "inferred",
  evidence: { source_session_id: "agent:codex", excerpt: "本人明确表达的偏好" },
};

test("the profile separates active preferences, private context, unreviewed proposals and ignored entries", () => {
  const note: ProfileEntry = { ...suggestion, evidence: { source_session_id: "knowledge_synthesis" } };
  assert.equal(profileTab(suggestion), "draft");
  assert.equal(profileTab(note), "draft");
  assert.equal(profileTab({ ...note, status: "rejected" }), "ignored");
  assert.equal(profileTab({ ...note, status: "active" }), "context");
  assert.equal(profileTab({ ...note, status: "active", pinned: true }), "active");
  assert.equal(profileTab({ ...note, status: "active", origin: "explicit" }), "active");
  assert.equal(profileTab({ ...suggestion, status: "active" }), "active");
});

test("expired interests stay visible in context until pinned", () => {
  const seen = new Date("2025-09-29T00:00:00.000Z");
  const old: ProfileEntry = { ...suggestion, status: "active", category: "interest", key: "interest_recent_demo",
    last_seen_at: seen.toISOString() };
  const expiry = seen.getTime() + 30 * 86_400_000;
  assert.equal(interestDaysLeft(old, expiry - 1), 1);
  assert.equal(interestDaysLeft(old, expiry), 0);
  assert.equal(profileTab({ ...old, last_seen_at: "missing" }), "context");
  assert.equal(profileTab({ ...old, pinned: true }), "active");
});

test("source filters use safe client names and never expose conversation identifiers", () => {
  const label = (source_session_id: string) => preferenceSource({ ...suggestion, evidence: { source_session_id } });
  assert.equal(label("agent:codex").label, "Codex");
  assert.equal(label("agent:opencode").label, "OpenCode");
  assert.equal(label("agent:dsh").label, "DSH");
  assert.equal(label("agent:/private/session").label, "外部 Agent");
  assert.equal(label("/private/session").label, "自动归纳");
  assert.equal(label("knowledge_synthesis").label, "知识库");
  assert.equal(label("conversation_synthesis").label, "对话归纳");
  assert.equal(label("manual_webui").label, "手动设定");
  assert.equal(preferenceSource(suggestion, true).key, preferenceSource(suggestion, false).key);
});

test("source, category, scope and search compose without sending topic-specific global interests into unrelated previews", () => {
  const filters = { source: preferenceSource(suggestion).key, category: "communication", scope: "domain:writing", search: "讲解" };
  const labels = { scope: "全局通用", category: "回答风格", en: false };
  assert.equal(matchesProfileFilter(suggestion, filters, labels), true);
  assert.equal(matchesProfileFilter(suggestion, { ...filters, search: " codeX  " }, labels), true);
  assert.equal(matchesProfileFilter(suggestion, { ...filters, search: "公式" }, labels), true);
  assert.equal(matchesProfileFilter(suggestion, { ...filters, search: "本人" }, labels), false);
  assert.equal(matchesProfileFilter(suggestion, { ...filters, category: "workflow" }, labels), false);
  assert.equal(matchesProfileFilter(suggestion, { ...filters, source: "manual" }, labels), false);
  assert.equal(matchesProfileFilter({ ...suggestion, scope: "ws:notes" }, filters, labels), false);
  const interest: ProfileEntry = { ...suggestion, category: "interest" };
  assert.equal(matchesProfileFilter(interest, { ...filters, category: "" }, labels), false);
  assert.equal(matchesProfileFilter({ ...interest, pinned: true }, { ...filters, category: "" }, labels), true);
});

test("legacy cleanup leaves meaningful instructions, manual entries and hidden selections alone", () => {
  const old: ProfileEntry = {
    ...suggestion, key: "communication_e0bd91", status: "active", evidence: { source_session_id: "legacy" },
    value: "影响信噪比的因素有哪些？",
  };
  assert.equal(isLegacyQuestion(old), true);
  for (const value of [
    "讲概念时，先告诉我怎么做，再举例说明",
    "解释日程调整时，先说如何解决时间冲突",
    "以后介绍术语时，请先解释它是什么？",
  ]) assert.equal(isLegacyQuestion({ ...old, value }), false);
  assert.equal(isLegacyQuestion({ ...old, pinned: true }), false);
  assert.equal(isLegacyQuestion({ ...old, origin: "explicit" }), false);
  assert.equal(isLegacyQuestion({ ...old, evidence: { source_session_id: "agent:codex" } }), false);
  const selection = new Map([[old.entry_id, old]]);
  assert.deepEqual(selectedEntries([old], selection), [old.entry_id]);
  assert.deepEqual(selectedEntries([], selection), []);
  assert.deepEqual(selectedEntries([{ ...old, value: "different" }], selection), []);
});

test("bulk review targets only selected visible suggestions, excluding stale, changed and newly arrived entries", () => {
  const selected = new Map([[suggestion.entry_id, suggestion]]);
  assert.deepEqual(selectedSuggestions([suggestion, { ...suggestion, entry_id: "new" }], selected), [suggestion.entry_id]);
  assert.deepEqual(selectedSuggestions([], selected), []);
  for (const patch of [
    { value: "changed" }, { scope: "ws:new" }, { supersedes_entry_id: "old" }, { updated_at: "new" },
    { category: "constraint" }, { status: "active" }, { status: "rejected" },
    { evidence: { source_session_id: "agent:opencode" } },
  ] as const) {
    assert.deepEqual(selectedSuggestions([{ ...suggestion, ...patch }], selected), []);
  }
});
