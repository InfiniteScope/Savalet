import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import type { ConversationProfileSource } from "@savalet/profile-user";
import { historyLayout, matchesHistoryPath } from "./agent-history-registry.mjs";

const now = Date.now() - 500;
const timestamp = new Date(now).toISOString();
const old = now - 86400000;
const id = "c013e6cb-a3c7-40ef-b024-5f2027cbf894";
const other = "a9999672-e0cc-4329-a661-a0a68bf1dfe0";
const noise = "不应传到归纳器";
const user = "我做旅行相册喜欢按日期整理。";
const reply = "分成三天，按时间排列。";
const project = "D-资料-周末 旅行";

function fixture(t: TestContext, client: "workbuddy-history" | "qoder-history") {
  const home = mkdtempSync(join(tmpdir(), "savalet-transcript-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  function put(dir: string, name: string, rows: unknown[]) {
    const path = join(home, dir, "projects", project, name + ".jsonl");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, rows.map(x => JSON.stringify(x)).join("\n") + "\n");
    return path;
  }
  type Result = {
    sessions: ConversationProfileSource[]; fingerprint?: string; unchanged?: boolean; error?: string;
    stats: { messages: number; limited: boolean; invalid?: boolean };
  };
  async function read(prior?: string) {
    const worker = new Worker(new URL("./agent-learning-worker.mjs", import.meta.url), {
      workerData: { home, sources: [{ client, since: now - 60000, prior }] },
    });
    const result = await new Promise<Result>((resolve, reject) => {
      let message: Result;
      worker.on("message", value => { message = value; });
      worker.once("error", reject);
      worker.once("exit", code => code || !message ? reject(Error("worker failed")) : resolve(message));
    });
    const serialized = JSON.stringify(result);
    for (const secret of [noise, id, other, project]) assert.ok(!serialized.includes(secret));
    return result;
  }
  return { home, read, put };
}

function work(text: string, sessionId = id) {
  return { type: "message", role: "user", sessionId, timestamp: now,
    content: [{ type: "input_text", text: "<user_query>" + text + "</user_query>" }] };
}
function qoder(text: string, sessionId = id) {
  return { type: "user", message: { role: "user", content: text }, sessionId, timestamp };
}

test("WorkBuddy reads only the typed query, never reminders, tools, nested records or previous messages", async t => {
  const { put, read } = fixture(t, "workbuddy-history");
  put(".workbuddy", id, [
    { type: "file-history-snapshot", sessionId: id, files: [noise] },
    { ...work(noise), timestamp: old },
    { ...work(noise), content: [{ type: "input_text", text: "<system-reminder><user_query>" + noise + "</user_query></system-reminder>" }] },
    { ...work(noise), content: [{ type: "input_text", text: "<previous_user_message>" + noise + "</previous_user_message>" },
      { type: "input_text", text: '<system-reminder data-role="user-context">' + noise + "</system-reminder>\n<user_query>" + user + "</user_query>" }] },
    { type: "ai-title", sessionId: id, aiTitle: noise },
    { type: "function_call_result", sessionId: id, role: "user", content: work(noise).content },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: reply }], sessionId: id, timestamp: now },
    work("对，我一直这样做。"),
    { ...work(noise), content: [...work(noise).content, { type: "input_image" }] },
    { ...work(noise), content: [...work(noise).content, ...work(noise).content] },
    { ...work(noise), origin: { kind: "subagent" } },
    { ...work(noise), isMeta: true },
    { ...work(noise), timestamp: now + 86400000 },
  ]);
  put(".workbuddy", "subagents/" + other, [work(noise, other)]);
  put(".workbuddy-ai", other, [{ ...work(noise, other), content: [{ type: "input_text",
    text: "<automation_system_reminder>auto</automation_system_reminder><user_query>" + noise + "</user_query>" }] }]);
  const result = await read();
  assert.equal(result.stats.messages, 2);
  assert.deepEqual(result.sessions[0]!.turns.filter(x => x.text).map(x => x.text), [user, reply, "对，我一直这样做。"]);
  assert.equal((await read(result.fingerprint)).unchanged, true);
});

test("WorkBuddy rejects ambiguous ownership, opt-outs and replays including the legacy root", async t => {
  const { read, put } = fixture(t, "workbuddy-history");
  put(".workbuddy-ai", id, [work(user)]);
  assert.equal((await read()).stats.messages, 1);
  put(".workbuddy-ai", id, [work(user), { ...work(user), content: [...work(user).content, ...work("这段聊天不要记住。").content] }]);
  assert.deepEqual((await read()).sessions, []);
  put(".workbuddy-ai", id, [work(noise), { ...work("这段聊天不要记住。"), attachments: ["private"] }]);
  put(".workbuddy", other, [work(noise, other), work(user)]);
  assert.deepEqual((await read()).sessions, []);
  put(".workbuddy", other, [{ ...work(noise, other), parentSessionId: id }]);
  assert.deepEqual((await read()).sessions, []);
});

test("WorkBuddy respects single-account catalog deletion even with a live WAL, and never creates a sidecar", async t => {
  const { home, read, put } = fixture(t, "workbuddy-history");
  put(".workbuddy", id, [work(user)]);
  put(".workbuddy", other, [work(noise, other)]);
  const dir = join(home, ".workbuddy"), path = join(dir, "workbuddy.db");
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT,deleted_at INTEGER,transport TEXT)");
    const insert = db.prepare("INSERT INTO sessions VALUES (?, 'owner', NULL, ?)");
    insert.run(id, "local");
    insert.run(other, "cloud");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const before = await read();
    assert.equal(before.stats.messages, 1);
    db.prepare("UPDATE sessions SET deleted_at=? WHERE id=?").run(now, id);
    const wal = readFileSync(path + "-wal");
    assert.deepEqual((await read(before.fingerprint)).sessions, []);
    assert.deepEqual(readFileSync(path + "-wal"), wal);
    db.prepare("UPDATE sessions SET user_id='second' WHERE id=?").run(other);
    assert.equal((await read()).error, "unavailable");
  } finally { db.close(); }
  const before = readdirSync(dir);
  const bytes = readFileSync(path);
  assert.equal((await read()).error, "unavailable");
  assert.deepEqual(readdirSync(dir), before);
  assert.deepEqual(readFileSync(path), bytes);
});

test("WorkBuddy reports unverified plain text, accepts a typed origin, and cannot count mirrors twice", async t => {
  const { read, put } = fixture(t, "workbuddy-history");
  const plain = { ...work(noise), content: [{ type: "input_text", text: noise }] };
  put(".workbuddy", id, [plain]);
  const unsupported = await read();
  assert.equal(unsupported.stats.invalid, true);
  assert.deepEqual(unsupported.sessions, []);
  const record = { ...plain, origin: { kind: "human" }, content: [{ type: "input_text", text: user }] };
  put(".workbuddy", id, [record]);
  put(".workbuddy-ai", id, [record]);
  const result = await read();
  assert.equal(result.stats.messages, 1);
  assert.equal(result.sessions[0]!.turns[0]!.text, user);
});

test("Qoder IDE and CLI keep main human inputs, including CN, without Qwen, tool, injected or expanded text", async t => {
  const { read, put } = fixture(t, "qoder-history");
  const spec = historyLayout("qoder-history");
  assert.ok(matchesHistoryPath(spec, [project, id + ".jsonl"]));
  assert.ok(matchesHistoryPath(spec, [project, "transcript", id + ".jsonl"]));
  assert.ok(!matchesHistoryPath(spec, [project, "chats", id + ".jsonl"]));
  assert.ok(!matchesHistoryPath(spec, [project, "transcript", "..", id + ".jsonl"]));
  put(".qoder", "transcript/" + id, [
    { type: "session_meta", sessionId: id, data: { meta_type: "session_info", content: { session_type: "assistant", mode: "agent" } } },
    { ...qoder(noise), timestamp: new Date(old).toISOString() },
    { ...qoder(noise), isMeta: true },
    { ...qoder(noise), toolUseResult: noise },
    { ...qoder(noise), message: { role: "user", content: [{ type: "tool_result", content: noise }] } },
    qoder(user),
    { type: "assistant", sessionId: id, timestamp, message: { role: "assistant", content: [{ type: "text", text: reply }] } },
    qoder("以后都用这个顺序。"),
    { ...qoder(noise), origin: { kind: "remote" }, humanInput: { text: noise } },
    qoder("<system-reminder>" + noise + "</system-reminder>"),
  ]);
  put(".qoder-cn", other, [{ ...qoder(noise, other), humanInput: { text: user }, origin: { kind: "human" },
    message: { role: "user", content: [{ type: "text", text: noise }] } }]);
  put(".qwen", "chats/" + other, [qoder(noise, other)]);
  put(".qoder", "subagents/" + id, [qoder(noise)]);
  const result = await read();
  assert.equal(result.stats.messages, 3);
  assert.equal(result.sessions.length, 2);
  assert.ok(result.sessions.some(s => s.turns.some(turn => turn.text === reply)));
  assert.equal(result.sessions.filter(s => s.turns.some(turn => turn.text === user)).length, 2);
});

test("Qoder rejects wrong session, missing IDE header, branch, child, refusal, unsupported clock and linked files", async t => {
  const { put, read, home } = fixture(t, "qoder-history");
  put(".qoder", "transcript/" + id, [qoder(noise)]);
  put(".qoder-cn", other, [qoder(noise, other), qoder(user)]);
  assert.deepEqual((await read()).sessions, []);
  put(".qoder", "transcript/" + id, [{ type: "session_meta", sessionId: id, data: { meta_type: "session_info", content: { session_type: "child" } } }, qoder(noise)]);
  put(".qoder-cn", other, [qoder(noise, other), qoder("不要学习这段对话。", other)]);
  assert.deepEqual((await read()).sessions, []);
  put(".qoder-cn", other, [qoder(noise, other), { type: "rewind" }]);
  assert.deepEqual((await read()).sessions, []);
  const path = put(".qoder-cn", other, [qoder(noise, other), { ...qoder(user, other), timestamp: null }]);
  assert.deepEqual((await read()).sessions, []);
  linkSync(path, join(home, "outside"));
  assert.equal((await read()).error, "unavailable");
});

test("Qoder drops a malformed session without discarding other sessions", async t => {
  const { put, read } = fixture(t, "qoder-history");
  put(".qoder-cn", id, [qoder(user)]);
  const path = put(".qoder", other, []);
  writeFileSync(path, JSON.stringify(qoder(noise, other)) + "\n{broken\n");
  const result = await read();
  assert.equal(result.stats.invalid, true);
  assert.equal(result.stats.messages, 1);
  assert.equal(result.sessions[0]!.turns[0]!.text, user);
});
