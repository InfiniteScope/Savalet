import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseJsonl, scorePairedKnowledge } from "./score-paired-knowledge.mjs";

function task(id, attrs = {}, overrides = {}) {
  return ["A", "B", "C", "D", "E"].map((arm) => ({
    id, arm, suite: "example", kind: "single", correct: true,
    expected: 1, hits: 1, cited: 1, supported: 1,
    profile: false, useProfile: false, input: 10, output: 5, ms: 3.5,
    ...attrs, ...overrides[arm],
  }));
}

test("compare against A by suite and ID, regardless of interleaved input", () => {
  const report = scorePairedKnowledge([
    ...task("1", { kind: "figure" }, {
      E: { correct: false, cited: 3, supported: 1, profile: true, input: 20 },
    }),
    ...task("1", { suite: "other", expected: 4, hits: 4 }, {
      A: { correct: false },
      E: { hits: 3, cited: 0, supported: 0 },
    }),
    ...task("2", { kind: "memory", useProfile: true, profile: true,
      expected: 0, hits: 0, cited: 0, supported: 0 }),
  ].reverse());
  assert.equal(report.overall.tasks, 3);
  assert.equal(report.suites.example.tasks, 2);
  assert.equal(report.suites.other.tasks, 1);
  assert.deepEqual(report.overall.arms.E, {
    accuracy: { numerator: 2, denominator: 3, rate: 2 / 3 },
    citationPrecision: { numerator: 1, denominator: 3, rate: 1 / 3 },
    recall: { numerator: 4, denominator: 5, rate: 4 / 5 },
    regression: { numerator: 1, denominator: 2, rate: 0.5 },
    gain: { numerator: 1, denominator: 1, rate: 1 },
    netCorrect: 0,
    figureAccuracy: { numerator: 0, denominator: 1, rate: 0 },
    irrelevantProfile: { numerator: 1, denominator: 2, rate: 0.5 },
    errors: 0, input: 40, output: 15, tokens: 55, ms: 10.5,
  });
  assert.equal(report.suites.example.arms.E.netCorrect, -1);
  assert.equal(report.suites.other.arms.E.netCorrect, 1);
  assert.equal(report.overall.arms.A.regression.rate, 0);
  assert.equal(report.overall.arms.A.netCorrect, 0);
});

test("errors cannot receive answer or evidence credit and retain incurred costs", () => {
  const { arms } = scorePairedKnowledge([
    ...task("f", { kind: "figure" }, { B: { error: true, profile: true, ms: 900 } }),
    ...task("g", {}, { A: { error: true } }),
  ]).overall;
  assert.equal(arms.A.errors, 1);
  assert.equal(arms.A.accuracy.rate, 0.5);
  assert.equal(arms.B.errors, 1);
  assert.equal(arms.B.accuracy.rate, 0.5);
  assert.equal(arms.B.figureAccuracy.rate, 0);
  assert.equal(arms.B.regression.rate, 1);
  assert.equal(arms.B.gain.rate, 1);
  assert.equal(arms.B.recall.rate, 0.5);
  assert.equal(arms.B.citationPrecision.rate, 0.5);
  assert.equal(arms.B.irrelevantProfile.rate, 0.5);
  assert.equal(arms.B.tokens, 30);
  assert.equal(arms.B.ms, 903.5);
});

test("zero denominators are not reported as successes or failures", () => {
  const { arms } = scorePairedKnowledge(task("1", {
    kind: "memory", expected: 0, hits: 0, cited: 0, supported: 0,
    correct: false, useProfile: true,
  })).overall;
  for (const key of ["regression", "recall", "citationPrecision", "figureAccuracy", "irrelevantProfile"]) {
    assert.deepEqual(arms.C[key], { numerator: 0, denominator: 0, rate: null });
  }
  assert.equal(arms.C.gain.rate, 0);
});

test("reject missing, duplicate or mismatched pairs, even across suites", () => {
  assert.throws(() => scorePairedKnowledge([]), /No paired/);
  assert.throws(() => scorePairedKnowledge(task("f").slice(1)), /Missing A/);
  assert.throws(() => scorePairedKnowledge(task("f").slice(0, 3)), /Missing D,E/);
  assert.throws(() => scorePairedKnowledge([...task("f"), task("f")[1]]), /Duplicate arm B/);
  assert.throws(() => scorePairedKnowledge(task("f", {}, { B: { suite: "other" } })), /Missing B/);
  for (const mismatch of [{ kind: "multi" }, { expected: 3 }, { useProfile: true }]) {
    assert.throws(() => scorePairedKnowledge(task("f", {}, { D: mismatch })), /Inconsistent/);
  }
});

test("invalid JSON and invalid measurements stop scoring", () => {
  assert.throws(() => parseJsonl("\n{}\n{broken}"), /line 3/);
  assert.deepEqual(parseJsonl('\uFEFF{"a":1}\r\n\n'), [{ a: 1 }]);
  for (const fields of [
    { id: "" }, { suite: " " }, { kind: null }, { arm: "F" }, { input: -1 },
    { output: 0.5 }, { ms: Infinity }, { ms: -1 }, { hits: 2 }, { supported: 2 },
    { expected: NaN }, { cited: "1" }, { correct: 1 }, { profile: "true" },
    { useProfile: undefined }, { error: 0 },
  ]) {
    assert.throws(() => scorePairedKnowledge(task("q", fields)), /Invalid/);
  }
});

test("CLI accepts stdin and emits no partial result on incomplete runs", () => {
  const scorer = fileURLToPath(new URL("./score-paired-knowledge.mjs", import.meta.url));
  const run = (rows) => spawnSync(process.execPath, [scorer, "-"], {
    input: rows.map((row) => JSON.stringify(row)).join("\n"), encoding: "utf8",
  });
  const success = run(task("1"));
  assert.equal(success.status, 0, success.stderr);
  assert.equal(JSON.parse(success.stdout).overall.arms.D.accuracy.rate, 1);
  const failure = run(task("1").slice(0, 4));
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /Missing E/);
  assert.equal(failure.stdout, "");
});
