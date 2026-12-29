import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, unlinkSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { artifactDirectory } from "../../../scripts/artifacts.mjs";
import { mobileHandler } from "../http.ts";
import { openLibrary } from "../library.ts";

const entry = (id: string) => ({ id, text: "示例 " + id, createdAt: "2026-01-01T00:00:00.000Z" });
const empty = { cursor: 0, changes: [] };
const auth = (token: string) => "Bearer " + token;

test("pair codes are replaceable, short lived and single use; devices expire and revoke independently", t => {
  let now = 0;
  const db = openLibrary(":memory:", () => now);
  t.after(db.close);
  const pair = (code: string) => db.pair({ code, deviceName: "A" });
  const old = db.issueCode();
  now = 300_000;
  assert.throws(() => pair(old), /unauthorized/);
  const cancelled = db.issueCode();
  db.cancelCode();
  assert.throws(() => pair(cancelled), /unauthorized/);
  const replaced = db.issueCode();
  const current = db.issueCode();
  assert.throws(() => pair(replaced), /unauthorized/);
  assert.throws(() => db.pair({ code: current, deviceName: "X", scope: "private" }), /invalid_request/);
  assert.throws(() => db.pair({ code: current, deviceName: "X\u001B" }), /invalid_request/);
  const a = pair(current);
  assert.equal(a.scope, "mobile-demo");
  assert.throws(() => pair(current), /unauthorized/);
  const b = pair(db.issueCode());
  assert.equal(a.libraryId, b.libraryId);
  assert.equal(db.devices().length, 2);
  assert.throws(() => db.revoke({ deviceId: b.deviceId }, auth(a.token)), /invalid_request/);
  assert.deepEqual(db.revoke({}, auth(a.token)), { ok: true });
  assert.throws(() => db.sync(empty, auth(a.token)), /unauthorized/);
  assert.equal(db.sync(empty, auth(b.token)).cursor, 0);
  now += 7 * 86_400_000;
  assert.throws(() => db.sync(empty, auth(b.token)), /unauthorized/);
  assert.deepEqual(db.devices(), []);
});

test("durable cursor, library isolation, token digests and revocation survive reopening", () => {
  assert.equal(dirname(tmpdir()), artifactDirectory("tests"), "Run through scripts/run-check.mjs");
  const file = join(tmpdir(), "peer.sqlite");
  const db = openLibrary(file);
  const code = db.issueCode();
  const a = db.pair({ code, deviceName: "test" });
  const id = db.add("desktop");
  db.close();
  const bytes = readFileSync(file);
  assert.ok(!bytes.includes(code) && !bytes.includes(a.token));
  const reopened = openLibrary(file);
  const other = openLibrary();
  assert.equal(reopened.libraryId, a.libraryId);
  assert.notEqual(other.libraryId, a.libraryId);
  assert.throws(() => other.sync(empty, auth(a.token)), /unauthorized/);
  assert.equal(reopened.sync(empty, auth(a.token)).changes[0]?.id, id);
  assert.equal(reopened.revokeDevice(a.deviceId), true);
  reopened.close();
  other.close();
  const revoked = openLibrary(file);
  assert.throws(() => revoked.sync(empty, auth(a.token)), /unauthorized/);
  revoked.close();
});

test("only an immutable contiguous delta is returned; duplicate delivery is safe and every batch is atomic", t => {
  const db = openLibrary();
  t.after(db.close);
  const header = auth(db.pair({ code: db.issueCode(), deviceName: "A" }).token);
  const run = (changes: unknown[], cursor = 0) => db.sync({ cursor, changes }, header);
  const notes = Array.from({ length: 20 }, (_, n) => entry(String(n)));
  assert.throws(() => run([...notes, entry("extra")]), /invalid_request/);
  assert.throws(() => run([], 1), /invalid_cursor/);
  assert.equal(run(notes).cursor, 20);
  assert.equal(run(notes).hasMore, false);
  const tail = entry("tail");
  assert.equal(run([tail, tail]).hasMore, true);
  assert.deepEqual(JSON.parse(JSON.stringify(run([], 20))), { cursor: 21, hasMore: false, changes: [tail] });
  assert.throws(() => run([entry("new"), { ...tail, text: "oops" }]), /id_conflict/);
  for (const invalid of [{ text: " " }, { text: "a\0b" }, { text: "\ud800" }, { text: "x".repeat(8193) },
    { id: "../" }, { createdAt: "2026-02-30T00:00:00.000Z" }, { path: "ignored" }]) {
    assert.throws(() => run([entry("new"), { ...tail, ...invalid }]), /invalid_request/);
  }
  assert.equal(db.read("new"), undefined);
  assert.equal(db.read("tail"), tail.text);
  assert.deepEqual(run([], 21), { cursor: 21, hasMore: false, changes: [] });
});

test("bounded library keeps accepting exact retries and reads when full", t => {
  const db = openLibrary();
  t.after(db.close);
  const header = auth(db.pair({ code: db.issueCode(), deviceName: "A" }).token);
  for (let n = 0; n < 4096; n += 20) {
    const changes = Array.from({ length: Math.min(20, 4096 - n) }, (_, i) => entry(String(n + i)));
    db.sync({ cursor: n, changes }, header);
  }
  assert.throws(() => db.add("extra"), /storage_full/);
  assert.equal(db.sync({ cursor: 4095, changes: [entry("4095")] }, header).cursor, 4096);
});

async function fixture(t: TestContext) {
  const db = openLibrary();
  let origin = "";
  const server = createServer(mobileHandler(db, () => origin));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  origin = "http://127.0.0.1:" + address.port;
  t.after(() => {
    server.close();
    server.closeAllConnections();
    db.close();
  });
  const post = (action: string, body: unknown, headers = {}) => fetch(origin + "/api/mobile/" + action, {
    method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...headers },
  });
  return { db, origin, server, post };
}

test("HTTP isolates the origin, assets and authority; a racing invitation succeeds once", async t => {
  const { db, origin, post } = await fixture(t);
  const body = { deviceName: "A", code: db.issueCode() };
  const fake = request(origin + "/", {
    headers: { Host: "other.example", "X-Forwarded-Host": new URL(origin).host },
  });
  const response = once(fake, "response");
  fake.end();
  const [rejected] = await response;
  assert.equal(rejected.statusCode, 403);
  rejected.resume();
  assert.equal((await post("pair", body, { Origin: "https://other.example" })).status, 403);
  assert.equal((await post("pair", body, { "Content-Type": "text/plain" })).status, 400);
  assert.equal((await post("pair", { ...body, code: "A".repeat(1024 * 1024) })).status, 413);
  assert.equal((await post("sync", empty)).status, 401);
  assert.equal((await post("pair?scope=private", body)).status, 404);
  assert.equal((await fetch(origin + "/server.ts")).status, 404);
  assert.equal((await fetch(origin + "/api/mobile/sync")).status, 404);
  const icon = await fetch(origin + "/icon.svg");
  assert.equal(icon.status, 200);
  assert.match(icon.headers.get("Content-Security-Policy")!, /frame-ancestors 'none'/);
  const results = await Promise.all([post("pair", body), post("pair", body)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 401]);
  const paired = results.find(r => r.ok)!;
  assert.equal(paired.headers.get("Cache-Control"), "no-store");
  const { token } = await paired.json() as { token: string };
  const headers = { Authorization: auth(token) };
  const sync = await post("sync", { cursor: 0, changes: [entry("1")] }, headers);
  assert.equal(sync.status, 200);
  assert.equal(sync.headers.get("Cache-Control"), "no-store");
  assert.equal((await post("revoke", {}, headers)).status, 200);
  assert.equal((await post("sync", empty, headers)).status, 401);
});

test("revocation takes effect even while the request body is in flight", async t => {
  const { db, origin, server } = await fixture(t);
  const { deviceId, token } = db.pair({ deviceName: "A", code: db.issueCode() });
  const pending = request(origin + "/api/mobile/sync", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: auth(token) },
  });
  const started = once(server, "request");
  const result = once(pending, "response");
  pending.flushHeaders();
  await started;
  assert.ok(db.revokeDevice(deviceId));
  pending.end(JSON.stringify({ cursor: 0, changes: [entry("never")] }));
  const [response] = await result;
  assert.equal(response.statusCode, 401);
  response.resume();
  assert.equal(db.read("never"), undefined);
});

test("desktop exchanges one explicit Markdown sample and blocks arbitrary paths", { timeout: 10_000 }, async t => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../server.ts", import.meta.url)), "--memory", "--port", "0"]);
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const read = async () => {
    const next = await output.next();
    assert.ok(!next.done, "CLI ended unexpectedly");
    return next.value;
  };
  const command = (value: string) => child.stdin.write(value + "\n");
  const exited = once(child, "exit");
  t.after(async () => {
    child.stdin.end("quit\n");
    assert.equal((await exited)[0], 0);
  });
  const url = (await read()).split(" ").at(-1)!;
  const code = (await read()).split(" ").at(-1);
  while (!(await read()).includes("quit")) { /* skip CLI usage */ }
  const payload = "# 合成资料";
  command("add " + payload);
  const id = (await read()).split(" ").at(-1);
  command("export " + id);
  const name = (await read()).split(" ").at(-1)!;
  assert.match(name, /^sample-[0-9a-f-]{36}\.md$/);
  const sample = join(artifactDirectory("tests", "mobile-peer"), name);
  t.after(() => unlinkSync(sample));
  assert.equal(readFileSync(sample, "utf8"), payload);
  const blocked = once(child.stderr, "data");
  command("import ../mobile-peer/" + name);
  assert.match(String((await blocked)[0]), /Failed/);
  command("import " + name);
  assert.match(await read(), /^Added /);
  const headers = { "Content-Type": "application/json" };
  const pair = await fetch(url + "/api/mobile/pair", {
    method: "POST", headers, body: JSON.stringify({ code, deviceName: "CLI test" }),
  });
  const { token } = await pair.json() as { token: string };
  const result = await fetch(url + "/api/mobile/sync", {
    method: "POST", headers: { ...headers, Authorization: auth(token) }, body: JSON.stringify(empty),
  });
  const { changes } = await result.json() as { changes: { text: string }[] };
  assert.deepEqual(changes.map(item => item.text), [payload, payload]);
});
