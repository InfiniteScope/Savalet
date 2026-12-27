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

test("a spoken request with repeated archive references collects line-addressable sections from distinct originals", async () => {
  const query = "参考往年报告给我写一份物管报告的提纲。用往年的样本说明年份、标题和要点，200 字以内。";
  const template = sample(2024);
  template.locator.path = "物管/2024《物流管理》报告模板.md";
  const duplicate = sample(2022, "物流管理", "copy");
  duplicate.locator.path = "备份/" + duplicate.locator.path;
  const { ipc, calls } = source(annual, [template, unrelated, ...annual, duplicate].map(record));
  const reads: Array<[string, number | undefined]> = [];
  ipc.sliceDocument = async p => {
    const hit = annual.find(h => h.doc_id === p.doc_id)!;
    assert.deepEqual(p.visible_scopes, [scope]);
    assert.equal(p.workspace_id, params.workspace_id);
    reads.push([p.doc_id, p.start_line]);
    const total = hit === annual[2] ? 201 : 200;
    const text = p.start_line === 1
      ? "2023 年度报告\n季度\t第一季度\t第二季度\t第三季度\t第四季度\t年度总计\t\t一、进展\n二、规划\npassword=private-content\n" + "\n".repeat(196)
      : "三、预算";
    return {
      evidence: { ...hit, text, locator: { ...hit.locator, start_line: p.start_line, end_line: p.end_line } },
      total_lines: total, truncated: total > (p.end_line ?? 0),
    };
  };
  const hits = await searchContextEvidence(ipc, { ...params, query }, 4, () => true, s => s === scope);
  assert.deepEqual(calls, ["catalog:物管"]);
  assert.deepEqual(reads, [[annual[2]!.doc_id, 1], [annual[2]!.doc_id, 201], [annual[1]!.doc_id, 1], [annual[0]!.doc_id, 1]]);
  assert.match(hits[0]!.text, /L2 一、进展\nL3 二、规划/u);
  assert.equal(hits[1]!.text, "L201 三、预算");
  assert.doesNotMatch(hits.map(h => h.text).join("\n"), /private-content/);
  const fallback = await searchContextEvidence(ipc, { ...params, query }, 4, () => true, () => false);
  assert.equal(reads.length, 4);
  assert.deepEqual(fallback, annual);
});

test("cancelling during a series read stops later documents and ordinary search fallback", async () => {
  const query = "参考往年报告给我写一份物管报告的提纲。用往年的样本说明年份、标题和要点，200 字以内。";
  const { ipc, calls } = source(annual, annual.map(record));
  const controller = new AbortController();
  let slices = 0;
  ipc.sliceDocument = async () => {
    slices++;
    controller.abort();
    throw new Error("cancelled slice");
  };
  await assert.rejects(searchContextEvidence(ipc, { ...params, query }, 4, () => true,
    s => s === scope, undefined, controller.signal), { name: "AbortError" });
  assert.equal(slices, 1);
  assert.deepEqual(calls, ["catalog:物管"]);
});

test("unspaced verbs are disambiguated by authorised catalogue evidence, preserving exact names", async () => {
  for (const [name, topic, expected] of [
    ["物流管理", "拟物管", ["拟物管", "物管"]],
    ["财务预算", "起草财务预算", ["起草财务预算", "财务预算"]],
    ["写作方法", "写作方法", ["写作方法"]],
  ] as const) {
    const docs = [sample(2021, name), sample(2022, name), sample(2023, name)];
    const { ipc, calls } = source(docs, docs.map(record));
    let checks = 0;
    const hits = await searchContextEvidence(ipc, {
      ...params, query: "照往年报告" + topic + "报告提纲，年份、标题和要点",
    }, 3, () => { checks++; return true; });
    assert.deepEqual(hits.map(h => h.doc_id), docs.map(h => h.doc_id));
    assert.deepEqual(calls.filter(c => c.startsWith("catalog:")), expected.map(label => "catalog:" + label));
    assert.equal(checks, expected.length);
  }
});

test("brief windows honor the retrieval flags and join neighbors before removing sensitive text", async () => {
  const ipc = createMockSavaletdClient();
  const hit = sample(2022);
  ipc.searchIndex = async p => {
    assert.equal(p.parent_child_enabled, true);
    assert.equal(p.adjacent_chunks, 1);
    assert.equal("preference_embedding_enabled" in p, false);
    return { hits: [{ ...hit, context_before: "前文\nBearer", text: "example-private-value\n物流管理", context_after: "附录" }] };
  };
  const brief = await buildContextBrief({
    ipc, allowed_scopes: [scope], retrieval: { parent_child_enabled: true, adjacent_chunks: 1, preference_embedding_enabled: true },
  }, { query: "物流管理" });
  assert.match(brief.rendered_markdown, /相邻前文[\s\S]+物流管理[\s\S]+相邻后文/u);
  assert.doesNotMatch(JSON.stringify(brief), /example-private-value/);
});

test("unknown follow-up wording is checked against the catalogue instead of displacing the subject", async () => {
  const { ipc, calls } = source(annual, [...annual, unrelated].map(record));
  const base = "参考历年物管报告提纲，";
  const result = await searchContextEvidence(ipc, {
    ...params, query: base + "比照往年报告的标题、章节和要点",
  }, 3, () => true);
  assert.deepEqual(result, annual);
  assert.ok(calls.includes("catalog:比照"));
  const two = await searchContextEvidence(ipc, {
    ...params, query: base + "采购报告也要列出标题和要点",
  }, 3, () => true);
  assert.deepEqual(two, [unrelated]);
});

test("length requirements are independent of field separators and never remove an explicit year", async () => {
  for (const [sep, size] of [[" ", "180字以内"], ["\n", "最多 240 个字"], ["，", "限 2000 字"], ["；", "≤320字符"]] as const) {
    const { ipc } = source();
    const query = ["照往年报告拟物管报告提纲", "年份", "标题", "要点", size].join(sep);
    assert.deepEqual(await searchContextEvidence(ipc, { ...params, query }, 3, () => true), annual);
    const pinned = await searchContextEvidence(ipc, { ...params, query: query + sep + "2022年" }, 3, () => true);
    assert.deepEqual(pinned, [unrelated]);
  }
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
