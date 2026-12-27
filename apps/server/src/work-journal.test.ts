import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createMockSavaletdClient, IpcClientError, type RequestContext } from "@savalet/contracts";
import { createWorkJournal, WorkCheckUnavailable } from "./work-journal.ts";
import { quantityChanges, visibleText } from "./work-journal-quantities.ts";

const request = { partition: "pt", engineering: true, required: false, addTests: true, attachments: [] };
function fixture(t: TestContext) {
  const data = mkdtempSync(join(realpathSync.native(tmpdir()), "work-journal-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const root = join(data, "workspace");
  mkdirSync(root);
  const ctx: RequestContext = {
    request_id: "request", session_id: "owner:task", message: "补齐项目单元测试", received_at: new Date().toISOString(),
    viewer: { role: "owner", user_id: "owner", visible_scopes: ["ws:project"] },
    location: { kind: "local", workspace_id: "ws_project" },
  };
  const host = {
    data, ipc: createMockSavaletdClient(), enabled: () => true,
    workspace: (id: string) => id === "ws_project" ? { root, scope: "ws:project" } : undefined,
    audit() {},
  };
  return { ctx, root, host, work: createWorkJournal(host) };
}

test("comparison is limited to small quantities with unchanged context and never exposes historical text",()=>{
  const csv="id,qty\nsecret-name,16";
  assert.deepEqual(quantityChanges("a.csv",csv,csv.replace("16","17")),[{line:2,column:2,before:"16",after:"17"}]);
  assert.deepEqual(quantityChanges("a.tsv","品名\t数量\n甲\t10","品名\t数量\n甲\t9"),
    [{line:2,column:2,before:"10",after:"9"}]);
  assert.deepEqual(quantityChanges("a.json",'{"amount":1.25,"id":300}','{"amount":2.25,"id":300}'),
    [{line:1,column:11,before:"1.25",after:"2.25"}]);
  for (const [path,old,next] of [
    ["a.csv",csv,csv.replace("secret-name","deleted")],
    ["a.csv",csv,"id,qty"],["a.csv",csv,csv+"\nnew,5"],
    ["a.csv","user_id,qty\n123,4","user_id,qty\n321,4"],
    ["a.csv","qty,phone\n5,123","qty,phone\n6,456"],
    ["a.csv","qty\n12888888888","qty\n13888888888"],
    ["a.csv","qty\n1234567891234567","qty\n2"],
    ["a.csv","qty\n0004","qty\n4"],["a.csv","qty\n-1234567","qty\n-1"],
    ["a.csv","qty,qty\n1,3","qty,qty\n2,3"],
    ["a.csv","qty\n"+Array(25).fill("1").join("\n"),"qty\n"+Array(25).fill("2").join("\n")],
    ["a.json",'{"token":15}','{"token":16}'],["a.json",'{"qty":"15"}','{"qty":"16"}'],
    ["a.json",'{"qty":10,"qty":20}','{"qty":11,"qty":20}'],
    ["a.json",'{"qty":15,"deleted":"sensitive"}','{"qty":16}'],
    ["a.json",'{"qty":15,"path":"/home/example/x"}','{"qty":16,"path":"gone"}'],
    ["a.png",csv,csv.replace("16","17")],["a.docx",csv,csv.replace("16","17")],
  ]) assert.equal(quantityChanges(path!,old!,next!),undefined,path);
  for (const bytes of [Buffer.from([0,1]),Buffer.from([0xff]),Buffer.from("x".repeat(16385)),
    Buffer.from("password=secret-text"),Buffer.from("/home/test/key.txt")]) assert.equal(visibleText(bytes),undefined);
});

test("a comparison needs matching scoped whole reads on both sides, enabled writers and a live version",async t=>{
  const {ctx,root,host,work}=fixture(t);
  ctx.message="修改 counts.csv，将数量加 3，汇报修改前后的数量。";
  const path="counts.csv", file=join(root,path), before="id,qty\nA,5",after="id,qty\nA,8";
  const call={tool_name:"workspace.read_file",call_id:"read",arguments:{workspace_id:"ws_project",rel_path:path}};
  const result=(content:string)=>({call_id:call.call_id,status:"success" as const,truncated:false,evidence_ids:[],
    content:{...call.arguments,start_line:1,end_line:2,total_lines:2,content}});
  const task=await work.begin(ctx,request,false);
  writeFileSync(file,before+"\r\n");
  work.recordRead(task,ctx,call,result(before));
  work.barrier(task,ctx,"ws_project","local-notes")(path,Buffer.from(before+"\r\n"),Buffer.from(after+"\r\n"));
  writeFileSync(file,after+"\r\n");
  work.settle(task,ctx,true);
  await work.finish(task,ctx,false,"TIMEOUT");
  const next=createWorkJournal(host);
  const resumed=await next.begin(ctx,request,false,task.id);
  assert.equal(await next.compare(resumed,ctx),undefined);
  for (const content of [
    {source:"local_parser"},{source:"catalog"},{source:"image"},{workspace_id:"other"},{rel_path:"unrelated.csv"},
    {start_line:2},{start_column:2},{end_line:1},{truncated:true},{content:before},
  ]) {
    next.recordRead(resumed,ctx,call,{...result(after),content:{...result(after).content,...content}});
    assert.equal(await next.compare(resumed,ctx),undefined);
  }
  next.recordRead(resumed,ctx,call,result(after));
  const expected=[{path,changes:[{line:2,column:2,before:"5",after:"8"}]}];
  assert.deepEqual(await next.compare(resumed,ctx),expected);
  for(const change of [
    {viewer:{...ctx.viewer,role:"guest" as const}},{viewer:{...ctx.viewer,user_id:"someone"}},
    {viewer:{...ctx.viewer,visible_scopes:[]}},{session_id:"other"},{strict_grounding:true},
    {location:{...ctx.location!,workspace_id:"other"}},{message:"another goal"},
  ]) assert.equal(await next.compare(resumed,{...ctx,...change}),undefined);
  host.enabled=()=>false;
  assert.equal(await next.compare(resumed,ctx),undefined);
  host.enabled=()=>true;
  const check=host.ipc.checkPath;
  host.ipc.checkPath=async p=>p.op==="read" ? {allowed:false,reason_code:"PATH_FORBIDDEN"} : check(p);
  assert.equal(await next.compare(resumed,ctx),undefined);
  host.ipc.checkPath=check;
  next.recordRead(resumed,ctx,call,{...result(after),status:"denied"});
  assert.equal(await next.compare(resumed,ctx),undefined);
  next.recordRead(resumed,ctx,call,result(after));
  assert.deepEqual(await next.compare(resumed,ctx),expected);
  writeFileSync(file,"id,qty\nA,10\r\n");
  assert.equal(await next.compare(resumed,ctx),undefined);
  writeFileSync(file,after+"\r\n");
  const saved=resumed.files[0]!.before;
  resumed.files[0]!.before="0".repeat(64);
  assert.equal(await next.compare(resumed,ctx),undefined);
  resumed.files[0]!.before=saved;
  delete resumed.files[0]!.originalRead;
  assert.equal(await next.compare(resumed,ctx),"missing_original");
  await next.finish(resumed,ctx,false,"WORK_INCOMPLETE");
  assert.equal(await next.compare(resumed,ctx),undefined);
  await next.rollback(ctx,task.id);
  assert.equal(readFileSync(file,"utf8"),before+"\r\n");
});

test("restart reconciles a lost write receipt on either side of the filesystem change", async t => {
  for (const committed of [true, false]) {
    const { ctx, root, host, work } = fixture(t);
    const path = join(root, "a.ts");
    writeFileSync(path, "v1");
    const task = await work.begin(ctx, request, true);
    const barrier = work.barrier(task, ctx, "ws_project", "local-notes");
    barrier("a.ts", Buffer.from("v1"), Buffer.from("v2"));
    writeFileSync(path, "v2");
    work.settle(task,ctx,true);
    barrier("a.ts", Buffer.from("v2"), Buffer.from("v3"));
    if (committed) writeFileSync(path, "v3");
    // Simulate a killed process by discarding its entire in-memory state.
    const restarted = createWorkJournal(host);
    assert.equal(restarted.list(ctx)[0]?.stage, "paused");
    assert.equal(restarted.list({ ...ctx, session_id: "owner:other" }).length, 0);
    await assert.rejects(restarted.begin(ctx, { ...request, allowed: new Set(["ws_other"]) }, true, task.id));
    await assert.rejects(restarted.begin(ctx, { ...request, attachments: ["other"] }, true, task.id));
    const resumed = await restarted.begin(ctx, request, false, task.id);
    assert.equal(readFileSync(path,"utf8"), committed ? "v3" : "v2");
    assert.equal(restarted.busy(ctx), true);
    await assert.rejects(restarted.rollback(ctx,task.id));
    assert.equal((await restarted.finish(resumed,ctx,false)).verification,"bytes");
    assert.equal((await restarted.rollback(ctx,task.id)).stage,"rolled_back");
    assert.equal(readFileSync(path,"utf8"), "v1");
    const restored = await restarted.begin(ctx, request, true, task.id);
    assert.equal(readFileSync(path,"utf8"), committed ? "v3" : "v2");
    await restarted.finish(restored,ctx,true,"ABORTED");
    assert.equal(readFileSync(path,"utf8"), "v1");
    restarted.forget(ctx);
    assert.equal(restarted.list(ctx).length,0);
    assert.ok(existsSync(path));
  }
});

test("an offline preflight never partially rolls back or restores a batch and a retry checks every path again", async t => {
  const { ctx, root, host, work } = fixture(t);
  const task = await work.begin(ctx, request, false);
  const names = ["a.ts", "b.ts"];
  const contents = () => names.map(name => readFileSync(join(root,name), "utf8"));
  for (const name of names) {
    writeFileSync(join(root,name),"original");
    work.barrier(task,ctx,"ws_project","local-notes")(name,Buffer.from("original"),Buffer.from("edited"));
    writeFileSync(join(root,name),"edited");
    work.settle(task,ctx,true);
  }
  const paused = await work.finish(task,ctx,false,"CONTINUE");
  const checked: string[] = [];
  const check = host.ipc.checkPath.bind(host.ipc);
  host.ipc.checkPath = async input => {
    checked.push(input.rel_path);
    if (checked.length === 2 || checked.length === 6) throw new IpcClientError("IPC_TIMEOUT", "offline");
    return check(input);
  };
  await assert.rejects(work.rollback(ctx,task.id),WorkCheckUnavailable);
  assert.deepEqual(contents(),["edited","edited"]);
  assert.deepEqual(work.list(ctx),[paused]);
  const restarted = createWorkJournal(host);
  const rolled = await restarted.rollback(ctx,task.id);
  assert.equal(rolled.stage,"rolled_back");
  assert.equal(rolled.can_resume,true);
  assert.equal(rolled.requires_auto,true);
  await assert.rejects(restarted.begin(ctx,request,true,task.id),WorkCheckUnavailable);
  assert.deepEqual(contents(),["original","original"]);
  assert.deepEqual(restarted.list(ctx),[rolled]);
  await assert.rejects(restarted.begin(ctx,request,false,task.id));
  const restored = await restarted.begin(ctx,request,true,task.id);
  assert.deepEqual(checked,["b.ts","a.ts","b.ts","a.ts","a.ts","b.ts","a.ts","b.ts"]);
  assert.deepEqual(contents(),["edited","edited"]);
  await restarted.finish(restored,ctx,true);
});

test("retryable preflight does not cover a lost write receipt, post-write verification or a daemon verdict", async t => {
  for (const reason of ["pending","verify","policy","http","protocol","unknown","changed","disabled"]) {
    const { ctx, root, host, work } = fixture(t);
    const task = await work.begin(ctx,request,false);
    const path = join(root,"a.ts");
    work.barrier(task,ctx,"ws_project","local-notes")("a.ts",null,Buffer.from("edited"));
    writeFileSync(path,"edited");
    if (reason !== "pending") {
      work.settle(task,ctx,true);
      if (reason !== "verify") await work.finish(task,ctx,false,"CONTINUE");
    }
    const check = host.ipc.checkPath;
    host.ipc.checkPath = async () => {
      if (reason === "policy") throw new IpcClientError("IPC_NETWORK_ERROR","denied",{reason_code:"ACTION_FORBIDDEN"});
      if (reason === "http") throw new IpcClientError("IPC_TIMEOUT","denied",{http_status:403});
      if (reason === "protocol") throw new IpcClientError("IPC_PROTOCOL_ERROR","invalid");
      if (reason === "unknown") throw Object.assign(new Error("unknown"), {code:"IPC_TIMEOUT"});
      throw new IpcClientError("IPC_NETWORK_ERROR","offline");
    };
    const restarted = createWorkJournal(host);
    const resume = () => restarted.begin(ctx,request,false,task.id);
    if (reason === "changed" || reason === "disabled") {
      await assert.rejects(resume(),WorkCheckUnavailable);
      host.ipc.checkPath = check;
      if (reason === "changed") writeFileSync(path,"external");
      else host.enabled = () => false;
    }
    if (reason === "verify") await work.finish(task,ctx,false);
    else await assert.rejects(resume(),error => !(error instanceof WorkCheckUnavailable));
    assert.equal(restarted.list(ctx)[0]?.stage,"conflict",reason);
    assert.equal(restarted.list(ctx)[0]?.can_resume,false);
    assert.equal(readFileSync(path,"utf8"),reason === "changed" ? "external" : "edited");
  }
});

test("rollback rechecks current plugin and IPC access, fails closed on a foreign file version", async t => {
  const { ctx, root, host, work } = fixture(t);
  const task = await work.begin(ctx, request, true);
  const path = join(root, "created.ts");
  const barrier = work.barrier(task, ctx, "ws_project", "local-notes");
  assert.throws(() => barrier("../outside.ts", null, Buffer.from("outside")));
  barrier("created.ts", null, Buffer.from("generated"));
  writeFileSync(path,"generated");
  work.settle(task,ctx,true);
  await work.finish(task,ctx,true);
  host.enabled = () => false;
  await assert.rejects(work.rollback(ctx,task.id));
  host.enabled = () => true;
  const check = host.ipc.checkPath;
  host.ipc.checkPath = async () => ({ allowed:false, reason_code:"PATH_FORBIDDEN" });
  await assert.rejects(work.rollback(ctx,task.id));
  host.ipc.checkPath = check;
  assert.equal(readFileSync(path,"utf8"),"generated");
  await work.rollback(ctx,task.id);
  assert.ok(!existsSync(path));
  writeFileSync(path,"owner edit");
  await assert.rejects(work.begin(ctx,request,true,task.id));
  assert.equal(readFileSync(path,"utf8"),"owner edit");
});

test("a combined create and patch requires both approved writers on every restore", async t => {
  for (const disabled of ["local-notes","research-agent"]) {
    const {ctx,root,host,work} = fixture(t);
    const file = join(root,"versioned.md");
    const task = await work.begin(ctx,request,true);
    work.barrier(task,ctx,"ws_project","local-notes")("versioned.md",null,Buffer.from("v1"));
    writeFileSync(file,"v1");
    work.settle(task,ctx,true);
    const patch = (plugin: string, before = "v1") =>
      work.barrier(task,ctx,"ws_project",plugin)("versioned.md",Buffer.from(before),Buffer.from("v2"));
    assert.throws(() => patch("unrelated-plugin"));
    assert.throws(() => patch("research-agent","wrong"));
    const enabled = (plugin: string) => plugin !== disabled;
    const restricted = { ...host, enabled };
    const barrier = createWorkJournal(restricted).barrier(task,ctx,"ws_project","research-agent");
    assert.throws(() => barrier("versioned.md",Buffer.from("v1"),Buffer.from("v2")));
    patch("research-agent");
    writeFileSync(file,"v2");
    work.settle(task,ctx,true);
    await work.finish(task,ctx,true);
    const restarted = createWorkJournal(restricted);
    await assert.rejects(restarted.rollback(ctx,task.id));
    assert.equal(readFileSync(file,"utf8"),"v2");
    await work.rollback(ctx,task.id);
    assert.ok(!existsSync(file));
    await assert.rejects(restarted.begin(ctx,request,true,task.id));
    assert.ok(!existsSync(file));
  }
});

test("a partition checkpoint cannot expand a narrower selection or reconstruct a missing root binding", async t => {
  const { ctx, root, host } = fixture(t);
  const peer = join(host.data, "peer");
  mkdirSync(peer);
  const scope = "ws:project";
  const multi = { ...host, partition: () => ({ scope, roots: [
    { id: "ws_project", root, added: "first", writeScope: scope },
    { id: "ws_peer", root: peer, added: "second", writeScope: null },
  ] }) };
  const turn = { ...ctx, location: { kind: "local" as const } };
  const selection = { ...request, allowed: new Set(["ws_project", "ws_peer"]) };
  const narrow = { ...request, allowed: new Set(["ws_project"]) };
  const work = createWorkJournal(multi);
  await assert.rejects(work.begin(turn, narrow, false));
  const task = await work.begin(turn, selection, false);
  const file = join(root, "first.md");
  work.barrier(task, turn, "ws_project", "local-notes")("first.md", null, Buffer.from("approved"));
  writeFileSync(file, "approved");
  work.settle(task, turn, true);
  await assert.rejects(createWorkJournal(multi).begin(turn, narrow, false, task.id));
  // Simulate a legacy interrupted task by flushing its state without the digest.
  delete task.partitionBinding;
  work.note(task, "first.md");
  const restarted = createWorkJournal(multi);
  const [old] = restarted.list(turn);
  assert.equal(old?.can_resume, false);
  assert.equal(old?.reason, "WORK_SCOPE_UNAVAILABLE");
  await assert.rejects(restarted.begin(turn, selection, false, task.id));
  assert.equal(readFileSync(file, "utf8"), "approved");
  assert.equal((await restarted.rollback(turn, task.id)).stage, "rolled_back");
  assert.equal(existsSync(file), false);
});

test("a rolled back batch can recover when the old plan counted a named input as a deliverable",async t=>{
  const {ctx,root,host,work}=fixture(t);
  ctx.message="第一份是 source.md。沿引用查到末尾。新建 one.md，再创建 two.json。";
  const current={...request,engineering:false,addTests:false,expected:["one.md","two.json"],minimumFiles:2};
  const old=await work.begin(ctx,{...current,expected:["source.md",...current.expected]},true);
  writeFileSync(join(root,"source.md"),"source");
  for (const path of current.expected) {
    work.barrier(old,ctx,"ws_project","local-notes")(path,null,Buffer.from("content"));
    writeFileSync(join(root,path),"content");
    work.settle(old,ctx,true);
  }
  assert.equal((await work.finish(old,ctx,true)).stage,"rolled_back");
  const restarted=createWorkJournal(host);
  await assert.rejects(restarted.begin(ctx,current,false,old.id));
  const resumed=await restarted.begin(ctx,current,true,old.id);
  assert.deepEqual(resumed.expected,current.expected);
  assert.equal((await restarted.finish(resumed,ctx,true)).stage,"completed");
  assert.equal(readFileSync(join(root,"source.md"),"utf8"),"source");
});

test("an older one-file completion with an intact explicit multi-file goal reopens safely after restart", async t => {
  for (const changed of [false,true]) {
    const {ctx,root,host,work} = fixture(t);
    const turn = {...ctx,message:"Please create both files. Create alpha.md first. Then create beta.md."};
    const legacy = {...request,engineering:false,addTests:false};
    const task = await work.begin(turn,legacy,false);
    const path = join(root,"alpha.md");
    work.barrier(task,turn,"ws_project","local-notes")("alpha.md",null,Buffer.from("first"));
    writeFileSync(path,"first");
    work.settle(task,turn,true);
    assert.equal((await work.finish(task,turn,false)).stage,"completed");
    const restarted = createWorkJournal(host);
    const [state] = restarted.list(turn);
    assert.equal(state?.stage,"paused");
    assert.equal(state?.can_resume,true);
    assert.equal(readFileSync(path,"utf8"),"first");
    await assert.rejects(restarted.begin({...turn,message:"another goal"},legacy,false,task.id));
    if (changed) {
      writeFileSync(path,"owner edit");
      await assert.rejects(restarted.begin(turn,legacy,false,task.id));
      assert.equal(readFileSync(path,"utf8"),"owner edit");
      continue;
    }
    const resumed = await restarted.begin(turn,legacy,false,task.id);
    assert.deepEqual(resumed.files.map(f=>f.path),["alpha.md"]);
    assert.equal((await restarted.finish(resumed,turn,false)).stage,"paused");
    assert.equal(existsSync(join(root,"beta.md")),false);
  }
});
