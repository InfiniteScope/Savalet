import assert from "node:assert/strict";
import test from "node:test";
import { embeddingSpaceId } from "@savalet/contracts/embedding";
import { createEmbeddingBridgeServer } from "./embed-bridge.ts";
import { normalizeAppConfig } from "./config.ts";
import { createModelRegistryStore, runEmbeddingProbe } from "./model-registry.ts";
import { embedWithFallback, requestEmbeddings } from "./embedding-upstream.ts";

const local = {
  protocol: "openai" as const, model_id: "fixture", api_key: "",
  base_url: "http://127.0.0.1:11434/v1", dimensions: 2,
};
const signal = new AbortController().signal;

test("a managed bridge refuses another model's documents before invoking any upstream", async t => {
  const id = embeddingSpaceId("openai", local.base_url, local.model_id);
  assert.equal(id, embeddingSpaceId("openai", local.base_url + "/embeddings/", local.model_id));
  assert.notEqual(id, embeddingSpaceId("openai", local.base_url, "other"));
  assert.notEqual(id, embeddingSpaceId("openai", "http://localhost/v1", local.model_id));
  assert.notEqual(id, embeddingSpaceId("gemini", local.base_url, local.model_id));
  let sent = 0;
  const bridge = createEmbeddingBridgeServer({
    config: normalizeAppConfig({}, {}), require_binding: true, resolve_embedding: () => local,
    fetch_impl: async () => { sent++; return Response.json({ data: [{ embedding: [1, 0] }] }); },
  });
  await bridge.listen(0, "127.0.0.1");
  t.after(() => bridge.close());
  const request = (body: object) => fetch(bridge.endpoint!, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ input: "test", ...body }) });
  const matching = { space_id: id, dimensions: 2, local: true };
  for (const stale of [{}, { ...matching, space_id: "a".repeat(32) }, { ...matching, dimensions: 3 },
    { ...matching, local: false }]) assert.equal((await request(stale)).status, 409);
  assert.equal(sent, 0);
  assert.equal((await (await request(matching)).json()).space_id, id);
  assert.equal(sent, 1);
});

test("batch authentication failures, outages, quota and invalid results do not fan out", async () => {
  for (const status of [200, 401, 403, 402, 429, 500, 502, 503]) {
    let count = 0;
    const fetchImpl: typeof fetch = async () => {
      count++;
      return Response.json({ error: { message: "fixture" } }, { status });
    };
    await assert.rejects(embedWithFallback(local, ["a", "b"], fetchImpl, signal));
    assert.equal(count, 1, String(status));
  }
  let calls = 0;
  const error = await embedWithFallback({ ...local, api_key: "private-fixture" }, ["a", "b"], async () => {
    calls++;
    return Response.json({ error: { message: "quota private-fixture" } }, { status: 400 });
  }, signal).catch((e: Error) => e);
  assert.ok(error instanceof Error);
  assert.doesNotMatch(error.message, /private-fixture/);
  assert.equal(calls, 1);
});

test("probes and runtime reject non-floats, inconsistent rows and misordered identifiers", async () => {
  for (const protocol of ["openai", "gemini"] as const) {
    const target = { ...local, protocol };
    const fixture = (rows: unknown[][]): typeof fetch => async () => Response.json(protocol === "openai"
      ? { data: rows.map((embedding, index) => ({ embedding, index })) }
      : rows.length === 1 ? { embedding: { values: rows[0] } } : { embeddings: rows.map(values => ({ values })) });
    for (const bad of [null, "2", 1e100]) {
      assert.equal((await runEmbeddingProbe(target, fixture([[0, bad]]))).error_code, "INVALID_RESPONSE");
      await assert.rejects(requestEmbeddings(target, "single", fixture([[0, bad]]), signal));
    }
    for (const bad of [[[0, 1], [1, null]], [[0, 1], [1]], [[1]], [[1], [], [2]]]) {
      await assert.rejects(embedWithFallback(target, ["a", "b"], fixture(bad), signal), /INVALID_EMBED_RESPONSE/);
    }
  }
  const inputs = ["first", "second"];
  for (const indices of [[1, 1], [-1, 0], [1, 2], [0, 1.1]]) {
    await assert.rejects(requestEmbeddings(local, inputs, async () => Response.json({
      data: indices.map(index => ({ index, embedding: [1, 2] })),
    }), signal), /INVALID_EMBED_RESPONSE/);
  }
  const reordered = await requestEmbeddings(local, inputs, async () => Response.json({
    data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }],
  }), signal);
  assert.deepEqual(reordered, [[1, 0], [0, 1]]);
});

test("a Gemini single-only endpoint is probed once before splitting, with one deadline", async () => {
  const target = { ...local, protocol: "gemini" as const, base_url: "https://fixture.example/v1beta/models/demo:embedContent" };
  const urls: string[] = [];
  const items = await embedWithFallback(target, ["0", "1", "2"], async (url, init) => {
    urls.push(String(url).split(":").at(-1)!);
    assert.equal(init?.signal, signal);
    const body = JSON.parse(String(init?.body));
    if (body.requests) return Response.json({}, { status: 404 });
    const id = Number(body.content.parts[0].text);
    return Response.json({ embedding: { values: [id, 1] } });
  }, signal);
  assert.deepEqual(urls, ["batchEmbedContents", "embedContent", "embedContent", "embedContent"]);
  assert.deepEqual(items, [[0, 1], [1, 1], [2, 1]]);
});

test("embedding bridge uses the configured dimensions and rejects upstream changes", async t => {
  let vector = [1, 0];
  const bridge = createEmbeddingBridgeServer({
    config: normalizeAppConfig({}, {}), resolve_embedding: () => local,
    fetch_impl: async (_, req) => {
      assert.equal(JSON.parse(String(req?.body)).dimensions, 2);
      return Response.json({ data: [{ embedding: vector }] });
    },
  });
  await bridge.listen(0);
  t.after(() => bridge.close());
  const submit = () => fetch(bridge.endpoint!, { method: "POST", body: JSON.stringify({ dimensions: 77, input: "test" }) });
  assert.equal((await submit()).status, 200);
  vector = [1, 0, 0];
  assert.equal((await submit()).status, 502);
});

test("local hash dimensions and tested dimensions are bounded and cannot silently change", async () => {
  const registry = createModelRegistryStore({ config: normalizeAppConfig({}, {}), env: {} });
  const protocol = "local_hash" as const;
  for (const dimensions of [0, 0.5, NaN, 8193, Infinity]) {
    await assert.rejects(registry.testEmbedding({ protocol, dimensions }), { code: "INVALID_DIMENSIONS" });
    await assert.rejects(registry.saveEmbedding({ protocol, dimensions }), { code: "INVALID_DIMENSIONS" });
  }
  const before = registry.getActiveEmbeddingTarget();
  const { test_token } = await registry.testEmbedding({ protocol, dimensions: 256 });
  await assert.rejects(registry.saveEmbedding({ protocol, dimensions: 128, test_token }), { code: "EMBEDDING_TEST_STALE" });
  assert.deepEqual(registry.getActiveEmbeddingTarget(), before);
});
