import assert from "node:assert/strict";
import { test } from "node:test";
import { phoneLink } from "../public/link.js";

function environment(t) {
  const storage = new Map();
  const hidden = { hidden: false };
  const old = Object.getOwnPropertyDescriptor(navigator, "onLine");
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  globalThis.document = hidden;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true, value: {
      setItem: (key, value) => storage.set(key, value),
      getItem: key => storage.get(key),
      removeItem: key => storage.delete(key),
    },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => {
    if (old) Object.defineProperty(navigator, "onLine", old);
    else delete navigator.onLine;
    delete globalThis.document;
    delete globalThis.localStorage;
  });
  return { storage, hidden };
}
const noEffects = { check: () => {}, changed: () => {}, deliver: () => ({}), pending: () => {} };

test("late responses cannot mark another phone session connected, no probes while hidden", async t => {
  const { hidden } = environment(t);
  let checks = 0, p = { token: "A", canRetire: true };
  const link = phoneLink({ ...noEffects, peer: () => p, check: () => { checks++; } });
  const first = link.begin(p);
  const second = link.begin(p);
  second(false);
  first(true, "direct");
  assert.equal(link.label(), "pcOffline");
  const old = link.begin(p);
  p = { token: "B", canRetire: true };
  old(true, "direct");
  assert.equal(link.label(), "pcCheck");
  link.begin(p)(true, "relay");
  assert.equal(link.label(), "pcRelay");
  hidden.hidden = true;
  link.resume();
  t.mock.timers.tick(240000);
  assert.equal(checks, 0);
  hidden.hidden = false;
  link.resume();
  link.resume();
  assert.equal(checks, 1);
});

test("one failed probe advances backoff once and other failures do not postpone recovery", async t => {
  environment(t);
  const p = { token: "A", canRetire: true };
  let checks = 0;
  const link = phoneLink({ ...noEffects, peer: () => p, check() {
    checks++;
    link.begin(p)(checks >= 3, "direct");
  } });
  link.resume();
  await Promise.resolve();
  t.mock.timers.tick(3000);
  link.begin(p)(false);
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.equal(checks, 2);
  t.mock.timers.tick(7999);
  assert.equal(checks, 2);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(link.label(), "pcDirect");
  t.mock.timers.tick(119999);
  assert.equal(checks, 3);
  t.mock.timers.tick(1);
  assert.equal(checks, 4);
});

test("offline revoke keeps only the pending indicator in web storage and can finish after restart", async t => {
  const { storage } = environment(t);
  let calls = 0;
  const handlers = { ...noEffects, peer: () => null,
    deliver: async () => ({ pending: ++calls === 1 ? 1 : 0 }) };
  const link = phoneLink(handlers);
  Object.defineProperty(navigator, "onLine", { value: false });
  link.mark(true);
  await link.flush();
  assert.equal(calls, 0);
  assert.deepEqual([...storage.values()], ["1"]);
  const restored = phoneLink(handlers);
  assert.equal(restored.pending(), true);
  Object.defineProperty(navigator, "onLine", { value: true });
  await Promise.all([restored.flush(), restored.flush()]);
  assert.equal(calls, 1);
  assert.equal(restored.pending(), true);
  await restored.flush();
  assert.equal(restored.pending(), false);
  assert.equal(storage.size, 0);
});
