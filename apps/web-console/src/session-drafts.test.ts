import assert from "node:assert/strict";
import { test } from "node:test";
import { historyWithDrafts, type Draft } from "./client/lib/session-drafts.ts";
import { groupSessions } from "./client/lib/session-grouping.ts";
import type { SessionSummaryItem } from "./client/lib/types.ts";

const draft: Draft = {
  input: "需要\n核对  来源", attachments: [], changedAt: "2026-12-01T12:01:00Z",
  partitionId: "books", mode: "work", readOnly: true, strict: true, unsent: false,
};
const chat: SessionSummaryItem = {
  session_id: "reading", title: "读书计划", partition_id: null,
  created_at: "2026-11-30T12:00:00Z", updated_at: "2026-11-30T12:00:00Z",
  preview: "读哪几本", message_count: 2, turn_count: 1, active_tokens: 123,
  threshold_tokens: 10000, compaction_count: 0,
};

test("search sees a draft and the original chat without modifying the saved record", () => {
  const original = [chat];
  assert.equal(historyWithDrafts(original, new Map(), true), original);
  const rows = historyWithDrafts(original, new Map([["reading", draft]]), false);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.hasDraft, true);
  assert.equal(rows[0]?.title, "读书计划");
  assert.equal(rows[0]?.partition_id, "books");
  assert.equal(groupSessions(rows, { mode: "updated", query: "计划 核对 哪几本", partitions: [] }).length, 1);
  assert.equal(chat.partition_id, null);
  assert.equal(chat.preview, "读哪几本");
  assert.equal(chat.updated_at, "2026-11-30T12:00:00Z");
});

test("only new unsent drafts become temporary rows and they never expose attachment IDs or contents", () => {
  const attachment = {
    attachment_id: "private-id", file_name: "调研笔记.txt", mime: "text/plain", size_bytes: 40,
    parser_used: "text", char_count: 16, preview: "personal content", warnings: [],
    created_at: draft.changedAt, expires_at: "2026-12-01T13:01:00Z",
  };
  const drafts = new Map<string, Draft>([
    ["reading", { ...draft, unsent: true }],
    ["archived", draft],
    ["blank", { ...draft, input: "", attachments: [attachment], unsent: true }],
  ]);
  const rows = historyWithDrafts([chat], drafts, false);
  assert.equal(rows.length, 2);
  assert.ok(!rows[0]?.unsent);
  assert.equal(rows[1]?.title, attachment.file_name);
  assert.ok(rows[1]?.unsent);
  assert.doesNotMatch(JSON.stringify(rows), /private-id|personal content/);
});
