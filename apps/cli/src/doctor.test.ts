import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkMcp } from "@savalet/app-server/mcp-doctor";
import { dispatch, formatMcpCheck } from "./dispatch.ts";

test("doctor distinguishes a new process from existing clients and advises reconnect only when appropriate", () => {
  const ready = { ok: true, stage: "ready", code: "OK", duration_ms: 150 } as const;
  const advice = (code: string, en = false) =>
    formatMcpCheck({ ...ready, ok: false, stage: "search", code }, en);
  assert.match(formatMcpCheck(ready, false), /150 ms.*仅检查新进程.*已有连接.*重新连接.*完全退出/);
  assert.match(formatMcpCheck(ready, true), /150 ms.*new MCP process.*Existing connections.*reconnect.*fully quit/);
  const reduced = { ...ready, warning: "SCOPE_REDUCED" as const };
  assert.match(formatMcpCheck(reduced, true), /SCOPE_REDUCED.*unavailable.*reconnect/);
  assert.match(formatMcpCheck(reduced, false), /检索可用.*核对工作区授权.*仅检查新进程/);
  assert.match(advice("MCP_RESTART_REQUIRED"), /重新连接 Savalet MCP/);
  assert.match(advice("MCP_RESTART_REQUIRED", true), /Reconnect Savalet MCP/);
  assert.match(advice("SQLITE_BUSY"), /稍后重试/);
  assert.match(advice("ACTION_FORBIDDEN", true), /local access/);
  assert.doesNotMatch(advice("TOOL_EXECUTION_FAILED"), /重新连接|重启/);
  assert.doesNotMatch(advice("IPC_NETWORK_ERROR", true), /reconnect|restart/i);
});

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
