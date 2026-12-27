import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolCall, ToolResult } from "@savalet/contracts";
import { listingReceipt, renderObservations, repeatedRead, type Observation } from "./observation-memory.ts";
import { formatToolObservation } from "./tool-observation.ts";

const call: ToolCall = { tool_name: "workspace.list_files", arguments: {rel_dir:"src"},call_id:"id" };
const result: ToolResult = { call_id:"id", status:"success",content:{},evidence_ids:[],truncated:false };
const text = '{"truncated":false,"files":"'+"abc".repeat(840)+'"}';
const listing = () => ({ text, key: "listing", receipt: listingReceipt(call,result,text) });

test("consecutive full reads share only the heading and retain all 40 scoped JSON tuples",()=>{
  const tuples=Array.from({length:40},(_,i)=>["ws_"+(i%2),"step-"+i+".md",'正文 "'+i+'"\nnext '+(i+1)]);
  const rows=tuples.map(([workspace_id,rel_path,content])=>({
    file:JSON.stringify([workspace_id,rel_path]),
    text:formatToolObservation({...call,tool_name:"workspace.read_file",arguments:{workspace_id,rel_path}},
      {...result,content:{workspace_id,rel_path,start_line:1,end_line:2,total_lines:2,content}},true),
  }));
  const original=rows.map(r=>r.text).join("\n\n");
  for (const final of [false,true]) {
    const rendered=renderObservations(rows,final);
    assert.ok(rendered.length<original.length);
    assert.deepEqual(rendered.split("\n").slice(1).map(line=>JSON.parse(line)),tuples);
    assert.equal(renderObservations([rows[0]!],final),rows[0]!.text);
    assert.equal(renderObservations([rows[0]!,{text:"partial"},rows[1]!],final),
      [rows[0]!.text,"partial",rows[1]!.text].join("\n\n"));
  }
});

test("fold only complete old listings, preserve original for synthesis, refresh under policy", () => {
  const rows: Observation[] = [listing(),{text,passage:true,key:"source"}, {text:"error"}, {text,key:"last"}];
  assert.equal(repeatedRead(rows, "listing"), true);
  const rendered = renderObservations(rows,false);
  assert.match(rendered,/workspace.list_files/);
  assert.equal(rendered.split(text).length,3);
  assert.equal(repeatedRead(rows, "source"),true);
  assert.equal(renderObservations(rows,true).split(text).length,4);
  renderObservations(rows,false);
  assert.equal(repeatedRead(rows,"listing"),false);
  assert.equal(rows.some(row=>row.key==="listing"),false);
  assert.equal(rows.length,3);
  assert.equal(renderObservations([listing()],false),text);
});
test("a partial page, evidence, file, write, failure or sensitive locator is never folded", () => {
  for (const extra of [{truncated:true},{next_cursor:"more"},{evidence_ids:["ev"]},
      {status:"failed" as const},{content:{truncated:true}},{content:{error_detail:"failed"}}]) {
    assert.equal(listingReceipt(call,{...result,...extra},text),undefined);
  }
  for (const name of ["knowledge.slice","workspace.read_file","workspace.patch_file","web.fetch"]) {
    assert.equal(listingReceipt({...call,tool_name:name},result,text),undefined);
  }
  assert.equal(listingReceipt(call,result,text.replace("false","true")),undefined);
  assert.equal(listingReceipt({...call,arguments:{query:"a".repeat(360)}},result,text),undefined);
  const rows = [{...listing(),file:"x"}, {...listing(),verified:true}, {...listing(),passage:true}, listing(),listing()];
  renderObservations(rows,false);
  assert.ok(rows.every((r:Observation)=>!r.folded));
});
