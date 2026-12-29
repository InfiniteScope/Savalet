import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { SetupPreview } from "./api.ts";
import { setupError, setupPlan, suggestLocalIndex, usageWarning } from "./setup-flow.ts";

test("chat setup suggests an index on first use and respects deliberate retrieval choices", () => {
  const saved = (source = "env_default", protocol = "local_hash", mode = "hybrid", preference = true) =>
    ({ registry: { embedding: { source, protocol } },
      rag: { retrieval: { search_mode: mode, preference_embedding_enabled: preference } } } as unknown as SetupPreview);
  assert.ok(suggestLocalIndex(saved()));
  assert.ok(!suggestLocalIndex(saved("user", "disabled")));
  assert.ok(!suggestLocalIndex(saved("env_default", "openai")));
  assert.ok(!suggestLocalIndex(saved("env_default", "local_hash", "lexical")));
  assert.ok(!suggestLocalIndex(saved("env_default", "local_hash", "hybrid", false)));
  assert.ok(!suggestLocalIndex({ ...saved(), text_only_core: true }));
});

test("local setup accounts for installed models, and refuses an API-only preview", () => {
  const preview = { recommended: "small", runtime: { models: [
    { kind: "chat", name: "small", installed: true, download_bytes: 100 },
    { kind: "chat", name: "large", installed: false, download_bytes: 500 },
    { kind: "embedding", name: "index", installed: false, download_bytes: 20 },
  ] } } as unknown as SetupPreview;
  assert.equal(setupPlan(preview, "").bytes, 20);
  assert.equal(setupPlan(preview, "large").bytes, 520);
  assert.equal(setupPlan(preview, "large", false).bytes, 500);
  assert.deepEqual(setupPlan({ ...preview, text_only_core: true }, "").downloads.map(m => m.name), ["small"]);
  assert.equal(setupPlan(preview, "index").chat.name, "small");
  assert.throws(() => setupPlan({} as SetupPreview, ""), /INVALID_PARAMS/);
});

test("usage alerts distinguish monthly volume from repeated high usage and don't imply fees", () => {
  assert.ok(!usageWarning(undefined));
  assert.ok(!usageWarning({ requests: 4, tokens: 40_000 }));
  assert.ok(!usageWarning({ requests: 5, tokens: 39_999 }));
  assert.ok(usageWarning({ requests: 5, tokens: 40_000 }));
  assert.ok(usageWarning({ requests: 30, tokens: 100_000 }));
});

test("external configuration conflicts call for restart, not another save", () => {
  const error = new Error("SETUP_STORAGE_CHANGED");
  assert.match(setupError(error, true), /Restart/);
  assert.match(setupError(error, false), /重启/);
});
