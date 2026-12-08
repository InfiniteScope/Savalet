import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createChatFeedbackStore, type ChatFeedbackItem } from "./feedback-store.ts";

const INPUT = {
  session_id: "session_1", message_id: "msg_a", reason: "missed_retrieval",
  note: "Try the indexing notes", query: "how was indexing tuned?", evidence_ids: ["ev_a"],
  routed_to: "recall_miss",
} satisfies Omit<ChatFeedbackItem, "feedback_id" | "created_at">;

test("feedback defaults to a separate in-memory store under Node tests", (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "savalet-feedback-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const first = createChatFeedbackStore({ data_dir: dataDir });
  const item = first.add(INPUT);
  item.evidence_ids.push("ev_forged");
  assert.deepEqual(first.list()[0]?.evidence_ids, ["ev_a"]);
  assert.deepEqual(createChatFeedbackStore({ data_dir: dataDir }).list(), []);
  assert.equal(existsSync(join(dataDir, "chat-feedback.json")), false);
});

test("feedback persists through reload, filters by reason and counts successful routes", (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "savalet-feedback-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const path = join(dataDir, "nested", "feedback.json");
  const time = new Date("2026-12-08T01:00:00Z");
  const options = { data_dir: dataDir, storage_path: path, now: () => time };
  const first = createChatFeedbackStore(options);
  const miss = first.add(INPUT);
  const correction = first.add({
    ...INPUT, reason: "outdated_source", routed_to: "annotation",
    doc_id: "d", rel_path: "notes/index.md", routed_id: "ann_1",
  });
  first.add({ ...INPUT, reason: "wrong_understanding", routed_to: "annotation" });
  first.add({ ...INPUT, reason: "style_or_term", routed_to: "profile", routed_id: "up_1" });
  assert.equal(miss.created_at, time.toISOString());
  assert.notEqual(miss.feedback_id, correction.feedback_id);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).length, 4);

  const reopened = createChatFeedbackStore(options);
  assert.deepEqual(reopened.list("missed_retrieval"), [miss]);
  assert.equal(reopened.list()[0]?.routed_id, "up_1");
  assert.deepEqual(reopened.stats(), { total: 4, missed_retrieval: 1, annotation_created: 1, profile_drafted: 1 });
  assert.equal(reopened.remove(correction.feedback_id, "missed_retrieval"), false);
  assert.equal(reopened.remove(miss.feedback_id), true);
  assert.equal(reopened.remove(miss.feedback_id), false);
  assert.deepEqual(createChatFeedbackStore(options).list("missed_retrieval"), []);
});

test("a failed feedback write leaves the in-memory list unchanged", (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "savalet-feedback-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const storagePath = join(dataDir, "feedback.json");
  const store = createChatFeedbackStore({ data_dir: dataDir, storage_path: storagePath });
  assert.deepEqual(store.list(), []);
  mkdirSync(storagePath);
  assert.throws(() => store.add(INPUT));
  assert.deepEqual(store.list(), []);
});
