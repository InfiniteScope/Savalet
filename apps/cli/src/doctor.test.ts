import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkMcp } from "@savalet/app-server/mcp-doctor";
import { dispatch } from "./dispatch.ts";

test("doctor checks real stdio and empty FTS without writing a profile, or hiding restricted access", async t => {
  const root = mkdtempSync(join(tmpdir(), "savalet 自检 #"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const env = { SAVALET_HOME: root, SystemRoot: process.env.SystemRoot, TMP: tmpdir(), TEMP: tmpdir(), TMPDIR: tmpdir() };
  const path = join(root, "local.yaml");
  writeFileSync(path, "storage:\n  data_dir: .\n  sqlite_path: empty.sqlite\n");
  const config = { ...env, SAVALET_CONFIG: path };
  assert.equal((await checkMcp({ ...config, SAVALET_CORE_TOKEN: "hidden" })).code, "ACTION_FORBIDDEN");
  const missing = await checkMcp(config);
  assert.equal(missing.code, "SQLITE_UNAVAILABLE");
  assert.equal(missing.stage, "brief");
  assert.equal(existsSync(join(root, "empty.sqlite")), false);
  const db = new DatabaseSync(join(root, "empty.sqlite"));
  try {
    db.exec(`CREATE TABLE files(file_id, doc_id, workspace_id, rel_path, visibility, index_state, content_hash, indexed_at);
      CREATE TABLE chunks(id INTEGER PRIMARY KEY, file_id, doc_id, workspace_id, rel_path, start_line, end_line,
        title, text, content_hash, heading, chunk_index);
      CREATE VIRTUAL TABLE chunk_fts USING fts5(text);`);
  } finally { db.close(); }
  const success = await checkMcp(config);
  assert.deepEqual(success, { ok: true, stage: "ready", code: "OK", duration_ms: success.duration_ms });
  assert.equal(existsSync(join(root, "user-profile.json")), false);
  assert.equal(existsSync(join(root, "annotations.sqlite")), false);
  const denied = await checkMcp({ ...config, SAVALET_IPC_TOKEN: "private" });
  assert.equal(denied.code, "AUTH_REQUIRED");
  assert.doesNotMatch(JSON.stringify(denied), /private|empty.sqlite|自检/);
  writeFileSync(path, "storage: [");
  const invalid = await checkMcp(config);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.stage, "initialize");
});

test("doctor refuses extra arguments before starting services", async () => {
  for (const args of [["--server", "http://localhost"], ["--format", "md"], ["--config", " "], ["--full"], ["anything"]]) {
    const lines: string[] = [];
    const code = await dispatch(["doctor", ...args], { out: assert.fail, err: line => lines.push(line) }, async () => assert.fail());
    assert.equal(code, 2);
    assert.match(lines[0]!, /savalet doctor/);
  }
});
