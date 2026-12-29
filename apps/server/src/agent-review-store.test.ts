import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { historyDigest } from "@savalet/profile-user";
import { createReviewStore, type BehaviorScope } from "./agent-review-store.ts";

const day = 86400000;
const now = Date.UTC(2026, 3, 21);
const epoch = "isolated-grant";
const id = historyDigest("demo-binding");
const generation = historyDigest("file-generation");
const proof = historyDigest("decision");
const vote = { proof, chat: historyDigest("session"), at: now, model: historyDigest("vector"),
  method: historyDigest("activity"), sketch: historyDigest("sketch"),
  signature: historyDigest("anchors"), intent: historyDigest("method") };
const observation = { slot: "1".repeat(20), value: "2".repeat(20), chat: vote.chat, proof: proof.slice(0, 20), at: now };
const cursor = { seen: [proof], observations: [observation] };

function scope(): BehaviorScope {
  return { id, generations: new Map(), proofs: new Map(), revoked: new Set() };
}
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "review-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "agent-review-codex.json");
  const start = (time = now) => createReviewStore(dir, () => time);
  const initial = scope();
  initial.generations.set(vote.chat, generation);
  initial.proofs.set(vote.chat, new Set([proof]));
  start().save("codex", epoch, { ...cursor, behavior: [vote] }, initial);
  return { file, start, initial };
}

test("object identities survive a restart as digests only and follow the source grant", t => {
  const {start, file, initial} = fixture(t);
  const objectDigest = historyDigest("private draft");
  const save = (hash: string) => start().save("codex", epoch,
    {...cursor, behavior:[{...vote, objectDigest:hash}]}, initial);
  save(objectDigest);
  assert.equal(start().load("codex", epoch, initial).behavior?.[0]?.objectDigest, objectDigest);
  assert.equal(start().load("codex", epoch, {...initial, revoked:new Set([vote.chat])}).behavior?.length ?? 0, 0);
  save("private draft");
  assert.doesNotMatch(readFileSync(file, "utf8"), /private draft/);
});

test("a generalized choice survives only with a grounded object in the same grant", t => {
  const {start, file, initial} = fixture(t);
  const objectDigest = historyDigest("private draft"), equivalent = historyDigest("bounded method"), phrase = historyDigest("private clause");
  const save = (data: Partial<typeof vote> & {objectDigest?: string; equivalent?: string; phrase?: string; supportOnly?: true}) =>
    start().save("codex", epoch, {...cursor, behavior:[{...vote, ...data}]}, initial);
  save({objectDigest,equivalent,phrase});
  assert.equal(start().load("codex", epoch, initial).behavior?.[0]?.equivalent, equivalent);
  assert.equal(start().load("codex", epoch, initial).behavior?.[0]?.phrase, phrase);
  assert.equal(start().load("codex", epoch, {...initial,id:historyDigest("new grant")}).behavior?.length ?? 0, 0);
  for (const data of [{equivalent}, {objectDigest,equivalent:"raw method"}, {objectDigest,equivalent,supportOnly:true as const},
    {phrase}, {objectDigest,phrase:"raw method"}, {objectDigest,phrase,supportOnly:true as const}]) {
    save(data);
    assert.doesNotMatch(readFileSync(file,"utf8"), /raw method|equivalent|phrase/);
  }
});

test("a pending vector ticket cannot outlive the original turn, source grant or model binding", t => {
  const { start, file, initial } = fixture(t);
  const pendingBehavior = [{id:proof,at:now}];
  const save = () => start().save("codex", epoch, { ...cursor, pendingBehavior }, initial);
  save();
  assert.deepEqual(start(now + 7 * day - 1).load("codex", epoch, scope()).pendingBehavior, pendingBehavior);
  assert.equal(start(now + 7 * day).load("codex", epoch, scope()).pendingBehavior, undefined);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { epoch, ...cursor });
  save();
  assert.equal(start().load("codex", "other", scope()).pendingBehavior, undefined);
  assert.equal(start().load("codex", epoch, {...scope(),id:proof}).pendingBehavior, undefined);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { epoch, ...cursor });
  save();
  assert.equal(start().load("codex", epoch).pendingBehavior, undefined);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { epoch, ...cursor });
});

test("rolling evidence survives restart without transcript access and expires without resetting review cursors", t => {
  const { start, file } = fixture(t);
  const reader = start(now + 20 * day);
  const absent = scope();
  const loaded = reader.load("codex", epoch, absent);
  assert.deepEqual(loaded, { ...cursor, behavior: [vote] });
  reader.save("codex", epoch, loaded, absent);
  assert.deepEqual(start(now + 29 * day).load("codex", epoch, scope()).behavior, [vote]);
  assert.deepEqual(start(now + 30 * day).load("codex", epoch, scope()), { ...cursor, behavior: [] });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { epoch, ...cursor });
});

test("evidence has a strict on-disk schema, independent limits and deduplication without refreshing age", t => {
  const { start, initial, file } = fixture(t);
  const store = start();
  const samples = Array.from({ length: 148 }, (_, i) => ({ ...vote, proof: historyDigest(String(i)), text: "raw text",
    generation, turn: historyDigest("original" + i),
    vector: [.392, .392], source: "private-path", at: now - 1000 + i }));
  initial.proofs.set(vote.chat, new Set(samples.map(s => s.proof)));
  const pendingBehavior = samples.map(({ proof, at, text }) => ({ id: proof, at, text }));
  const full = { seen: Array(4096).fill(proof), observations: Array(160).fill(observation), behavior: samples, pendingBehavior };
  store.save("codex", epoch, full, initial);
  assert.doesNotMatch(readFileSync(file, "utf8"), /raw text|vector|private-path|0\.392/);
  const clean = start().load("codex", epoch, scope());
  assert.equal(clean.seen.length, 4096);
  assert.equal(clean.observations.length, 160);
  assert.equal(clean.behavior?.length, 128);
  assert.equal(clean.pendingBehavior?.length, 128);
  assert.deepEqual(clean.pendingBehavior?.[0], {id:historyDigest("20"),at:now-980});
  assert.equal(clean.behavior?.[0]?.turn, historyDigest("original20"));
  assert.equal(clean.behavior?.[0]?.generation, generation);
  const data = JSON.parse(readFileSync(file, "utf8"));
  data.behavior = [{ ...vote, generation, at: now - day, text: "raw text" }, { ...vote, generation },
    { ...vote, generation, proof: "invalid" }, { ...vote, generation, sketch: "x" }, { ...vote, generation, at: now + day }];
  writeFileSync(file, JSON.stringify(data));
  const retained = start().load("codex", epoch, scope());
  assert.deepEqual(retained.behavior, [{ ...vote, at: now - day }]);
  assert.doesNotMatch(readFileSync(file, "utf8"), /raw text|invalid/);
});

test("routine receipts retain only source-bound hashes within the authorized reader window", t => {
  const { start, file } = fixture(t);
  const receipt = { chat: vote.chat, turn: proof, state: proof, id, at: now, generation, routine: true as const };
  const store = start();
  store.saveDrafts("codex", epoch, [{ ...receipt, generation: undefined }, { ...receipt, at: now+1 },
    { ...receipt, turn: "raw text" }, Object.assign({ ...receipt }, { text: "raw text" })]);
  assert.doesNotMatch(readFileSync(file.replace("agent-review-", "agent-drafts-"), "utf8"), /raw text/);
  assert.deepEqual(start().loadDrafts("codex", epoch), [receipt]);
  assert.deepEqual(start().loadDrafts("codex", "different"), []);
  assert.deepEqual(start(now + 7 * day + 1).loadDrafts("codex", epoch), []);
  store.clear("codex", true);
  assert.deepEqual(start().loadDrafts("codex", epoch), []);
});

test("evidence cannot move between clients or grants, or survive disablement and stale proofs", t => {
  const { start, initial, file } = fixture(t);
  const store = start();
  assert.deepEqual(store.load("opencode", epoch, scope()).behavior, []);
  assert.deepEqual(store.load("codex", "other-grant", scope()).behavior, []);
  for (const change of [
    { id: historyDigest("new model, owner, location or source epoch") },
    { generations: new Map([[vote.chat, historyDigest("rotated file")]]) },
    { proofs: new Map([[vote.chat, new Set([historyDigest("edited turn")])]]) },
    { revoked: new Set([vote.chat]) },
    { database: historyDigest("replaced database") },
    { before: now },
  ]) {
    store.save("codex", epoch, { ...cursor, behavior: [vote] }, initial);
    assert.deepEqual(store.load("codex", epoch, { ...scope(), ...change }), { ...cursor, behavior: [] });
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { epoch, ...cursor });
  }
  store.save("codex", epoch, { ...cursor, behavior: [vote] }, initial);
  assert.deepEqual(store.load("codex", epoch), cursor);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { epoch, ...cursor });
});
