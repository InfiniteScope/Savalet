import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import type { ConversationProfileSource } from "@savalet/profile-user";
import { localSuggestions } from "./agent-learning.ts";

const legacy = `
  CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT);
  CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
  CREATE TABLE part(id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, data TEXT);
  CREATE INDEX part_message_id_id_idx ON part(message_id, id);
  INSERT INTO session VALUES ('root',NULL),('child','root');
`;
const modern = `
  CREATE TABLE session_v2(id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT);
  CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
  CREATE INDEX session_message_time_created_idx ON session_message(time_created);
  CREATE TABLE session_part(message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT, PRIMARY KEY(message_id, ordinal));
  INSERT INTO session_v2 VALUES ('root',NULL,NULL),('child','root',NULL),('fork',NULL,'root');
`;
const time = Date.now() - 5000;
const excluded = "以后叫我不该出现";
type Result = {
  sessions: ConversationProfileSource[]; fingerprint?: string; unchanged?: boolean; error?: string;
  refusedTurns?: string[]; pendingTurns?: string[];
  stats: { sessions: number; messages: number; limited: boolean; invalid?: true };
};

function fixture(t: TestContext, schema: string, insert: (db: DatabaseSync) => void) {
  const home = mkdtempSync(join(tmpdir(), "savalet-opencode-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, ".local", "share", "opencode", "opencode.db");
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try { db.exec("BEGIN;" + schema); insert(db); db.exec("COMMIT"); } finally { db.close(); }
  const initial = readFileSync(path);
  return async (prior?: string) => {
    const worker = new Worker(new URL("./agent-learning-worker.mjs", import.meta.url), {
      workerData: { home, sources: [{ client: "opencode", since: time - 100, prior }] },
    });
    const result = await new Promise<Result>((resolve, reject) => {
      let message: Result;
      worker.on("message", value => { message = value; });
      worker.once("error", reject);
      worker.once("exit", code => code || !message ? reject(Error("worker failed")) : resolve(message));
    });
    assert.deepEqual(readFileSync(path), initial);
    return result;
  };
}

function legacyUser(db: DatabaseSync, id: string, text: string, partSession = "root") {
  db.prepare("INSERT INTO message VALUES(?,?,?,?)").run(id, "root", time, JSON.stringify({ role: "user" }));
  db.prepare("INSERT INTO part VALUES(?,?,?,?)").run(id, partSession, id, JSON.stringify({ type: "text", text }));
}

test("OpenCode v2 uses only fresh root messages and the final reply, even alongside legacy tables", async t => {
  const read = fixture(t, legacy + modern, db => {
    legacyUser(db, "legacy", excluded);
    const message = db.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)");
    const part = db.prepare("INSERT INTO session_part VALUES(?,?,?,?,?)");
    const body = { text: excluded, files: [] };
    for (const session of ["child", "fork", "missing"]) {
      message.run(session, session, "user", 1, time, JSON.stringify(body));
    }
    message.run("old", "root", "user", 1, time - 500, JSON.stringify(body));
    message.run("import", "root", "user", 1, time, JSON.stringify({ ...body, time: { created: time - 500 } }));
    message.run("later", "root", "user", 2, time + 600000, JSON.stringify(body));
    for (const type of ["system", "synthetic", "compaction", "tool"]) {
      message.run(type, "root", type, 3, time, JSON.stringify(body));
    }
    for (const [n, extra] of [{ synthetic: true }, { ignored: true }, { agent: "compaction" },
      { role: "assistant" }, { files: [{ type: "file" }] }].entries()) {
      message.run("flag" + n, "root", "user", 4, time, JSON.stringify({ ...body, ...extra }));
    }
    message.run("u", "root", "user", 5, time, JSON.stringify({ text: "以后叫我青山", files: [] }));
    message.run("a", "root", "assistant", 6, time, JSON.stringify({ finish: "stop", content: [] }));
    for (const [n, type] of ["reasoning", "tool", "text"].entries()) {
      part.run("a", "root", n, type, JSON.stringify({ type: "text", text: type === "text" ? "第一步 打开\n第二步 选择" : excluded }));
    }
    message.run("idle", "root", "idle", 7, time, "{}");
    message.run("u2", "root", "user", 8, time, JSON.stringify({ text: "照着步骤跑通了，以后就这样。" }));
  });
  const result = await read();
  assert.equal(result.sessions.length, 1);
  assert.deepEqual(result.stats, { sessions: 1, messages: 2, limited: false });
  assert.match(result.sessions[0]!.session_id, /^[a-f0-9]{64}$/);
  assert.deepEqual(result.sessions[0]!.turns.map(t => [t.role, t.text]), [
    ["user", "以后叫我青山"], ["assistant", "第一步 打开\n第二步 选择"], ["user", "照着步骤跑通了，以后就这样。"],
  ]);
  assert.deepEqual(localSuggestions(result.sessions).map(c => c.key).sort(), ["behavior_steps", "preferred_address"]);
  assert.equal((await read(result.fingerprint)).unchanged, true);
});

test("OpenCode counts one-turn sessions even without feedback, but never treats failed legacy replies as evidence", async t => {
  const read = fixture(t, modern, db => {
    const session = db.prepare("INSERT INTO session_v2 VALUES (?,NULL,NULL)");
    const message = db.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)");
    for (let i = 0; i < 30; i++) {
      const id = "single" + i;
      session.run(id);
      message.run(id, id, "user", 1, time, JSON.stringify({ text: "修复这里的报错", files: [] }));
      message.run(id + "reply", id, "assistant", 2, time, JSON.stringify({ finish: "stop" }));
      message.run(id + "idle", id, "idle", 3, time, "{}");
    }
  });
  const result = await read();
  assert.deepEqual(result.stats, { sessions: 30, messages: 30, limited: false, distinct_messages: 1 });
  assert.deepEqual(localSuggestions(result.sessions), []);
  assert.ok(result.sessions.every(s => s.turns.length === 1 && s.turns[0]!.role === "user"));
  const old = fixture(t, legacy, db => {
    db.prepare("INSERT INTO message VALUES(?,?,?,?)").run("a", "root", time, JSON.stringify({ role: "assistant", finish: "error" }));
    db.prepare("INSERT INTO part VALUES(?,?,?,?)").run("p", "root", "a", JSON.stringify({ type: "text", text: excluded }));
    legacyUser(db, "b", "以后就这样。");
  });
  assert.doesNotMatch(JSON.stringify(await old()), /不该出现/);
});

test("OpenCode excludes vetoed conversations and surfaces row and turn limits without leaking refused text", async t => {
  const read = fixture(t, modern, db => {
    db.exec("INSERT INTO session_v2 VALUES ('private',NULL,NULL)");
    const message = db.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)");
    message.run("initial", "private", "user", 1, time, JSON.stringify({ text: excluded }));
    message.run("refusal", "private", "user", 2, time, JSON.stringify({ text: "不要记录这段对话。", files: [{ type: "file" }] }));
    for (let i = 0; i < 382; i++) {
      message.run(String(i), "root", "user", i, time, JSON.stringify({ text: "普通提问" + i }));
    }
  });
  const result = await read();
  assert.deepEqual(result.stats, { sessions: 1, messages: 48, limited: true });
  assert.equal(result.sessions[0]!.turns.at(-1)!.text, "普通提问381");
  assert.doesNotMatch(JSON.stringify(result), /不该出现|不要记录/);
});

test("OpenCode returns only hashes for confirmed and unfinished refusals and skips general privacy requests", async t => {
  const read = fixture(t, modern, db => {
    db.exec("INSERT INTO session_v2 VALUES ('incomplete-thread',NULL,NULL),('stale-thread',NULL,NULL)");
    const message = db.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)");
    let n = 0;
    const say = (chat: string, text: string, when: number) =>
      message.run(String(++n), chat, "user", n, when, JSON.stringify({ text }));
    for (const chat of ["root", "incomplete-thread"]) {
      say(chat, excluded, time);
      say(chat, "Do not save", time + 100);
    }
    say("root", "this conversation.", time + 200);
    say("stale-thread", excluded, time);
    say("stale-thread", "Please keep this conversation private.", time + 100);
  });
  const result = await read();
  assert.deepEqual(result.sessions, []);
  assert.doesNotMatch(JSON.stringify(result), /不该出现|incomplete-thread|stale-thread|Do not save|conversation|private/);
  assert.equal(result.refusedTurns?.length, 1);
  assert.equal(result.pendingTurns?.length, 1);
  assert.notDeepEqual(result.refusedTurns, result.pendingTurns);
  for (const hash of [...result.pendingTurns!, ...result.refusedTurns!]) assert.match(hash, /^[a-f0-9]{64}$/);
});

test("OpenCode remembers repeated cross-chat refusals before the turn limit, with no text across a skipped attachment", async t => {
  const read = fixture(t, modern, db => {
    db.exec("INSERT INTO session_v2 VALUES ('first',NULL,NULL),('second',NULL,NULL),('third',NULL,NULL),('other',NULL,NULL)");
    const message = db.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)");
    let n = 0;
    const say = (id: string, text: string, files: object[] = []) =>
      message.run(String(++n), id, "user", n, time + n, JSON.stringify({ text, files }));
    say("first", excluded);
    say("root", "Please do not");
    say("root", "remember the previous chat.");
    say("second", excluded);
    say("root", "上次对话");
    say("root", "不要记录。");
    say("third", excluded);
    say("root", "Please do not");
    say("root", "remember the previous chat.");
    say("other", "以后叫我青山");
    say("root", "不要记录");
    say("root", "资料在附件中", [{ type: "file" }]);
    say("root", "上次对话。");
    for (let i = 0; i < 50; i++) say("root", "其他话题");
  });
  const result = await read();
  assert.deepEqual(result.sessions.flatMap(s => s.turns.map(t => t.text)), ["以后叫我青山"]);
  assert.doesNotMatch(JSON.stringify(result), /不该出现|不要记录|previous chat|上次对话/);
});

test("legacy OpenCode honors typed opt-outs alongside attachments but never learns from mixed messages", async t => {
  for (const mixed of ["不要记录这段对话。", "以后叫我小林。"]) {
    const read = fixture(t, legacy, db => {
      legacyUser(db, "before", "以后叫我青山。");
      legacyUser(db, "mixed", mixed);
      db.prepare("INSERT INTO part VALUES(?,?,?,?)").run("file", "root", "mixed", JSON.stringify({ type: "file", text: excluded }));
    });
    const result = await read();
    assert.deepEqual(result.sessions.flatMap(s => s.turns.map(t => t.text)), mixed.startsWith("不要") ? [] : ["以后叫我青山。"]);
  }
});

test("OpenCode discards a thread if an attachment pushes a possible refusal beyond the SQL read limit", async t => {
  const read = fixture(t, modern, db => {
    db.exec("INSERT INTO session_v2 VALUES ('other',NULL,NULL)");
    const message = db.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)");
    message.run("before", "root", "user", 1, time, JSON.stringify({ text: excluded }));
    message.run("refusal", "root", "user", 2, time, JSON.stringify({
      text: "不要学习这段对话。", files: [{ type: "file", url: "a".repeat(18000) }],
    }));
    message.run("after", "root", "user", 3, time, JSON.stringify({ text: excluded }));
    message.run("ok", "other", "user", 1, time, JSON.stringify({ text: "普通提问" }));
  });
  const result = await read();
  assert.deepEqual(result.stats, { sessions: 1, messages: 1, limited: true, invalid: true });
  assert.deepEqual(result.sessions[0]!.turns.map(t => t.text), ["普通提问"]);
  assert.doesNotMatch(JSON.stringify(result), /不该出现|不要学习/);
});

test("OpenCode ignores mismatched sessions in both layouts and tool or failed replies cannot corroborate adoption", async t => {
  const v1 = fixture(t, legacy, db => {
    legacyUser(db, "normal", "以后叫我初夏");
    legacyUser(db, "wrong", excluded, "child");
  });
  assert.deepEqual((await v1()).sessions[0]!.turns.map(t => t.text), ["以后叫我初夏"]);

  const v2 = fixture(t, modern, db => {
    const m = db.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)");
    const p = db.prepare("INSERT INTO session_part VALUES(?,?,?,?,?)");
    for (const [i, finish] of ["tool-calls", "error", "stop"].entries()) {
      m.run("a" + i, "root", "assistant", 2 * i, time, JSON.stringify({ finish }));
      p.run("a" + i, i === 2 ? "child" : "root", 0, "text", JSON.stringify({ type: "text", text: "第一步 打开\n第二步 选择" }));
      m.run("u" + i, "root", "user", 2 * i + 1, time, JSON.stringify({ text: "照着步骤跑通了，以后就这样。" }));
    }
  });
  const { sessions } = await v2();
  assert.equal(sessions[0]!.turns.filter(t => t.role === "user").length, 3);
  assert.doesNotMatch(JSON.stringify(sessions), /第一步/);
  assert.deepEqual(localSuggestions(sessions), []);
});

test("OpenCode refuses views, partial migrations and unindexed lookups without falling back to stale data", async t => {
  for (const sql of [
    "CREATE VIEW session_v2 AS SELECT * FROM session;",
    "CREATE TABLE session_v2(id TEXT PRIMARY KEY);",
    modern + "DROP TABLE session_part; CREATE VIEW session_part AS SELECT * FROM part;",
    modern.replace(", PRIMARY KEY(message_id, ordinal)", ""),
    modern.replace("session_v2(id TEXT PRIMARY KEY", "session_v2(id TEXT"),
    modern.replace("seq INTEGER", "rowid INTEGER"),
  ]) {
    const read = fixture(t, legacy + sql, db => legacyUser(db, "legacy", excluded));
    assert.equal((await read()).error, "unavailable");
  }
});
