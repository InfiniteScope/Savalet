import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import test from "node:test";
import { createOpenAiCompatibleGateway, type LlmGateway } from "@savalet/llm-gateway";
import { AuditTrail } from "@savalet/policy-core";
import { runMobileAgent } from "./agent.ts";
import { deviceAccess } from "./device-access.ts";
import type { MobileKnowledge } from "./knowledge.ts";
import { deviceChats } from "./pairing.ts";
import type { StreamChunk } from "./stream.ts";

const key = { workspaceId: "selected", docId: "article", version: "v1" };
const item = { ...key, title: "Report", path: "projects/report.md", readable: true };
const call = (name: string, args = {}) => ({ call_id: "repeat", tool_name: name, arguments: args });
const workspace = { id: key.workspaceId, name: "Reports" };
function fixture(gateway: LlmGateway, query?: MobileKnowledge["query"]) {
  const audit = new AuditTrail();
  const access = deviceAccess({ workspaces: () => [workspace], query: query ?? (async () => assert.fail()) });
  access.set("phone", [workspace.id]);
  const frames: StreamChunk[] = [];
  let charges = 0;
  return { audit, access, frames, charges: () => charges,
    options: { message: "Compare the two measurements", history: [], gateway,
      audit, deviceId: "phone", signal: new AbortController().signal, allowed: () => true,
      charge: () => { charges++; }, send: (chunk: StreamChunk) => { frames.push(chunk); },
      ...(query && { scope: access.scope("phone"), choice: { workspaceId: key.workspaceId } }) },
  };
}

test("mobile agent uses streamed function calls, scope-bound refs and native receipts; raw results stay off the wire", async () => {
  const requests: any[] = [];
  const steps = [
    ["list_files", {}], ["search_notes", { query: "metrics" }], ["read_source", { ref: "D1" }],
    ["read_source", { ref: "D1" }], ["calculate", { operation: "percent_change", values: [20, 30] }],
  ];
  const gateway = createOpenAiCompatibleGateway({
    baseUrl: "http://127.0.0.1:9999/v1", fastModel: "demo", mainModel: "demo",
    fetch_impl: async (_, init) => {
      requests.push(JSON.parse(String(init?.body)));
      const step = steps[requests.length - 1];
      const delta = step ? { tool_calls: [{ id: "repeat", index: 0, type: "function",
        function: { name: step[0], arguments: JSON.stringify(step[1]) } }] } : { content: "50% [1]" };
      const packet = { choices: [{ delta, finish_reason: step ? "tool_calls" : "stop", index: 0 }] };
      return new Response("data: " + JSON.stringify(packet) + "\n\ndata: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const queries: unknown[] = [];
  const f = fixture(gateway, async (ids, q: any) => {
    assert.deepEqual(ids, ["selected"]);
    queries.push(q);
    if (q.op === "files") return { items: [item] };
    if (q.op === "search") return { items: [{ ...item, excerpt: "untrusted snippet" }] };
    return q.cursor ? { item, text: "second measurement 30" } : { item, text: "first measurement 20", next: "opaque" };
  });
  const reply = await runMobileAgent(f.options);
  assert.equal(f.charges(), 6);
  assert.equal(reply.text, "50% [1]");
  assert.deepEqual(reply.tools.map(t => t.name), steps.map(step => step[0]));
  assert.ok(reply.tools.every(t => t.state === "success"));
  assert.deepEqual(reply.sources, [{ ...item, partial: false }]);
  assert.deepEqual(queries, [
    { op: "files", workspaceId: key.workspaceId }, { op: "search", workspaceId: key.workspaceId, q: "metrics" },
    { op: "read", ...key }, { op: "read", ...key, cursor: "opaque" },
  ]);
  assert.equal(f.frames.filter(frame => frame.type === "tool").length, 10);
  assert.doesNotMatch(JSON.stringify([reply, f.frames, f.audit.snapshot()]), /measurement|snippet|opaque|percent_change/);
  assert.deepEqual(f.audit.snapshot().map(e => e.action),
    ["catalog.read", "knowledge.search", "knowledge.slice", "knowledge.slice", "request.admit"]);
  const toolMessages = requests.at(-1).messages.filter((m: any) => m.role === "tool");
  assert.equal(toolMessages.length, 5);
  assert.match(JSON.stringify(toolMessages), /second measurement/);
  assert.doesNotMatch(JSON.stringify(requests), /projects\/report|opaque|phone|repeat/);
});

test("no selection means no access, even for a tool name or arguments injected by the model", async () => {
  let rounds = 0;
  const f = fixture({ async generate(_, _budget, opts) {
    assert.deepEqual(opts!.tools!.map(t => t.name), ["calculate", "days_between"]);
    if (rounds++) return { text: "2 days" };
    return { text: "", tool_calls: [
      call("read_source", { ref: "D1" }), call("run_shell"), call("days_between", { start: "2024-02-29", end: "2024-03-02", role: "owner" }),
      call("calculate", { operation: "divide", values: [1, 0] }),
      call("days_between", { start: "2024-02-29", end: "2024-03-02" }),
    ] };
  } });
  const reply = await runMobileAgent(f.options);
  assert.deepEqual(reply.tools.map(t => t.state), ["denied", "denied", "failed", "failed", "success"]);
  assert.equal(f.audit.snapshot().filter(e => !e.allowed).length, 2);
  assert.doesNotMatch(JSON.stringify(f.audit.snapshot()), /run_shell|read_source/);
  assert.doesNotMatch(JSON.stringify(f.frames), /run_shell|read_source|owner/);
  assert.equal(reply.sources, undefined);
});

test("an exact selection cannot widen, and a mismatched revision is terminal", async () => {
  const queries: unknown[] = [];
  const f = fixture({ async generate() {
    return { text: "", tool_calls: [call("list_files"), call("search_notes", { query: "foo", workspaceId: "other" }),
      call("read_source", { ref: "D2" }), call("read_source", { ref: "D1" })] };
  } }, async (_, query) => {
    queries.push(query);
    return { item: { ...item, version: "v2" }, text: "stale data" };
  });
  await assert.rejects(runMobileAgent({ ...f.options, choice: key }), /document_changed/);
  assert.deepEqual(queries, [{ op: "read", ...key }]);
  assert.equal(f.charges(), 1);
  assert.doesNotMatch(JSON.stringify(f.frames), /stale data/);
});

test("only a complete retained first-page read exhausts single-source discovery, leaving calculations available", async () => {
  for (const next of [undefined, "next"]) {
    let step = 0;
    const f = fixture({ async generate(_prompt, _budget, opts) {
      if (!step++) return { text: "", tool_calls: [call("read_source", { ref: "D1" })] };
      const tools = opts?.tools?.map(tool => tool.name);
      assert.ok(tools?.includes("calculate"));
      assert.equal(tools.includes("search_notes"), !!next);
      assert.equal(tools.includes("read_source"), !!next);
      return { text: "See [1]" };
    } }, async () => ({ item, text: "short document", next }));
    await runMobileAgent({ ...f.options, choice: key });
    assert.equal(f.charges(), 2);
  }
});

test("a grant withdrawn during lookup stops the next model request and suppresses stale data", async () => {
  const f = fixture({ async generate() {
    return { text: "", tool_calls: [call("search_notes", { query: "test" })] };
  } }, async () => {
    f.access.revoke("phone");
    return { items: [{ ...item, excerpt: "old evidence" }] };
  });
  await assert.rejects(runMobileAgent(f.options), /knowledge_changed/);
  assert.equal(f.charges(), 1);
  assert.doesNotMatch(JSON.stringify(f.frames), /old evidence|success/);
});

test("unsupported models never fabricate an answer for a selected source", async () => {
  const f = fixture({ async generate(_, _budget, options) {
    options?.onDelta?.({ kind: "text", delta: "Based on your files" });
    return { text: "Based on your files" };
  } }, async () => assert.fail());
  await assert.rejects(runMobileAgent(f.options), /agent_incomplete/);
  assert.equal(f.frames.some(e => e.type === "text"), false);
  assert.equal(f.charges(), 2);
});

test("agent is per device and turn, and revocation survives instant re-grant without ending chat", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>();
  const gateway: LlmGateway = { async generate(_, _budget, opts) {
    if (!opts?.tools) return { text: "regular chat" };
    started.resolve(opts.signal!);
    await finish.promise;
    opts.onDelta?.({ kind: "text", delta: "late" });
    return { text: "late" };
  } };
  const chats = deviceChats(() => ({ gateway, id: "model", label: "Demo" }), deviceAccess());
  const response = new ServerResponse(new IncomingMessage(new Socket()));
  const frames: StreamChunk[] = [];
  const send = (chunk: StreamChunk) => { frames.push(chunk); };
  const normal = { message: "one turn", history: [] };
  const task = { ...normal, agent: true };
  chats.grant("first", "model", true);
  chats.grant("second", "model");
  assert.equal(chats.agentAllowed("first", "different"), false);
  assert.equal(chats.agentAllowed("first", undefined), false);
  assert.equal(chats.agentAllowed("first", "model"), true);
  await assert.rejects(chats.chat("second", task, response, send), /agent_disabled/);
  await assert.rejects(chats.chat("first", task, response), /invalid_request/);
  await assert.rejects(chats.chat("first", { ...task, knowledge: {} }, response, send), /knowledge_disabled/);
  const pending = chats.chat("first", task, response, send);
  const signal = await started.promise;
  chats.setAgent("first", false);
  chats.setAgent("first", true);
  assert.equal(signal.aborted, true);
  finish.resolve();
  await assert.rejects(pending, /agent_disabled/);
  assert.equal(frames.some(frame => frame.text === "late"), false);
  assert.equal((await chats.chat("first", normal, response, send)).text, "regular chat");
  chats.setAgent("first", false);
  assert.equal((await chats.chat("first", normal, response, send)).text, "regular chat");
  chats.close();
});
