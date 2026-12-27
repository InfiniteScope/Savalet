import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { embeddingDefaults, profileEmbeddingEndpoint, readProfileEmbeddingEndpoint } from "./embedding.ts";

test("profile endpoint projection only exposes keyless loopback coordinates", () => {
  const model = { protocol: "openai", model_id: "test", dimensions: 3, api_key: "fixture-secret" };
  for (const base_url of ["http://127.example/v1", "https://user@127.0.0.1", "http://localhost?version=1",
    "http://localhost/v1#fixture", "https://example.org", "file://localhost"]) {
    assert.equal(profileEmbeddingEndpoint({ ...model, base_url }), null);
  }
  for (const protocol of ["gemini", "disabled", "local_hash"]) {
    assert.equal(profileEmbeddingEndpoint({ ...model, protocol, base_url: "http://localhost" }), null);
  }
  assert.deepEqual(profileEmbeddingEndpoint({ ...model, base_url: "http://[::1]/v1" }), {
    model: "test", dimensions: 3, url: "http://[::1]/v1/embeddings", timeout_ms: 1500,
  });
});

test("offline profile lookup ignores stale environment snapshots and honors explicit model changes", t => {
  const cwd = mkdtempSync(join(tmpdir(), "savalet-profile-models-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = join(cwd, "models.json");
  const read = (provider = "loopback_http") => readProfileEmbeddingEndpoint(path, embeddingDefaults({
    provider: "disabled", model: "old", dimensions: "2",
  }, { SAVALET_EMBED_PROVIDER: provider, SAVALET_EMBED_BASE_URL: "http://localhost/api/embed", SAVALET_EMBED_MODEL: "current" }));
  function save(changes: Record<string, unknown>) {
    writeFileSync(path, JSON.stringify({ version: 1, providers: [], llm_models: [], embedding: {
      source: "user", protocol: "openai", base_url: "http://127.0.0.2/v1", model_id: "saved", dimensions: 2, ...changes,
    } }));
  }
  const current = { url: "http://localhost/api/embed", model: "current", dimensions: 2, timeout_ms: 1500 };
  assert.deepEqual(read(), current);
  save({ source: "env_default" });
  assert.deepEqual(read(), current);
  save({ configured_provider: "loopback_http" });
  assert.equal(read()?.model, "saved");
  for (const provider of ["disabled", "hashing"]) {
    assert.equal(read(provider), null);
    save({ configured_provider: provider });
    assert.equal(read(provider)?.model, "saved");
  }
  for (const override of [{ protocol: "disabled" }, { protocol: "local_hash" }, { dimensions: -1 },
    { base_url: "https://example.invalid/v1" }, { source: "unexpected" }]) {
    save(override);
    assert.equal(read(), null);
  }
  writeFileSync(path, "{");
  assert.equal(read(), null);
});
