import test from "node:test";
import assert from "node:assert/strict";
import {compareTrials, type Trial} from "./paired-trials.ts";

const tasks = [{id:"a",question:"Where and when?",required:["place","time"]},
  {id:"b",question:"No tools",required:[]}];
const a:Trial = {id:"a",answer:"Today",status:"answered",compliant:true,ms:29,tokens:20,hits:["time"],falseClaims:0};
const b:Trial = {...a,id:"b",answer:"OK",hits:[],ms:7};
test("join by id, preserve partial recall, count failures, keep missing usage unknown",()=>{
  const pair=compareTrials(tasks,[b,a],[
    {...a,hits:["place","time"]},{...b,answer:"",status:"denied",compliant:false,tokens:null}]);
  assert.equal(pair.gained,1);
  assert.equal(pair.lost,1);
  assert.equal(pair.control.recall,.5);
  assert.equal(pair.control.tokensPerSuccess,40);
  assert.equal(pair.candidate.accuracy,.5);
  assert.equal(pair.candidate.answered,1);
  assert.equal(pair.candidate.recall,1);
  assert.equal(pair.candidate.tokensPerRequest,null);
  assert.equal(pair.candidate.p95Ms,29);
  assert.equal(pair.candidate.p50Ms,7);
  assert.equal(compareTrials([tasks[1]!],[b],[b]).control.recall,null);
});
test("reject cherry-picking, fabricated or duplicated hits, impossible successes and invalid costs",()=>{
  for(const rows of [[a],[a,a],[b,{...a,hits:["time","time"]}],[b,{...a,hits:["unknown"]}],
    [b,{...a,answer:""}],[b,{...a,status:"failed" as const}],[b,{...a,tokens:-1}],[b,{...a,ms:NaN}]])
    assert.throws(()=>compareTrials(tasks,[a,b],rows));
  assert.throws(()=>compareTrials([],[],[]));
  assert.throws(()=>compareTrials([tasks[0]!,tasks[0]!],[a,b],[a,b]));
});
test("false claims and explicit user constraints override a complete fact match",()=>{
  const full={...a,hits:tasks[0]!.required};
  const p=compareTrials(tasks,[full,b],[{...full,falseClaims:1},{...b,compliant:false}]);
  assert.equal(p.candidate.recall,1);
  assert.equal(p.candidate.precision,2/3);
  assert.equal(p.candidate.accuracy,0);
  assert.equal(p.candidate.tokensPerSuccess,null);
  assert.equal(p.lost,2);
});
