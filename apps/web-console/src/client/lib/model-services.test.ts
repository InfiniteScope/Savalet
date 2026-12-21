import { strict as assert } from "node:assert";
import { test } from "node:test";
import { findService, providers, sameService, serviceSelection, singleModel } from "./model-services.ts";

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
