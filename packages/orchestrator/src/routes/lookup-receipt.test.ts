import assert from "node:assert/strict";
import test from "node:test";
import { receiptParts, requestedValues, typedValues } from "./lookup-receipt.ts";

test("protocol success does not imply usable evidence or turn progress", () => {
  for (const content of [
    {ok:true,request_id:"r1",status:"ready",query:"summer",count:5},
    {ok:true,isError:true,content:[{type:"text",text:"Error"}]},
    {text:JSON.stringify({ok:false,records:[{text:"stale"}]})},
    {text:JSON.stringify({result:{status:"not_found",text:"stale"}})},
    {text:"[]"},{hits:[],text:"no hits"}, {text:"未找到符合要求的结果。"},
    {text:"No matches were found"}, {text:"success"}, {result:{records:[]}},
    {structuredContent:{error:"offline",value:13}}, {ok:true,rows:[{score:1.0,trace_id:8}]},
    {text:"[REDACTED]"}, {text:"  "}, {text:"{}"}, {result:{content:[]}},
  ]) assert.deepEqual(receiptParts(content),[]);
});

test("a changing request id, key order, wrapper or identical hits adds no facts", () => {
  const structured = {volume:0,mass:40};
  const expected = receiptParts({data:{...structured,query:"sample",nonce:36}});
  assert.equal(expected.length,1);
  assert.match(expected[0]!,/volume: 0/);
  assert.deepEqual(receiptParts({contents:[],result:{rows:[{mass:40,volume:0,requestId:138},structured]}}),expected);
  assert.deepEqual(receiptParts({text:JSON.stringify({result:{data:structured}})}),expected);
  assert.deepEqual(receiptParts({data:{content:[{type:"text",text:"valid answer"}]}}),["valid answer"]);
  assert.deepEqual(receiptParts({hits:[{excerpt:"ok fact",url:"link"},{excerpt:"ok fact",url:"another"}]}),["ok fact"]);
  assert.deepEqual(receiptParts({value:false}),["false"]);
});

test("measured fields use literal labels and token boundaries across common date and time spellings", () => {
  const labels = requestedValues("请核对开幕日期、开幕时间和余量，并列出 mass 和 discount",
    "开幕日期：2027年08月06日；开幕时间=09:00，余量:12；MASS:4.2；discount:12%；替补:5");
  assert.deepEqual([...labels],[["开幕日期","2027-8-6"],["开幕时间","9:00"],["余量","12"],["mass","4.2"],["discount","12%"]]);
  assert.deepEqual([...typedValues("2027/8/6，9:00；120；4.2；12%")],["2027-8-6","9:00","120","4.2","12%"]);
  assert.equal(requestedValues("compare biomass","mass:10").size,0);
  assert.equal(requestedValues("余量:12 已知","余量：12").size,0);
  assert.equal(requestedValues("余量","余量：下周另计").size,0);
});

test("untrusted nested output is bounded and does not recurse indefinitely",()=>{
  const loop: Record<string,unknown>={};
  loop.content = [loop];
  assert.deepEqual(receiptParts(loop),[]);
  assert.ok(receiptParts({items:Array.from({length:5000},(_,i)=>({value:i}))}).length <= 256);
});
