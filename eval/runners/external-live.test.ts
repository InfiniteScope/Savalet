import assert from "node:assert/strict";
import test from "node:test";
import { pairedReport } from "./summarize-external.mjs";

test("external comparisons require complete paired results and separate profile from document scores", () => {
  const base = { task: "code", fixture: "default", client: "opencode", rep: 1, exit: 0, answered: true,
    connected: false, passed: false, calls: [], ms: 250, steps: 1, tokens: 100 };
  const active = { ...base, connected: true, passed: true, calls: [{ failed: true }, { failed: false }], ms: 400, tokens: 180 };
  const report = pairedReport([base, active,
    { ...base, task: "decision", passed: true }, { ...active, task: "decision", ms: 150, calls: [{ failed: false }] }]);
  assert.equal(report.total.connected.mcp_errors, 1);
  assert.equal(report.total.median_paired_ms_delta, 25);
  assert.equal(report.total.token_change_percent, 80);
  assert.equal(report.by_family.preferences.gained, 1);
  assert.equal(report.by_family.documents.gained, 0);
  assert.throws(() => pairedReport([active]), /Unpaired/);
  assert.throws(() => pairedReport([base, active, base]), /Duplicate/);
  assert.throws(() => pairedReport([base, { ...active, fixture: "alternate" }]), /mixed/);
  assert.throws(() => pairedReport([{ ...base, calls: [{}] }, active]), /Invalid/);
});
