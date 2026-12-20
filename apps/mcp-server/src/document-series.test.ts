import assert from "node:assert/strict";
import test from "node:test";
import { createMockSavaletdClient, type Evidence, type FileRecord } from "@savalet/contracts";
import { AuditTrail } from "@savalet/policy-core";
import { buildContextBrief, searchContextEvidence } from "./brief.ts";

const scope = "ws:reports";
const params = { visible_scopes: [scope], workspace_id: "ws_reports", mode: "hybrid" as const, query: "物管 历年报告" };

function sample(year: number, name = "物流管理", id = name + year): Evidence {
  return {
    evidence_id: "ev" + id, doc_id: "doc" + id, source_type: "note", source_id: id,
    title: "Annual", text: name + "年度报告", content_version: id, visibility: scope,
    locator: { workspace_id: "ws_reports", path: "物管+采购/" + (name === "采购" ? "采购" : "物管") +
      "/" + year + "《" + name + "》报告.md", start_line: 1 },
  };
}

function record(hit: Evidence): FileRecord {
  return {
    file_id: hit.source_id, doc_id: hit.doc_id, workspace_id: hit.locator.workspace_id!,
    rel_path: hit.locator.path!, mime: "text/markdown", size_bytes: 2000, content_hash: hit.content_version,
    processing_depth: "deep-index", visibility: hit.visibility, index_state: "indexed",
    source_updated_at: null, indexed_at: null, error_message: null,
  };
}

const unrelated = sample(2017, "采购");
const annual = [sample(2021), sample(2022), sample(2023)];

function source(hits = annual, files = annual.map(record)) {
  const ipc = createMockSavaletdClient();
  const calls: string[] = [];
  ipc.listCatalog = async p => {
    calls.push("catalog:" + p.filters?.name_contains);
    assert.deepEqual(p.visible_scopes, params.visible_scopes);
    assert.equal(p.workspace_id, params.workspace_id);
    return { files, total: files.length };
  };
  ipc.searchIndex = async p => {
    calls.push(p.mode + ":" + p.query);
    assert.deepEqual(p.visible_scopes, params.visible_scopes);
    assert.equal(p.workspace_id, params.workspace_id);
    return { hits: p.mode === "lexical" ? hits : [unrelated] };
  };
  return { ipc, calls };
}

test("archive expansion uses only permitted catalogue names and one lexical search across years", async () => {
  const extra = sample(2021, "物流管理", "addendum");
  extra.locator.path = "物管/2021《物流管理》报告附录.md";
  const wrong = sample(2019);
  wrong.locator.workspace_id = "ws_other";
  const { ipc, calls } = source([
    { ...sample(2018), visibility: "owner-private" }, wrong, unrelated, annual[0]!, extra,
    { ...sample(2025), source_type: "web" }, ...annual,
  ]);
  const audit = new AuditTrail();
  const brief = await buildContextBrief({ ipc, allowed_scopes: [scope], audit }, {
    query: params.query, workspace_id: params.workspace_id, max_evidence: 3,
  });
  assert.deepEqual(brief.evidences.map(h => h.doc_id), annual.map(h => h.doc_id));
  assert.deepEqual(audit.snapshot().map(e => e.action), ["knowledge.search", "catalog.read"]);
  assert.deepEqual(calls, ["hybrid:物管 历年报告", "catalog:物管", "lexical:物流管理 报告"]);
  assert.doesNotMatch(brief.rendered_markdown, /2017|2018|2019|2025/);
  const full = await searchContextEvidence(ipc, {
    ...params, query: "物流管理 物管 历年报告 调研提纲",
  }, 3, () => true);
  assert.deepEqual(full.map(h => h.doc_id), annual.map(h => h.doc_id));
  const formatted = await searchContextEvidence(ipc, {
    ...params, query: "参考往年的物管报告拟个提纲，只列标题和要点，200 字以内",
  }, 3, () => true);
  assert.deepEqual(formatted.map(h => h.doc_id), annual.map(h => h.doc_id));
});

test("a permission refusal, missing catalogue, ambiguous alias or a single year preserves the ordinary result", async () => {
  const denied = source();
  const noAccess = await searchContextEvidence(denied.ipc, params, 5, () => false);
  assert.deepEqual(noAccess, [unrelated]);
  assert.deepEqual(denied.calls, ["hybrid:物管 历年报告"]);
  const offline = source();
  offline.ipc.listCatalog = async () => { throw new Error("offline"); };
  const ambiguous = source(annual, annual.concat([sample(2011, "物业管理"), sample(2012, "物业管理"), sample(2013, "物业管理")]).map(record));
  const hidden = source(annual, annual.map(h => ({ ...record(h), visibility: "ws:other" })));
  const oneYear = source([sample(2020), sample(2020)]);
  for (const { ipc } of [offline, ambiguous, hidden, oneYear]) {
    assert.deepEqual(await searchContextEvidence(ipc, params, 5, () => true), [unrelated]);
  }
  assert.equal(ambiguous.calls.length, 2);
  assert.equal(hidden.calls.length, 2);
});

test("narrow, unrelated and vector queries never spend a catalogue call", async () => {
  for (const query of ["物管报告", "物管 历年报告 2021", "物管和采购往年报告", "不要参考往年报告", "《物管历年报告》", "历年报告 预算 采购"]) {
    const { ipc, calls } = source();
    await searchContextEvidence(ipc, { ...params, query }, 5, () => true);
    assert.equal(calls.length, 1, query);
  }
  const { ipc, calls } = source();
  await searchContextEvidence(ipc, { ...params, mode: "vector" }, 5, () => true);
  assert.equal(calls.length, 1);
});
