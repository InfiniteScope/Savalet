import test from "node:test";
import assert from "node:assert/strict";
import { localExtensions, type DshConnection } from "./client/lib/api.ts";
import { chatWarnings } from "./client/lib/chatWarnings.ts";
import { checkDshChange, dshConnection, dshKeyword, dshMessage, dshPairPort, dshPreview, dshSearchSummary } from "./client/lib/dsh-bridge.ts";

const key = "A".repeat(43);
const sample: DshConnection = {
  id: "demo", kind: "dsh", enabled: true, name: "DSH", provider: "dsh-knowledge", version: "1.2.3",
  tool: "knowledge_search", port: 5021, fingerprint: "a".repeat(64),
};

test("DSH uses a single local pairing code, never a user-entered URL or arbitrary endpoint", () => {
  assert.equal(dshPairPort(" SVD1.5021." + key + "\r\n"), 5021);
  for (const value of ["SVD2.5021." + key, "https://example.org", "SVD1.05021." + key, "SVD1.1023." + key,
    "SVD1.65536." + key, "SVD1.5021." + key.slice(1), "SVD1.5021." + key + "+", "SVD1.5021." + key + "?extra"]) {
    assert.equal(dshPairPort(value), undefined);
  }
  assert.equal(dshKeyword("Research notes 2025"), true);
  assert.equal(dshKeyword("示例关键词"), true);
  for (const value of ["", " ", "x".repeat(181), "https://example.org", "x@y.invalid", "SVD1.5021." + key,
    "D:\\Folder", "/tmp", "a\tb", "a\u202eb"]) assert.equal(dshKeyword(value), false);
});

test("a DSH preview must match the requested port and current replacement before user confirmation", () => {
  const old = { ...sample, id: "old", enabled: false };
  const next = { ...sample, replaces: old.id, enabled: false };
  assert.equal(dshPreview(sample, 5021), sample);
  assert.equal(dshPreview(next, 5021, old), next);
  assert.throws(() => dshPreview(next, 5021), /DSH_CHANGED/);
  assert.throws(() => dshPreview(sample, 5021, old), /DSH_CHANGED/);
  assert.throws(() => dshPreview({ ...next, enabled: true }, 5021, old), /DSH_CHANGED/);
  assert.throws(() => dshPreview(sample, 5022), /DSH_CHANGED/);
  assert.throws(() => dshPreview({ ...sample, fingerprint: "bad" }, 5021), /DSH_CHANGED/);
  assert.throws(() => dshPreview(undefined, 5021), /DSH_CHANGED/);
});

test("DSH scope and count are inseparable, and a broader scope invalidates a grant", () => {
  const selected = { ...sample, scope: "selected" as const, base_count: 2 };
  const all = { ...sample, scope: "all" as const, base_count: 4 };
  for (const preview of [sample, selected, all]) assert.equal(dshPreview(preview, 5021), preview);
  for (const bad of [{ scope: "selected" as const }, { base_count: 2 }, { ...all, base_count: 0 },
    { ...all, base_count: 1.5 }, { ...selected, base_count: -1 }]) {
    assert.throws(() => dshPreview({ ...sample, ...bad }, sample.port), /DSH_CHANGED/);
  }
  const grant = { action: "grant" as const, id: sample.id, confirm: true as const, tools: ["knowledge_search"] };
  assert.equal(checkDshChange([selected], grant, selected), selected);
  for (const changed of [sample, all, { ...selected, base_count: 3 }, { ...selected, scope: "all" as const }]) {
    assert.throws(() => checkDshChange([changed], grant, selected), /DSH_CHANGED/);
  }
});

test("a DSH change requires a matching persisted snapshot with no extra grants", () => {
  const grant = { action: "grant", id: sample.id, confirm: true, tools: ["knowledge_search"] } as const;
  const action = { ...grant, tools: [...grant.tools] };
  assert.equal(checkDshChange([sample], action, sample), sample);
  assert.equal(dshConnection([]), undefined);
  assert.throws(() => dshConnection([sample, { ...sample, id: "other" }]), /DSH_CHANGED/);
  for (const invalid of [{ port: 5022 }, { id: "other" }, { fingerprint: "b".repeat(64) }, { enabled: false }, { version: "2.0.1" }]) {
    assert.throws(() => checkDshChange([{ ...sample, ...invalid }], action, sample), /DSH_CHANGED/);
  }
  assert.throws(() => checkDshChange([], action, sample), /DSH_CHANGED/);
  assert.throws(() => checkDshChange([sample], { action: "toggle", enabled: false, id: sample.id }, sample), /DSH_CHANGED/);
  assert.throws(() => checkDshChange([sample], { action: "remove", id: sample.id }, sample), /DSH_CHANGED/);
  assert.equal(checkDshChange([], { action: "remove", id: sample.id }, sample), undefined);
});

test("DSH pairing and test calls stay on the owner API. Only the preview sends the code", async t => {
  const bodies: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "/api/admin/extensions");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.method, "POST");
    bodies.push(String(init.body));
    return Response.json({ entries: [] });
  });
  await localExtensions({ action: "preview_dsh", pair: "SVD1.5021." + key, replace: "old" });
  await localExtensions({ action: "grant", id: sample.id, confirm: true, tools: ["knowledge_search"] });
  await localExtensions({ action: "test_dsh", id: sample.id, query: "sample" });
  assert.ok(bodies[0].includes(key));
  assert.ok(bodies.slice(1).every(value => !value.includes(key)));
  assert.deepEqual(JSON.parse(bodies[1]), { action: "grant", id: sample.id, confirm: true, tools: ["knowledge_search"] });
  assert.deepEqual(JSON.parse(bodies[2]), { action: "test_dsh", id: sample.id, query: "sample" });
});

test("DSH status and recovery messages never reflect credentials or raw error details", () => {
  for (const code of ["DSH_UNAVAILABLE", "DSH_CHANGED", "DSH_BUSY", "DSH_DENIED", "DSH_FAILED", "DSH_PAIR_INVALID",
    "DSH_AUTH_FAILED", "INVALID_ARGUMENTS", "PREVIEW_EXPIRED", "EXTENSION_EXISTS", "LOCAL_ONLY"]) {
    assert.notEqual(dshMessage(code, true), dshMessage("unknown", true));
    assert.match(dshMessage(code, false), /\p{Script=Han}/u);
    assert.doesNotMatch(dshMessage(code, true), /\p{Script=Han}/u);
  }
  assert.equal(dshMessage(key, false).includes(key), false);
  assert.equal(chatWarnings(["DSH_DENIED:" + key], [], true)[0].label, dshMessage("DSH_DENIED", true));
  assert.equal(dshSearchSummary("DSH · 0 条片段"), "DSH · 0 excerpts");
  assert.equal(dshSearchSummary("DSH · 1 条片段"), "DSH · 1 excerpt");
  assert.equal(dshSearchSummary("DSH · 3 条片段"), "DSH · 3 excerpts");
});
