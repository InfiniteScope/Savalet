import { test } from "node:test";
import assert from "node:assert/strict";
import { compareMeasurements, summarize, type Measurement } from "./p0-metrics.ts";

const base: Measurement = {
  client: "test", group: "requests", task: "one", variant: "before", passed: true, ms: 30,
  expected: 1, returned: 1, matched: 1, firstMs: 10, input: 70, output: 30, cached: 20, tokens: 100,
};

test("account for failures and cache hits once, preserve missing and zero denominators", () => {
  const miss = { ...base, task: "two", passed: false, ms: 10, returned: 0, matched: 0, firstMs: undefined };
  const totals = summarize([base, miss]);
  assert.equal(totals.accuracy, .5);
  assert.equal(totals.precision, 1);
  assert.equal(totals.recall, .5);
  assert.equal(totals.p50, 20);
  assert.equal(totals.firstObserved, 1);
  assert.equal(totals.tokensPerSuccess, 200);
  assert.equal(totals.tokensPerMatch, 200);
  assert.equal(totals.totals.cached, 40);
  assert.equal(summarize([miss]).tokensPerSuccess, null);
  assert.equal(summarize([miss]).precision, null);
  assert.equal(summarize([base, {...miss, tokens: undefined}]).tokensPerSuccess, null);
  assert.equal(summarize([]).recall, null);
});

test("pair by task, client, group and repetition, reject missing or impossible samples", () => {
  const now = { ...base, variant: "after" as const, ms: 49, passed: false };
  const rows = [now, base, {...now, rep: 2}, {...base, rep: 2}];
  const [result] = compareMeasurements(rows);
  assert.equal(result!.tasks, 1);
  assert.equal(result!.pairedP50Ms, 19);
  assert.equal(result!.regressed, 2);
  assert.equal(result!.pairedInterval95, null);
  assert.throws(() => compareMeasurements([base,base]), /Duplicate/);
  assert.throws(() => compareMeasurements([base,{...now,client:"second"}]), /Unpaired/);
  assert.throws(() => compareMeasurements([base,{...now,expected:2}]), /changed target/);
  for (const diff of [{ms:-1}, {ms:NaN}, {tokens:-3}, {firstMs:70}, {returned:0}]) {
    assert.throws(() => summarize([{...base,...diff}]), /Invalid/);
  }
  const many = Array.from({length:12}, (_,i) => rows.map(r => ({...r,task:"case"+i}))).flat();
  assert.deepEqual(compareMeasurements(many)[0]!.pairedInterval95, [-1, -1]);
});
