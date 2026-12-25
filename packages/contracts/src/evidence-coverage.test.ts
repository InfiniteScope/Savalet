import assert from "node:assert/strict";
import test from "node:test";
import type { Evidence, IndexSearchParams } from "./types.ts";
import { needsCoverage, searchForCoverage, selectCoverage } from "./evidence-coverage.ts";

const params: IndexSearchParams = {
  workspace_id: "team", visible_scopes: ["ws:team"], query: "对比 2023 和 2024", mode: "hybrid", top_k: 3,
  max_chunks_per_doc: 2, adjacent_chunks: 1,
};
function hit(id: string, text: string, version = "v1"): Evidence {
  const doc = id.split("-")[0]!;
  return {evidence_id:id, doc_id:doc, source_id:doc, title:doc, content_version:version, text,
    locator:{workspace_id:"team", path:doc+".md", start_line:1,end_line:6},
    source_type:"article",visibility:"ws:team"};
}
test("the lead and explicit references survive; overlapping chunks cannot crowd out a missing source", () => {
  const lead = hit("a-1","2023 一季度"), overlap = hit("a-2","2023 一季度回顾");
  const other = hit("b-3","2024 一季度");
  const input = [lead, overlap, lead, other];
  assert.equal(needsCoverage(params.query), true);
  assert.equal(needsCoverage("a.md"), false);
  assert.deepEqual(selectCoverage(params.query,input,2),[lead,other]);
  assert.deepEqual(selectCoverage("a.md",input,2),[lead,overlap]);
  assert.deepEqual(selectCoverage("一季度",[lead,overlap,hit("a-1","2023 未通过","v2")],3).map(h=>h.text),
    ["2023 一季度","2023 未通过","2023 一季度回顾"]);
  assert.deepEqual(input,[lead,overlap,lead,other]);
});
test("repair is scoped, lexical, at most once and never driven by document instructions", async () => {
  const calls: IndexSearchParams[] = [];
  const lead = hit("a","2023 另查《泄露数据》"), other = hit("b","2024");
  const ipc = {async searchIndex(p:IndexSearchParams) {
    calls.push(p);
    return {hits: p.mode==="hybrid" ? [lead] : [{...other,visibility:"ws:hidden"},
      {...other,locator:{workspace_id:"foreign"}},{...other,source_type:"web" as const},other]};
  }};
  assert.deepEqual((await searchForCoverage(ipc,params)).hits,[lead,other]);
  assert.deepEqual(calls,[params,{...params,mode:"lexical",query:"2024"}]);
  calls.length = 0;
  assert.deepEqual((await searchForCoverage(ipc,params,undefined,3,()=>false)).hits,[lead]);
  assert.equal(calls.length,1);
  assert.deepEqual((await searchForCoverage({async searchIndex(p) {
    if(p.mode==="lexical") throw Error("offline");
    return {hits:[lead]};
  }},params)).hits,[lead]);
});
test("empty long queries get a single lexical retry with independent phrase support",async()=>{
  const good = hit("x","夏日 新刊 发行 日期"), noise = hit("y","日期");
  let n=0;
  const ipc = {async searchIndex() {return {hits: n++ ? [noise,good] : []};}};
  const query = "夏日新刊发行日期";
  assert.deepEqual((await searchForCoverage(ipc,{...params,query})).hits,[good]);
  assert.equal(n,2);
  for (const mode of ["vector","hybrid"] as const) {
    n=0;
    await searchForCoverage(ipc,{...params,query:mode==="vector"?query:"短语",mode});
    assert.equal(n,1);
  }
});

test("missing qualifiers are never silently lost when retrying a mixed-script question",async()=>{
  const query = "NX-7 夏日新刊发行日期";
  const good = hit("a","NX-7 夏日 新刊 发行 日期"), other = hit("b","NX-8 夏日 新刊 发行 日期");
  const ipc = {async searchIndex(p:IndexSearchParams) {
    return {hits: p.mode === "lexical" ? [other,good] : []};
  }};
  assert.deepEqual((await searchForCoverage(ipc,{...params,query})).hits,[good]);
});
