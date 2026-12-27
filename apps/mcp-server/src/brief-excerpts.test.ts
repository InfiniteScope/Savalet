import assert from "node:assert/strict";
import test from "node:test";
import { createMockSavaletdClient, type Evidence } from "@savalet/contracts";
import { focusExcerpt } from "@savalet/policy-core";
import { buildContextBrief } from "./brief.ts";
import { layoutBriefExcerpts } from "./brief-excerpts.ts";

function source(id: number, text: string, scope = "ws:archive"): Evidence {
  return {
    evidence_id: "ref_" + id, doc_id: "doc_" + id, source_type: "note", source_id: "note_" + id,
    title: "Catalog-" + id, text, score: 0.9, visibility: scope, content_version: "v1",
    locator: { path: "records/Catalog-" + id + ".md", start_line: 20, end_line: 36 },
  };
}

async function brief(query: string, hits: Evidence[], max_chars?: number) {
  const ipc = createMockSavaletdClient({ files: [], changes: [], evidences: [] });
  ipc.searchIndex = async () => ({ hits });
  return buildContextBrief({ ipc, allowed_scopes: ["ws:archive", "ws:extras"] }, { query, max_chars });
}

test("compact briefs spend repeated heading space on the source, keeping the complete read locator", async () => {
  const hits = Array.from({ length: 5 }, (_, i) => source(i, "archived data\n".repeat(140) + "calibration schedule = quarterly"));
  const result = await brief("calibration schedule", hits);
  const manual = await brief("calibration schedule", hits, 2600);
  assert.equal(result.evidences.length, 5);
  assert.ok(result.truncated && result.rendered_markdown.length <= 2600);
  assert.match(result.rendered_markdown, /ws:archive/);
  assert.match(manual.rendered_markdown, /score=0\.90/);
  for (const [i, item] of result.evidences.entries()) {
    const original = hits[i]!;
    assert.equal(item.score, original.score);
    assert.equal(item.title, original.title);
    assert.equal(item.doc_id, original.doc_id);
    assert.deepEqual(item.locator, original.locator);
    assert.ok(result.rendered_markdown.includes("doc_id=" + item.doc_id));
    assert.ok(result.rendered_markdown.includes(original.locator.path + ":L20-L36"));
    assert.ok(result.rendered_markdown.includes(item.excerpt));
    assert.ok(item.excerpt.length >= 96);
    assert.match(item.excerpt, /calibration schedule = quarterly/);
  }
  assert.ok(result.evidences[0]!.excerpt.length > manual.evidences[0]!.excerpt.length);
});

test("rare literal references count once and win over prefixes, repetitions and decimal extensions", () => {
  for (const [key, distractor] of [["AX-12", "AX-120"], ["2.4", "2.40"], ["267", "2674"]] as const) {
    const passages = [("logs " + distractor + " ").repeat(190), "logs " + "details ".repeat(250) + key + " due Friday"];
    const plans = layoutBriefExcerpts(passages, 400, 1600, false, "logs " + key, 550);
    assert.ok(plans[1]!.budget > plans[0]!.budget);
    assert.ok(plans[1]!.excerpt?.includes(key + " due Friday"));
    assert.ok(plans.every(x => x.budget >= 200));
  }
});

test("long paths or small explicit budgets keep quotations and all structured read locators", async () => {
  for (const [levels, max] of [[2, 500], [65, undefined], [65, 400]] as const) {
    const hits = Array.from({ length: 5 }, (_, i) => {
      const item = source(i, "春季活动申报截至五月十日。活动编号 Q-" + i);
      item.doc_id = "d_" + String(i).padStart(24, "0");
      item.locator.path = "资料归档🧭分组/".repeat(levels) + "活动登记表.md";
      return item;
    });
    const result = await brief("春季活动", hits, max);
    assert.equal(result.evidences.length, hits.length);
    assert.ok(result.truncated);
    assert.ok(result.rendered_markdown.length <= (max ?? 2600));
    for (const item of result.evidences) {
      const original = hits.find(hit => hit.doc_id === item.doc_id)!;
      assert.deepEqual(item.locator, original.locator);
      assert.equal(item.visibility, original.visibility);
      assert.equal(item.title, original.title);
      assert.ok(item.excerpt.includes("五月十日"));
      assert.ok(result.rendered_markdown.includes(item.excerpt));
      assert.ok(result.rendered_markdown.includes("doc_id=" + original.doc_id));
    }
  }
});

test("the minimum budget preserves quotes or an explicit miss ahead of the echoed query", async () => {
  const query = "照片🧭".repeat(124);
  const empty = await brief(query, [], 400);
  assert.ok(empty.rendered_markdown.length <= 400);
  assert.match(empty.rendered_markdown, /无匹配证据/);
  assert.equal(empty.query, query);
  const hits = Array.from({ length: 5 }, (_, i) => {
    const item = source(i, "照片🧭".repeat(120));
    item.doc_id = "d_" + String(i).padStart(96, "0");
    return item;
  });
  const result = await brief(query, hits, 400);
  assert.ok(result.truncated);
  assert.equal(result.evidences.length, hits.length);
  assert.ok(result.rendered_markdown.length <= 400);
  assert.ok(result.rendered_markdown.isWellFormed());
  for (const item of result.evidences) {
    assert.ok(item.excerpt && item.excerpt.isWellFormed());
    assert.ok(result.rendered_markdown.includes(item.excerpt));
    assert.ok(hits.some(hit => hit.doc_id === item.doc_id));
  }
});

test("finish a short relevant passage without reducing the other sources to empty quotes", () => {
  const passages = ["风向 南风".repeat(400), "风向".repeat(115), "雨量".repeat(500)];
  const plans = layoutBriefExcerpts(passages, 600, 1600, false, "风向 南风", 645);
  assert.equal(plans[1]!.budget, passages[1]!.length);
  assert.ok(plans.every(x => x.budget >= 200));
  assert.ok(plans.reduce((sum, item) => sum + item.budget, 0) <= 645);
});

test("a literal at the final character keeps its full suffix when extra space reveals a second term", () => {
  const text = "🧭".repeat(300) + "guide " + "x".repeat(162) + " AX-12";
  const [plan] = layoutBriefExcerpts([text], 140, 1600, false, "guide AX-12", 200);
  assert.match(plan!.excerpt!, /guide .* AX-12$/);
});

test("default clipping never crosses permissions, drops a source scope or exposes a secret from nearby lines", async () => {
  const sample = "申请表中出现 sk-abcdefghijklmnop。".repeat(100);
  const sources = [source(1, sample + "采购单 5243"), source(2, "采购单 5243\n" + sample, "ws:extras"),
    { ...source(3, "采购单 5243"), context_before: sample, context_after: sample },
    source(4, "采购单 5243 unauthorized text", "ws:other")];
  const result = await brief("采购单 5243", sources);
  assert.equal(result.evidences.length, 3);
  assert.doesNotMatch(JSON.stringify(result), /abcdefghijklmnop|unauthorized text|ws:other/);
  for (const item of result.evidences) {
    assert.ok(result.rendered_markdown.includes(item.visibility));
    assert.match(item.excerpt, /采购单 5243/);
  }
});

test("bounded contiguous windows preserve non-BMP characters and explicit character budgets", () => {
  const text = "🌊🌊".repeat(410) + "wind 71 km/h 渔船返港" + "🪵".repeat(660);
  for (const limit of [0, 1, 4, 89, 256, 300, 999, 1600]) {
    const [plan] = layoutBriefExcerpts([text], limit, 1600, true, "wind 渔船", limit + 37);
    const quote = plan!.excerpt ?? focusExcerpt(text, "wind 渔船", plan!.budget).text;
    assert.ok(quote.length <= plan!.budget && plan!.budget <= Math.min(1600, limit + 37));
    assert.ok(quote.isWellFormed());
    assert.ok(text.includes(quote.replace(/^…|…$/g, "")));
    if (limit > 64) assert.match(quote, /wind 71 km\/h 渔船返港/);
  }
  const [explicit] = layoutBriefExcerpts([text], 400, 1600, false, "wind", 400);
  assert.deepEqual(explicit, { budget: 400, excerpt: undefined });
});
