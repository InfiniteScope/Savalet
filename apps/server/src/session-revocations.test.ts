import assert from "node:assert/strict";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync,
  symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createMockSavaletdClient } from "@savalet/contracts";
import { MockLlmGateway } from "@savalet/llm-gateway";
import { deriveSessionSecret, issueSessionCookie, sessionSigningKey } from "./auth.ts";
import { normalizeAppConfig } from "./config.ts";
import { createSavaletServer } from "./server.ts";
import { createSessionRevocations } from "./session-revocations.ts";
import { capture, replaceFiles, sections } from "./transfer-snapshot.ts";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "session-state-"));
  const data = join(home, "data");
  const dir = join(data, ".session-revocations");
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  return { home, data, dir };
}

test("random keys use transient logout state, stable owner or explicit keys preserve the signing contract", () => {
  const random = sessionSigningKey(null, "too short");
  assert.equal(random.persistent, false);
  assert.notDeepEqual(random.key, sessionSigningKey(null).key);
  const owner = sessionSigningKey("synthetic");
  assert.equal(owner.persistent, true);
  assert.deepEqual(owner.key, deriveSessionSecret("synthetic", "short"));
  const explicit = sessionSigningKey(null, "synthetic-stable-secret");
  assert.equal(explicit.persistent, true);
  assert.deepEqual(explicit.key, deriveSessionSecret("other", "synthetic-stable-secret"));
  const session = issueSessionCookie({ mode: "local", secret: random.key }).payload;
  const memory = createSessionRevocations(undefined, Date.now);
  assert.equal(memory.status(session), "active");
  assert.ok(memory.revoke(session));
  assert.equal(memory.status(session), "revoked");
});

test("independent stores see each logout without sharing memory, markers expire and stay out of backups", async t => {
  const { data, dir } = fixture(t);
  let time = Date.now();
  const issue = (ttl_hours: number) =>
    issueSessionCookie({ mode: "local", secret: "fixture", now_ms: time, ttl_hours }).payload;
  const store = () => createSessionRevocations(data, () => time);
  const a = store(), b = store();
  const short = issue(1), longer = issue(2), other = issue(3);
  assert.equal(a.status(short), "active");
  assert.equal(existsSync(dir), false);
  assert.ok(a.revoke(short));
  assert.equal(b.status(short), "revoked");
  assert.ok(b.revoke(short));
  assert.ok(b.revoke(longer));
  assert.equal(a.status(longer), "revoked");
  assert.equal(store().status(other), "active");
  const markers = readdirSync(dir);
  assert.equal(markers.length, 2);
  for (const name of markers) {
    assert.match(name, /^\d+-[a-f0-9]{64}\.revoked$/);
    assert.equal(name.includes(short.sid) || name.includes(longer.sid), false);
    assert.equal(statSync(join(dir, name)).size, 0);
  }
  const snapshot = capture(data, [...sections], []);
  assert.deepEqual(snapshot.files, {});
  replaceFiles(data, snapshot);
  assert.equal(store().status(short), "revoked");
  assert.equal(store().status(longer), "revoked");
  assert.equal(store().status(other), "active");
  writeFileSync(join(dir, "other"), "keep");
  time += 3_601_000;
  assert.equal(a.status(other), "active");
  const expired = join(dir, markers.find(name => name.startsWith(short.exp + "-"))!);
  for (let i = 0; i < 100 && existsSync(expired); i++) await sleep(10);
  assert.equal(existsSync(expired), false);
  assert.equal(readFileSync(join(dir, "other"), "utf8"), "keep");
  assert.equal(a.status(longer), "revoked");
});

test("revocation storage rejects redirected directories and linked markers", t => {
  const { home, data, dir } = fixture(t);
  const other = join(home, "other");
  mkdirSync(data);
  mkdirSync(other);
  const session = issueSessionCookie({ mode: "local", secret: "fixture" }).payload;
  const store = createSessionRevocations(data, Date.now);
  symlinkSync(other, dir, process.platform === "win32" ? "junction" : "dir");
  assert.equal(store.revoke(session), false);
  assert.equal(store.status(session), "unavailable");
  assert.deepEqual(readdirSync(other), []);
  unlinkSync(dir);
  assert.ok(store.revoke(session));
  const target = join(other, "original");
  linkSync(join(dir, readdirSync(dir)[0]!), target);
  assert.equal(store.status(session), "unavailable");
  assert.equal(store.revoke(session), false);
  assert.equal(statSync(target).size, 0);
});

test("temporarily missing revocation state fails closed until the same data returns", async t => {
  const { data, dir } = fixture(t);
  const off = join(data, "temporarily-unavailable");
  const session = issueSessionCookie({ mode: "local", secret: "fixture" }).payload;
  const store = createSessionRevocations(data, Date.now);
  assert.ok(store.revoke(session));
  // A Windows directory can be locked briefly during the background sweep.
  for (let i = 0; ; i++) {
    try { renameSync(dir, off); break; }
    catch (error) {
      if (i >= 50 || process.platform !== "win32") throw error;
      await sleep(10);
    }
  }
  assert.equal(store.status(session), "unavailable");
  assert.equal(store.revoke(session), false);
  assert.equal(existsSync(dir), false);
  renameSync(off, dir);
  assert.equal(store.status(session), "revoked");
});

async function start(home: string, data: string, mode: "local" | "server", secret?: string) {
  const env = { SAVALET_OWNER_TOKEN: "synthetic-owner-token", SAVALET_SESSION_SECRET: secret };
  const config = normalizeAppConfig({
    deployment: { mode },
    server: { host: "127.0.0.1", port: 0 },
    storage: { data_dir: data, sqlite_path: join(data, "index.sqlite") },
    local_admin: { enabled: true, allow_loopback_without_token: false },
    workspaces: [],
  }, env);
  const server = await createSavaletServer({
    config, cwd: home, agent_home_dir: home, env,
    ipc: createMockSavaletdClient(), llm: new MockLlmGateway(),
  });
  await server.listen(0, "127.0.0.1");
  const post = (route: string, body: object, cookie = "") => fetch(server.url + "/api/auth/" + route, {
    method: "POST", headers: { "content-type": "application/json", Cookie: cookie }, body: JSON.stringify(body),
  });
  return {
    async login() {
      const response = mode === "local" ? await fetch(server.url + "/api/auth/local-bootstrap")
        : await post("login", { token: env.SAVALET_OWNER_TOKEN });
      assert.equal(response.status, 200);
      const cookie = response.headers.get("set-cookie")?.split(";")[0];
      assert.ok(cookie);
      return cookie;
    },
    logout: (cookie: string) => post("logout", {}, cookie),
    session: (cookie: string) => fetch(server.url + "/api/auth/session", { headers: { Cookie: cookie } }),
    close: () => server.close(),
  };
}

for (const mode of ["local", "server"] as const) {
  test(mode + " logout stays revoked across restart without invalidating a different session", async t => {
    const { home, data } = fixture(t);
    const launch = () => start(home, data, mode, mode === "server" ? "synthetic-stable-secret" : undefined);
    const first = await launch();
    let a: string, b: string;
    try {
      a = await first.login();
      b = await first.login();
      const attempts = await Promise.all([first.logout(a), first.logout(a)]);
      for (const r of attempts) {
        assert.equal(r.status, 200);
        assert.match(r.headers.get("set-cookie") ?? "", /Max-Age=0/);
      }
    } finally { await first.close(); }
    const restarted = await launch();
    try {
      assert.equal((await (await restarted.session(a)).json()).authenticated, false);
      assert.equal((await (await restarted.session(b)).json()).authenticated, true);
    } finally { await restarted.close(); }
  });
}

test("failed storage does not authenticate, clear the cookie or claim logout success, then permits a retry", async t => {
  const { home, data, dir } = fixture(t);
  const server = await start(home, data, "server");
  try {
    const cookie = await server.login();
    mkdirSync(data, { recursive: true });
    writeFileSync(dir, "unrelated", { flag: "wx" });
    for (const response of [await server.session(cookie), await server.logout(cookie)]) {
      assert.equal(response.status, 500);
      assert.equal(response.headers.get("set-cookie"), null);
      const body = await response.text();
      assert.match(body, /INTERNAL_ERROR/);
      assert.doesNotMatch(body, /synthetic|session-state-|\.session-revocations|unrelated/);
    }
    assert.equal(readFileSync(dir, "utf8"), "unrelated");
    unlinkSync(dir);
    assert.equal((await server.logout(cookie)).status, 200);
    assert.equal((await (await server.session(cookie)).json()).authenticated, false);
  } finally { await server.close(); }
});
