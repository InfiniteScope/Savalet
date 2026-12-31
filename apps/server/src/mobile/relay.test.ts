import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { connect } from "node:tls";
import signer from "selfsigned";
import { createWebSocketStream, WebSocket } from "ws";
import { createMobilePairing } from "./pairing.ts";
import { relayConfig } from "./relay-config.ts";
import { createRelay } from "./relay-service.mjs";

const randomId = (size = 18) => randomBytes(size).toString("base64url");

test("relay access requires explicit valid local configuration and cannot be supplied by the UI", async t => {
  const file = join(mkdtempSync(join(tmpdir(), "relay-")), "config.json");
  const valid = { host: "relay.example.org", token: randomId(32), until: Date.now() + 60_000 };
  assert.equal(relayConfig("relative.json"), undefined);
  assert.equal(relayConfig(file), undefined);
  for (const invalid of [
    { host: "127.0.0.1" }, { host: "app.localhost" }, { host: "user@relay.example.org" },
    { host: "relay.example.org/path" }, { host: "relay.example.org:443" },
    { token: randomId(18) }, { until: Date.now() - 1 }, { pad: " ".repeat(2048) },
  ]) {
    writeFileSync(file, JSON.stringify({ ...valid, ...invalid }));
    assert.equal(relayConfig(file), undefined);
  }
  writeFileSync(file, JSON.stringify(valid));
  assert.deepEqual(relayConfig(file), valid);
  for (const config of [undefined, { ...valid, until: Date.now() - 1 }]) {
    const dataDir = mkdtempSync(join(tmpdir(), "mobile-relay-"));
  const create = () => createMobilePairing(() => undefined, config, undefined, { dataDir });
  let peer = create();
    t.after(() => peer.stop());
    assert.equal(peer.status().relayAvailable, false);
    assert.equal(JSON.stringify(peer.status()).includes(valid.token), false);
    await assert.rejects(peer.apply({ action: "start", host: "auto", relay: true, relayConfig: valid }),
      /MOBILE_RELAY_UNAVAILABLE/);
    assert.equal(peer.status().running, false);
  }
  // A configured relay must stay idle on a direct-only session.
  const peer = createMobilePairing(() => undefined, relayConfig(file));
  t.after(() => peer.stop());
  const state = await peer.apply({ action: "start", host: "127.0.0.1" });
  assert.equal(state.relayAvailable, true);
  assert.equal(state.relayState, "off");
  assert.equal(JSON.stringify(state).includes(valid.token), false);
});

async function localRelay(t: TestContext, options = {}) {
  const token = randomId(32);
  const service = createRelay(token, options);
  t.after(() => service.close());
  service.http.listen(0, "127.0.0.1");
  await once(service.http, "listening");
  const url = "ws://127.0.0.1:" + service.http.address().port + "/mobile-link/v1/";
  const headers = { Authorization: "Bearer " + token };
  const room = randomId();
  const open = (path: string, auth?: Record<string, string>) => new WebSocket(url + path, { headers: auth });
  async function denied(path: string, status: number, auth?: Record<string, string>) {
    const [error] = await once(open(path, auth), "error");
    assert.match(error.message, new RegExp("Unexpected server response: " + status));
  }
  async function register() {
    const control = open("desktop/" + room, headers);
    assert.equal(String((await once(control, "message"))[0]), "registered");
    return control;
  }
  async function attach(control: WebSocket) {
    const event = once(control, "message");
    const phone = open("phone/" + room);
    const ready = once(phone, "message");
    const command = String((await event)[0]);
    assert.match(command, /^connect [\w-]{24}$/);
    const ticket = command.slice("connect ".length);
    const desktop = open("accept/" + ticket, headers);
    assert.equal(String((await ready)[0]), "ready");
    return { desktop, phone, ticket };
  }
  return { room, headers, denied, register, attach, stats: service.stats };
}

test("relay enforces desktop auth, rejects browser use and consumes each ticket once", { timeout: 10_000 }, async t => {
  assert.throws(() => createRelay("short"));
  assert.throws(() => createRelay(randomId(32), { expires: Date.now() - 1 }));
  const { room, headers, denied, register, attach } = await localRelay(t);
  await denied("desktop/" + room, 403);
  await denied("desktop/" + room, 403, { Authorization: "Bearer " + randomId(32) });
  await denied("phone/" + room, 404);
  const control = await register();
  await denied("desktop/" + room, 409, headers);
  await denied("phone/" + room, 403, { Origin: "https://example.org" });
  await denied("accept/" + room, 403);
  const { desktop, phone, ticket } = await attach(control);
  await denied("accept/" + ticket, 404, headers);
  const disconnected = Promise.all([once(desktop, "close"), once(phone, "close")]);
  control.close();
  await disconnected;
  await denied("phone/" + room, 404);
});

test("relay forwards exact binary frames in both directions and bounds per-link and total traffic", { timeout: 10_000 }, async t => {
  const { room, denied, register, attach, stats } = await localRelay(t, { linkLimit: 120, limit: 200 });
  const control = await register();
  const { desktop, phone } = await attach(control);
  async function transfer(from: WebSocket, to: WebSocket, bytes: number) {
    const payload = randomBytes(bytes);
    const read = once(to, "message");
    from.send(payload);
    assert.deepEqual(await read, [payload, true]);
  }
  await transfer(phone, desktop, 100);
  await transfer(desktop, phone, 20);
  const limited = Promise.all([once(phone, "close"), once(desktop, "close")]);
  phone.send(randomBytes(1));
  await limited;
  assert.equal(stats.bytes, 120);
  const next = await attach(control);
  await transfer(next.desktop, next.phone, 80);
  assert.equal(stats.links, 2);
  assert.equal(stats.bytes, 200);
  await denied("phone/" + room, 429);
  const stopped = once(next.phone, "close");
  next.desktop.send(randomBytes(1));
  await stopped;
  assert.equal(stats.bytes, 200);
});

for (const remember of [false, true]) test(remember
  ? "a paired phone reuses the same pinned WSS relay and device grant after desktop restart"
  : "phone pairs over pinned HTTPS and confirms after the local WSS relay reconnects", { timeout: 15_000 }, async t => {
  const config = { host: "relay.example.org", token: randomId(32), until: Date.now() + 60_000 };
  const service = createRelay(config.token);
  const dataDir = mkdtempSync(join(tmpdir(), "mobile-relay-"));
  const create = () => createMobilePairing(() => undefined, config, undefined, { dataDir });
  let peer = create();
  const identity = await signer.generate([{ name: "commonName", value: config.host }], {
    keyType: "ec", curve: "P-256", algorithm: "sha256",
    extensions: [{ name: "subjectAltName", altNames: [{ type: 2, value: config.host }] }],
  });
  const proxy = https.createServer({ cert: identity.cert, key: identity.private });
  const controls: Duplex[] = [];
  proxy.on("upgrade", (req, socket, head) => {
    if (req.url?.startsWith("/mobile-link/v1/desktop/")) controls.push(socket);
    service.http.emit("upgrade", req, socket, head);
  });
  t.after(() => { peer.stop(); service.close(); proxy.close(); rmSync(dataDir, { recursive: true, force: true }); });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  assert.ok(address && typeof address !== "string");
  // Route only the outer ws handshakes to the test proxy, retaining certificate checks.
  const request = https.request;
  t.mock.method(https, "request", (opts: https.RequestOptions) => {
    assert.equal(opts.host, config.host);
    return request({ ...opts, host: "127.0.0.1", port: address.port, servername: config.host, ca: identity.cert });
  });
  const state = await peer.apply({ action: "start", host: "127.0.0.1", relay: true, remember });
  const [format, origin, pin, code, room, relay] = state.invitation!.split("|");
  assert.equal(format, "sv3");
  assert.equal(relay, config.host);
  assert.equal(state.invitation!.includes(config.token), false);
  async function post(action: string, body: object, token?: string) {
    const phone = new WebSocket("wss://" + relay + "/mobile-link/v1/phone/" + room);
    assert.equal(String((await once(phone, "message"))[0]), "ready");
    const tls = connect({ socket: createWebSocketStream(phone), rejectUnauthorized: false });
    await once(tls, "secureConnect");
    const leaf = tls.getPeerX509Certificate();
    assert.ok(leaf && leaf.checkIP(new URL(origin!).hostname) && leaf.verify(leaf.publicKey));
    assert.equal(leaf.fingerprint256.replaceAll(":", "").toLowerCase(), pin);
    const req = request(origin + "/api/mobile/" + action, {
      createConnection: () => tls, method: "POST",
      headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) },
    });
    const response = once(req, "response");
    req.end(JSON.stringify(body));
    const [res] = await response;
    let content = "";
    for await (const chunk of res) content += chunk;
    assert.equal(res.statusCode, 200);
    return JSON.parse(content);
  }
  async function online(attempt: number) {
    for (let i = 0; i < 450; i++) {
      if (controls.length >= attempt && peer.status().relayState === "online") return;
      await delay(10);
    }
    assert.fail("Desktop did not register its relay connection");
  }
  async function approve() {
    for (let i = 0; i < 200 && !peer.status().pending; i++) await delay(10);
    await peer.apply({ action: "approve", id: peer.status().pending?.id, access: "read", chat: false });
  }
  await online(1);
  const [{ token }] = await Promise.all([post("pair", { code, deviceName: "Relay test" }), approve()]);
  controls[0]!.destroy();
  await online(2);
  assert.equal(peer.status().devices[0]?.confirmed, false);
  const expected = { ok: true, capabilities: { stream: true, knowledge: false, ...(remember && { remembered: true }) } };
  assert.deepEqual(await post("confirm", {}, token), expected);
  assert.equal(peer.status().devices[0]?.confirmed, true);
  assert.equal(peer.status().devices[0]?.transport, "relay");
  assert.equal(service.stats.links, 2);
  if (remember) {
    peer.stop();
    peer = create();
    await peer.resume();
    await online(3);
    assert.equal(peer.status().invitation, undefined);
    assert.deepEqual(await post("confirm", {}, token), expected);
  }
  const now = Date.now();
  config.until = now - 1;
  assert.equal(peer.status().relayState, "expired");
  assert.equal(peer.status().relayAvailable, false);
  await assert.rejects(peer.apply({ action: "refresh" }), /MOBILE_RELAY_UNAVAILABLE/);
  assert.equal(peer.status().devices[0]?.confirmed, true);
});
