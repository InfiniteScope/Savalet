import assert from "node:assert/strict";
import test from "node:test";
import type { Evidence } from "@savalet/contracts";
import { reviewAnswer } from "./review.ts";

function passage(id:string,text:string,visibility = "ws:field"): Evidence {
  return { evidence_id:id, doc_id:id, source_id:id, source_type:"note", title:id, locator:{}, score:1,
    content_version:"r1", text, visibility };
}
const left = passage("ev_w","西馆入场时间为 09:10。");
const right = passage("ev_e","东馆入场时间为 10:30。");
const other = passage("ev_s","Help desk information and travel insurance.");
const review = (text:string, hits=[left,right,other], ids:string[]=[]) => reviewAnswer({
  text, route:"LOCAL_RAG", claimed_evidence_ids:ids, collected_evidence:hits, visible_scopes:["ws:field"],
});

test("correct citation groups independently, retaining references used elsewhere",()=>{
  const value = review("西馆入场时间为 09:10。[ev_w] [ev_s] [ev_w]\nHelp desk information and travel insurance [ev_s].");
  assert.equal(value.text,"西馆入场时间为 09:10。[ev_w]\nHelp desk information and travel insurance [ev_s].");
  assert.deepEqual(value.evidence_ids,["ev_w","ev_s"]);
  assert.deepEqual(review("西馆入场时间为 09:10 [ev_w] [ev_s]").evidence_ids,["ev_w"]);
});

test("repair only unique sentence-level swaps among previously cited sources",()=>{
  const hits = [passage("ev_a","Farm sensors use LT-800."), passage("ev_b","零件批号为 PB-37。")];
  const swapped = "Farm sensors use LT-800 [ev_b]. 零件批号为 PB-37 [ev_a]。";
  assert.equal(review(swapped,hits).text,"Farm sensors use LT-800 [ev_a]. 零件批号为 PB-37 [ev_b]。");
  const only = review("Farm sensors use LT-800 [ev_b].",hits);
  assert.doesNotMatch(only.text,/ev_a/);
  const negated = review("The device is safe [ev_b].",[
    passage("ev_a","It is false that The device is safe."),hits[1]!],["ev_a","ev_b"]);
  assert.equal(negated.text,"The device is safe [ev_b].");
  const similar = "西馆入场时间为 09:10 [ev_e]。东馆入场时间为 10:30 [ev_w]。";
  assert.equal(review(similar).text,"西馆入场时间为 09:10 [ev_w]。东馆入场时间为 10:30 [ev_e]。");
});

test("an unsupported number or direct quote cannot borrow the next sentence's evidence",()=>{
  const value = review("西馆入场时间为 09:11 [ev_w]。东馆入场时间为 10:30 [ev_e]。");
  assert.ok(value.warnings.includes("CITATION_REVIEW_PENDING"));
  assert.equal(value.text,"西馆入场时间为 09:11 [unverified-evidence]。东馆入场时间为 10:30 [ev_e]。");
  assert.deepEqual(value.evidence_ids,["ev_e"]);
  const direct = review("原文写道“春季免票入场” [ev_w]。");
  assert.ok(direct.warnings.includes("CITATION_REVIEW_PENDING"));
  assert.deepEqual(direct.evidence_ids,[]);
});

test("mixed, complementary, uncertain and non-prose evidence remains intact",()=>{
  for (const text of [
    "西馆和东馆分别在上午九点十分和十点半开放 [ev_w] [ev_e]。",
    "开门后半小时可购票 [ev_w] [ev_e]。",
    "~~~\n西馆入场时间为 08:11 [ev_w]\n~~~",
    "> 西馆入场时间为 08:11 [ev_w]",
    "代码 \x60西馆入场时间为 08:11 [ev_w]\x60",
    "西馆入场时间为 08:11 [ev_w](docs)",
    "西馆入场时间为 08:11？ [ev_w]",
    "Help desk information and travel insurance. 西馆入场时间为 09:10 [ev_s] [ev_w]。",
    "西馆入场时间为 08:11 [ev_w] [ev_e]。",
  ]) assert.equal(review(text).text,text,text);
  assert.equal(review("西馆入场时间为 09:10。").evidence_ids.length,0);
  for (const value of ["1.00","1,000","1"]) {
    const answer = "Minimum area is " + value + " ha [ev_area].";
    assert.equal(review(answer,[passage("ev_area","Minimum area is 1 ha.")]).text,answer);
  }
});

test("scope rejection precedes attribution, including duplicate IDs and metadata claims",()=>{
  const secret = passage("ev_hidden","西馆入场时间为 08:15。","ws:elsewhere");
  const value = review("西馆入场时间为 08:15 [ev_w]。",[left,secret],["ev_hidden"]);
  assert.deepEqual(value.blocked_evidence_ids,["ev_hidden"]);
  assert.doesNotMatch(value.text,/ev_hidden/);
  assert.deepEqual(value.evidence_ids,[]);
  const collision = review("西馆入场时间为 09:10 [ev_w]。",[left,{...secret,evidence_id:"ev_w"}]);
  assert.deepEqual(collision.blocked_evidence_ids,["ev_w"]);
  assert.deepEqual(collision.evidence_ids,[]);
});
