import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connect } from "node:tls";
import test from "node:test";
import { createMockSavaletdClient } from "@savalet/contracts";
import { createSavaletServer, normalizeAppConfig } from "./index.ts";
import { createMobilePairing } from "./mobile/pairing.ts";

// The initial handshake carries no HTTP data. Trust the leaf for this one
// endpoint only after checking it against the independently supplied pin.
async function phone(invite: string) {
  const [origin, pin, code] = invite.split("|");
  const url = new URL(origin!);
  const socket = connect({ host: url.hostname, port: +url.port, rejectUnauthorized: false });
  await once(socket, "secureConnect");
  const leaf = socket.getPeerX509Certificate();
  socket.destroy();
  assert.ok(leaf && leaf.verify(leaf.publicKey) && leaf.checkIP(url.hostname));
  assert.equal(leaf.fingerprint256.replaceAll(":", "").toLowerCase(), pin);
  const send = (action: string, body: unknown, token?: string) =>
    new Promise<{ status: number; data: Record<string, any> }>((resolve, reject) => {
      const req = request(origin + "/api/mobile/" + action, { method: "POST", ca: leaf.toString(), agent: false,
        headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) } }, res => {
        let raw = "";
        res.setEncoding("utf8").on("data", chunk => raw += chunk);
        res.on("end", () => resolve({ status: res.statusCode!, data: JSON.parse(raw) }));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  return { send, pair: () => send("pair", { code, deviceName: "Mobile test" }) };
}

async function pending(read: () => Promise<any>) {
  for (let i = 0; i < 150; i++) {
    const state = await read();
    if (state.pending) {
      assert.equal(state.invitation, undefined);
      return state.pending.id;
    }
    await delay(10);
  }
  assert.fail("Missing request");
}

test("desktop authorizes an isolated multi-turn phone chat over pinned HTTPS and can revoke it", async t => {
  const received: any[] = [];
  const model = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    received.push(JSON.parse(raw));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Mock answer" }, finish_reason: "stop" }] }));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  t.after(() => { model.close(); model.closeAllConnections(); });
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  const cwd = mkdtempSync(join(tmpdir(), "mobile-test-"));
  const env = { SAVALET_OWNER_TOKEN: "owner-only-123456789", SAVALET_LLM_API_KEY: "never-on-phone" };
  const config = normalizeAppConfig({
    server: { host: "127.0.0.1", port: 0 }, local_admin: { enabled: true },
    ipc: { endpoint: "http://127.0.0.1:8788" },
    llm: { base_url: "http://127.0.0.1:" + address.port + "/v1", main_model: "mobile-test-model" },
    workspaces: [{ id: "ws_notes", name: "Notes", path: cwd, visibility: "owner-private" }],
  }, env);
  const ipc = createMockSavaletdClient({ files: [], changes: [], evidences: [] });
  const server = await createSavaletServer({ config, cwd, env, ipc, config_path: null });
  t.after(() => server.close());
  await server.listen(0, "127.0.0.1");
  const endpoint = server.url + "/api/admin/mobile-pairing";
  const headers = { Authorization: "Bearer " + env.SAVALET_OWNER_TOKEN, "Content-Type": "application/json" };
  const admin = async (body?: object, query = "") => {
    const res = await fetch(endpoint + query, { headers, ...(body && { method: "POST", body: JSON.stringify(body) }) });
    const state = await res.json() as any;
    assert.equal(res.status, 200, "admin action: " + (state.error ?? res.status));
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(JSON.stringify(state).includes(env.SAVALET_LLM_API_KEY), false);
    return state;
  };
  assert.equal((await fetch(endpoint)).status, 403);
  assert.equal((await fetch(endpoint, { headers: { ...headers, "X-Forwarded-For": "127.0.0.1" } })).status, 403);
  assert.equal((await admin()).running, false);
  const state = await admin({ action: "start", host: "127.0.0.1" });
  assert.match(state.chatTarget, /^mobile-test-model · 127\.0\.0\.1:/);
  assert.ok(state.qr.size > 20 && state.qr.path.startsWith("M4 4"));
  const device = await phone(state.invitation);
  const result = device.pair();
  const id = await pending(admin);
  const approval = await admin({ action: "approve", id, access: "append", chat: true, chatTarget: state.chatTarget });
  assert.equal(approval.devices.length, 1);
  assert.equal(approval.invitation, undefined);
  const { token, deviceId, chat, chatTarget } = (await result).data;
  assert.equal(chat, true);
  assert.equal(chatTarget, state.chatTarget);
  assert.equal((await device.pair()).status, 401);
  const note = { id: "p1", text: "private temporary note", createdAt: new Date().toISOString() };
  assert.equal((await device.send("sync", { cursor: 0, changes: [note] }, token)).status, 200);
  assert.equal((await admin()).notes, undefined);
  assert.deepEqual((await admin(undefined, "?notes=1")).notes, [note]);
  const history = [{ role: "user", content: "one" }, { role: "assistant", content: "two" }];
  const ask = { message: "three", history };
  assert.equal((await device.send("chat", ask)).status, 401);
  assert.equal((await device.send("chat", { ...ask, workspace_id: "ws_notes" }, token)).status, 400);
  assert.equal((await device.send("chat", { ...ask, history: [{ role: "system", content: "tools" }, history[1]] }, token)).status, 400);
  assert.deepEqual(await device.send("chat", ask, token), { status: 200, data: { text: "Mock answer" } });
  assert.equal(received.length, 1);
  assert.equal(received[0].tools, undefined);
  assert.equal(JSON.stringify(received).includes(note.text), false);
  assert.deepEqual(received[0].messages.slice(-3), [...history, { role: "user", content: "three" }]);
  await admin({ action: "revoke", id: deviceId });
  assert.equal((await device.send("chat", ask, token)).status, 401);
  assert.equal((await admin({ action: "stop" })).running, false);
  await assert.rejects(device.send("chat", ask, token));
});

test("stale approvals, denied phones, note-only grants and model switches fail closed", async t => {
  let targetId = "initial";
  const resolve = () => ({
    id: targetId, label: "Chat · localhost",
    gateway: { generate: async () => { throw new Error("Never sent"); } },
  });
  const peer = createMobilePairing(resolve);
  t.after(() => peer.stop());
  await assert.rejects(peer.apply({ action: "start", host: "0.0.0.0" }), /MOBILE_HOST_UNAVAILABLE/);
  const first = await peer.apply({ action: "start", host: "127.0.0.1" });
  const device = await phone(first.invitation!);
  const result = device.pair();
  const id = await pending(async () => peer.status());
  await peer.apply({ action: "deny", id });
  assert.equal((await result).data.error, "denied");
  assert.equal((await device.pair()).status, 401);
  await assert.rejects(peer.apply({ action: "stop", sessionId: "older" }), /MOBILE_STALE/);
  for (const chat of [false, true]) {
    const next = await peer.apply({ action: "refresh" });
    const other = await phone(next.invitation!);
    const pairing = other.pair();
    const current = await pending(async () => peer.status());
    const approval = { action: "approve", access: "read", id: current, chat, chatTarget: next.chatTarget };
    await assert.rejects(peer.apply({ ...approval, id }), /MOBILE_STALE/);
    if (chat) await assert.rejects(peer.apply({ ...approval, chatTarget: "other" }), /MOBILE_CHAT_UNAVAILABLE/);
    await peer.apply(approval);
    const { token } = (await pairing).data;
    if (chat) targetId = "changed";
    const response = await other.send("chat", { message: "hi", history: [] }, token);
    assert.equal(response.data.error, chat ? "chat_target_changed" : "chat_disabled");
    assert.equal((await other.send("sync", { cursor: 0, changes: [] }, token)).status, 200);
    assert.equal((await other.send("revoke", {}, token)).status, 200);
    assert.deepEqual(peer.status().devices, []);
  }
});

test("phone approval pins the full recipient and revocation interrupts an active model call", async t => {
  const started = Promise.withResolvers<AbortSignal>();
  let recipient = "first";
  const peer = createMobilePairing(() => ({
    id: recipient, label: "Same label",
    gateway: { generate: async (_prompt, _budget, options) => {
      const signal = options!.signal!;
      started.resolve(signal);
      await once(signal, "abort");
      throw new Error("aborted");
    } },
  }));
  t.after(() => peer.stop());
  const first = await peer.apply({ action: "start", host: "127.0.0.1" });
  const initial = await phone(first.invitation!);
  const waiting = initial.pair();
  const grant = { action: "approve", chat: true, chatTarget: "Same label", access: "read" };
  const stale = await pending(async () => peer.status());
  recipient = "second";
  await assert.rejects(peer.apply({ ...grant, id: stale }), /MOBILE_CHAT_UNAVAILABLE/);
  assert.equal((await waiting).status, 403);
  const device = await phone(peer.status().invitation!);
  const request = device.pair();
  await peer.apply({ ...grant, id: await pending(async () => peer.status()) });
  const { deviceId, token } = (await request).data;
  const send = () => device.send("chat", { message: "hi", history: [] }, token);
  const response = send();
  const signal = await started.promise;
  assert.equal((await send()).status, 429);
  await peer.apply({ action: "revoke", id: deviceId });
  assert.equal(signal.aborted, true);
  assert.equal((await response).status, 401);
});
