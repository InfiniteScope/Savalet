import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import type { ConversationProfileSource } from "@savalet/profile-user";
import { localSuggestions } from "./agent-learning.ts";

const now = Date.now();
const stamp = new Date(now).toISOString();
const past = new Date(now - 86_400_000).toISOString();
const id = "c013e6cb-a3c7-40ef-b024-5f2027cbf894";
const user = "我写周报时喜欢先放关键数据。";
const answer = "先列数据，再列进度。";
const noise = "以后叫我误收";
type ReadResult = { error?: string; sessions: ConversationProfileSource[]; fingerprint?: string; bytes?: number };

// Exercise the real directory traversal, consent cutoff, reader and suggestion
// pipeline. No transcripts or settings from the account running tests are used.
function fixture(t: TestContext, client: string) {
  const home = mkdtempSync(join(tmpdir(), "savalet-format-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  function put(path: string, value: unknown) {
    const file = join(home, path);
    mkdirSync(dirname(file), { recursive: true });
    const body = path.endsWith(".jsonl")
      ? (value as unknown[]).map(x => JSON.stringify(x)).join("\n") + "\n"
      : JSON.stringify(value);
    writeFileSync(file, body);
    return file;
  }
  async function read() {
    const worker = new Worker(new URL("./agent-learning-worker.mjs", import.meta.url), {
      workerData: { home, sources: [{ client, since: now - 60_000 }] },
    });
    const result = await new Promise<ReadResult>((resolve, reject) => {
      let row: ReadResult;
      worker.on("message", data => { row = data; });
      worker.once("error", reject);
      worker.once("exit", code => code || !row ? reject(Error("no worker result")) : resolve(row));
    });
    assert.equal(result.error, undefined);
    assert.ok(!JSON.stringify(result).includes(noise), "unexpected text from a non-user record");
    return result.sessions;
  }
  async function accepts() {
    const sessions = await read();
    assert.equal(sessions.length, 1);
    assert.match(sessions[0]!.session_id, /^[a-f0-9]{64}$/);
    assert.deepEqual(sessions[0]!.turns.filter(t => t.text).map(t => [t.role, t.text]), [
      ["user", user], ["assistant", answer],
    ]);
    const proposed = localSuggestions(sessions);
    assert.equal(proposed.length, 1);
    assert.match(proposed[0]!.value, /关键数据/);
  }
  async function reuse() {
    const worker = new Worker(new URL("./agent-learning-worker.mjs", import.meta.url), {
      workerData: { home, sources: [], reuse: true },
    });
    t.after(async () => { await worker.terminate(); });
    await once(worker, "message"); // empty startup batch
    let prior: string | undefined;
    return async function scan(path?: string[]) {
      worker.postMessage([{ client, since: now - 60_000, prior, paths: path && [path] }]);
      const [result] = await once(worker, "message") as [ReadResult];
      await once(worker, "message"); // batch complete
      assert.equal(result.error, undefined);
      assert.ok(!JSON.stringify(result).includes(noise));
      prior = result.fingerprint;
      return result;
    };
  }
  return { put, read, accepts, reuse };
}

test("Gemini CLI accepts main-session JSON and JSONL and skips transformed prompts, tool calls and nested recordings", async t => {
  const { put, read, accepts } = fixture(t, "gemini-cli");
  const dir = ".gemini/tmp/sample/chats/";
  const base = "session-2026-01-01T00-00-c013e6cb";
  const header = { sessionId: id, kind: "main", projectHash: "demo", startTime: past };
  const prompt = { type: "user", id: "one", timestamp: stamp, content: [{ text: user }] };
  const messages = [
    { ...prompt, content: [{ text: noise }], timestamp: past },
    { ...prompt, content: [{ text: noise }], displayContent: [{ text: "/skill" }] },
    { ...prompt, content: [{ text: noise }, { inlineData: {} }] },
    { ...prompt, content: [{ text: noise, functionResponse: {} }] },
    { ...prompt, content: [{ text: noise, thought: true }] },
    { ...prompt, content: noise, synthetic: true },
    prompt,
    { type: "gemini", id: "two", timestamp: stamp, content: [{ text: answer }], thoughts: [{ text: noise }] },
  ];
  put(dir + "nested/" + base + ".json", { ...header, messages: [{ ...prompt, content: noise }] });
  put(dir + base + ".json", { ...header, messages });
  await accepts();
  put(dir + base + ".json", { ...header, kind: "subagent", messages });
  put(dir + base + ".jsonl", [header, ...messages, { $set: { lastUpdated: stamp } }]);
  await accepts();
  for (const edit of [{ $rewindTo: "one" }, { $patch: { removeIds: ["one"] } },
    { $patch: { updates: [{ id: "one", content: noise }] } }]) {
    put(dir + base + ".jsonl", [header, ...messages, edit]);
    assert.deepEqual(await read(), []);
  }
});

test("Qwen Code requires recorded provenance and rejects forks, delegated prompts and mismatched session IDs", async t => {
  const { put, read, accepts } = fixture(t, "qwen-code");
  const file = ".qwen/projects/sample/chats/" + id + ".jsonl";
  const root = { type: "system", provenance: "system", uuid: "init", sessionId: id, parentUuid: null, timestamp: past };
  const bad = { type: "user", uuid: "one", parentUuid: "init", sessionId: id, provenance: "real_user",
    timestamp: stamp, message: { role: "user", parts: [{ text: noise }] } };
  const rows = [
    root, { ...bad, subtype: "agent_message" }, { ...bad, provenance: "external_agent" },
    { ...bad, provenance: "mod_prompt" }, { ...bad, timestamp: past }, { ...bad, provenance: undefined },
    { ...bad, systemPayload: { displayText: "original", hookContext: noise } },
    { ...bad, externalInputKind: "message" },
    { ...bad, subtype: "mid_turn_user_message", systemPayload: { displayText: noise, hasInlineTextAttachment: true } },
    { ...bad, message: { role: "user", parts: [{ text: noise }, { fileData: {} }] } },
    { ...bad, uuid: "real", message: { role: "user", parts: [{ text: user }] },
      systemPayload: { displayText: user, hookContext: "" } },
    { ...bad, uuid: "reply", type: "assistant", provenance: "assistant_output",
      message: { role: "model", parts: [{ text: answer }] } },
  ];
  put(file, rows);
  await accepts();
  put(file, rows.map(row => row.uuid === "real" ? { ...row, subtype: "mid_turn_user_message" } : row));
  await accepts();
  put(file, [...rows, { ...root, subtype: "parent_session" }]);
  assert.deepEqual(await read(), []);
  put(file, [...rows, { ...bad, sessionId: "another" }]);
  assert.deepEqual(await read(), []);
});

test("Kimi Code only takes the main wire's original user prompt once", async t => {
  const { put, read, accepts } = fixture(t, "kimi-code");
  const path = ".kimi-code/sessions/project_a/session_" + id + "/agents/";
  const file = path + "main/wire.jsonl";
  const header = { type: "metadata", protocol_version: "1.5", created_at: now - 1000 };
  const prompt = { type: "turn.prompt", time: now, agentId: "main", trigger: "normal", turnId: 1,
    origin: { kind: "user", clientMetadata: [{ display_text: user }] }, input: [{ type: "text", text: user }] };
  const bad = { ...prompt, input: [{ type: "text", text: noise }] };
  const event = (type: string, data: object) => ({ type: "context.append_loop_event", time: now, agentId: "main",
    event: { type, step: 0, turnId: "1", ...data } });
  const part = (stepUuid: string, text: string, type = "text") =>
    event("content.part", { stepUuid, part: { type, text } });
  const rows = [
    header, { ...bad, origin: { kind: "user-slash" } }, { ...bad, time: now - 86_400_000 },
    bad, { ...bad, origin: { kind: "user", skillActivations: [{}] } },
    { ...bad, agentId: "child", origin: { kind: "user" } },
    { ...bad, input: [...bad.input, { type: "image_url" }] }, prompt,
    { type: "context.append_message", message: { role: "user", content: bad.input }, time: now },
    { type: "context.append_message", message: { role: "assistant", content: bad.input }, time: now },
    event("step.begin", { uuid: "a" }), part("a", noise), event("step.end", { uuid: "a", finishReason: "interrupted" }),
    event("step.begin", { uuid: "b" }), part("b", noise), event("tool.call", { stepUuid: "b" }),
    event("step.end", { uuid: "b", finishReason: "tool_use" }),
    event("step.begin", { uuid: "c" }), part("a", noise), part("c", noise, "think"), part("c", answer),
    event("step.end", { uuid: "c", finishReason: "end_turn" }),
  ];
  put(path + "agent-child/wire.jsonl", [header, bad]);
  put(file, rows);
  await accepts();
  put(file, [{ ...header, protocol_version: "1.1" },
    { ...prompt, agentId: undefined, turnId: undefined, origin: { kind: "user" } }, ...rows.slice(-5)]);
  await accepts();
  put(file, [...rows, { type: "agent.switched", time: now }]);
  assert.deepEqual(await read(), []);
  for (const change of [{ protocol_version: "future" }, { min_protocol_version: "2.0" }]) {
    put(file, [{ ...header, ...change }, prompt]);
    assert.deepEqual(await read(), []);
  }
});

test("Copilot CLI ignores checkpoint copies, continuation turns, subagents, tools, attachments and transformedContent", async t => {
  const { put, read, accepts } = fixture(t, "copilot-cli");
  const path = ".copilot/session-state/" + id + "/events.jsonl";
  const header = { type: "session.start", parentId: null, timestamp: past, data: { sessionId: id, copilotVersion: "1" } };
  const msg = { type: "user.message", timestamp: stamp, data: { content: noise } };
  const hidden = [{ agentAuthored: true }, { parentAgentTaskId: "child" }, { source: "skill-pdf" },
    { isAutopilotContinuation: true }, { actorLogin: "collab" }, { attachments: [{}] }];
  const rows = [
    header, ...hidden.map(fields => ({ ...msg, data: { ...msg.data, ...fields } })),
    { ...msg, checkpoint: true }, { ...msg, agentId: "child" }, { ...msg, timestamp: past },
    { ...msg, data: { content: user, transformedContent: noise } },
    { ...msg, type: "assistant.message", data: { content: noise, chunkIndex: 0, chunkCount: 2 } },
    { ...msg, type: "assistant.message", data: { content: answer, reasoningText: noise, chunkIndex: 1, chunkCount: 2 } },
  ];
  const file = put(path, rows);
  const original = readFileSync(file);
  await accepts();
  assert.deepEqual(readFileSync(file), original);
  put(path, [{ ...header, data: { ...header.data, detachedFromSpawningParentSessionId: "fork" } }, msg]);
  assert.deepEqual(await read(), []);
});

test("Cline lead sessions require a matching interactive manifest and explicit turn timestamps", async t => {
  const { put, read, accepts } = fixture(t, "cline");
  const dir = ".cline/data/sessions/" + id + "/";
  const manifest = { version: 1, session_id: id, source: "cli", interactive: true };
  const msg = { role: "user", content: noise, ts: now };
  const doc = { version: 1, agent: "lead", sessionId: id, origin: { source: "cli", mode: "user", sessionId: id },
    messages: [
      { ...msg, ts: undefined }, { ...msg, metadata: { kind: "compaction_summary" } },
      { ...msg, content: "[TASK RESUMPTION] " + noise },
      { ...msg, metadata: { displayRole: "system" } }, { ...msg, agent: "subagent" },
      { ...msg, content: [{ type: "tool_result", text: noise }] },
      { ...msg, content: user }, { role: "assistant", content: [{ type: "text", text: answer }], ts: now },
    ] };
  const sidecar = dir + id + ".json";
  put(dir + id + ".messages.json", doc);
  assert.deepEqual(await read(), []);
  put(sidecar, manifest);
  await accepts();
  for (const metadata of [{ fork: {} }, { importedFrom: {} }, { sessionHistoryOrigin: { trigger: "scheduled" } }]) {
    put(sidecar, { ...manifest, metadata });
    assert.deepEqual(await read(), []);
  }
});

test("Roo Code CLI checks the task ID and opening line before separating feedback from replies", async t => {
  const { put, read, accepts } = fixture(t, "roo-code");
  const dir = ".vscode-mock/global-storage/tasks/" + id + "/";
  const task = { id, task: "hello" };
  const row = { type: "say", say: "text", ts: now, text: noise };
  put(dir + "ui_messages.json", [
    { ...row, ts: now - 86_400_000, text: "hello" }, { ...row, say: "tool" }, { ...row, type: "ask" },
    { ...row, say: "user_feedback", images: ["data"] }, { ...row, say: "user_feedback", text: user },
    { ...row, partial: true }, { ...row, say: "completion_result", text: answer },
  ]);
  put(dir + "history_item.json", task);
  await accepts();
  for (const extra of [{ parentTaskId: "fork" }, { id: "another" }, { task: "different" }]) {
    put(dir + "history_item.json", { ...task, ...extra });
    assert.deepEqual(await read(), []);
  }
});

test("Copilot CLI retries a partial line, reuses the previous reply and resets context after rotation", { timeout: 5000 }, async t => {
  const { put, reuse } = fixture(t, "copilot-cli");
  const path = ".copilot/session-state/" + id + "/events.jsonl";
  const header = { type: "session.start", parentId: null, timestamp: past, data: { sessionId: id, copilotVersion: "1" } };
  const file = put(path, [
    header, ...Array(12).fill({ type: "tool.execution_complete", data: { content: "x".repeat(20_000) } }),
    { type: "assistant.message", timestamp: stamp, data: { content: answer } },
  ]);
  const scan = await reuse();
  const cold = await scan();
  const msg = JSON.stringify({ type: "user.message", timestamp: stamp, data: { content: user } });
  appendFileSync(file, msg.slice(0, -3));
  assert.deepEqual((await scan([id, "events.jsonl"])).sessions, []);
  appendFileSync(file, msg.slice(-3) + "\n");
  const warm = await scan([id, "events.jsonl"]);
  assert.ok(warm.bytes! < cold.bytes! / 2);
  assert.deepEqual(warm.sessions[0]?.turns.map(item => item.text), [answer, user]);
  put(path, [{ ...header, data: { ...header.data, sessionId: "another" } }, { ...JSON.parse(msg), data: { content: noise } }]);
  assert.deepEqual((await scan([id, "events.jsonl"])).sessions, []);
});

test("A changed Roo task manifest alone invalidates cached attribution", { timeout: 5000 }, async t => {
  const { put, reuse } = fixture(t, "roo-code");
  const dir = ".vscode-mock/global-storage/tasks/" + id + "/";
  const sidecar = dir + "history_item.json";
  put(dir + "ui_messages.json", [{ type: "say", say: "text", ts: now, text: user }]);
  put(sidecar, { id, task: user });
  const scan = await reuse();
  assert.equal((await scan()).sessions[0]?.turns[0]?.text, user);
  put(sidecar, { id, task: user, parentTaskId: "subtask" });
  assert.deepEqual((await scan([id, "history_item.json"])).sessions, []);
  put(sidecar, { id, task: user });
  assert.equal((await scan([id, "history_item.json"])).sessions[0]?.turns[0]?.text, user);
});
