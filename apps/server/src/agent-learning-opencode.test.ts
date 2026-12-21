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
type Result = { sessions: ConversationProfileSource[]; fingerprint?: string; unchanged?: boolean; error?: string };

function fixture(t: TestContext, schema: string, insert: (db: DatabaseSync) => void) {
  const home = mkdtempSync(join(tmpdir(), "savalet-opencode-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, ".local", "share", "opencode", "opencode.db");
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try { db.exec(schema); insert(db); } finally { db.close(); }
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
  assert.match(result.sessions[0]!.session_id, /^[a-f0-9]{64}$/);
  assert.deepEqual(result.sessions[0]!.turns.map(t => [t.role, t.text]), [
    ["user", "以后叫我青山"], ["assistant", "第一步 打开\n第二步 选择"], ["user", "照着步骤跑通了，以后就这样。"],
  ]);
  assert.deepEqual(localSuggestions(result.sessions).map(c => c.key).sort(), ["behavior_steps", "preferred_address"]);
  assert.equal((await read(result.fingerprint)).unchanged, true);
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
