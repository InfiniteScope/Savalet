import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, unlinkSync } from "node:fs";
import { createServer, request } from "node:http";
import { createServer as tlsServer, request as postTls } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { artifactDirectory } from "../../../scripts/artifacts.mjs";
import { mobileHandler } from "../../server/src/mobile/http.ts";
import { openLibrary } from "../../server/src/mobile/library.ts";
import { checkHost, ephemeralIdentity, ownerApproval } from "../secure.ts";
import { excerptApproval } from "../excerpt.ts";

const entry = (id: string) => ({ id, text: "示例 " + id, createdAt: "2026-01-01T00:00:00.000Z" });
const empty = { cursor: 0, changes: [] };
const auth = (token: string) => "Bearer " + token;

test("desktop excerpts require explicit, fresh approval of the same authorized version", async () => {
  let clock = 0;
  let version = "a";
  let frozen = false;
  const saved: string[] = [];
  const run = excerptApproval("private", text => String(saved.push(text)), async (ws, query) => {
    assert.equal(ws, "private");
    if (frozen) throw new Error("unavailable");
    return { source: version, text: query };
  }, () => clock);
  const preview = async () => {
    const message = await run("find", "sample");
    assert.match(message, /sample/);
    return /share (\d+)/.exec(message)![1]!;
  };
  const old = await preview();
  version = "b";
  await run("share", old);
  const newer = await preview();
  frozen = true;
  await run("share", newer);
  frozen = false;
  const expired = await preview();
  clock += 60_001;
  await run("share", expired);
  const discarded = await preview();
  await run("discard", "");
  await run("share", discarded);
  assert.deepEqual(saved, []);
  const id = await preview();
  await run("share", id);
  await run("share", id);
  assert.deepEqual(saved, ["sample"]);
});

test("discard prevents a delayed authorization check from publishing", async () => {
  const saved: string[] = [];
  const run = excerptApproval("private", text => String(saved.push(text)),
    async () => ({ source: "version", text: "test" }));
  const id = /share (\d+)/.exec(await run("find", "test"))![1]!;
  await Promise.all([run("share", id), run("discard", "")]);
  assert.deepEqual(saved, []);
});

test("owner grants are per device and read-only sync rejects entire writes", t => {
  const db = openLibrary();
  t.after(db.close);
  const grant = (access: "read" | "append") => auth(db.pair({ code: db.issueCode(), deviceName: "phone" }, access).token);
  const reader = grant("read"), writer = grant("append");
  assert.throws(() => db.sync({ cursor: 0, changes: [entry("x")] }, reader), /read_only/);
  assert.throws(() => db.sync({ ...empty, access: "append" }, reader), /invalid_request/);
  assert.equal(db.list().length, 0);
  db.sync({ cursor: 0, changes: [entry("b")] }, writer);
  assert.equal(db.sync(empty, reader).changes[0]?.id, "b");
  db.revoke({}, reader);
  assert.throws(() => db.sync(empty, reader), /unauthorized/);
  assert.equal(db.sync(empty, writer).cursor, 1);
});

test("native TLS pairing awaits explicit approval, rechecks rotated codes and rejects browser access",
  { timeout: 15_000, skip: !process.env.SAVALET_TEST_TLS && "opt in with SAVALET_TEST_TLS=1 and OpenSSL installed" }, async t => {
    const host = "127.0.0.1";
    for (const bad of ["0.0.0.0", "8.8.8.8", "127.0.0.1:2000", "::", "localhost"])
      assert.throws(() => checkHost(bad));
    const db = openLibrary();
    const { cert, key, pin } = ephemeralIdentity(host);
    assert.match(pin, /^[a-f0-9]{64}$/);
    let onPrompt: (value: string) => void;
    const gate = ownerApproval(line => onPrompt(/allow (\d{6})/.exec(line)![1]!), 1500);
    let origin = "";
    const server = tlsServer({ cert, key }, mobileHandler(db, () => origin, gate.approve));
    t.after(() => {
      gate.cancel();
      server.close();
      server.closeAllConnections();
      db.close();
    });
    server.listen(0, host);
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    origin = "https://" + host + ":" + address.port;
    const invite = () => ({ deviceName: "same name", code: db.issueCode() });
    const post = (body: unknown, headers = {}) => new Promise<{status: number; access?: string}>((resolve, reject) => {
      const req = postTls(origin + "/api/mobile/pair", {
        method: "POST", ca: cert, agent: false, headers: { "Content-Type": "application/json", ...headers },
      }, res => {
        let content = "";
        res.setEncoding("utf8").on("data", chunk => { content += chunk; });
        res.on("end", () => resolve({ status: res.statusCode!, access: JSON.parse(content).access }));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
    const start = async () => {
      const prompt = new Promise<string>(resolve => { onPrompt = resolve; });
      const body = invite();
      const result = post(body);
      return { id: await prompt, body, result };
    };
    assert.equal((await post(invite(), { Origin: origin })).status, 403);
    assert.equal((await post({ ...invite(), access: "append" })).status, 400);
    const first = await start();
    assert.equal(db.devices().length, 0);
    assert.equal((await post(first.body)).status, 409);
    assert.equal(gate.answer("allow", first.id + " admin"), false);
    db.issueCode();
    gate.answer("allow", first.id);
    assert.equal((await first.result).status, 401);
    const denied = await start();
    gate.answer("deny", denied.id);
    assert.equal((await denied.result).status, 403);
    const expired = await start();
    assert.equal((await expired.result).status, 403);
    assert.equal(db.devices().length, 0);
    for (const access of ["read", "append"]) {
      const item = await start();
      assert.ok(gate.answer("allow", item.id + (access === "append" ? " append" : "")));
      assert.deepEqual(await item.result, { status: 200, access });
      assert.equal((await post(item.body)).status, 401);
    }
  });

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

test("a slightly oversized upload gets a complete 413 response without consuming the invitation", async t => {
  const { db, origin, post } = await fixture(t);
  const body = { deviceName: "A", code: db.issueCode() };
  const excess = JSON.stringify(body).padEnd(1024 * 1024 + 1, " ");
  for (const chunked of [false, true]) {
    const upload = request(origin + "/api/mobile/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(!chunked && { "Content-Length": excess.length }) },
    });
    const reading = once(upload, "response");
    upload.write(excess.slice(0, 512));
    upload.end(excess.slice(512));
    const [res] = await reading;
    assert.equal(res.statusCode, 413);
    let raw = "";
    for await (const chunk of res) raw += chunk;
    assert.deepEqual(JSON.parse(raw), { error: "too_large" });
  }
  assert.equal((await post("pair", body)).status, 200);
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
    command("quit");
    const timer = setTimeout(() => child.kill(), 5000);
    try {
      assert.equal((await exited)[0], 0, "quit should not require closing the input pipe");
    } finally {
      clearTimeout(timer);
      child.stdin.end();
    }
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
