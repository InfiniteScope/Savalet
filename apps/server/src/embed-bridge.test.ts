import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { normalizeAppConfig } from "./config.ts";
import { createEmbeddingBridgeServer } from "./embed-bridge.ts";
import type { ActiveEmbeddingTarget } from "./model-registry.ts";

function vector() {
  return Response.json({ data: [{ embedding: [1, 0] }] });
}

async function fixture(t: TestContext, fetch_impl: typeof fetch, timeout_ms = 5_000) {
  const active: ActiveEmbeddingTarget = {
    protocol: "openai", base_url: "https://example.invalid/v1", model_id: "fixture",
    api_key: "test-key-123456", dimensions: 2,
  };
  let calls = 0;
  const bridge = createEmbeddingBridgeServer({
    config: normalizeAppConfig({}, {}), resolve_embedding: () => active, timeout_ms,
    fetch_impl: (...args) => { calls++; return fetch_impl(...args); },
  });
  await bridge.listen(0, "127.0.0.1");
  t.after(() => bridge.close());
  const send = async (signal?: AbortSignal, body: object = { input: "synthetic" }) => {
    const response = await fetch(bridge.endpoint!, { method: "POST", body: JSON.stringify(body), signal });
    await response.body?.cancel();
    return response.status;
  };
  return { active, send, bridge, calls: () => calls };
}

test("recent embedding health is passive, private and expires ten minutes after completion", async t => {
  const f = await fixture(t, async () => vector());
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const health = f.bridge.recentHealth;
  assert.equal(health(), undefined);
  assert.equal(await f.send(undefined, { input: [] }), 400);
  assert.equal(await f.send(undefined, { input: "ignored", space_id: "wrong" }), 409);
  assert.equal(health(), undefined);
  assert.equal(f.calls(), 0);
  assert.equal(await f.send(), 200);
  assert.equal(health(), "ok");
  now += 599_999;
  assert.equal(health(), "ok");
  const wire = await (await fetch(new URL("/health", f.bridge.endpoint!))).text();
  assert(!wire.includes(f.active.api_key) && !wire.includes("synthetic") && !wire.includes("recentHealth"));
  assert.equal(await f.send(undefined, { input: "ignored", space_id: "wrong" }), 409);
  now++;
  assert.equal(health(), undefined);
  assert.equal(f.calls(), 1);
  assert.equal(await f.send(), 200);
  now--;
  assert.equal(health(), undefined);
  now++;
  assert.equal(health(), undefined);
});

test("endpoint, weights, dimensions, provider, credentials and fallback invalidate the last observation", async t => {
  const f = await fixture(t, async () => vector());
  for (const patch of [
    { base_url: "https://example.invalid/other" }, { model_id: "different" }, { dimensions: 3 },
    { weights_revision: "c".repeat(32) }, { protocol: "gemini" }, { api_key: "new-key-123456" },
    { protocol: "disabled" }, { protocol: "local_hash" },
  ]) {
    const before = { ...f.active };
    assert.equal(await f.send(), 200);
    assert.equal(f.bridge.recentHealth(), "ok");
    Object.assign(f.active, patch);
    assert.equal(f.bridge.recentHealth(), undefined);
    Object.assign(f.active, before);
    assert.equal(f.bridge.recentHealth(), undefined);
  }
});

test("remote missing key, quota, recovery, malformed response and local keyless use are distinct", async t => {
  let answer = () => Response.json({}, { status: 429 });
  const f = await fixture(t, async () => answer());
  f.active.api_key = "";
  assert.equal(await f.send(), 503);
  assert.equal(f.bridge.recentHealth(), "missing_key");
  assert.equal(f.calls(), 0);
  f.active.api_key = "old-key-123456";
  assert.equal(await f.send(), 402);
  assert.equal(f.bridge.recentHealth(), "quota");
  assert.equal(await f.send(), 402);
  assert.equal(f.calls(), 1);
  f.active.api_key = "new-key-123456";
  assert.equal(f.bridge.recentHealth(), undefined);
  answer = vector;
  assert.equal(await f.send(), 200);
  assert.equal(f.bridge.recentHealth(), "ok");
  assert.equal(f.calls(), 2);
  answer = () => Response.json({ data: [{ embedding: [1, 0, 0] }] });
  assert.equal(await f.send(), 502);
  assert.equal(f.bridge.recentHealth(), "failed");
  f.active.base_url = "http://127.0.0.1:11434/v1";
  f.active.api_key = "";
  answer = vector;
  assert.equal(await f.send(), 200);
  assert.equal(f.bridge.recentHealth(), "ok");
});

test("late completions cannot overwrite a newer result or trip a replacement provider's breaker", async t => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<Response>();
  let first = true;
  const f = await fixture(t, async () => {
    if (!first) return vector();
    first = false;
    started.resolve();
    return finish.promise;
  });
  const earlier = f.send();
  await started.promise;
  assert.equal(await f.send(), 200);
  assert.equal(f.bridge.recentHealth(), "ok");
  finish.resolve(Response.json({}, { status: 503 }));
  assert.equal(await earlier, 502);
  assert.equal(f.bridge.recentHealth(), "ok");

  const g = await fixture(t, async () => {
    g.active.api_key = "changed-secret-123456";
    return Response.json({}, { status: 402 });
  });
  assert.equal(await g.send(), 409);
  assert.equal(g.bridge.recentHealth(), undefined);
  assert.equal(await g.send(), 402);
  assert.equal(g.calls(), 2);
  assert.equal(g.bridge.recentHealth(), "quota");
});

test("caller cancellation does not count as failure, but an upstream timeout does", { timeout: 6_000 }, async t => {
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  let healthy = true;
  const f = await fixture(t, async (_, init) => {
    if (healthy) return vector();
    const signal = init!.signal!;
    return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => { reject(signal.reason); aborted.resolve(); }, { once: true });
      started.resolve();
    });
  }, 500);
  assert.equal(await f.send(), 200);
  healthy = false;
  const controller = new AbortController();
  const pending = f.send(controller.signal);
  await started.promise;
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await aborted.promise;
  assert.equal(f.bridge.recentHealth(), "ok");
  assert.equal(await f.send(), 502);
  assert.equal(f.bridge.recentHealth(), "failed");
});
