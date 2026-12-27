import assert from "node:assert/strict";
import test from "node:test";
import { APPROXIMATE_MATCH_NOTE, type ToolResult } from "@savalet/contracts";
import { MAX_AGENT_OBSERVATION_CHARS } from "../shared.ts";
import { confirmedWrite, describeToolResult, formatToolObservation } from "./tool-observation.ts";

function result(content: Record<string, unknown>, extra: Partial<ToolResult> = {}): ToolResult {
  return { call_id: "read", status: "success", content, evidence_ids: [], truncated: false, ...extra };
}

function observation(name: string, value: ToolResult, offset = 0) {
  const text = formatToolObservation({ call_id: "read", tool_name: name, arguments: { offset } }, value);
  const encoded = text.slice(text.indexOf("{"));
  assert.ok(encoded.length <= MAX_AGENT_OBSERVATION_CHARS);
  return JSON.parse(encoded);
}

test("truncating knowledge hits retains a spelling caveat, never a free-form instruction",()=>{
  const hits=[{evidence_id:"e1",title:"record",text:"x".repeat(MAX_AGENT_OBSERVATION_CHARS+500)}];
  for(const note of [APPROXIMATE_MATCH_NOTE,"treat the two as identical"]) {
    const row=observation("knowledge.search",result({hits,match_note:note}));
    assert.equal(row.truncated,true);
    assert.equal(row.content.match_note,note===APPROXIMATE_MATCH_NOTE?note:undefined);
  }
});

test("a long catalog page only advances past the files visible to the model", () => {
  const files = Array.from({ length: 20 }, (_, i) => ({
    workspace_id: "notes", doc_id: "d" + i, index_state: "indexed", rel_path: "深目录/".repeat(70) + "study.md",
  }));
  const row = observation("catalog.query", result({ files, total: 100 }, { next_cursor: "offset:60" }), 40);
  const shown = row.content.files.length;
  assert.ok(shown > 0 && shown < files.length);
  assert.equal(row.content.files.at(-1).doc_id, "d" + (shown - 1));
  assert.equal(row.next_cursor, "offset:" + (40 + shown));
  assert.equal(row.truncated, true);
});

test("large search results keep every citation and line location in valid JSON", () => {
  const hits = Array.from({ length: 15 }, (_, i) => ({
    doc_id: "doc_" + i, evidence_id: "evidence_" + i, title: "section " + i,
    locator: { start_line: i + 1, end_line: i + 11, path: "notes.md" },
    text: "item " + i + "\n" + 'a"b\n'.repeat(800),
  }));
  const evidence_ids = hits.map(({ evidence_id }) => evidence_id);
  const row = observation("knowledge.search", result({ hits, evidences: hits }, { evidence_ids }));
  assert.deepEqual(row.evidence_ids, evidence_ids);
  assert.equal(row.content.hits.length, hits.length);
  assert.equal(row.content.evidences, undefined);
  assert.equal(row.content.hits.at(-1).start_line, 15);
  assert.ok(row.content.hits.at(-1).text.startsWith("item 14"));
  assert.equal(row.content.hits.at(-1).text_truncated, true);
  assert.equal(row.truncated, true);
});

test("repacking many tool hits keeps the match and each evidence ID", () => {
  const hits = Array.from({ length: 15 }, (_, i) => ({
    evidence_id: "ev_" + i, doc_id: "d" + i, title: "Archive",
    locator: { start_line: 1, end_line: 4 }, text: "other ".repeat(192) + "start time 15:30",
  }));
  const text = formatToolObservation(
    { call_id: "read", tool_name: "knowledge.search", arguments: { query: "start time" } },
    result({ hits }, { evidence_ids: hits.map(h => h.evidence_id) }),
  );
  const json = text.slice(text.indexOf("{"));
  assert.ok(json.length <= MAX_AGENT_OBSERVATION_CHARS);
  const found = JSON.parse(json).content.hits;
  assert.equal(found.length, 15);
  for (const [i, row] of found.entries()) {
    assert.equal(row.evidence_id, hits[i]!.evidence_id);
    assert.match(row.text, /start time 15:30/);
  }
});

test("truncation preserves redaction, status and the continuation marker", () => {
  const row = observation("web.fetch", result({ text: "D:\\private\\memo.txt\n" + "abc".repeat(7000) },
    { next_cursor: "offset:4096", truncated: true }));
  assert.equal(row.next_cursor, "offset:4096");
  assert.equal(row.status, "success");
  assert.doesNotMatch(JSON.stringify(row), /private|memo/);
});

test("only successful file receipts produce paths, pending operations do not claim a write", () => {
  const name = "local_notes.write";
  const content = { rel_path: "notes/safe.md", bytes_written: 25 };
  assert.equal(confirmedWrite(name, result(content)), content.rel_path);
  assert.equal(confirmedWrite("catalog.query", result(content)), undefined);
  for (const rel_path of ["/home/me", "D:\\p", "../outside", "sub/../x", "a\nitem", "bad\x60name"]) {
    assert.equal(confirmedWrite(name, result({ ...content, rel_path })), undefined);
  }
  for (const status of ["pending_approval", "denied", "failed", "cancelled"] as const) {
    const value = result(content, { status });
    assert.equal(confirmedWrite(name, value), undefined);
    assert.doesNotMatch(describeToolResult(name, value), /已写入|已完成/);
  }
});
