import { strict as assert } from "node:assert";
import { test } from "node:test";
import { findService, providerKeyHint, providers, sameEmbeddingTarget, sameService, serviceSelection, singleModel, verifiedRevision } from "./model-services.ts";

test("remote presets distinguish a Go subscription from Kimi China and DeepSeek API access", () => {
  for (const [url, name] of [
    ["https://opencode.ai/inference/go/openai/v1", "OpenCode Go 订阅"],
    ["https://api.moonshot.cn/v1", "Kimi 国内 API"],
    ["https://api.deepseek.com", "DeepSeek"],
  ]) {
    assert.equal(serviceSelection("llm", url, "openai"), name);
    assert.equal(serviceSelection("embedding", url, "openai"), "custom");
    assert.doesNotMatch(providerKeyHint(url, "openai", true)!, /\p{Script=Han}/u);
    assert.match(providerKeyHint(url, "openai", false)!, /API Key/);
    assert.equal(providerKeyHint(url, "anthropic", true), undefined);
  }
  assert.equal(providerKeyHint("https://opencode.ai/inference/openai/v1", "openai", false), undefined);
});

test("stored key hints only appear for a valid matching service origin", () => {
  const saved = "https://service.example/v1";
  assert.equal(sameService(saved, "https://SERVICE.example:443/v2"), true);
  for (const next of ["", "file:///service", "https://name@service.example", "http://service.example",
    "https://service.example:444", "https://other.example"]) {
    assert.equal(sameService(saved, next), false);
  }
  assert.equal(sameService("", ""), false);
});

test("new forms have no selected provider, while custom endpoints and offline retrieval remain distinct", () => {
  for (const kind of ["llm", "embedding", "rerank"] as const) {
    assert.equal(serviceSelection(kind, null, "openai"), "");
    assert.equal(serviceSelection(kind, "", "openai"), "custom");
    assert.equal(serviceSelection(kind, "https://models.example.org", "openai"), "custom");
  }
  assert.equal(serviceSelection("embedding", "", "disabled"), "仅关键词检索");
  assert.equal(serviceSelection("embedding", "", "local_hash"), "本地哈希");
});

test("weight changes require the same embedding target, not just the same origin", () => {
  const stored = { protocol: "openai", model_id: "example", base_url: "https://service.example/v1" } as const;
  assert.ok(sameEmbeddingTarget(stored, { ...stored, base_url: stored.base_url + "/" }));
  assert.equal(sameEmbeddingTarget(stored, { ...stored, base_url: "https://service.example/v2" }), false);
  assert.equal(sameEmbeddingTarget(stored, { ...stored, model_id: "Example" }), false);
  assert.equal(sameEmbeddingTarget(stored, { ...stored, protocol: "gemini" }), false);
  for (const protocol of ["gemini", "disabled", "local_hash"] as const) {
    const target = { ...stored, protocol };
    assert.equal(sameEmbeddingTarget(target, target), protocol === "gemini");
  }
});

test("a marked embedding save requires a new revision and matching proof from the server", () => {
  const stored = { protocol: "openai", model_id: "test", base_url: "http://localhost", weights_revision: "1".repeat(32) } as const;
  const probe = { protocol: stored.protocol, model_id: stored.model_id, latency_ms: 1, dimensions: 3,
    ok: true, changes_index: true, test_token: "synthetic", weights_revision: "a".repeat(32) };
  assert.equal(verifiedRevision(stored, probe), probe.weights_revision);
  for (const change of [{ ok: false }, { test_token: "" }, { changes_index: false }, { dimensions: 0 },
    { protocol: "gemini" as const }, { model_id: "other" }, { weights_revision: undefined },
    { weights_revision: "!".repeat(32) }, { weights_revision: "a".repeat(31) }, { weights_revision: stored.weights_revision }]) {
    assert.equal(verifiedRevision(stored, { ...probe, ...change }), undefined);
  }
});

test("saved providers are matched by task, protocol and endpoint, never by list position", () => {
  for (const entry of providers) {
    for (const kind of entry.kinds) {
      assert.equal(serviceSelection(kind, entry.base_url, entry.protocol), entry.provider_name);
    }
  }
  const endpoint = "https://api.openai.com/v1/embeddings/";
  assert.equal(findService("embedding", endpoint, "openai")?.provider_name, "OpenAI");
  assert.equal(findService("embedding", endpoint, "gemini"), undefined);
  assert.equal(findService("rerank", endpoint, "openai"), undefined);
});

test("a directory with several choices never defaults to the first model", () => {
  assert.equal(singleModel({ models: [] }), undefined);
  assert.equal(singleModel({ models: ["one"] }), "one");
  assert.equal(singleModel({ models: ["one", "two"] }), undefined);
  assert.equal(singleModel({ models: ["one"], others: ["other"] }), undefined);
});
