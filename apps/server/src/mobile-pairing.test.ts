import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { request, Server } from "node:https";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connect } from "node:tls";
import test from "node:test";
import { createMockSavaletdClient } from "@savalet/contracts";
import { createSavaletServer, normalizeAppConfig } from "./index.ts";
import { rankedHosts } from "./mobile/hosts.ts";
import { PAIR_TTL } from "./mobile/library.ts";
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

async function pending(read: () => Promise<any>, wait = delay) {
  for (let i = 0; i < 150; i++) {
    const state = await read();
    if (state.pending) {
      assert.equal(state.invitation, undefined);
      return state.pending.id;
    }
    await wait(10);
  }
  assert.fail("Missing request");
}

const nic = (address: string, netmask = "255.255.255.0", internal = false) => ({ address, netmask, internal });

test("automatic routing prefers physical NICs, skips virtual bridges and preserves explicit mesh adapters", () => {
  const addresses = {
    "vEthernet (WSL)": [nic("172.22.0.1")],
    vgate0: [nic("172.30.3.1")],
    docker0: [nic("172.17.0.1")],
    utun1: [nic("10.1.1.1")],
    VPN: [nic("10.2.2.2", "255.255.255.255")],
    Tailscale: [nic("100.64.0.9", "255.255.255.255")],
    Other: [nic("10.3.3.3"), nic("198.51.100.1"), nic("172.32.0.1"), nic("100.128.0.1")],
    WLAN: [nic("192.168.1.8"), nic("192.168.1.8"), nic("192.168.1.9", undefined, true)],
    en0: [nic("172.31.0.3"), nic("fe80::1")],
    disabled: undefined,
  };
  const preferred = ["192.168.1.8", "172.31.0.3", "10.3.3.3", "100.64.0.9"];
  assert.deepEqual(rankedHosts(addresses, true), preferred);
  assert.deepEqual(rankedHosts(addresses, false), [
    ...preferred, "172.22.0.1", "172.30.3.1", "172.17.0.1", "10.1.1.1", "10.2.2.2",
  ]);
});

test("auto invitations have at most four reachable candidates and one shared pin", async t => {
  const addresses = Array.from({ length: 6 }, (_, i) => nic("10.3.4." + (i + 1)));
  const peer = createMobilePairing(() => undefined);
  // Simulate a multi-homed machine without opening any network-facing sockets.
  const interfaces = t.mock.method(os, "networkInterfaces", () => ({ WLAN: addresses }));
  syncBuiltinESMExports();
  t.after(() => { peer.stop(); interfaces.mock.restore(); syncBuiltinESMExports(); });
  const listen = Server.prototype.listen;
  t.mock.method(Server.prototype, "listen", function (this: Server, port: number) {
    return listen.call(this, port, "127.0.0.1");
  });
  const state = await peer.apply({ action: "start", host: "auto" });
  const [format, origins, pin, code, room] = state.invitation!.split("|");
  assert.equal(format, "sv3");
  assert.equal(room, "");
  assert.match(code!, /^[\w-]{24}$/);
  const urls = origins!.split(",").map(origin => new URL(origin));
  assert.deepEqual(urls.map(url => url.hostname), addresses.slice(0, 4).map(n => n.address));
  for (const url of urls) {
    const socket = connect({ host: "127.0.0.1", port: +url.port, rejectUnauthorized: false });
    await once(socket, "secureConnect");
    const leaf = socket.getPeerX509Certificate();
    socket.destroy();
    assert.ok(leaf && leaf.checkIP(url.hostname) && leaf.verify(leaf.publicKey));
    assert.equal(leaf.fingerprint256.replaceAll(":", "").toLowerCase(), pin);
  }
});

test("only the phone can acknowledge a saved grant, retries are safe and revocation is final", async t => {
  const peer = createMobilePairing(() => undefined);
  t.after(() => peer.stop());
  const state = await peer.apply({ action: "start", host: "127.0.0.1" });
  const device = await phone(state.invitation!);
  const pairing = device.pair();
  const id = await pending(async () => peer.status());
  const approved = await peer.apply({ action: "approve", id, access: "read", chat: false });
  const { token, deviceId, confirmRequired } = (await pairing).data;
  assert.equal(confirmRequired, true);
  assert.equal(approved.devices[0]?.confirmed, false);
  assert.equal((await device.send("confirm", {})).status, 401);
  assert.equal((await device.send("confirm", {}, "x".repeat(43))).status, 401);
  assert.equal((await device.send("confirm", { deviceId }, token)).status, 400);
  assert.equal((await device.send("chat", { message: "hi", history: [] }, token)).status, 403);
  assert.equal(peer.status().devices[0]?.confirmed, false);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await device.send("confirm", {}, token), { status: 200, data: { ok: true } });
    const [row] = peer.status().devices;
    assert.equal(row?.confirmed, true);
    assert.equal(row?.transport, "direct");
    assert.ok(row?.lastSeenAt);
  }
  await peer.apply({ action: "revoke", id: deviceId });
  assert.equal((await device.send("confirm", {}, token)).status, 401);
  assert.deepEqual(peer.status().devices, []);
});

test("a lost grant expires while a previously confirmed phone remains usable", async t => {
  const peer = createMobilePairing(() => undefined);
  t.after(() => peer.stop());
  const state = await peer.apply({ action: "start", host: "127.0.0.1" });
  const realDelay = delay;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  async function grant(invitation: string) {
    const device = await phone(invitation);
    const request = device.pair();
    const id = await pending(async () => peer.status(), realDelay);
    await peer.apply({ action: "approve", id, access: "read", chat: false });
    const { token } = (await request).data;
    return () => device.send("confirm", {}, token);
  }
  const saved = await grant(state.invitation!);
  assert.equal((await saved()).status, 200);
  const lost = await grant((await peer.apply({ action: "refresh" })).invitation!);
  t.mock.timers.tick(PAIR_TTL - 1);
  assert.equal(peer.status().devices.length, 2);
  t.mock.timers.tick(1);
  assert.equal(peer.status().devices.length, 1);
  assert.equal((await lost()).status, 401);
  assert.equal((await saved()).status, 200);
});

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
  assert.equal((await admin()).devices[0].confirmed, true, "legacy sync acknowledges the grant");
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
