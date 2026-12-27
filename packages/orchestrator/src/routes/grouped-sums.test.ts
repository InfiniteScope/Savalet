import assert from "node:assert/strict";
import test from "node:test";
import type { ToolCall, ToolResult } from "@savalet/contracts";
import { groupedSums } from "./grouped-sums.ts";
import { formatToolObservation } from "./tool-observation.ts";
import type { Observation } from "./observation-memory.ts";
import { literalTargets } from "./work-targets.ts";
import { planWork } from "../work-plan.ts";

const request="Group logs.tsv by station and sum delta and net. Write stats.json as {station:[sum(net),sum(delta)]}.";
const workspace_id="ws_reports", rel_path="logs.tsv";
const good='{"b":[0,-3],"a":[1.25,12]}';
const error='{"a":[1.25,12],"b":[0,-4]}';
type Change=(call:ToolCall,result:ToolResult)=>void;
function run(message=request,change?:Change) {
  const totals=groupedSums(workspace_id,message,literalTargets(message,planWork(message)));
  const rows:Observation[]=[];
  function sum(field:string,override?:Change) {
    const args={workspace_id,rel_path,sum:field,group_by:"station"};
    const call:ToolCall={call_id:field,tool_name:"workspace.aggregate",arguments:{...args}};
    const groups=field==="net" ? [{group:"b",count:2,sum:0},{group:"a",count:1,sum:1.25}] :
      [{group:"a",count:1,sum:12},{group:"b",count:2,sum:-3}];
    const result:ToolResult={call_id:field,status:"success",evidence_ids:[],truncated:false,
      content:{...args,groups,rows:3,selected:3,complete:true,content_version:"v1"}};
    override?.(call,result);
    const text=formatToolObservation(call,result);
    totals?.observe(call,result,text,rows);
    rows.push({text,key:field,tableInputs:[rel_path]});
  }
  const write=(content:string,other={})=>totals?.check({call_id:"save",tool_name:"local_notes.write",
    arguments:{workspace_id,rel_path:"stats.json",mode:"create",content,...other}},rows);
  sum("delta");
  sum("net",change);
  return {totals,rows,sum,write};
}

test("the declared array defines the column order, independent of both result orders",()=>{
  const {write,totals}=run();
  assert.equal(write(good),undefined);
  const correction=write(error);
  assert.ok(correction?.includes('"columns":["net","delta"],"group":"b","sums":[0,-3]'),correction);
  assert.ok(totals?.pending);
  assert.ok(totals.needsSourceCheck);
  assert.ok(write(error));
  assert.ok(write('{"a":[1.25,12],"b":[0,-4],"b":[0,-3]}'));
  assert.ok(write(good,{mode:"append"}));
  assert.equal(write(good),undefined);
  assert.equal(totals.pending,false);
  assert.ok(totals.needsSourceCheck);
  totals.confirm("other","stats.json");
  totals.confirm(workspace_id,"other.json");
  assert.ok(totals.needsSourceCheck);
  totals.confirm(workspace_id,"stats.json");
  assert.equal(totals.needsSourceCheck,false);
  assert.ok(write(error));
  assert.ok(totals.needsSourceCheck);
});

test("a correction requires complete compatible calculations still in the current workspace and prompt",()=>{
  const variants:Change[]=[
    (c,r)=>{r.status="denied";},(c,r)=>{r.status="failed";},(c,r)=>{r.truncated=true;},
    (c,r)=>{r.content.truncated=true;},(c,r)=>{r.next_cursor="next";},
    (c,r)=>{r.content.complete=false;},(c,r)=>{delete r.content.content_version;},
    (c,r)=>{r.content.content_version="v2";},(c,r)=>{r.content.workspace_id="foreign";},
    (c,r)=>{c.arguments.workspace_id=r.content.workspace_id="foreign";},
    (c,r)=>{r.content.rel_path="other.tsv";},(c,r)=>{c.arguments.rel_path=r.content.rel_path="other.tsv";},
    (c,r)=>{r.content.group_by="city";},(c,r)=>{r.content.sum="delta";},
    (c,r)=>{c.arguments.filter="state";c.arguments.equals="ok";},(c,r)=>{r.content.filter="state";},
    (c,r)=>{r.content.join_path="other.tsv";},(c,r)=>{r.content.selected=2;},
    (c,r)=>{r.content.rows=r.content.selected=4;},(c,r)=>{r.content.groups=[{group:"a",count:2,sum:1.25},{group:"b",count:1,sum:0}];},
    (c,r)=>{r.content.groups=[{group:"a",count:1,sum:1.25},{group:"a",count:2,sum:0}];},
  ];
  for (const change of variants) assert.equal(run(request,change).write(error),undefined,String(change));
  for (const modify of [(rows:Observation[])=>rows.pop(),(rows:Observation[])=>delete rows[0]!.key,
    (rows:Observation[])=>{rows[1]!.text="仅显示摘要";}]) {
    const {write,rows}=run();
    modify(rows);
    assert.equal(write(error),undefined);
  }
  const {sum,write}=run();
  sum("delta",(_,r)=>{r.status="denied";});
  assert.equal(write(error),undefined);
  const inspect=run();
  inspect.sum("net",(c,r)=>{c.arguments.inspect=true;r.content.content_version="v2";});
  assert.equal(inspect.write(error),undefined);
  assert.ok(!inspect.rows[0]!.key && !inspect.rows[1]!.key);
});

test("alternate schemas, partial groups, derived values, scope or order changes are not treated as literal sums",()=>{
  for (const other of [
    request.replace("sum(net)","net/delta"),request.replace("sum(delta)","AVG(delta)"),
    request.replace("sum(net)","sum(delta)"),request.replace("sum(net)","unknown"),
    request.replace("logs.tsv","logs.tsv and second.tsv"),request.replace("stats.json","stats.json and more.json"),
    request.replace("station","area").replace("station","area"),
    request+" Filter by validity.",request+" Sort the values.",request+" 先筛选有效行。",
    request+" 保留一位小数。",request+" 每个数值换算为千元。",request+" 改为百分比。",
  ]) assert.equal(run(other).write(error),undefined,other);
  const {write}=run();
  for (const draft of ["not json",'{"a":[1,2]}','{"b":[1,2],"c":[3,4]}','{"a":[1,2],"b":[3,"4"]}',
    '{"a":[1,2],"b":[3,4,5]}','{"a":[1,2],"b":[3,4],"a":[2,3]}','{"a":3,"b":-4}']) {
    assert.equal(write(draft),undefined,draft);
  }
  for (const other of [{workspace_id:"other"},{rel_path:"other.json"},{mode:"append"}]) {
    assert.equal(write(error,other),undefined);
  }
});
