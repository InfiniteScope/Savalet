import { strict as assert } from "node:assert";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { connect } from "node:tls";
import { createMockSavaletdClient } from "@savalet/contracts";
import type { LlmGateway } from "@savalet/llm-gateway";
import { createMobileKnowledge, type MobileKnowledge } from "./knowledge.ts";
import { createMobilePairing } from "./pairing.ts";
import { SERVICE_NAME, TRUST_TTL } from "./trust.ts";
import { advertisement, browsing } from "./lan-service.ts";

const start = { action: "start", host: "127.0.0.1", remember: true };
function fixture(t: TestContext, rooms?: MobileKnowledge) {
  const dataDir = mkdtempSync(join(tmpdir(), "peer45-"));
  let chatId = "personal";
  const prompts: string[] = [];
  const gateway: LlmGateway = { async generate(envelope) {
    prompts.push(JSON.stringify(envelope));
    return { text: "Computer", usage: { model_tier: "main", model_calls: 1, input_tokens: 3, output_tokens: 2, cached_tokens: 0, latency_ms: 1 } };
  } };
  function create() {
    return createMobilePairing(() => ({ id: chatId, label: "My model", gateway }), undefined, rooms, { dataDir });
  }
  let peer = create();
  t.after(() => {
    peer.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return {
    dataDir, prompts, change: () => { chatId = "another"; },
    get peer() { return peer; },
    async restart() { peer.stop(); peer = create(); await peer.resume(); return peer.status(); },
  };
}

async function pair(peer: ReturnType<typeof createMobilePairing>, extra = {}, confirm = true) {
  const { invitation } = peer.status();
  const [origin, pin, code] = invitation!.split("|");
  const url = new URL(origin!);
  const tls = connect({ host: url.hostname, port: Number(url.port), rejectUnauthorized: false });
  await once(tls, "secureConnect");
  const cert = tls.getPeerX509Certificate()!;
  tls.destroy();
  assert.equal(cert.fingerprint256.replaceAll(":", "").toLowerCase(), pin);
  assert.equal(cert.checkHost(SERVICE_NAME), SERVICE_NAME);
  function post(route: string, body: object, token?: string) {
    return new Promise<{ status: number; data: Record<string, any> }>((resolve, reject) => {
      const req = request(origin + "/api/mobile/" + route, {
        method: "POST", agent: false, ca: cert.toString(),
        headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
      }, res => {
        let raw = "";
        res.setEncoding("utf8").on("data", data => raw += data);
        res.on("end", () => resolve({ status: res.statusCode!,
          data: res.headers["content-type"]?.startsWith("application/x-ndjson")
            ? JSON.parse(raw.trim().split("\n").at(-1)!) : JSON.parse(raw) }));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }
  const result = post("pair", { code, deviceName: "phone" });
  for (let i = 0; i < 200 && !peer.status().pending; i++) await wait(10);
  const id = peer.status().pending?.id;
  assert.ok(id);
  await peer.apply({ action: "approve", id, chat: false, access: "read", ...extra });
  const { data } = await result;
  assert.equal(data.capabilities.remembered, true);
  if (confirm) assert.equal((await post("confirm", {}, data.token)).status, 200);
  return { origin, pin, post, data };
}

test("a launch resumes confirmed devices and their inbox, but cannot reissue a bearer, invitation or new target", async t => {
  const f = fixture(t);
  assert.equal(existsSync(join(f.dataDir, ".mobile")), false);
  const state = await f.peer.apply(start);
  const { data, post } = await pair(f.peer, { chat: true, chatTarget: "My model", access: "append" });
  const { token, revokeToken } = data;
  assert.equal(token.length, 43);
  assert.equal(revokeToken.length, 43);
  const note = { id: "n123", text: "kept", createdAt: new Date().toISOString() };
  assert.equal((await post("sync", { cursor: 0, changes: [note] }, token)).status, 200);
  await f.peer.apply({ action: "refresh" });
  const orphan = await pair(f.peer, {}, false);
  assert.equal(f.peer.status().devices.length, 2);
  const status = await f.restart();
  assert.ok(status.running && status.remembered && status.autoStart);
  assert.equal(status.invitation, undefined);
  assert.equal(status.devices.length, 1);
  assert.equal(status.devices[0]!.chat, true);
  assert.ok(Number(status.devices[0]!.expiresAt) > Date.now() + TRUST_TTL - 60_000);
  assert.ok(!JSON.stringify(status).includes(token) && !JSON.stringify(status).includes(revokeToken));
  assert.ok(!/PRIVATE KEY|BEGIN CERTIFICATE|personal/.test(JSON.stringify(status)));
  assert.equal(status.origin, state.origin);
  assert.notEqual(status.sessionId, state.sessionId);
  assert.equal((await post("confirm", {}, orphan.data.token)).status, 401);
  assert.equal((await post("confirm", {}, token)).status, 200);
  assert.deepEqual((await post("sync", { cursor: 0, changes: [] }, token)).data.changes, [note]);
  const ask = { message: "who", history: [] };
  assert.equal((await post("chat", ask, token)).status, 200);
  f.change();
  assert.equal((await post("chat", ask, token)).data.error, "chat_target_changed");
  assert.equal(f.prompts.length, 1);
  f.peer.stop();
  const folder = join(f.dataDir, ".mobile");
  for (const file of readdirSync(folder)) {
    const bytes = readFileSync(join(folder, file));
    assert.ok(!bytes.includes(token) && !bytes.includes(revokeToken));
  }
});

test("a busy listener while restoring does not erase a device or reissue an invitation", async t => {
  const f = fixture(t);
  const state = await f.peer.apply(start);
  const { post, data } = await pair(f.peer);
  f.peer.stop();
  const blocker = createServer();
  blocker.listen(Number(new URL(state.origin!).port), "127.0.0.1");
  await once(blocker, "listening");
  t.after(() => blocker.close());
  const failed = await f.restart();
  assert.ok(failed.autoStart && !failed.running && failed.remembered);
  assert.equal(failed.resumeError, "MOBILE_START_FAILED");
  assert.equal(failed.devices[0]?.id, data.deviceId);
  blocker.close();
  await once(blocker, "close");
  await f.peer.resume();
  assert.ok(f.peer.status().running && !f.peer.status().invitation);
  assert.equal((await post("confirm", {}, data.token)).status, 200);
});

test("pause survives launch; one offline removal leaves other grants intact; a revoke-only token is single-device and read-inert", async t => {
  const f = fixture(t);
  await f.peer.apply(start);
  const a = await pair(f.peer);
  await f.peer.apply({ action: "refresh" });
  const b = await pair(f.peer);
  const stop = await f.peer.apply({ action: "stop" });
  assert.ok(stop.remembered && !stop.running && !stop.autoStart);
  const status = await f.restart();
  assert.equal(status.running, false);
  assert.equal(status.devices.length, 2);
  await f.peer.apply({ action: "revoke", id: a.data.deviceId });
  await f.restart();
  assert.equal(f.peer.status().devices.length, 1);
  await f.peer.apply(start);
  assert.equal((await a.post("confirm", {}, a.data.token)).status, 401);
  assert.equal((await b.post("confirm", {}, b.data.token)).status, 200);
  for (const path of ["confirm", "knowledge", "sync", "profile", "chat"]) {
    assert.equal((await b.post(path, {}, b.data.revokeToken)).status, 401);
  }
  assert.equal((await b.post("revoke", { id: a.data.deviceId }, b.data.revokeToken)).status, 400);
  assert.equal((await b.post("revoke", {}, b.data.revokeToken)).status, 200);
  assert.equal((await b.post("revoke", {}, b.data.revokeToken)).status, 401);
  assert.equal((await f.restart()).devices.length, 0);
  assert.equal((await b.post("confirm", {}, b.data.token)).status, 401);
  const forgotten = await f.peer.apply({ action: "forget" });
  assert.ok(!forgotten.running && !forgotten.remembered && !forgotten.autoStart);
  assert.equal((await f.restart()).running, false);
  assert.notEqual((await f.peer.apply(start)).invitation!.split("|")[1], a.pin);
});

test("only deliberate auto-knowledge may continue without matching evidence; 512 registered IDs survive restart", async t => {
  const ids = Array.from({ length: 512 }, (_, i) => "space" + i);
  const f = fixture(t, { workspaces: () => ids.map(id => ({ name: id, id })),
    async query(allowed) { assert.deepEqual(allowed, ids); return { items: [] }; } });
  await f.peer.apply(start);
  const { data, post } = await pair(f.peer, { chat: true, chatTarget: "My model", knowledgeIds: ids, autoKnowledge: true });
  assert.equal(data.capabilities.autoKnowledge, true);
  const ask = { message: "who", history: [], knowledge: {} };
  const resumed = await f.restart();
  assert.equal(resumed.devices[0]?.knowledgeIds.length, 512);
  assert.equal((await post("confirm", {}, data.token)).data.capabilities.autoKnowledge, true);
  assert.equal((await post("chat-stream", ask, data.token)).data.error, "knowledge_empty");
  assert.equal(f.prompts.length, 0);
  assert.equal((await post("chat-stream", { ...ask, autoKnowledge: true }, data.token)).data.text, "Computer");
  assert.match(f.prompts[0]!, /no matching evidence/);
  await f.peer.apply({ action: "knowledge", id: data.deviceId, knowledgeIds: ids, autoKnowledge: false });
  await f.restart();
  assert.equal((await post("confirm", {}, data.token)).data.capabilities.autoKnowledge, undefined);
  assert.equal((await post("chat-stream", { ...ask, autoKnowledge: true }, data.token)).data.error, "knowledge_changed");
  assert.equal(f.prompts.length, 1);
});

test("removing and re-importing the same folder while paused cannot revive a grant after restart", async t => {
  const ws = { id: "one", name: "books", path: "/private/books", visibility: "ws:one" as const };
  let rows = [ws];
  const dataDir = mkdtempSync(join(tmpdir(), "phone-reg-"));
  function launch() {
    const library = createMobileKnowledge(createMockSavaletdClient(), () => rows, () => 1);
    return createMobilePairing(() => undefined, undefined, library, { dataDir });
  }
  let peer = launch();
  t.after(() => {
    peer.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const original = (await peer.apply(start)).knowledgeWorkspaces[0]!.id;
  const { data, post } = await pair(peer, { knowledgeIds: [original] });
  await peer.apply({ action: "stop" });
  rows = [];
  peer.registrationsChanged();
  rows = [{ ...ws }];
  peer.stop();
  peer = launch();
  const state = await peer.apply(start);
  assert.notEqual(state.knowledgeWorkspaces[0]!.id, original);
  assert.equal((await post("confirm", {}, data.token)).data.capabilities.knowledge, false);
  assert.equal((await post("knowledge", { op: "list" }, data.token)).status, 403);
  const replacement = state.knowledgeWorkspaces[0]!.id;
  await peer.apply({ action: "knowledge", knowledgeIds: [replacement], id: data.deviceId });
  peer.stop();
  peer = launch();
  await peer.resume();
  assert.deepEqual(peer.status().devices[0]?.knowledgeIds, [replacement]);
});

test("the same folder keeps its opaque ID across launches; changed paths and registrations cannot inherit it", () => {
  const ws = { id: "one", name: "my books", path: "/private/books", visibility: "ws:one" as const };
  let rows = [ws];
  const create = () => createMobileKnowledge(createMockSavaletdClient(), () => rows, () => 1);
  const a = create();
  const id = a.workspaces()[0]!.id;
  const saved = a.currentHandles!();
  const b = create();
  b.restoreHandles!(saved);
  assert.equal(b.workspaces()[0]!.id, id);
  rows = [{ ...ws }];
  assert.notEqual(b.workspaces()[0]!.id, id);
  rows = [{ ...ws, path: "/changed" }];
  const c = create();
  c.restoreHandles!(saved);
  assert.notEqual(c.workspaces()[0]!.id, id);
});

test("LAN discovery is limited to the service question and advertises no pairing material", () => {
  const pin = "ab".repeat(32);
  const question = Buffer.from("000000000001000000000000085f736176616c6574045f746370056c6f63616c00000c0001", "hex");
  assert.equal(browsing(question, pin), true);
  assert.equal(browsing(question.subarray(0, 18), pin), false);
  const packet = advertisement(pin, "192.168.1.2", 41010);
  assert.equal(browsing(packet, pin), false);
  assert.ok(packet.includes("sv-" + pin.slice(0, 16)));
  assert.ok(!packet.includes(pin));
});
