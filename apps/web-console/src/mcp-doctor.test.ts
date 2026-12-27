import assert from "node:assert/strict";
import test from "node:test";
import { checkLocalMcp } from "./client/lib/api.ts";
import { changedMcp, connectionNextStep, mcpCheckText, mcpCheckUnavailable, readMcpCheck } from "./client/lib/mcp-doctor.ts";
import type { AgentInstallApplyResponse, AppliedFileChange } from "./client/lib/types.ts";
import { settingsDestinations } from "./client/lib/settings-search.ts";

test("MCP checks send no client settings and distinguish denied, failed, and successful runs", async t => {
  const signal = new AbortController().signal;
  const responses = [
    Response.json({ error: "private", detail: "private" }, { status: 403 }),
    Response.json({ ok: false, stage: "brief", code: "SQLITE_UNAVAILABLE", duration_ms: 42, path: "private" }),
    Response.json({ ok: true, stage: "ready", code: "OK", duration_ms: 231, result: "private" }),
  ];
  const mock = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "/api/admin/agents/doctor");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.method, "POST");
    assert.equal(init.signal, signal);
    assert.equal(init.body, "{}");
    const reply = responses.shift();
    if (!reply) throw new Error("private");
    return reply;
  });
  const denied = await checkLocalMcp(signal);
  const missing = await checkLocalMcp(signal);
  const ready = await checkLocalMcp(signal);
  const offline = await checkLocalMcp(signal);
  assert.match(mcpCheckText(denied, false), /本机主人/);
  assert.match(mcpCheckText(missing, false), /简报检索失败.*SQLITE_UNAVAILABLE.*索引/);
  assert.match(mcpCheckText(missing, true), /Brief retrieval failed.*SQLITE_UNAVAILABLE.*indexed/);
  assert.match(mcpCheckText(ready, true), /passed.*231 ms/);
  assert.match(mcpCheckText(ready, true), /new process.*reconnect/);
  assert.match(mcpCheckText(ready, false), /仅检查新进程.*重新连接/);
  assert.match(mcpCheckText(offline, true), /NETWORK_ERROR/);
  assert.doesNotMatch(JSON.stringify([denied, missing, ready, offline]), /private/);
  assert.equal(mock.mock.callCount(), 4);
});

test("unknown MCP replies cannot inject diagnostics or claim success", () => {
  const valid = { ok: true, stage: "ready", code: "OK", duration_ms: 100 };
  const partial = readMcpCheck({ ...valid, warning: "SCOPE_REDUCED", detail: "private" });
  assert.match(mcpCheckText(partial, false), /新进程检索可用.*部分.*核对工作区授权/);
  assert.match(mcpCheckText(partial, true), /New process.*unavailable.*reconnect/);
  assert.doesNotMatch(JSON.stringify(partial), /private/);
  for (const reply of [
    { ...valid, warning: "private" },
    null, {}, { ...valid, stage: "startup" }, { ...valid, duration_ms: -1 }, { ...valid, code: "TIMEOUT" },
    { ok: false, stage: "brief", code: "private" }, { ok: false, stage: "private", code: "TIMEOUT" },
    { ok: false, stage: "__proto__", code: "constructor" },
  ]) {
    const result = readMcpCheck(reply);
    assert.equal(result.ok, false);
    assert.match(mcpCheckText(result, true), /INVALID_RESPONSE/);
    assert.doesNotMatch(mcpCheckText(result, false), /private|__proto__|constructor/);
  }
  for (const stage of ["startup","initialize","ping","tools","brief","search","shutdown"]) {
    const failure = readMcpCheck({ ok: false, stage, code: "TIMEOUT", duration_ms: 42 });
    assert.match(mcpCheckText(failure, true), /failed.*TIMEOUT/);
    assert.match(mcpCheckText(failure, false), /失败.*TIMEOUT/);
  }
});

test("MCP check distinguishes reconnected sessions from an ordinary search failure", () => {
  const reading = (code: string) => readMcpCheck({ok:false,stage:"search",code,duration_ms:30});
  assert.match(mcpCheckText(reading("MCP_RESTART_REQUIRED"), false), /证据检索失败.*重新连接/);
  assert.match(mcpCheckText(reading("MCP_RESTART_REQUIRED"), true), /Evidence search failed.*reconnect/);
  assert.match(mcpCheckText(reading("MCP_RUNTIME_UNAVAILABLE"), true), /installation/);
  assert.match(mcpCheckText(reading("SQLITE_BUSY"), false), /索引正忙/);
  assert.match(mcpCheckText(mcpCheckUnavailable(429), true), /Too many requests/);
  assert.doesNotMatch(mcpCheckText(reading("TOOL_EXECUTION_FAILED"), false), /重启|重新连接/);
  assert.match(mcpCheckText(reading("AUTH_REQUIRED"), true), /new process/);
  assert.doesNotMatch(mcpCheckText(mcpCheckUnavailable(403), false), /检查新进程/);
});

test("reconnection guidance follows changes actually saved, including partial DSH and preference updates", () => {
  const item = (component: AppliedFileChange["component"], action: AppliedFileChange["action"]): AppliedFileChange =>
    ({ agent_id:"codex", agent_name:"Codex", component, action, target_path:"synthetic" });
  const result = (...applied: AppliedFileChange[]): AgentInstallApplyResponse =>
    ({ applied, agents:[], summary:{ succeeded:1, failed:1, unchanged:0, backups_created:1 } });
  assert.equal(changedMcp(result(item("skill","create"), item("mcp","error")), true), false);
  assert.equal(changedMcp(result(item("skill","error"), item("mcp","remove")), true), true);
  assert.equal(changedMcp(result(item("prefs","update"), item("mcp","unchanged")), true), true);
  assert.equal(changedMcp(result(item("patch","update")), false), false);
  assert.equal(changedMcp(result(item("patch","merge")), true), true);
  assert.equal(changedMcp(result(item("prefs","unchanged")), true), false);
  assert.match(connectionNextStep(false, false), /重新连接.*退出/);
  assert.match(connectionNextStep(false, true), /Reconnect.*quit/);
  assert.match(connectionNextStep(true, false), /断开旧.*移除/);
  assert.doesNotMatch(connectionNextStep(true, true), /reconnect/i);
});

test("settings search offers MCP diagnosis only to the local manager", () => {
  for (const query of ["MCP 自检", "MCP doctor"]) {
    const hasCheck = (manager: boolean, local: boolean) =>
      settingsDestinations(query, "en", manager, false, local).some(item => item.tab === "interop" && item.id === "local");
    assert.ok(hasCheck(true, true));
    assert.ok(!hasCheck(false, true));
    assert.ok(!hasCheck(true, false));
  }
});
