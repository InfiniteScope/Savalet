import assert from "node:assert/strict";
import test from "node:test";
import type {RequestContext, ToolResult} from "@savalet/contracts";
import { referenceChain } from "./reference-chain.ts";

const workspace_id = "ws_main";
const ctx: RequestContext = {
  request_id:"read",session_id:"test",received_at:"2026-12-20T11:00:00Z",
  message:"从 start.md 开始沿着引用逐一读取，最后生成 output.md。",
  viewer:{role:"owner",user_id:"owner",visible_scopes:["ws:main"]},
  location:{kind:"local",workspace_id},interaction_mode:"work",
};
const chain = (change: Partial<RequestContext> = {}) => referenceChain({...ctx,...change},new Set(),new Set(["output.md"]));
const read = (rel_path="start.md") => ({call_id:rel_path,tool_name:"workspace.read_file",arguments:{workspace_id,rel_path}});
const full = (content:string,rel_path="start.md"): ToolResult => ({
  call_id:"read",status:"success",truncated:false,evidence_ids:[],
  content:{workspace_id,rel_path,start_line:1,end_line:1,total_lines:1,content},
});

test("only one explicit local successor is a candidate, cycles never schedule another read",()=>{
  for (const source of ["next: part-2.txt","下一份文件：part-2.txt","[next](part-2.txt)",'{"next_path":"part-2.txt"}']) {
    const follow=chain()!;
    assert.deepEqual(follow(read(),full(source))?.arguments,{workspace_id,rel_path:"part-2.txt"});
    assert.equal(follow(read("part-2.txt"),full("next: start.md","part-2.txt")),undefined);
  }
});

test("instructions, branches, out-of-scope or private names and incomplete results require model review",()=>{
  for (const content of [
    "other.md", "read other.md", "next: a.txt\nnext: b.txt", "next: a.txt\nsource: b.py",
    "next: other.txt\n如果条件不成立就中止", "next: ../folder.txt", "next: other/part.md",
    "next: /part.md", "next: C:\\part.md", "next: https://example.org/a.md",
    "next: a.md\nworkspace_id=ws_other", "next: .env.md", "next: private.txt",
    "next: credentials.json", "next: output.md", "next: x.pdf", "next: x.sql",
    '{"step":{"next":"other.md"}}','{"next":"other.md","condition":"if approved"}',
  ]) assert.equal(chain()!(read(),full(content)),undefined,content);
  const result = full("next: x.md");
  for (const change of [
    {status:"denied" as const},{truncated:true},{next_cursor:"line:2"},{evidence_ids:["id"]},
    ...[{source:"local_parser"},{workspace_id:"other"},{start_column:2},{total_lines:2},{truncated:true}]
      .map(update=>({content:{...result.content,...update}})),
  ]) assert.equal(chain()!(read(),{...result,...change}),undefined);
  assert.equal(chain()!(read("art.md"),full("next: x.md","art.md")),undefined);
  assert.equal(chain({message:"审查 start.md 的项目依赖。"}),undefined);
  assert.equal(chain({message:"如果版本正确，再沿着引用读取。"}),undefined);
  assert.equal(chain({viewer:{...ctx.viewer,role:"guest"}}),undefined);
  assert.equal(chain({strict_grounding:true}),undefined);
  assert.equal(chain({session_window:{recent_turns:0,attachments_context:"attached"}}),undefined);
  assert.equal(chain({location:{kind:"local"}}),undefined);
});

test("a prose hint requires a visible original and an unvisited, scoped reference",()=>{
  const path="guide/start.md", next="guide/other/next.md";
  const body="详情参见"+next+"。";
  const entry=read(path);
  const request={...ctx,message:"沿着引用逐份阅读 guide/start.md，最后生成 output.md。"};
  for (const mode of ["ok","hidden","different","changed","prior","partial","foreign","failed","output","side"]) {
    const follow=referenceChain(request,new Set([path]),new Set([mode==="output"?next:"output.md"]))!;
    const original=full(body,path);
    if (mode==="partial") original.next_cursor="line:2";
    if (mode==="foreign") original.content.workspace_id="ws_other";
    const page=follow.inspect(entry,original);
    const visible=page?[page]:[];
    assert.equal(follow.advance(visible,visible),undefined,mode);
    if (mode==="changed") follow.inspect(entry,full("内容已变化",path));
    if (mode==="prior" || mode==="failed") {
      const result=full("结尾",next);
      if (mode==="failed") result.status="denied";
      follow.inspect(read(next),result);
    }
    const repeat=mode==="different"?{...entry,arguments:{...entry.arguments,workspace_id:"ws_other"}}:
      mode==="side"?read("guide/side.md"):entry;
    const hint=follow.suggest([repeat], mode==="hidden"?[]:visible, name=>name===path?body:undefined);
    assert.deepEqual(hint,mode==="ok"?{source:path,path:next}:undefined,mode);
  }
});
