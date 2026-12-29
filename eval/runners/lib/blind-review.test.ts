import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { blindReview, countVotes } from "./blind-review.ts";

const sample = {id:"hidden-074", question:"甲乙哪一个？", control:" 旧结果\n第二行 ", candidate:"新结果"};

test("only the separate key identifies the candidate, including unusual IDs",()=>{
  const rows = [sample,{...sample,id:"__proto__"},{...sample,id:"constructor"}];
  const {html,key} = blindReview(rows);
  assert.deepEqual(Object.keys(key),rows.map(row=>row.id));
  const articles = Array.from(html.matchAll(/<article>(.*?)<\/article>/gs),m=>m[1]!);
  assert.equal(articles.length,rows.length);
  rows.forEach((row,i)=>{
    assert.ok(!html.includes(row.id));
    const bodies = Array.from(articles[i]!.matchAll(/<div class="body" dir="auto">(.*?)<\/div>/gs),m=>m[1]);
    const letter = key[row.id];
    assert.ok(letter==="A" || letter==="B");
    assert.deepEqual(bodies,letter==="A" ? [row.candidate,row.control] : [row.control,row.candidate]);
    assert.deepEqual([...articles[i]!.matchAll(/type="radio" value="(\w+)"/g)].map(m=>m[1]),["A","B","tie","neither"]);
  });
  assert.doesNotMatch(html,/\b(?:candidate|control|hidden-074|fetch|localStorage|sessionStorage|sendBeacon)\b/);
  assert.match(html,/不会自动上传/);
});

test("offline text safely displays markup, missing responses and unusual whitespace",()=>{
  const {html} = blindReview([{...sample,question:"</h2><img src=x>",
    candidate:"</script><script>alert(1)</script>&lt;\n **原样**",control:" \r\n "}]);
  assert.match(html,/&lt;\/h2&gt;&lt;img src=x&gt;/);
  assert.match(html,/&lt;\/script&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;&amp;lt;\n \*\*原样\*\*/);
  assert.match(html,/未获得答复/);
  assert.match(html,/default-src 'none'/);
  assert.doesNotMatch(html,/<(?:img|link|iframe)\b|<script\s+src=|https?:\/\//i);
  assert.equal(html.match(/<script/g)?.length,1);
  assert.throws(()=>blindReview([sample,sample]),/不重复/);
  assert.throws(()=>blindReview([{...sample,id:" "}]),/非空/);
  assert.match(blindReview([]).html,/暂无待评题目/);
});

test("export uses positions only, preserves skipped answers and allows retry after failure",async()=>{
  const {html,reviewId} = blindReview([sample,{...sample,id:"another-private-id"}]);
  const rows = [{choice:"B"},{choice:null}];
  let download:Blob | undefined, click:()=>void, blocked = true;
  const save = {disabled:true, addEventListener(_event:string,listener:()=>void){click=listener;}};
  const status = {textContent:""};
  const document = {
    querySelector(selector:string){return selector === ".save" ? save : selector === "output" ? status : {};},
    querySelectorAll(){return rows.map(row=>({
      addEventListener(){},
      querySelector:(selector:string)=>selector===":checked" ? {value:row.choice} : {addEventListener(){}},
    }));},
    createElement:()=>({click(){}}),
  };
  runInNewContext(html.match(/<script nonce="[^"]+">(.*?)<\/script>/s)![1]!,{
    document,window:{addEventListener(){}},Blob,setTimeout(){},
    URL:{createObjectURL(blob:Blob){if (blocked) throw Error(); download=blob; return "blob:test";}},
  });
  assert.equal(save.disabled,false);
  click!();
  assert.match(status.textContent,/重试/);
  blocked=false;
  click!();
  assert.deepEqual(JSON.parse(await download!.text()),{
    version:1,reviewId,total:2,scores:[{index:1,choice:"B"},{index:2,choice:null}],
  });
});

test("counts shuffled votes privately and rejects a ballot from another review",()=>{
  const ids = ["x","y","z","w","v"];
  const rows = ids.map(id=>({...sample,id}));
  const {key,reviewId} = blindReview(rows);
  const assignment = {ids,key,reviewId};
  const scores = [key.x!,key.y==="A"?"B":"A","neither","tie",null].map((choice,i)=>({index:i+1,choice}));
  const ballot = {version:1,reviewId,total:5,scores};
  assert.deepEqual(countVotes(assignment,ballot),{candidate:1,control:1,tie:1,neither:1,skipped:1});
  assert.throws(()=>countVotes(assignment,{...ballot,reviewId:blindReview(rows).reviewId}),/不匹配/);
  assert.throws(()=>countVotes(assignment,{...ballot,scores:[...scores].reverse()}),/题号/);
});
