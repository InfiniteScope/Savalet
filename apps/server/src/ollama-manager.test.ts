import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { createMockSavaletdClient } from "@savalet/contracts";
import { createSavaletServer, normalizeAppConfig } from "./index.ts";
import { OLLAMA_MODELS, OllamaManager, OllamaRequestError } from "./ollama-manager.ts";

const chat = "qwen3.5:4b";
const embed = "qwen3-embedding:0.6b";

async function fixture(t: TestContext) {
  const state = {
    reads: 0, version: "0.20.1", tags: [] as object[], resident: [] as object[],
    writes: [] as { path: string; body: unknown }[],
    reply: (_out: ServerResponse) => { throw new Error("unexpected model mutation"); },
    redirect: false,
  } as {
    reads: number; version: string; tags: object[]; resident: object[];
    writes: { path: string; body: unknown }[]; reply: (out: ServerResponse) => void;
    redirect: boolean;
  };
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    const path = req.url!;
    if (req.method === "GET") {
      state.reads++;
      if (state.redirect) {
        res.writeHead(302, { Location: "/not-ollama" }).end();
        return;
      }
      if (path === "/api/version") res.end(JSON.stringify({ version: state.version }));
      else if (path === "/api/tags") res.end(JSON.stringify({ models: state.tags }));
      else if (path === "/api/ps") res.end(JSON.stringify({ models: state.resident }));
      else assert.fail("unexpected endpoint");
      return;
    }
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, undefined);
    let text = "";
    for await (const data of req) text += data.toString();
    state.writes.push({ path, body: JSON.parse(text) });
    state.reply(res);
  });
  const listen = async (port: number) => {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address === "object");
    return address.port;
  };
  const stop = async () => {
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  };
  const testPort = await listen(0);
  const manager = new OllamaManager({ testPort });
  t.after(async () => { manager.close(); await stop(); });
  return { manager, state, listen, stop, testPort };
}

async function result(manager: OllamaManager) {
  for (let i = 0; i < 120; i++) {
    const current = await manager.getStatus();
    if (current.job && current.job.state !== "running") return current.job;
    await wait(10);
  }
  assert.fail("job did not settle");
}

test("Ollama detection is passive, localhost-only, and never starts on an occupied or redirected port", async t => {
  const { manager, state, stop, listen, testPort } = await fixture(t);
  assert.equal(manager.baseUrl, "http://127.0.0.1:" + testPort);
  const initial = await manager.getStatus();
  assert.equal(initial.service, "ready");
  assert.equal(initial.models.length, 4);
  assert.deepEqual(initial.models.map(row => row.name), OLLAMA_MODELS.map(row => row.name));
  assert.ok(initial.models.every(row => !row.installed && !row.loaded));
  state.redirect = true;
  assert.equal((await manager.getStatus()).service, "unavailable");
  await manager.request({ action: "start" });
  assert.equal((await result(manager)).error, "OLLAMA_UNAVAILABLE");
  assert.equal(state.writes.length, 0);
  state.redirect = false;
  await stop();
  assert.equal((await manager.getStatus()).service, "not_found");
  await manager.request({ action: "start" });
  assert.equal((await result(manager)).error, "OLLAMA_NOT_FOUND");
  let starts = 0;
  const installed = new OllamaManager({ testPort, testProgram: async () => async () => {
    starts++;
    await listen(testPort);
  } });
  t.after(() => installed.close());
  assert.equal((await installed.getStatus()).service, "stopped");
  assert.equal(starts, 0);
  await installed.request({action: "start"});
  assert.equal((await result(installed)).state, "succeeded");
  await installed.request({action: "start"});
  assert.equal((await result(installed)).state, "succeeded");
  assert.equal(starts, 1);
});

test("Ollama rejects non-catalog names, URLs, and unrecognized parameters without contacting a service", async t => {
  const { manager, state } = await fixture(t);
  for (const params of [
    {}, null, [], { action: "start", port: 11434 }, { action: "load" },
    { action: "stop" }, { action: "remove", model: chat }, { action: "pull", model: "github.test/a:q4" },
    { action: "pull", model: chat, insecure: true }, { action: "pull", model: chat, url: "http://example.org" },
    { action: "pull", model: chat + ":cloud" }, { action: "cancel", job_id: "invalid" },
  ]) await assert.rejects(manager.request(params), (e: unknown) => e instanceof OllamaRequestError && e.status === 400);
  assert.equal(state.reads, 0);
  assert.equal(state.writes.length, 0);
});

test("download tracks streamed layers, rejects duplicates and confirms local installation before success", async t => {
  const { manager, state } = await fixture(t);
  state.tags.push({ name: "private-model", size: 1234 });
  const started = Promise.withResolvers<ServerResponse>();
  state.reply = out => {
    const bytes = Buffer.from('{"status":"载入","digest":"x","total":8,"completed":4}\n');
    out.write(bytes.subarray(0, 12));
    out.write(bytes.subarray(12));
    out.write(bytes);
    out.write('{"status":"pulling","digest":"y","total":2,"completed":1}\r\n');
    started.resolve(out);
  };
  const first = await manager.request({action:"pull",model:chat});
  assert(!JSON.stringify(first).includes("private-model"));
  const stream = await started.promise;
  await assert.rejects(manager.request({action:"load",model:embed}), {message:"OLLAMA_BUSY"});
  await assert.rejects(manager.request({action:"cancel",job_id:"stale"}), {message:"INVALID_PARAMS"});
  const {job} = await manager.getStatus();
  assert.equal(job?.id, first.job?.id);
  assert.equal(job?.state, "running");
  assert.equal(job?.completed, 5);
  assert.equal(job?.total, 10);
  state.tags.push({name:chat,size:123});
  stream.end('{"status":"success"}');
  assert.equal((await result(manager)).state, "succeeded");
  const snapshot = await manager.getStatus();
  assert.equal(snapshot.models[0]?.installed,true);
  assert.equal(snapshot.models[0]?.size_bytes,123);
  await manager.request({action:"pull",model:chat});
  assert.equal((await result(manager)).state, "succeeded");
  assert.deepEqual(state.writes,[{path:"/api/pull",body:{model:chat,stream:true}}]);
});

test("cancel closes only the matching local stream, then retry can complete in a fresh job", async t => {
  const { manager, state } = await fixture(t);
  const closed = Promise.withResolvers<void>();
  const pulling = Promise.withResolvers<void>();
  state.reply = out => {
    out.once("close", () => closed.resolve());
    out.write('{"status":"pulling"}\n');
    pulling.resolve();
  };
  const task = {action:"pull",model:embed};
  const {job} = await manager.request(task);
  await pulling.promise;
  const cancelled = await manager.request({action:"cancel",job_id:job!.id});
  assert.equal(cancelled.job?.state, "cancelled");
  await closed.promise;
  state.reply = out => {
    state.tags.push({ model:embed });
    out.end('{"status":"success"}\n');
  };
  const retry = await manager.request(task);
  assert.notEqual(retry.job?.id,job?.id);
  assert.equal((await result(manager)).state, "succeeded");
  assert.equal(state.writes.length,2);
});

test("truncation, oversized data, misleading EOF and provider errors never imply success or disclose private text", async t => {
  const { manager, state } = await fixture(t);
  for (const [reply, expected] of [
    ['{"status":"pulling"}\n',"OLLAMA_PULL_FAILED"],
    ['{"status":"success"}\n',"OLLAMA_PULL_FAILED"],
    ['{"error":"no space left on device: /private-path"}',"OLLAMA_NO_SPACE"],
    ['{"error":"requires a newer version of Ollama: private-path"}',"OLLAMA_UPDATE_REQUIRED"],
    ['{"error":"private-path"}',"OLLAMA_PULL_FAILED"],
    ["x".repeat(70000),"OLLAMA_PULL_FAILED"],
  ] as const) {
    state.reply = out => out.end(reply);
    await manager.request({action:"pull",model:chat});
    const job = await result(manager);
    assert.equal(job.error, expected);
    assert.equal(job.state,"failed");
    assert(!JSON.stringify(job).includes("private-path"));
  }
  state.tags.push({name:chat,remote_model:"cloud:latest"});
  await manager.request({action:"load",model:chat});
  assert.equal((await result(manager)).error,"OLLAMA_UNAVAILABLE");
  assert.equal(state.writes.length,6);
});

test("model preload never sends a user prompt or overwrites existing keep-alive policies", async t => {
  const { manager, state } = await fixture(t);
  await manager.request({action:"load",model:chat});
  assert.equal((await result(manager)).error,"OLLAMA_MODEL_MISSING");
  for (const model of [chat,embed]) {
    state.tags.push({ name:model });
    state.reply = out => {
      state.resident.push({ model });
      out.end(JSON.stringify({model}));
    };
    for(let n=0;n<2;n++){
      await manager.request({action:"load",model});
      assert.equal((await result(manager)).state,"succeeded");
    }
  }
  assert.deepEqual(state.writes,[
    {path:"/api/generate",body:{model:chat,prompt:"",stream:false,keep_alive:"5m"}},
    {path:"/api/embed",body:{model:embed,input:[],keep_alive:"5m"}},
  ]);
});

test("request deadline prevents indefinite downloads and leaves the manager available", async t => {
  const { testPort, state } = await fixture(t);
  const manager = new OllamaManager({testPort,testTimeoutMs:300});
  t.after(()=>manager.close());
  state.reply = out => out.write('{"status":"pulling"}\n');
  await manager.request({action:"pull",model:embed});
  assert.equal((await result(manager)).error,"OLLAMA_TIMEOUT");
  await manager.request({action:"load",model:embed});
  assert.equal((await result(manager)).error,"OLLAMA_MODEL_MISSING");
});

test("the admin route requires a loopback owner credential and direct same-origin requests, even in tokenless mode", async t => {
  const { manager, state } = await fixture(t);
  const cwd = mkdtempSync(join(tmpdir(), "savalet-ollama-test-"));
  const env = { SAVALET_OWNER_TOKEN: "synthetic-ollama-owner-credential" };
  const config = normalizeAppConfig({
    server:{host:"127.0.0.1",port:0,guest_rate_limit:{requests_per_minute:20,daily_token_budget:0}},
    ipc:{endpoint:"http://127.0.0.1:8788"},
    workspaces:[],plugins:{},local_admin:{enabled:true,allow_loopback_without_token:true},
  },env);
  const server = await createSavaletServer({
    config,env,cwd,config_path:null,ipc:createMockSavaletdClient(), ollama_manager:manager,agent_home_dir:cwd,
  });
  t.after(async () => {await server.close();rmSync(cwd,{recursive:true,force:true});});
  await server.listen(0,"127.0.0.1");
  const origin = new URL(server.url!).origin;
  const url = origin + "/api/admin/ollama";
  const auth = { Authorization: "Bearer "+env.SAVALET_OWNER_TOKEN };
  const post = async (extra: Record<string,string>, body:unknown={action:"start"}) => fetch(url,{
    method:"POST", headers:{"Content-Type":"application/json", ...extra}, body:JSON.stringify(body),
  });
  assert.equal((await fetch(url)).status,403);
  assert.equal((await post({Origin:origin})).status,403);
  assert.equal((await post({Origin:origin,Authorization:"Bearer wrong"})).status,403);
  assert.equal((await post(auth)).status,403);
  for(const headers of [{ Origin:"https://other.test" },{ Via:"proxy" },{ "X-Forwarded-For":"127.0.0.1" }]){
    const extra = { ...auth, Origin:origin, ...headers } as Record<string,string>;
    assert.equal((await fetch(url,{headers:extra})).status,403);
    assert.equal((await post(extra)).status,403);
  }
  assert.equal((await post({...auth,Origin:origin},{action:"start",port:11434})).status,400);
  assert.equal((await post({...auth,Origin:origin,"Content-Type":"text/plain"})).status,415);
  assert.equal((await fetch(url+"?endpoint=other",{headers:auth})).status,400);
  assert.equal((await fetch(url,{method:"DELETE",headers:auth})).status,405);
  assert.equal(state.reads,0);
  const session = await fetch(origin + "/api/auth/local-bootstrap");
  const Cookie = session.headers.get("set-cookie")?.split(";",1)[0];
  assert(Cookie);
  const withCookie = await fetch(url,{headers:{Cookie}});
  assert.equal(withCookie.status,200);
  assert.equal((await withCookie.json()).service,"ready");
  assert.equal((await post({Origin:origin,Cookie})).status,202);
  assert.equal((await result(manager)).state,"succeeded");
  assert.equal((await fetch(url,{headers:auth})).status,200);
  assert.equal(state.writes.length,0);
});
