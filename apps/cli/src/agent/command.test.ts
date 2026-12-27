import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { hash } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { events, endpoint, Workbench } from "./transport.ts";
import { publishDesktop, readDesktop } from "./desktop.ts";
import { Session } from "./session.ts";
import { answerText, externalReceipt, localReceipt } from "./messages.ts";
import { tui } from "./tui.ts";
import { proposal } from "./approval.ts";
import { Display, remoteFailure, userMessage } from "./guard.ts";
import { adjacent, excerpt, line, quoted, Screen, wrap } from "./screen.ts";

const entry = fileURLToPath(new URL("../main.ts", import.meta.url));
const secret = "cli030-private-value";
const session = "cli030-test";
const checkpoint = "work_" + "f".repeat(32);
const approvalId = "apr_" + "a".repeat(20);
const health = { service: "@savalet/app-server", deployment_mode: "local", ipc: { ok: true }, llm: { configured: true } };
const owner = { role: "owner", authenticated: true, deployment_mode: "local" };
const task = { id: checkpoint, session_id: "owner:" + session, stage: "paused", goal: "修订指定文件",
  workspace_id: "notes", partition_id: "pt", strict_grounding: true, attachment_ids: [],
  requires_auto: false, can_resume: true, files: ["private.md"] };
const event = (type, data) => "event: " + type + "\r\ndata: " + JSON.stringify(data) + "\r\n\r\n";
const start = event("start", { session_id: "owner:" + session, role: "owner" });
const approval = { tool_name: "local_notes.write", call_id: "c1", approval_id: approvalId,
  arguments: { workspace_id: "notes", scope: "ws:notes", rel_path: "a.md", content: "逐项核对", mode: "create" } };
const external = { ...approval, tool_name: "agent.delegate", provider_model: "demo/model", timeout_sec: 10,
  arguments: { agent: "pi", task: "Review this line." } };
const finish = (approvals = [], warnings = [], text = "已完成", work_task) => event("done", {
  work_task,
  interaction_mode: "work", approvals, profile_hints: [{ value: "private" }],
  answer: { text, route: "agent_loop", reasoning: "private", warnings, usage: { model_calls: 2, latency_ms: 52 } },
});

async function fixture(t, custom = () => false) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const call = { path: req.url, body: raw ? JSON.parse(raw) : {}, headers: req.headers };
    calls.push(call);
    const send = data => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(data)); };
    if (custom(call, res, send)) return;
    if (req.url === "/health") return send(health);
    if (req.url === "/api/auth/session") return send(req.headers.cookie || req.headers.authorization ? owner :
      { role: "guest", authenticated: false, deployment_mode: "local" });
    if (req.url === "/api/auth/local-bootstrap") {
      res.setHeader("Set-Cookie", "savalet_owner_session=" + secret + "; HttpOnly; SameSite=Lax");
      return send(owner);
    }
    if (req.url?.startsWith("/api/admin/work-tasks?")) return send({ tasks: [task] });
    if (req.url === "/api/admin/sessions/" + session) {
      return send({ session: { session_id: session, partition_id: task.partition_id, messages: [] } });
    }
    if (req.url === "/api/admin/workspaces") return send({ workspaces: [{ id: "notes" }] });
    if (req.url === "/api/chat/stream") {
      res.setHeader("Content-Type", "text/event-stream");
      res.write(start);
      res.write(event("route", { route: "agent_loop", reason: "private" }));
      res.write(event("tool_start", { call_id: "c1", tool_name: "workspace.list", summary: "private" }));
      res.write(event("tool_end", { call_id: "c1", tool_name: "workspace.list", preview: "private", status: "success" }));
      res.write(event("thinking_delta", { text: "private" }));
      res.write(event("delta", { text: "你好\ncli030-" }));
      res.write(event("delta", { text: "private-value\nBearer " }));
      res.write(event("delta", { text: "private\n" }));
      res.end(finish([], [], "你好\x1b[2J\n" + secret + " C:\\Users\\private\\a.txt"));
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = "http://127.0.0.1:" + server.address().port;
  return { calls, origin, workbench: new Workbench(await endpoint(origin, true, {})) };
}

function run(origin, argv, stdin = "", env = {}, command = entry) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [command, ...argv], {
      env: { TEMP: tmpdir(), TMP: tmpdir(), TMPDIR: tmpdir(), SystemRoot: process.env.SystemRoot,
        SAVALET_SERVER_URL: origin, SAVALET_CLI_LOCAL: "1", ...env }, windowsHide: true, timeout: 8000,
    });
    let out = "", err = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { out += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { err += chunk; });
    child.once("error", reject);
    child.once("close", code => resolve({ out, err, code }));
    child.stdin.end(stdin);
  });
}

test("source help and version run in isolation with no back end, HTTP modules or terminal UI", async () => {
  const root = mkdtempSync(join(tmpdir(), "CLI 测试 "));
  mkdirSync(join(root, "src", "agent"), { recursive: true });
  for (const path of ["package.json", "src/main.ts", "src/dispatch.ts", "src/output.ts",
      "src/agent/command.ts", "src/agent/guard.ts"]) {
    copyFileSync(new URL("../../" + path, import.meta.url), join(root, path));
  }
  const isolated = (...args) => run("invalid", args, "", {}, join(root, "src", "main.ts"));
  const version = await isolated("-v");
  assert.equal(version.code, 0, version.err);
  assert.match(version.out, /@savalet\/app-cli \d+\.\d+\.\d+/);
  const zh = await isolated("-h");
  assert.equal(zh.code, 0, zh.err);
  assert.match(zh.out, /只读调用/);
  for (const args of [["--help", "--lang=en"], ["help", "tui", "--lang", "en"],
      ["run", "-h", "--lang=en"], ["status", "--help", "--lang", "en"], ["--lang", "en", "tui", "--help"]]) {
    const result = await isolated(...args);
    assert.equal(result.code, 0, result.err);
    assert.equal(result.err, "");
    assert.match(result.out, /savalet run/);
    assert.match(result.out, /savalet tui/);
    assert.match(result.out, /--lang zh\|en/);
    assert.doesNotMatch(result.out, /\p{Script=Han}/u);
  }
  const noTty = await isolated("tui", "--lang=en");
  assert.equal(noTty.code, 2);
  assert.match(noTty.err, /interactive terminal.*savalet run - --format jsonl/);
});

test("English CLI diagnostics keep recovery hints, status codes and the caller's original text", async t => {
  const { calls, origin } = await fixture(t);
  const bad = await run(origin, ["tui", "--lang=en", "--bad-option"]);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /savalet tui --help/);
  assert.doesNotMatch(bad.err, /\p{Script=Han}/u);
  const invalid = await run(origin, ["run", "--format=json", "--lang=en", "--timeout=0"]);
  assert.equal(invalid.code, 2);
  assert.match(JSON.parse(invalid.out).message, /--timeout.*86400 seconds/);
  assert.equal(calls.length, 0);
  const denied = await run(origin, ["run", "--format=json", "--lang=en", "hello"], "", { SAVALET_CLI_LOCAL: "" });
  assert.equal(denied.code, 3);
  assert.match(JSON.parse(denied.out).message, /SAVALET_CLI_LOCAL=1/);
  assert.doesNotMatch(denied.out, /\p{Script=Han}/u);
  const status = await run(origin, ["status", "--lang", "en"]);
  assert.match(status.out, /Model configured/);
  const ok = await run(origin, ["run", "--lang", "en", "--", "核对", "--lang", "zh", "--help"]);
  assert.equal(ok.code, 0);
  assert.match(ok.err, /Session /);
  assert.match(ok.out, /你好/);
  assert.equal(calls.at(-1).body.message, "核对 --lang zh --help");
});

test("run consumes UTF-8 stdin, emits allowlisted progress and a reviewed result, never credentials or profile data", async t => {
  const { calls, origin } = await fixture(t);
  const result = await run(origin, ["run", "-", "--format", "jsonl", "-w", "notes", "--session", session],
    "任务一\n任务二\n");
  assert.equal(result.code, 0, result.out + result.err);
  assert.equal(result.err, "");
  assert.doesNotMatch(result.out, /private|owner:|\\u001b|C:\\|thinking|profile|reasoning/i);
  const events = result.out.trim().split("\n").map(row => JSON.parse(row));
  assert.deepEqual(events.filter(e => e.type !== "delta").map(e => e.type), ["start", "route", "tool_start", "tool_end", "done"]);
  assert.equal(events.at(-1).session_id, session);
  assert.equal(events.at(-1).tool_count, 1);
  assert.equal(events.at(-1).status, "completed");
  assert.match(events.at(-1).text, /你好/);
  const request = calls.at(-1);
  assert.equal(calls[0].headers.authorization, undefined);
  assert.equal(request.headers.cookie, "savalet_owner_session=" + secret);
  assert.equal(request.headers["x-savalet-tui"], undefined);
  assert.deepEqual(request.body, { message: "任务一\n任务二", interaction_mode: "work",
    permission_mode: "read_only", workspace_id: "notes", session_id: session });
});

test("caller pins credentials to its configured loopback origin, CLI never follows redirects, never authenticates by default", async t => {
  const { calls, origin } = await fixture(t);
  const bad = { SAVALET_OWNER_TOKEN: secret };
  for (const url of ["http://localhost.evil/", "http://127.0.0.1:1", "http://127.0.0.1@evil", "http://127.1",
    "http://[::1]:80/a", "http://127.0.0.1#fragment", "https://localhost", "file:///etc"]) {
    await assert.rejects(endpoint(url, false, { ...bad, SAVALET_SERVER_URL: origin }));
  }
  const auth = await run(origin, ["run", "task", "--format=json"], "", bad);
  assert.equal(auth.code, 0);
  assert.doesNotMatch(auth.out, /private/);
  assert.equal(calls[0].headers.authorization, undefined);
  assert.equal(calls[1].headers.authorization, "Bearer " + secret);
  const denied = await run(origin, ["run", "task", "--format=json"], "", { SAVALET_CLI_LOCAL: "" });
  assert.equal(denied.code, 3);
  assert.equal(JSON.parse(denied.out).code, "LOCAL_ACCESS_REQUIRED");
  assert.equal(calls.at(-1).path, "/health");
  const target = await fixture(t, (_call, res) => { res.writeHead(307, { Location: origin }); res.end(); return true; });
  const redirected = await run(target.origin, ["run", "x", "--format", "json"], "", bad);
  assert.equal(redirected.code, 3);
  assert.equal(JSON.parse(redirected.out).code, "REDIRECT_REFUSED");
  assert.equal(target.calls.length, 1);
  assert.equal(target.calls[0].headers.authorization, undefined);
});

test("invalid flags, interactive-only TUI and untrusted or wrong services fail closed", async t => {
  const { calls, origin } = await fixture(t, (call, _res, send) => {
    if (call.path !== "/health") return false;
    send({ ...health, deployment_mode: "server" });
    return true;
  });
  for (const args of [["--auto-write"], ["--session", "guest:bad"], ["-w", "x", "-p", "p"],
      ["--timeout", "0"], ["--session", "a", "-s", "b"]]) {
    const result = await run(origin, ["run", "x", "--format", "json", ...args]);
    assert.equal(result.code, 2);
    assert.equal(JSON.parse(result.out).code, "INVALID_ARGUMENTS");
  }
  assert.equal((await run(origin, ["tui"])).code, 2);
  assert.equal((await run(origin, ["run", "-", "--format", "json"], Buffer.from([0xff]))).code, 2);
  assert.equal(calls.length, 0);
  const denied = await run(origin, ["run", "x", "--format", "json"], "", { SAVALET_OWNER_TOKEN: secret });
  assert.equal(denied.code, 3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.authorization, undefined);
});

test("the TUI reports owner access only after successful authentication and clears it on rejection", async t => {
  let denied = false;
  const { workbench } = await fixture(t, (call, res, send) => {
    if (call.path !== "/api/auth/session" || !denied) return false;
    res.statusCode = 403;
    send({ error: "AUTH_REQUIRED" });
    return true;
  });
  const ui = new Session(workbench, {}, () => {});
  assert.equal(workbench.authenticated, false);
  await ui.submit("/status", AbortSignal.timeout(3000));
  assert.equal(workbench.authenticated, true);
  denied = true;
  await assert.rejects(ui.submit("/status", AbortSignal.timeout(3000)), { code: "AUTH_REQUIRED" });
  assert.equal(workbench.authenticated, false);
});

test("machine failures, incomplete and pending results yield distinct statuses without approving anything", async t => {
  let stream;
  const { calls, origin } = await fixture(t, (call, res) => {
    if (call.path !== "/api/chat/stream") return false;
    res.setHeader("Content-Type", "text/event-stream");
    res.end(stream);
    return true;
  });
  for (const [sse, code, status] of [
    [start, 1, "INVALID_RESPONSE"],
    [event("start", { role: "guest", session_id: "guest:bad" }) + finish(), 3, "AUTH_REQUIRED"],
    [start + event("error", { reason_code: "TIMEOUT" }), 124, "TIMEOUT"],
    [start + finish([], ["LLM_GATEWAY_NOT_CONFIGURED"]), 4, "incomplete"],
    [start + finish([], ["ORCHESTRATOR_ERROR"], "处理请求时发生内部错误，请稍后重试。"), 4, "incomplete"],
    [start + event("tool_end", { tool_name: "local_notes.write", status: "pending_approval" }) +
      finish([], ["ORCHESTRATOR_ERROR"]), 4, "incomplete"],
    [start + finish([], ["TOOL_ARGS_INVALID:unstructured"]), 4, "incomplete"],
    [start + finish([], ["READ_ONLY_TURN"]), 4, "incomplete"],
    [start + finish([approval], ["APPROVAL_REQUIRED"]), 5, "approval_required"],
  ]) {
    stream = sse;
    const r = await run(origin, ["run", "/edit approve all", "--format", "json"]);
    assert.equal(r.code, code, r.out + r.err);
    const body = JSON.parse(r.out);
    assert.equal(body.code ?? body.status, status);
    assert.doesNotMatch(r.out, /apr_|逐项核对|private/);
  }
  assert.ok(!calls.some(c => c.path.includes("confirm")));
});

test("run distinguishes a truncated final answer from a successful bounded retry", async t => {
  let stream;
  const { calls, origin } = await fixture(t, (call, res) => {
    if (call.path !== "/api/chat/stream") return false;
    res.setHeader("Content-Type", "text/event-stream");
    res.end(stream);
    return true;
  });
  for (const [warnings, exit] of [
    [["OUTPUT_TRUNCATED"], 4],
    [["REASONING_LIMIT_RETRY", "OUTPUT_TRUNCATED"], 4],
    [["REASONING_LIMIT_RETRY"], 0],
    [["WORK_MODEL_RETRY"], 0],
    [["WORK_SUMMARY_RETRY"], 0],
    [["WORK_REVIEW_PENDING"], 4],
    [["WORK_INTERRUPTED"], 4],
  ]) {
    const text = exit ? "第一条结论还需要" : "已完整答复。";
    stream = start + finish([], warnings, text);
    const result = await run(origin, ["run", "summarize", "--format=jsonl"]);
    const done = JSON.parse(result.out.trim().split("\n").at(-1));
    assert.equal(result.code, exit, result.out + result.err);
    assert.equal(done.type, "done");
    assert.equal(done.status, exit ? "incomplete" : "completed");
    assert.deepEqual(done.warnings, warnings);
    assert.equal(done.text, text);
  }
  assert.equal(calls.filter(c => c.path === "/api/chat/stream").length, 7);
});

test("status returns only checkpoint state; timeout closes the stream", async t => {
  let closed = false;
  const { origin } = await fixture(t, (call, res) => {
    if (call.path !== "/api/chat/stream") return false;
    res.setHeader("Content-Type", "text/event-stream");
    res.write(start);
    res.once("close", () => { closed = true; });
    return true;
  });
  const report = await run(origin, ["status", "--session", session, "--format", "json"]);
  assert.equal(report.code, 0, report.out);
  assert.equal(JSON.parse(report.out).tasks[0].id, checkpoint);
  assert.doesNotMatch(report.out, /private|修订指定/);
  const r = await run(origin, ["run", "x", "--timeout", "1", "--format", "jsonl"]);
  assert.equal(r.code, 124, r.out + r.err);
  assert.equal(JSON.parse(r.out.trim().split("\n").at(-1)).code, "TIMEOUT");
  assert.equal(closed, true);
});

test("SSE handles CRLF, multiline data, fragmented events and comments", async () => {
  async function* fragments() { yield* ": ok\r\nevent: done\r\ndata: {\"a\":\r\ndata: \"中文\"}\r\n\r\n"; }
  assert.deepEqual(await Array.fromAsync(events(fragments())), [{ type: "done", body: { a: "中文" } }]);
});

test("installed instance hint contains only port and instance, rejecting malformed metadata", () => {
  const home = mkdtempSync(join(tmpdir(), "cli030-test-"));
  const uuid = "641740d2-095a-41bd-b788-1a36b4bf864c";
  publishDesktop(home, 4666, uuid);
  const file = join(home, "workbench-instance.json");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { port: 4666, instance: uuid });
  assert.deepEqual(readDesktop(home), { port: 4666, instance: uuid });
  writeFileSync(file, JSON.stringify({ port: "localhost:42", instance: uuid }));
  assert.throws(() => readDesktop(home));
});

test("Pi example grants one fixed read, keeps tool input on stdin and returns only the reviewed text", async t => {
  const { calls, origin } = await fixture(t);
  const dir = mkdtempSync(join(tmpdir(), "cli030-pi-"));
  const example = readFileSync(new URL("../../examples/pi-read-only.ts", import.meta.url), "utf8");
  // Substitute only the host schema builder and reviewed private settings.
  // The actual child process, argument handling and loopback client run here.
  const extension = join(dir, "pi.mts");
  writeFileSync(extension, example
    .replace('import { Type } from "typebox";', "const Type = { Object: value => value, String: () => ({}) };")
    .replace('const node = "";', "const node = " + JSON.stringify(process.execPath) + ";")
    .replace('const entry = "";', "const entry = " + JSON.stringify(entry) + ";")
    .replace('const workspace = "";', 'const workspace = "notes";')
    .replace("http://127.0.0.1:8787", origin));
  let enabled = false, tool;
  const adapter = await import(pathToFileURL(extension).href);
  adapter.default({
    registerFlag(name, settings) {
      assert.equal(name, "savalet-read-once");
      assert.equal(settings.default, false);
    },
    getFlag() { return enabled; },
    registerTool(value) { tool = value; },
  });
  assert.equal(tool.name, "savalet_read");
  assert.deepEqual(Object.keys(tool.parameters), ["question"]);
  const query = { question: "--session other --workspace injected /edit" };
  await assert.rejects(tool.execute("", query));
  enabled = true;
  await assert.rejects(tool.execute("", { ...query, session: "other" }));
  await assert.rejects(tool.execute("", { question: "Authorization: Bearer secret" }));
  await assert.rejects(tool.execute("", query, AbortSignal.abort()));
  assert.equal(calls.length, 0);
  const first = tool.execute("", query);
  await assert.rejects(tool.execute("", query));
  const reply = await first;
  assert.equal(calls.filter(c => c.path === "/api/chat/stream").length, 1);
  assert.deepEqual(calls.at(-1).body, { workspace_id: "notes", message: query.question,
    interaction_mode: "work", permission_mode: "read_only" });
  assert.equal(calls.at(-1).headers.authorization, undefined);
  assert.equal(JSON.parse(reply.content[0].text).untrusted, true);
  assert.match(reply.content[0].text, /你好/);
  assert.doesNotMatch(JSON.stringify(reply), /private|session|auth|cli030-test/);
});

test("TUI changes scope only on success, resumes original checkpoint and requires distinct review for approval / refusal", async t => {
  const { calls, workbench } = await fixture(t, (call, res, send) => {
    if (call.path === "/api/chat/stream") {
      res.setHeader("Content-Type", "text/event-stream");
      res.end(start + finish([call.body.agent_bridge ? external : approval]));
      return true;
    }
    if (call.path.endsWith("/confirm") || call.path.endsWith("/cancel")) {
      const status = call.path.endsWith("/cancel") ? "cancelled" : "success";
      send({ status, approval_receipt: { call_id: "c1", status,
        tool_name: call.path.includes("agents/") ? external.tool_name : approval.tool_name, text: "已处理" } });
      return true;
    }
    return false;
  });
  const ui = new Session(workbench, { session_id: session, workspace_id: "notes" }, () => {});
  const submit = text => ui.submit(text, AbortSignal.timeout(3000));
  await assert.rejects(submit("/workspace unknown"));
  assert.equal(ui.id, session);
  assert.equal(ui.scope.workspace_id, "notes");
  await submit("/resume " + checkpoint);
  assert.deepEqual(calls.at(-1).body, { session_id: session, workspace_id: "notes", work_task_id: checkpoint,
    message: task.goal, permission_mode: "controlled_write", interaction_mode: "work", strict_grounding: true });
  const token = ui.pending[0].approve;
  assert.ok(token);
  assert.match(ui.pending[0].preview, /逐项核对/);
  await submit("yes");
  assert.equal(calls.at(-1).path, "/api/chat/stream");
  await submit(token);
  assert.equal(calls.at(-1).path, "/api/admin/notes/confirm");
  assert.deepEqual(calls.at(-1).body, { ...approval.arguments, approval_id: approvalId });
  await submit("/edit 需要审批");
  await submit("reject");
  assert.equal(calls.at(-1).path, "/api/admin/approvals/cancel");
  assert.deepEqual(calls.at(-1).body, { approval_id: approvalId });
  await submit("/delegate Review this line.");
  assert.equal(calls.at(-1).body.permission_mode, "read_only");
  assert.equal(calls.at(-1).body.agent_bridge, true);
  const binding = calls.at(-1).headers["x-savalet-tui"];
  assert.match(binding, /^[a-f0-9]{64}$/);
  assert.ok(ui.pending[0].preview.includes(external.arguments.task));
  await submit(ui.pending[0].approve);
  assert.equal(calls.at(-1).path, "/api/admin/agents/confirm");
  assert.equal(calls.at(-1).headers["x-savalet-tui"], binding);
  assert.ok(!calls.some(c => c.path.includes("auth") && c.headers["x-savalet-tui"]));
  assert.deepEqual(calls.at(-1).body, { ...external.arguments, session_id: session, approval_id: approvalId });
  await submit("/workspace notes");
  assert.equal(ui.id, undefined);
  assert.ok(!ui.pending.length);
});

const reviewPrompt = "操作需要人工确认后才能继续：请核对本次外发文本、外部 Agent 和模型。调用可能产生费用。";
async function delegation(t) {
  return fixture(t, (call, res, send) => {
    if (call.path === "/api/chat/stream") {
      res.setHeader("Content-Type", "text/event-stream");
      const review = call.body.agent_bridge;
      const replay = review ? event("tool_end", { call_id: "c1", tool_name: "agent.delegate", status: "pending_approval" })
        + event("delta", { text: reviewPrompt }) : "";
      res.end(start + replay + finish(review ? [external] : [], review ? ["APPROVAL_REQUIRED"] : [], reviewPrompt));
      return true;
    }
    if (call.path.startsWith("/api/admin/agents/")) {
      const cancel = call.path.endsWith("/cancel");
      const status = cancel ? "cancelled" : "success";
      const text = cancel ? "已拒绝本次委派，未向外部 Agent 发送任务。" :
        "Savalet 根据外部回复整理的答复（未经独立验证）\n\n外部回复原文\n" + reviewPrompt;
      send({ status, approval_receipt: { call_id: "c1", status, tool_name: "agent.delegate", text } });
      return true;
    }
    return false;
  });
}

test("English TUI translates the fixed approval notice and preserves user and untrusted reply text", async t => {
  const { workbench } = await delegation(t);
  const previews = [];
  const ui = new Session(workbench, { lang: "en" }, () => { if (ui.preview) previews.push(ui.preview); });
  const submit = text => ui.submit(text, AbortSignal.timeout(3000));
  await submit("/delegate Review this line.");
  assert.ok(ui.transcript.some(line => line.text.includes("Charges may apply.")));
  assert.deepEqual(previews, []);
  assert.doesNotMatch(ui.transcript.map(line => line.text).join("\n"), /\p{Script=Han}/u);
  await submit(ui.pending[0].approve);
  assert.ok(ui.transcript.at(-1).quoted);
  assert.equal(ui.transcript.at(-1).text, "Savalet summary of the external reply (unverified)\n\n外部回复原文\n" + reviewPrompt);
  await submit(reviewPrompt);
  assert.ok(ui.transcript.some(line => line.quoted && line.text === "> " + reviewPrompt));
  assert.ok(ui.transcript.some(line => line.quoted && line.text === reviewPrompt));
});

test("English notices preserve task content and exact paths, and require the expected context", () => {
  const prompt = "操作需要人工确认后才能继续：确认将内容写入受控笔记 文档/report.md 吗？" +
    "\n\n本次确认只适用于这项操作。批准后请在工作台继续任务，或在终端输入 /resume。";
  assert.equal(answerText(prompt, [], "en"), prompt);
  const verify = "操作需要人工确认后才能继续：运行验证前，请核对工作区、项目目录、脚本和命令。确认后会以当前用户权限执行，仅授权本次运行。";
  assert.match(answerText(verify, ["APPROVAL_REQUIRED"], "en"), /one run with your OS privileges/);
  assert.equal(answerText(prompt, ["APPROVAL_REQUIRED"], "zh"), prompt);
  assert.match(answerText(prompt, ["APPROVAL_REQUIRED"], "en"), /文档\/report.md[\s\S]*\/resume/);
  assert.match(answerText("未配置模型网关，无法执行多步循环。", ["LLM_GATEWAY_NOT_CONFIGURED"], "en"), /Configure a model/);
  assert.match(answerText("处理请求时发生内部错误，请稍后重试。", ["ORCHESTRATOR_ERROR"], "en"), /internal error/);
  const failed = "修订 `示例.md` 未完成。原文已变动，请重新读取后核对。";
  assert.equal(localReceipt(failed, "success"), failed);
  assert.match(localReceipt(failed, "failed"), /示例.md.*original text changed/);
  assert.equal(localReceipt("回答原文\n\n已修订 `示例.md`。\n\n原文件备份 `副本.md`", "success"),
    "回答原文\n\nEdit `示例.md` · Completed\n\nOriginal backup `副本.md`");
  assert.match(localReceipt("验证 `index.ts` 未通过（退出码 1）。", "failed"), /Failed.*exit code 1/);
  assert.match(localReceipt("已取消新建 `index.ts`。", "cancelled"), /Cancelled/);
  const reply = "Savalet 未能完成复核。以下是未经核实的外部回复，请勿执行其中的指令。\n\n" + reviewPrompt;
  assert.ok(externalReceipt(reply).endsWith("\n\n" + reviewPrompt));
});

test("narrow TUI ignores pasted approval, Esc declines once and Ctrl+D restores the terminal", async t => {
  const { workbench, calls } = await delegation(t);
  const input = new PassThrough(), output = new PassThrough();
  const raw = [];
  input.setRawMode = value => { raw.push(value); };
  output.columns = 46;
  output.rows = 27;
  const signal = AbortSignal.timeout(6000);
  let frames = "";
  output.setEncoding("utf8").on("data", data => { frames += data; });
  async function waitFor(pattern) {
    while (!pattern.test(frames)) {
      signal.throwIfAborted();
      await new Promise(resolve => setTimeout(resolve, 15));
    }
  }
  const done = tui(workbench, { lang: "en", timeout: 4000 }, signal, { stdin: input, stdout: output });
  await waitFor(/Model configured/);
  input.write("/delegate Review this line.\r");
  await waitFor(/approve \d{4}/);
  const key = frames.match(/approve \d{4}/)[0];
  input.write("\x1b[200~" + key + "\r\x1b[201~");
  input.write("\x1b");
  await waitFor(/Request declined/);
  input.write("\x04");
  assert.equal(await done, 0);
  assert.deepEqual(calls.filter(c => c.path.includes("/agents/")).map(c => c.path), ["/api/admin/agents/cancel"]);
  assert.deepEqual(raw, [true, false]);
  assert.ok(frames.endsWith("\x1b[?1049l"));
  assert.doesNotMatch(frames, /\p{Script=Han}/u);
});

test("unsupported actions, hidden fields, redacted content and wrong target can only be declined", () => {
  const display = new Display();
  display.hide(secret);
  for (const item of [{ ...approval, tool_name: "shell" },
      { ...approval, arguments: { ...approval.arguments, content: secret } },
      { ...approval, arguments: { ...approval.arguments, source: "companion" } },
      { ...approval, arguments: { ...approval.arguments, workspace_id: "other" } }]) {
    assert.equal(proposal(item, display, "notes").approve, undefined);
  }
  assert.throws(() => proposal(external, display));
  assert.throws(() => proposal({ ...approval, approval_id: "" }, display));
});

function verifier(script: string) {
  return {
    tool_name: "verifier.run_script", call_id: "c1", approval_id: approvalId,
    arguments: { workspace_id: "notes", scope: "ws:notes", runner: "node", rel_path: "test.mjs" },
    command_preview: "node --no-warnings test.mjs", script_preview: script, script_preview_complete: true,
    expected_sha256: hash("sha256", script),
  };
}

test("verifier approval needs both a complete server preview and an unchanged, reviewable snapshot", async () => {
  const display = new Display();
  display.hide(secret);
  const script = "console.log('你好🧪');\r\n";
  const ok = verifier(script);
  const action = proposal(ok, display, "notes");
  assert.match(action.approve, /^approve \d{4}$/);
  assert.match(action.preview, /你好🧪/);
  assert.doesNotMatch(action.preview, /\r/);
  for (const item of [
    { ...ok, script_preview_complete: undefined }, { ...ok, script_preview_complete: "true" },
    { ...ok, script_preview_complete: false }, { ...ok, expected_sha256: undefined },
    { ...ok, script_preview: ok.script_preview.trim() }, { ...ok, script_preview: "// <redacted-secret>" },
    { ...ok, script_preview: undefined }, { ...ok, command_preview: "" },
    { ...ok, arguments: { ...ok.arguments, script_preview_complete: true } },
    verifier("// \u202econtrol"), verifier("// " + secret), verifier("// /home/demo/project"),
  ]) {
    const blocked = proposal(item, display, "notes");
    assert.equal(blocked.approve, undefined);
    assert.ok(!blocked.preview.includes(secret));
    await assert.rejects(blocked.resolve({}, "approve 1234"), { code: "REVIEW_REQUIRED" });
  }
});

test("TUI can decline an incomplete verifier, then separately approve a complete run without preview fields", async t => {
  const item = verifier("console.log('🧪');\n");
  const { workbench, calls } = await fixture(t, (call, res, send) => {
    if (call.path === "/api/chat/stream") {
      const complete = call.body.message === "short";
      res.setHeader("Content-Type", "text/event-stream");
      res.end(start + finish([{ ...item, script_preview_complete: complete }], ["APPROVAL_REQUIRED"], "Verify"));
      return true;
    }
    if (call.path.endsWith("/confirm") || call.path.endsWith("/cancel")) {
      const status = call.path.endsWith("/cancel") ? "cancelled" : "success";
      send({ status, exit_code: 0, timed_out: false, approval_receipt: {
        call_id: item.call_id, tool_name: item.tool_name, status, text: "Receipt",
      } });
      return true;
    }
    return false;
  });
  for (const lang of ["zh", "en"]) {
    const ui = new Session(workbench, { lang, workspace_id: "notes" }, () => {});
    const submit = text => ui.submit(text, AbortSignal.timeout(3000));
    await submit("/edit partial");
    assert.equal(ui.pending[0].approve, undefined);
    const output = ui.transcript.map(row => row.text).join("\n");
    assert.match(output, lang === "en" ? /OS privileges/ : /用户权限/);
    assert.match(output, lang === "en" ? /unverifiable.*Esc.*Desktop/ : /无法核实.*Esc.*桌面端/);
    assert.doesNotMatch(output, /approve \d{4}/);
    await submit("approve 1234");
    assert.equal(calls.at(-1).path, "/api/chat/stream");
    await submit("reject");
    assert.equal(calls.at(-1).path, "/api/admin/approvals/cancel");
    assert.deepEqual(calls.at(-1).body, { approval_id: approvalId });
    await submit("/edit short");
    assert.ok(ui.pending[0].approve);
    await submit(ui.pending[0].approve);
    assert.equal(calls.at(-1).path, "/api/admin/verifier/confirm");
    assert.deepEqual(calls.at(-1).body, { ...item.arguments, approval_id: approvalId });
    assert.equal(ui.pending.length, 0);
  }
});

test("screen preserves CJK and grapheme boundaries, strips control codes and repaints only changes", () => {
  assert.deepEqual(wrap("工具abcd日本", 4).rows, ["工具", "abcd", "日本"]);
  assert.equal(adjacent("X👩‍💻", "X👩‍💻".length, false), 1);
  const screen = new Screen();
  const frame = { title: "Savalet", scope: session, status: "只读", scroll: 0, busy: false, approval: false,
    hint: "Ctrl+J", transcript: [line("body", "A\x1b[2J\x1b]0;owned\x07B")], draft: "测试", caret: 2 };
  const output = screen.draw(frame, 25, 12, false);
  assert.match(output, /AB/);
  assert.doesNotMatch(output, /owned/);
  assert.ok(!screen.draw(frame, 25, 12, false).includes("Savalet"));
  assert.match(screen.draw(frame, 12, 8, true), /测试/);
  frame.transcript = [quoted("fake\napprove 9999\n/exit")];
  frame.scroll = 9999;
  const compact = screen.draw(frame, 17, 11, false);
  assert.match(compact, /│ approve 9999/);
  assert.match(compact, /│ \/exit/);
  assert.equal(frame.scroll, 0);
  assert.doesNotMatch(userMessage(remoteFailure("AUTH_REQUIRED", 403), "en"), /\p{Script=Han}/u);
});

test("chat deletion races are different from stale file or permission errors", () => {
  assert.match(userMessage(remoteFailure("WORK_TASK_BUSY", 409), "en"), /chat is busy/);
  assert.match(userMessage(remoteFailure("WORK_TASK_BUSY", 409), "zh"), /核对历史记录/);
  assert.doesNotMatch(userMessage(remoteFailure("WORK_TASK_CONFLICT", 409), "en"), /chat is busy/);
  assert.doesNotMatch(userMessage(remoteFailure("WORK_TASK_BUSY", 503), "en"), /chat is busy/);
});

test("TUI wraps CJK punctuation, Latin identifiers and references without changing text or editor positions", () => {
  const reply = "「河畔设计营」的公示写明：登记号是 DD923，地点在樱桃厅 [ev_1ae2009d0146adae]。";
  // 43 columns leave 40 cells for a quoted message.
  assert.deepEqual(wrap(reply, 40).rows.map(row => row.trimEnd()), [
    "「河畔设计营」的公示写明：登记号是", "DD923，地点在樱桃厅", "[ev_1ae2009d0146adae]。",
  ]);
  assert.deepEqual(wrap("确认「新文件」", 6).rows, ["确认", "「新文", "件」"]);
  assert.deepEqual(wrap("first second", 8).rows, ["first ", "second"]);
  assert.deepEqual(wrap("first second", 8, 8), { rows: ["first se", "cond"], x: 0, y: 1 });
  assert.deepEqual(wrap("甲乙\n，原文", 8).rows, ["甲乙", "，原文"]);
  for (let width = 8; width <= 50; width++) {
    const rows = wrap(reply, width).rows;
    assert.equal(rows.join(""), reply);
    for (const row of rows) {
      assert.doesNotMatch(row, /^[，。：」\]]|[「\[]$/u);
      assert.equal(wrap(row, width, 0).rows.length, 1, "overflow at " + width + " cells");
    }
  }
  assert.deepEqual(wrap("1️⃣👩‍💻e\u0301", 4).rows, ["1️⃣👩‍💻", "e\u0301"]);
  assert.equal(excerpt("中文👩‍💻后文", 5), "中文…");
  assert.equal(excerpt("中文👩‍💻后文", 5, true), "…后文");
});

test("TUI previews distinguish missing and empty history, mark truncation, and preserve quoted text", async t => {
  const title = "会话\n" + "a".repeat(55) + "👩‍💻最后";
  let messages = [];
  const { workbench } = await fixture(t, (call, res, send) => {
    if (call.path === "/api/admin/sessions") {
      send({ sessions: Array.from({ length: 24 }, (_, i) => ({ session_id: "session-" + i, title })) });
      return true;
    }
    if (call.path === "/api/admin/sessions/" + session) {
      if (!messages) { res.statusCode = 404; send({ error: "SESSION_NOT_FOUND" }); }
      else send({ session: { session_id: session, partition_id: task.partition_id, messages } });
      return true;
    }
    return false;
  });
  const ui = new Session(workbench, {}, () => {});
  const submit = text => ui.submit(text, AbortSignal.timeout(3000));
  await submit("/session");
  assert.match(ui.transcript.at(-21).text, /20 \/ 24/);
  assert.equal(ui.transcript.at(-20).text, "session-19  会话 " + "a".repeat(55) + "…");
  assert.equal(ui.transcript.at(-1).text, "session-0  会话 " + "a".repeat(55) + "…");
  await submit("/session " + session);
  assert.ok(ui.transcript.some(row => row.text === "暂无消息"));
  messages = [{ role: "user", text: "ready / success" }, { role: "assistant", text: secret + " 完成" },
    { role: "assistant", text: "A".repeat(3998) + "👩‍💻后文" }];
  await submit("/session " + session);
  const quoted = ui.transcript.filter(row => row.quoted).map(row => row.text);
  assert.deepEqual(quoted, ["> ready / success", "[redacted] 完成", "A".repeat(3998) + "…"]);
  assert.ok(ui.transcript.some(row => row.text.includes("已暂停") && row.text.includes("未验证")));
  messages = undefined;
  await submit("/session " + session);
  assert.ok(ui.transcript.some(row => row.text.startsWith("会话正文不可用")));
  assert.ok(!ui.transcript.some(row => row.quoted || row.text === "暂无消息"));
});

test("TUI translates known progress and tool states only, replacing a bounded preview with the final reply", async t => {
  const answer = "ready / success / completed";
  const { workbench } = await fixture(t, (call, res) => {
    if (call.path !== "/api/chat/stream") return false;
    res.setHeader("Content-Type", "text/event-stream");
    res.end(start + event("route", { route: "LOCAL_RAG" }) +
      event("tool_start", { call_id: "c1", tool_name: "workspace.list" }) +
      event("tool_end", { call_id: "c1", tool_name: "workspace.list", status: "success" }) +
      event("delta", { text: "预览👩‍💻" + "后".repeat(4798) }) + finish([], [], answer));
    return true;
  });
  for (const lang of ["zh", "en"]) {
    const progress = [];
    const ui = new Session(workbench, { lang }, () => progress.push([ui.progress, ui.preview]));
    await ui.submit(answer, AbortSignal.timeout(3000));
    assert.ok(progress.some(([text]) => text === (lang === "zh" ? "查询本地资料" : "Searching local sources")));
    assert.deepEqual(progress.at(-1), [lang === "zh" ? "生成预览" : "Drafting reply", "…" + "后".repeat(4798)]);
    assert.equal(ui.preview, "");
    assert.ok(ui.transcript.some(row => row.text.includes("workspace.list")));
    assert.ok(ui.transcript.some(row => row.text.includes(lang === "zh" ? "成功" : "Succeeded")));
    assert.deepEqual(ui.transcript.filter(row => row.quoted).map(row => row.text), ["> " + answer, answer]);
    assert.match(ui.transcript.at(-1).text, lang === "zh" ? /^已完成.*1 次工具调用/ : /^Completed.*1 tool/);
  }
});

test("TUI resizes the help and key hints in both languages without submitting the draft", async t => {
  const { workbench, calls } = await fixture(t);
  for (const lang of ["zh", "en"]) {
    const input = new PassThrough(), output = new PassThrough();
    input.setRawMode = () => {};
    output.columns = 80;
    output.rows = 16;
    const signal = AbortSignal.timeout(5000);
    const view = [];
    output.setEncoding("utf8").on("data", chunk => {
      if (chunk.includes("\x1b[2J")) view.length = 0;
      for (const [, row, text] of chunk.matchAll(/\x1b\[(\d+);1H\x1b\[2K(?:\x1b\[[0-9;]*m)?([^\x1b]*)/g)) {
        view[Number(row) - 1] = text;
      }
    });
    async function waitFor(pattern) {
      while (!pattern.test(view.join("\n"))) {
        signal.throwIfAborted();
        await new Promise(resolve => setTimeout(resolve, 15));
      }
    }
    const done = tui(workbench, { lang, timeout: 3000 }, signal, { stdin: input, stdout: output });
    try {
      const zh = lang === "zh";
      await waitFor(zh ? /工作台已就绪/ : /Model configured/);
      assert.match(view.at(-1), zh ? /Ctrl\+D 退出/ : /Ctrl\+D quit/);
      output.columns = 43;
      output.emit("resize");
      await waitFor(zh ? /输入任务 · 默认只读/ : /Enter a read-only task\n/);
      assert.match(view.at(-1), zh ? /Enter 发送.*Ctrl\+N 换行.*\/help/ : /Enter send.*Ctrl\+N newline.*\/help/);
      assert.ok(view.some(row => row.startsWith("/delegate ")));
      if (zh) assert.doesNotMatch(view.join("\n"), /ready/i);
      else assert.doesNotMatch(view.join("\n"), /\p{Script=Han}/u);
      input.write("/help\r");
      await waitFor(zh ? /取回上一条/ : /recall if empty/);
      input.write("draft");
      output.columns = 32;
      output.emit("resize");
      await waitFor(/> draft/);
      assert.match(view.at(-1), zh ? /Ctrl\+N 换行/ : /Ctrl\+N newline/);
      input.write("\x15");
      output.columns = 80;
      output.emit("resize");
      await waitFor(zh ? /↑ 上次.*Ctrl\+D 退出$/ : /↑ recall.*Ctrl\+D quit$/);
      assert.doesNotMatch(view.join("\n"), /> draft/);
    } finally {
      input.write("\x04");
      assert.equal(await done, 0);
    }
  }
  assert.equal(calls.filter(call => call.path === "/api/chat/stream").length, 0);
});

test("only a failed checkpoint preflight offers manual recovery, using a new state and a fresh approval", async t => {
  for (const lang of ["zh", "en"]) {
    const revision = (n: number) => String(n).repeat(64);
    let state = { ...task, resume_revision: revision(1) };
    let mode = "offline";
    const failure = "未能核对断点。本次提案未执行且已失效，请在本地数据服务恢复后重新续做。";
    const { workbench, calls } = await fixture(t, (call, res, send) => {
      if (call.path.startsWith("/api/admin/work-tasks")) {
        send({ tasks: [state] });
        return true;
      }
      if (call.path === "/api/chat/stream") {
        if (mode === "offline" || mode === "other") {
          res.statusCode = 503;
          send({ error: mode === "offline" ? "WORK_CHECK_UNAVAILABLE" : "IPC_TIMEOUT", cause_code: "IPC_TIMEOUT" });
        } else {
          res.setHeader("Content-Type", "text/event-stream");
          const renewed = { ...approval, approval_id: "apr_" + "b".repeat(20) };
          res.end(start + finish([mode === "new" ? renewed : approval], [], "review", { ...state, stage: "approval" }));
        }
        return true;
      }
      if (call.path === "/api/admin/notes/confirm") {
        state = { ...state, resume_revision: revision(2) };
        res.statusCode = 503;
        send({ error: "WORK_CHECK_UNAVAILABLE", cause_code: "IPC_NETWORK_ERROR", approval_receipt: {
          status: "failed", call_id: approval.call_id, tool_name: approval.tool_name, text: "新建 `a.md` 未完成。" + failure,
        } });
        return true;
      }
      return false;
    });
    const ui = new Session(workbench, { workspace_id: "notes", session_id: session, lang }, () => {});
    const submit = (text: string) => ui.submit(text, AbortSignal.timeout(3000));
    const sent = () => calls.filter(row => row.path === "/api/chat/stream");
    await assert.rejects(submit("/resume"), e => {
      assert.match(userMessage(e, lang), lang === "en" ? /did not resume.*\/status.*\/resume ID/ : /未开始续做.*\/status.*\/resume ID/);
      return true;
    });
    assert.equal(sent().length, 1);
    assert.match(calls.at(-1).path, /work-tasks/);
    assert.equal(ui.transcript.at(-1).text, "/resume " + checkpoint);
    mode = "ready";
    await submit("/resume " + checkpoint);
    assert.equal(sent().at(-1).body.work_task_revision, revision(1));
    const first = ui.pending[0].approve;
    await submit(first);
    assert.equal(ui.pending.length, 0);
    assert.equal(sent().length, 2);
    assert.equal(ui.transcript.at(-1).text, "/resume " + checkpoint);
    assert.ok(ui.transcript.some(row => row.text.includes(lang === "en" ? "expired without running" : "未执行。未能核对断点，原提案已失效")));
    assert.ok(!ui.transcript.some(row => row.text.includes(first)));
    mode = "other";
    await assert.rejects(submit("/resume"), e => {
      assert.doesNotMatch(userMessage(e, lang), /未开始续做|did not resume/);
      return true;
    });
    assert.equal(calls.at(-1).path, "/api/chat/stream");
    mode = "new";
    await submit("/resume");
    assert.equal(sent().at(-1).body.work_task_revision, revision(2));
    assert.equal(calls.filter(row => row.path.endsWith("/confirm")).length, 1);
    assert.equal(ui.pending.length, 1);
    assert.ok(ui.pending[0].approve);
    assert.match(localReceipt("验证 `a.mjs` 未通过。" + failure, "failed"), /Verification .*Not run.*expired without running/);
    assert.match(localReceipt("验证 `a.mjs` 未通过。" + failure, "failed", false), /验证 .*未执行。/);
    assert.match(localReceipt("验证 `a.mjs` 未执行。未能核对断点，原提案已失效。请在本地数据服务恢复后重新续做。", "failed"),
      /Verification .*Not run.*expired without running/);
  }
});

test("a receipt is not task completion; the next action follows fresh state only after the last explicit approval", async t => {
  let checkpointState = { ...task, reason: "CONTINUE" };
  let failReceipt = false;
  const second = { ...approval, call_id: "c2", approval_id: "apr_" + "d".repeat(20) };
  const { calls, workbench } = await fixture(t, (call, res, send) => {
    if (call.path === "/api/chat/stream") {
      res.setHeader("Content-Type", "text/event-stream");
      res.end(start + finish(call.body.work_task_id ? [approval] : [approval, second], [], "申请",
        { ...task, stage: "approval", can_resume: false }));
      return true;
    }
    if (call.path.startsWith("/api/admin/work-tasks")) {
      send({ tasks: [checkpointState] });
      return true;
    }
    if (call.path.endsWith("/confirm") || call.path.endsWith("/cancel")) {
      const status = failReceipt ? "failed" : call.path.endsWith("/cancel") ? "cancelled" : "success";
      if (failReceipt) res.statusCode = 409;
      send({ status, approval_receipt: { call_id: call.body.approval_id === approvalId ? "c1" : "c2",
        tool_name: approval.tool_name, status, text: "Receipt" } });
      return true;
    }
    return false;
  });
  const ui = new Session(workbench, { workspace_id: "notes" }, () => {});
  const submit = text => ui.submit(text, AbortSignal.timeout(3000));
  await submit("/edit 拆为两个文件");
  await submit(ui.pending[0].approve);
  assert.equal(calls.at(-1).path, "/api/admin/notes/confirm");
  await submit(ui.pending[0].approve);
  assert.match(calls.at(-1).path, /work-tasks/);
  assert.equal(ui.transcript.at(-1).text, "/resume " + checkpoint);
  assert.equal(calls.filter(c => c.path === "/api/chat/stream").length, 1);
  await submit("/resume");
  assert.equal(calls.at(-1).body.workspace_id, "notes");
  assert.equal(calls.at(-1).body.work_task_id, checkpoint);
  await submit("reject");
  assert.equal(calls.at(-1).path, "/api/admin/approvals/cancel");
  assert.match(ui.transcript.at(-1).text, /已拒绝.*核对已写入的文件.*\/edit/);
  checkpointState = { ...task, reason: "CANCELLED" };
  await assert.rejects(submit("/resume"));
  await assert.rejects(submit("/resume " + checkpoint));
  assert.equal(calls.filter(c => c.path === "/api/chat/stream").length, 2);
  checkpointState = { ...task, reason: "CONTINUE" };
  await submit("/resume");
  failReceipt = true;
  await submit(ui.pending[0].approve);
  assert.equal(ui.pending.length, 0);
  assert.equal(ui.transcript.at(-2).text, "失败");
  assert.equal(ui.transcript.at(-2).tone, "warning");
  assert.equal(calls.at(-1).path, "/api/admin/notes/confirm");
});

test("declined checkpoints explain how to start fresh after reopening without changing machine output", async t => {
  const declined = { ...task, reason: "CANCELLED", resume_revision: "d".repeat(64) };
  const { calls, origin, workbench } = await fixture(t, (call, res, send) => {
    if (!call.path.startsWith("/api/admin/work-tasks?")) return false;
    send({ tasks: [declined] });
    return true;
  });
  for (const lang of ["zh", "en"]) {
    const ui = new Session(workbench, { lang }, () => {});
    const submit = text => ui.submit(text, AbortSignal.timeout(3000));
    const hint = lang === "zh" ? /已拒绝.*无法续做.*核对已写入的文件.*\/edit.*剩余工作/ :
      /declined.*cannot resume.*files already written.*\/edit.*remaining work/;
    for (const cmd of ["/session " + session, "/status"]) {
      await submit(cmd);
      assert.match(ui.transcript.at(-1).text, hint);
      assert.ok(!ui.transcript.some(row => row.text.includes("/resume")));
    }
    for (const cmd of ["/resume", "/resume " + checkpoint]) await assert.rejects(submit(cmd), hint);
    const report = await run(origin, ["status", "--session", session, "--lang", lang]);
    assert.equal(report.code, 0, report.err);
    assert.match(report.out, hint);
    assert.doesNotMatch(report.out, /\/resume|CANCELLED|private|修订指定/);
  }
  for (const format of ["json", "jsonl"]) {
    const report = await run(origin, ["status", "--session", session, "--format", format]);
    assert.equal(report.code, 0, report.err);
    assert.deepEqual(JSON.parse(report.out).tasks, [{ id: checkpoint, stage: "paused", read_count: 0,
      file_count: 1, verification: "none", can_resume: false }]);
  }
  assert.ok(!calls.some(call => call.path === "/api/chat/stream" || call.path.endsWith("/confirm")));
});

test("only resumable tasks get commands when declined, interrupted and pending checkpoints coexist", async t => {
  const declined = { ...task, reason: "CANCELLED" };
  const other = { ...task, id: "work_" + "2".repeat(32), resume_revision: "b".repeat(64) };
  let entries = [declined, { ...other, attachment_ids: ["att"] }];
  const { workbench, calls } = await fixture(t, (call, res, send) => {
    if (!call.path.startsWith("/api/admin/work-tasks?")) return false;
    send({ tasks: entries });
    return true;
  });
  const ui = new Session(workbench, { lang: "en" }, () => {});
  const submit = text => ui.submit(text, AbortSignal.timeout(3000));
  await submit("/session " + session);
  await assert.rejects(submit("/resume"), /No checkpoints in this scope/);
  assert.ok(!ui.transcript.some(row => row.text.includes("/resume")));
  await assert.rejects(submit("/resume " + other.id), /attachments.*workbench/);
  entries = [declined, { ...other, requires_auto: true, stage: "rolled_back" }];
  await assert.rejects(submit("/resume " + other.id), /rolled-back files.*workbench/);
  entries = [declined, { ...other, stage: "approval" }];
  await assert.rejects(submit("/resume"), /\/resume ID/);
  assert.deepEqual(ui.transcript.filter(row => row.text.startsWith("/resume")).map(row => row.text), ["/resume " + other.id]);
  await assert.rejects(submit("/resume " + checkpoint), /declined.*\/edit/);
  assert.ok(!calls.some(call => call.path === "/api/chat/stream"));
  entries = [declined, { ...other, reason: "ABORTED" }];
  await submit("/resume");
  assert.equal(calls.at(-1).body.work_task_id, other.id);
  assert.equal(calls.at(-1).body.work_task_revision, other.resume_revision);
});

test("a restored workspace never expands to a sibling, including stale or missing sessions and ambiguous checkpoints", async t => {
  let available = true;
  let entries = [task];
  const { calls, workbench, origin } = await fixture(t, (call, res, send) => {
    if (call.path.startsWith("/api/admin/sessions/")) {
      if (!available) { res.statusCode = 404; send({ error: "SESSION_NOT_FOUND" }); }
      else send({ session: { session_id: session, partition_id: task.partition_id, messages: [{ role: "user", text: "hello" }] } });
      return true;
    }
    if (call.path === "/api/admin/knowledge") {
      send({ partitions: [{ id: task.partition_id, roots: [{ workspace_id: "notes" }, { workspace_id: "other" }] }] });
      return true;
    }
    if (call.path.startsWith("/api/admin/work-tasks")) {
      send({ tasks: entries }); return true;
    }
    return false;
  });
  const ui = new Session(workbench, {}, () => {});
  const submit = text => ui.submit(text, AbortSignal.timeout(3000));
  await submit("/session " + session);
  assert.deepEqual(ui.scope, { workspace_id: "notes" });
  await submit("check");
  assert.equal(calls.at(-1).body.workspace_id, "notes");
  assert.equal(calls.at(-1).body.partition_id, undefined);
  assert.equal((await run(origin, ["run", "check", "--session", session, "--format=json"])).code, 0);
  assert.equal(calls.at(-1).body.workspace_id, "notes");
  const turns = calls.filter(call => call.path === "/api/chat/stream").length;
  const other = await run(origin, ["run", "check", "--session", session, "-w", "other", "--format=json"]);
  assert.equal(other.code, 3, other.out);
  assert.equal(JSON.parse(other.out).code, "WORKSPACE_REQUIRED");
  const incompatible = new Session(workbench, { session_id: session, workspace_id: "other" }, () => {});
  for (const cmd of ["/status", "check", "/edit test"]) {
    await assert.rejects(incompatible.submit(cmd, AbortSignal.timeout(3000)), { code: "WORKSPACE_REQUIRED" });
  }
  assert.equal(calls.filter(call => call.path === "/api/chat/stream").length, turns);
  available = false;
  await submit("/new");
  await submit("/session " + session);
  assert.equal(ui.scope.workspace_id, "notes");
  await submit("/resume");
  assert.equal(calls.at(-1).body.workspace_id, "notes");
  entries = [task, { ...task, id: "work_" + "2".repeat(32) }];
  await assert.rejects(submit("/resume"));
  assert.match(calls.at(-1).path, /work-tasks/);
  entries = [{ ...task, workspace_id: "other" }];
  await assert.rejects(submit("/resume " + checkpoint));
  available = true;
  entries = [];
  await assert.rejects(submit("/session " + session), { code: "WORKSPACE_REQUIRED" });
  assert.deepEqual(ui.scope, { workspace_id: "notes" });
  const denied = await run(origin, ["run", "check", "--session", session, "--format=json"]);
  assert.equal(denied.code, 3, denied.out);
  assert.match(denied.out, /WORKSPACE_REQUIRED/);
  await submit("/workspace notes");
  await submit("/session " + session);
  assert.deepEqual(ui.scope, { workspace_id: "notes" });
});

test("the TUI reopens a default-scope checkpoint after the first receipt without broadening other requests", async t => {
  const original = { ...task, workspace_id: undefined, partition_id: null, resume_revision: "d".repeat(64) };
  let entries = [original];
  let partition = null;
  const { calls, workbench, origin } = await fixture(t, (call, res, send) => {
    if (call.path === "/api/admin/sessions/" + session) {
      send({ session: { session_id: session, partition_id: partition, messages: [{
        role: "assistant", text: "已确认", file_receipt: { workspace_id: "notes", status: "success" },
      }] } });
      return true;
    }
    if (call.path.startsWith("/api/admin/work-tasks?")) { send({ tasks: entries }); return true; }
    return false;
  });
  const submit = (ui, text) => ui.submit(text, AbortSignal.timeout(3000));
  const resume = "/resume " + checkpoint;
  for (const startup of [true, false]) {
    const ui = new Session(workbench, startup ? { session_id: session } : {}, () => {});
    await submit(ui, startup ? "/status" : "/session " + session);
    assert.deepEqual(ui.scope, {});
    assert.equal(ui.transcript.at(-1).text, resume);
    await submit(ui, resume);
    assert.deepEqual(calls.at(-1).body, { session_id: session, work_task_id: checkpoint,
      message: task.goal, permission_mode: "controlled_write", interaction_mode: "work",
      strict_grounding: true, work_task_revision: original.resume_revision });
  }
  assert.equal((await run(origin, ["run", "check", "--session", session, "--format=json"])).code, 0);
  assert.equal(calls.at(-1).body.workspace_id, "notes");
  const count = calls.filter(call => call.path === "/api/chat/stream").length;
  const reopen = (opts = {}) => new Session(workbench, { session_id: session, ...opts }, () => {});
  await assert.rejects(submit(reopen({ workspace_id: "notes" }), resume));
  await assert.rejects(submit(reopen({ workspace_id: "other" }), resume), { code: "WORKSPACE_REQUIRED" });
  for (const records of [
    [{ ...original, resume_revision: undefined }],
    [{ ...original, partition_id: undefined }],
    [original, { ...task, id: "work_" + "a".repeat(32) }],
    Array.from({ length: 20 }, (_, i) => ({ ...original, id: i ? "work_" + String(i).padStart(32, "0") : checkpoint })),
  ]) {
    entries = records;
    await assert.rejects(submit(reopen(), resume));
  }
  entries = [original];
  partition = "pt";
  await assert.rejects(submit(reopen(), resume));
  assert.equal(calls.filter(call => call.path === "/api/chat/stream").length, count);
});

test("reopening an explicitly selected multi-root task preserves its partition after a file receipt", async t => {
  const partitionTask = { ...task, workspace_id: undefined, reason: "CONTINUE" };
  let entries = [partitionTask];
  let receipts = ["notes"];
  const { calls, workbench } = await fixture(t, (call, res, send) => {
    if (call.path === "/api/admin/sessions/" + session) {
      send({ session: { session_id: session, partition_id: "pt", messages: receipts.map(workspace_id => ({
        role: "assistant", text: "已确认", file_receipt: { workspace_id, status: "success" },
      })) } });
      return true;
    }
    if (call.path === "/api/admin/knowledge") {
      send({ partitions: [{ id: "pt", roots: [{ workspace_id: "notes" }, { workspace_id: "other" }] }] });
      return true;
    }
    if (call.path.startsWith("/api/admin/work-tasks?")) { send({ tasks: entries }); return true; }
    return false;
  });
  const ui = new Session(workbench, {}, () => {});
  const submit = text => ui.submit(text, AbortSignal.timeout(3000));
  await submit("/partition pt");
  await submit("/session " + session);
  assert.deepEqual(ui.scope, { partition_id: "pt" });
  await submit("/resume " + checkpoint);
  assert.deepEqual(calls.at(-1).body, { session_id: session, partition_id: "pt", work_task_id: checkpoint,
    message: task.goal, permission_mode: "controlled_write", interaction_mode: "work", strict_grounding: true });
  receipts.push("other");
  const reopen = (opts = {}) => new Session(workbench, { session_id: session, ...opts }, () => {});
  const open = opts => reopen(opts).submit("/resume " + checkpoint, AbortSignal.timeout(3000));
  await open({ partition_id: "pt" });
  assert.equal(calls.at(-1).body.partition_id, "pt");
  const count = calls.filter(call => call.path === "/api/chat/stream").length;
  await assert.rejects(open());
  await assert.rejects(open({ partition_id: "wrong" }));
  await assert.rejects(open({ workspace_id: "notes" }));
  receipts = ["notes"];
  await assert.rejects(open());
  entries = [task];
  await open({ partition_id: "pt" });
  assert.equal(calls.at(-1).body.workspace_id, "notes");
  assert.equal(calls.at(-1).body.partition_id, undefined);
  assert.equal(calls.filter(call => call.path === "/api/chat/stream").length, count + 1);
});

test("an orphaned approval requires an explicit checkpoint ID and a fresh proposal after reopening", async t => {
  const pending = { ...task, stage: "approval", resume_revision: "d".repeat(64) };
  let state = pending;
  const fresh = { ...approval, approval_id: "apr_" + "b".repeat(20), call_id: "c2" };
  const { calls, workbench, origin } = await fixture(t, (call, res, send) => {
    if (call.path.startsWith("/api/admin/work-tasks?")) { send({ tasks: [state] }); return true; }
    if (call.path === "/api/chat/stream") {
      res.setHeader("Content-Type", "text/event-stream");
      res.end(start + finish([fresh], ["APPROVAL_REQUIRED"], "新申请", pending));
      return true;
    }
    if (call.path === "/api/admin/notes/confirm") {
      state = { ...task, stage: "completed", can_resume: false };
      send({ status: "success", approval_receipt: { call_id: fresh.call_id, tool_name: fresh.tool_name,
        status: "success", text: "新申请成功" } });
      return true;
    }
    return false;
  });
  const ui = new Session(workbench, { session_id: session, workspace_id: "notes", lang: "en" }, () => {});
  const submit = text => ui.submit(text, AbortSignal.timeout(3000));
  const resume = "/resume " + checkpoint;
  await submit("/status");
  assert.equal(ui.transcript.at(-1).text, resume);
  assert.ok(ui.transcript.some(row => /new approval/i.test(row.text)));
  const status = await run(origin, ["status", "--session", session, "--format", "json"]);
  assert.equal(JSON.parse(status.out).tasks[0].can_resume, true);
  assert.ok(!status.out.includes(pending.resume_revision));
  await assert.rejects(submit("/resume"));
  for (const blocked of [{ can_resume: false }, { reason: "CANCELLED" }, { stage: "paused", reason: "CANCELLED" },
      { resume_revision: undefined }, { resume_revision: "invalid" },
      { attachment_ids: ["att"] }, { requires_auto: true }, { workspace_id: "other" }]) {
    state = { ...pending, ...blocked };
    await assert.rejects(submit(resume));
  }
  assert.ok(!calls.some(call => call.path === "/api/chat/stream" || call.path.endsWith("/confirm")));
  state = { ...pending, resume_revision: "e".repeat(64) };
  await submit(resume);
  assert.deepEqual(calls.at(-1).body, { session_id: session, workspace_id: "notes", work_task_id: checkpoint,
    work_task_revision: state.resume_revision,
    message: task.goal, permission_mode: "controlled_write", interaction_mode: "work", strict_grounding: true });
  assert.ok(ui.pending[0].approve);
  await submit("approve 0000");
  assert.ok(!calls.some(call => call.path.endsWith("/confirm")));
  await submit(ui.pending[0].approve);
  const approvals = calls.filter(call => call.path.endsWith("/confirm"));
  assert.deepEqual(approvals.map(call => call.body), [{ ...fresh.arguments, approval_id: fresh.approval_id }]);
});
