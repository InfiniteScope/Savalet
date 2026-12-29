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
type ReadResult = {
  error?: string; sessions: ConversationProfileSource[]; fingerprint?: string; bytes?: number;
  stats: { sessions: number; messages: number; limited: boolean; invalid?: true }; unchanged?: boolean;
};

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
    return async function scan(path?: string[], deep?: boolean) {
      worker.postMessage([{ client, since: now - 60_000, prior, paths: path && [path], deep }]);
      const [result] = await once(worker, "message") as [ReadResult];
      await once(worker, "message"); // batch complete
      assert.equal(result.error, undefined);
      assert.ok(!JSON.stringify(result).includes(noise));
      if (result.fingerprint) prior = result.fingerprint;
      return result;
    };
  }
  return { home, put, read, accepts, reuse };
}

const day = new Date(now);
const dir = [day.getFullYear(), day.getMonth() + 1, day.getDate()].map(part => String(part).padStart(2, "0")).join("/");
const rollout = ".codex/sessions/" + dir + "/rollout-test.jsonl";
const codex = { type: "session_meta", payload: { id, source: "vscode", thread_source: "user" } };
const completed = (text: string, ...blocks: object[]) => ({
  type: "event_msg", timestamp: stamp, payload: { thread_id: id, completed_at_ms: now, type: "item_completed",
    item: { type: "UserMessage", content: [{ type: "text", text }, ...blocks] } },
});
const media = (size: number) => ({ type: "response_item", payload: {
  type: "message", role: "user", content: [{ type: "input_image", image_url: "a".repeat(size) }], text: noise,
} });

test("Codex keeps independent typed text with images and excludes replay, synthetic blocks, mentions and tools", async t => {
  const { put, reuse } = fixture(t, "codex");
  const scan = await reuse();
  const image = { type: "local_image", path: noise, text: noise };
  const old = { type: "event_msg", timestamp: stamp, payload: { type: "user_message", message: answer, local_images: [noise] } };
  const bad = completed(noise);
  const rows = [
    codex, completed(user, image, { type: "image", url: noise }), old,
    { ...bad, timestamp: past },
    { ...bad, payload: { ...bad.payload, thread_id: "child" } },
    { ...bad, payload: { ...bad.payload, completed_at_ms: now - 86_400_000 } },
    { ...old, payload: { ...old.payload, text_elements: [{}], message: noise } },
    { ...bad, payload: { ...bad.payload, item: { ...bad.payload.item, synthetic: true } } },
    completed(noise, { type: "text", synthetic: true, text: noise }),
    completed(noise, { type: "tool_result", text: noise }), completed(noise, { type: "skill" }), media(2048),
  ];
  put(rollout, rows);
  for (const deep of [false, true]) {
    const result = await scan(undefined, deep);
    assert.deepEqual(result.stats, { sessions: 1, messages: 2, limited: false });
    assert.deepEqual(result.sessions[0]!.turns.filter(t => t.text).map(t => t.text), [user, answer]);
  }
  put(rollout, [...rows, completed("不要记录这段对话。", image)]);
  assert.deepEqual((await scan()).sessions, []);
});

test("one-shot Codex diagnostics expose counters only and never downgrade to a transcript outside tests", async t => {
  const { home, put } = fixture(t, "codex");
  const wrong = completed(noise);
  put(rollout, [codex, completed(user), completed(noise, { type: "skill" }), completed(noise.repeat(200)),
    { ...wrong, timestamp: past }, { ...wrong, payload: { ...wrong.payload, thread_id: "other" } }]);
  put(rollout.replace("test", "refusal"), [codex, completed("不要记录这段对话。")]);
  const start = (mode: string) => new Worker(new URL("./agent-learning-worker.mjs", import.meta.url), {
    workerData: { home, diagnostics: true, sources: [{ client: "codex", since: now - 60_000, deep: true }] },
    env: { ...process.env, NODE_ENV: mode },
  });
  const testWorker = start("test");
  const [result] = await once(testWorker, "message");
  await once(testWorker, "exit");
  assert.deepEqual(result, { stats: { sessions: 1, messages: 1, limited: false }, counts: {
    files: 2, considered: 2, userEvents: 6, readableBeforeTrim: 1, annotationsOrMixed: 1, overLength: 1,
    outsideWindow: 1, differentThread: 1, refusals: 1, removedByEarlierRefusals: 0,
  } });
  const normal = start("production");
  await assert.rejects(once(normal, "message"), /Invalid history diagnostics/);
});

test("a burst of Codex child threads cannot crowd out a recent owner conversation or bypass an opt-out", async t => {
  const { put, reuse } = fixture(t, "codex");
  const scan = await reuse();
  const owner = { ...codex, payload: { ...codex.payload, nested: { thread_source: "subagent", base_instructions: "" },
    base_instructions: "x".repeat(20 * 1024) } };
  put(rollout.replace("test", "z-owner"), [owner, completed(user)]);
  put(rollout.replace("test", "z-refused"), [codex, completed(noise), completed("不要记录这段对话。")]);
  for (let i = 0; i < 270; i++) {
    const child = { ...codex, payload: { ...codex.payload, thread_source: "subagent", base_instructions: "x".repeat(8192) } };
    put(rollout.replace("test", "child-" + i), [child, completed(noise)]);
  }
  for (const deep of [false, true]) {
    const result = await scan(undefined, deep);
    assert.deepEqual(result.stats, { sessions: 1, messages: 1, limited: false });
    assert.deepEqual(result.sessions[0]!.turns.map(t => t.text), [user]);
    assert.ok(result.bytes! < 1024 * 1024);
  }
});

test("Codex manual reconciliation handles split UTF-8 and truncation, rejects an oversized user event or a second header", async t => {
  const { put, reuse } = fixture(t, "codex");
  const scan = await reuse();
  const offset = Buffer.from(JSON.stringify(completed(user))).indexOf(user);
  // The first byte of the first Chinese character lands at the end of a chunk.
  const padding = 1024 ** 2 - Buffer.byteLength(JSON.stringify(media(0))) - offset - 2;
  const file = put(rollout, [codex, media(padding), completed(user)]);
  const deep = await scan(undefined, true);
  assert.deepEqual(deep.sessions[0]!.turns.map(t => t.text), [user]);
  appendFileSync(file, JSON.stringify(completed("a".repeat(70000) + "。不要记录这段对话。")) + "\n");
  const unsafe = await scan(undefined, true);
  assert.deepEqual(unsafe.stats, { sessions: 0, messages: 0, limited: true });
  put(rollout, [codex, completed(user), { ...codex, payload: { source: { subagent: {} } } }, completed(noise)]);
  assert.deepEqual((await scan(undefined, true)).sessions, []);
  put(rollout, [codex, ...Array.from({ length: 260 }, (_, i) => completed(user + i))]);
  const fresh = await scan(undefined, true);
  assert.deepEqual(fresh.stats, { sessions: 1, messages: 256, limited: true });
  assert.equal(fresh.sessions[0]!.turns[0]!.text, user + "4");
});

test("Codex streams whole rows between images and respects a refusal in the middle", async t => {
  const { put, reuse } = fixture(t, "codex");
  const scan = await reuse();
  const filler = Array(400).fill({ type: "response_item", payload: { role: "user", content: noise } });
  const rows = (text: string) => [codex, completed(answer), media(4 * 1024 ** 2), ...filler, completed(text),
    ...filler, media(1024 ** 2), completed("另一条用户消息")];
  put(rollout, rows(user));
  const result = await scan();
  assert.deepEqual(result.stats, { sessions: 1, messages: 3, limited: false });
  assert.deepEqual(result.sessions[0]!.turns.filter(t => t.text).map(t => t.text), [answer, user, "另一条用户消息"]);
  assert.ok(result.bytes! < 6 * 1024 ** 2);
  put(rollout, rows("请勿记录这段对话。"));
  assert.deepEqual((await scan()).sessions, []);
});

test("oversized Codex events require a known non-user envelope before their data, regardless of key order", async t => {
  const { put, reuse } = fixture(t, "codex");
  const scan = await reuse();
  const huge = "不要学习这段对话。" + "a".repeat(70000);
  const event = { timestamp: stamp, ordinal: 1, type: "event_msg" };
  for (const payload of [
    { message: huge, type: "user_message" },
    { type: "item_completed", thread_id: id, item: { content: [{ type: "text", text: huge }], type: "UserMessage" } },
    { nested: { type: "tool_result" }, message: huge, type: "user_message" },
    { message: huge + "a".repeat(5 * 1024 ** 2), type: "user_message" },
  ]) {
    put(rollout, [codex, completed(user), { ...event, payload }, completed(answer)]);
    for (const deep of [false, true]) {
      const result = await scan(undefined, deep);
      assert.deepEqual(result.stats, { sessions: 0, messages: 0, limited: true });
      assert.deepEqual(result.sessions, []);
    }
  }
  put(rollout, [codex, completed(user), { ...event, payload: { type: "item_completed", thread_id: id, turn_id: "turn",
    item: { type: "CommandExecution", result: huge } } }, { type: "token_usage_record" }, completed(answer)]);
  assert.deepEqual((await scan(undefined, true)).stats, { sessions: 1, messages: 2, limited: false });
});

test("invalid headers, broken JSON and malformed rows report only aggregate diagnostics", async t => {
  const { put, reuse } = fixture(t, "codex");
  const scan = await reuse();
  const bad = { sessions: 0, messages: 0, limited: true, invalid: true };
  put(rollout, [{ type: "unrecognized" }, completed(noise)]);
  assert.deepEqual((await scan()).stats, bad);
  const file = put(rollout, [codex, completed(user)]);
  appendFileSync(file, "{broken}\n");
  assert.deepEqual((await scan()).stats, bad);
  assert.deepEqual((await scan(undefined, true)).stats, bad);
  put(rollout, [codex, { type: "unrecognized" }]);
  assert.deepEqual((await scan()).stats, bad);
  put(rollout, [{ ...codex, payload: { source: { subagent: {} } } }, completed(noise)]);
  assert.deepEqual((await scan()).stats, { sessions: 0, messages: 0, limited: false });
  const gemini = fixture(t, "gemini-cli");
  const json = gemini.put(".gemini/tmp/demo/chats/session-2026-01-01T00-00-c013e6cb.json", {});
  const check = await gemini.reuse();
  assert.deepEqual((await check()).stats, bad);
  writeFileSync(json, "{broken}");
  assert.deepEqual((await check()).stats, bad);
});

test("a timed-out Codex read returns no fingerprint and a retry can read the unchanged file", async t => {
  const { home, put, reuse } = fixture(t, "codex");
  put(rollout, [codex, completed(user), media(3 * 1024 ** 2)]);
  const clock = 'let tick = 0; Object.defineProperty(performance, "now", {value: () => tick += 10000});';
  const worker = new Worker(new URL("./agent-learning-worker.mjs", import.meta.url), {
    workerData: { home, sources: [{ client: "codex", since: now - 60_000, deep: true }] },
    execArgv: ["--import", "data:text/javascript," + encodeURIComponent(clock)],
  });
  const [result] = await once(worker, "message");
  await once(worker, "exit");
  assert.deepEqual(result, { client: "codex", error: "unavailable" });
  const retry = await reuse();
  assert.deepEqual((await retry(undefined, true)).stats, { sessions: 1, messages: 1, limited: false });
});

test("manual Codex scans reconcile the middle of long threads and retain their cursor across automatic checks", async t => {
  const { put, reuse } = fixture(t, "codex");
  const scan = await reuse();
  const rows = [codex, media(6 * 1024 ** 2), ...Array.from({ length: 75 }, (_, i) => completed(user + i)),
    media(6 * 1024 ** 2), completed(answer)];
  const file = put(rollout, rows);
  put(rollout.replace("test", "child"), [{ ...codex, payload: { ...codex.payload, source: { subagent: {} } } }, completed(noise)]);
  const fast = await scan();
  assert.deepEqual(fast.stats, { sessions: 0, messages: 0, limited: true, deferred: 1 });
  assert.deepEqual(fast.sessions, []);
  assert.ok(fast.bytes! < 65536);
  const all = await scan(undefined, true);
  assert.deepEqual(all.stats, { sessions: 1, messages: 76, limited: false });
  assert.ok(all.bytes! > 12 * 1024 ** 2);
  assert.equal((await scan()).unchanged, true);
  assert.equal((await scan(undefined, true)).unchanged, true);
  appendFileSync(file, JSON.stringify(completed(user)) + "\n");
  const updated = await scan();
  assert.deepEqual(updated.stats, { sessions: 1, messages: 77, limited: false });
  assert.ok(updated.bytes! < 40000);
  assert.equal((await scan(undefined, true)).unchanged, true);
  put(rollout, [...rows.slice(0, 2), completed("不要学习我的偏好。"), ...rows.slice(2), completed(user)]);
  assert.deepEqual((await scan()).sessions, []);
  assert.deepEqual((await scan(undefined, true)).sessions, []);
  appendFileSync(file, JSON.stringify(completed(user)) + "\n");
  assert.deepEqual((await scan()).sessions, []);
});

for (const client of ["antigravity", "antigravity-cli"]) {
  test(client + " isolates the original explicit request, boundaries and authorization time", async t => {
    const f = fixture(t, client);
    const folder = ".gemini/" + client + "/brain/" + id + "/.system_generated/logs/";
    const row = (text: string) => ({ type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", created_at: stamp,
      content: "<USER_REQUEST>\n" + text + "\n</USER_REQUEST>\n<ADDITIONAL_METADATA>" + noise +
        "</ADDITIONAL_METADATA><USER_SETTINGS_CHANGE>" + noise + "</USER_SETTINGS_CHANGE>" });
    const asLog = (items: object[]) => items.map((item, step_index) => ({ step_index, ...item }));
    f.put(folder + "transcript_full.jsonl", asLog([row(noise)]));
    f.put(folder.replace("logs/", "tools/") + "transcript.jsonl", asLog([row(noise)]));
    f.put(folder + "transcript.jsonl", asLog([
      { ...row(noise), type: "SYSTEM_MESSAGE", source: "SYSTEM" },
      { ...row(noise), created_at: past },
      { ...row(noise), source: "SYSTEM" },
      { ...row(noise), type: "PLANNER_RESPONSE", source: "MODEL", thinking: noise },
      { ...row(noise), media: ["image"] },
      { ...row(noise), status: "CANCELED" },
      { ...row(noise), truncated_fields: ["content"] },
      { ...row(noise), content: row(noise).content + row(noise).content },
      row(user),
    ]));
    const sessions = await f.read();
    assert.equal(sessions.length, 1);
    assert.deepEqual(sessions[0]!.turns.filter(r => r.text).map(r => r.text), [user]);
    f.put(folder + "transcript.jsonl", asLog([row(user), row("这次聊天里不要学习我的偏好。"), row(user)]));
    assert.deepEqual(await f.read(), []);
    f.put(folder + "transcript.jsonl", asLog([row(user), { ...row("这次聊天里不要学习我的偏好。"), media: ["image"] }]));
    assert.deepEqual(await f.read(), []);
    f.put(folder + "transcript.jsonl", asLog([row(user), row("这段聊天不要记住。顺便解释一下 x < 3。")]));
    assert.deepEqual(await f.read(), []);
    f.put(folder + "transcript.jsonl", asLog([row(user), { ...row(user), parentSessionId: "parent" }]));
    assert.deepEqual(await f.read(), []);
  });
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
