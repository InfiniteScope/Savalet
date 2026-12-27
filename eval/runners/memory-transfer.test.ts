import assert from "node:assert/strict";
import test from "node:test";
import { canonical, checkAccess, evaluateMemoryTransfer, score } from "./lib/memory-transfer.ts";

test("one choice earns one match, retaining order, negation, quantities and exceptions", () => {
  assert.deepEqual(score(["a", "b"], ["a", "a"]), { tp: 1, fp: 1, fn: 1, exact: false });
  assert.deepEqual(score(["a", "b"], ["ab"]), { tp: 0, fp: 1, fn: 2, exact: false });
  assert.equal(canonical("我编草帽时习惯先量头围。"), canonical("编草帽时，先量头围"));
  for (const [a, b] of [
    ["先混合再过筛", "先过筛再混合"], ["I never trim the edge", "I trim the edge"],
    ["放 1.5 勺", "放 15 勺"], ["标明花期，除非是冬天。", "标明花期。"],
  ] as const) assert.notEqual(canonical(a), canonical(b));
});

test("control checks reject unauthorized data, forbidden reads and silent outages", () => {
  const row = { channel: "work" as const, read: "available" as const, actual: [], warnings: [], problems: [] };
  const leak = { ...row, actual: ["programme"] };
  assert.ok(checkAccess("owner", leak, []).includes("control mismatch"));
  assert.ok(checkAccess("owner", row, ["programme"]).includes("control mismatch"));
  for (const access of ["other-user", "other-workspace", "outside-scope", "unselected", "guest", "refusal"] as const) {
    assert.ok(checkAccess(access, leak).includes("unexpected profile"));
  }
  for (const access of ["guest", "refusal"] as const) {
    assert.ok(checkAccess(access, row).includes("read=available"));
    assert.deepEqual(checkAccess(access, { ...row, read: "skipped" }), []);
  }
  assert.ok(checkAccess("owner", { ...row, read: "unavailable" }).length);
  assert.ok(checkAccess("unavailable", { ...row, read: "unavailable" }).includes("missing warning"));
});

test("offline profile transfer uses isolated drafts and tests both sides of every pair on each channel", async t => {
  const network = t.mock.method(globalThis, "fetch", async () => { throw Error("Unexpected network request"); });
  const report = await evaluateMemoryTransfer();
  assert.equal(network.mock.callCount(), 0);
  assert.deepEqual(report.failures, []);
  assert.equal(report.extraction.total, 24);
  assert.equal(report.extraction.tp + report.extraction.fn, 16);
  assert.equal(report.controls, 28);
  assert.equal(report.strictPairs.total, 12);
  const pairs = new Set(report.observations.flatMap(r => r.pair ? [r.pair] : []));
  assert.equal(pairs.size, report.strictPairs.total);
  for (const channel of ["work", "mcp"] as const) {
    const rows = report.observations.filter(r => r.channel === channel);
    assert.equal(report[channel].total, 24);
    assert.equal(report[channel].tp + report[channel].fn, 22);
    for (const pair of pairs) {
      assert.deepEqual(rows.filter(r => r.pair === pair).map(r => r.id), [pair + "/first", pair + "/second"]);
    }
    for (const id of ["before-review", "rejected", "restored-to-draft", "after-review", "recovered"]) {
      const expected = id === "after-review" || id === "recovered" ? ["programme"] : [];
      assert.deepEqual(rows.find(r => r.id === id)?.actual, expected);
    }
    assert.equal(rows.find(r => r.id === "failed-read")?.read, "unavailable");
  }
});
