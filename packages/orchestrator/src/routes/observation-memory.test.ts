import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolCall, ToolResult } from "@savalet/contracts";
import { listingReceipt, renderObservations, repeatedRead, type Observation } from "./observation-memory.ts";

const call: ToolCall = { tool_name: "workspace.list_files", arguments: {rel_dir:"src"},call_id:"id" };
const result: ToolResult = { call_id:"id", status:"success",content:{},evidence_ids:[],truncated:false };
const text = '{"truncated":false,"files":"'+"abc".repeat(840)+'"}';
const listing = () => ({ text, key: "listing", receipt: listingReceipt(call,result,text) });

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
