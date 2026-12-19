// Only aggregate the synthetic test runner's numeric records. No model answers or tool inputs.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const families = {
  preferences: ["example", "code", "style", "filter", "analogy"],
  documents: ["decision", "combine", "source"],
  boundaries: ["override", "missing", "skip"],
};

function median(values) {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return (values[middle] + values[Math.floor((values.length - 1) / 2)]) / 2;
}

function summarize(rows) {
  const count = (predicate) => rows.filter(predicate).length;
  const calls = rows.flatMap(row => row.calls);
  return {
    runs: rows.length,
    passed: count(row => row.passed),
    used_mcp: count(row => row.calls.length > 0),
    mcp_calls: calls.length,
    mcp_errors: calls.filter(call => call.failed).length,
    median_ms: median(rows.map(row => row.ms)),
    tokens: rows.reduce((total, row) => total + row.tokens, 0),
    steps: rows.reduce((total, row) => total + row.steps, 0),
  };
}

export function pairedReport(rows) {
  if (!rows.length) throw new Error("No measurements");
  const groups = new Map();
  const tasks = new Set(Object.values(families).flat());
  const fixture = rows[0].fixture ?? "default";
  for (const row of rows) {
    if (!tasks.has(row.task) || !["opencode", "dsh"].includes(row.client) ||
        (row.fixture ?? "default") !== fixture || !Number.isInteger(row.rep) || row.rep < 1 ||
        row.exit !== 0 || !row.answered || typeof row.passed !== "boolean" || typeof row.connected !== "boolean" ||
        ![row.ms, row.tokens, row.steps].every(n => Number.isFinite(n) && n > 0) ||
        !Array.isArray(row.calls) || (!row.connected && row.calls.length)) {
      throw new Error("Invalid, incomplete or mixed measurements");
    }
    const id = [row.rep, row.task, row.client].join("/");
    if (!groups.has(id)) groups.set(id, {});
    const pair = groups.get(id);
    const key = row.connected ? "connected" : "baseline";
    if (pair[key]) throw new Error("Duplicate measurement " + id);
    pair[key] = row;
  }
  const pairs = [...groups.values()];
  if (pairs.some(pair => !pair.baseline || !pair.connected)) throw new Error("Unpaired measurement");
  function compare(selected) {
    const baseline = summarize(selected.map(p => p.baseline));
    const connected = summarize(selected.map(p => p.connected));
    return {
      baseline, connected,
      gained: selected.filter(p => !p.baseline.passed && p.connected.passed).length,
      lost: selected.filter(p => p.baseline.passed && !p.connected.passed).length,
      median_paired_ms_delta: median(selected.map(p => p.connected.ms - p.baseline.ms)),
      token_change_percent: Math.round(1000 * (connected.tokens / baseline.tokens - 1)) / 10,
    };
  }
  const report = { fixture, total: compare(pairs), by_client: {}, by_family: {}, by_task: {} };
  for (const client of new Set(rows.map(row => row.client))) {
    report.by_client[client] = compare(pairs.filter(p => p.baseline.client === client));
  }
  for (const [family, names] of Object.entries(families)) {
    const selected = pairs.filter(p => names.includes(p.baseline.task));
    if (selected.length) report.by_family[family] = compare(selected);
  }
  for (const task of new Set(rows.map(row => row.task))) {
    report.by_task[task] = compare(pairs.filter(p => p.baseline.task === task));
  }
  return report;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const data = readFileSync(process.argv[2] ?? 0, "utf8").replace(/^\uFEFF/, "");
  const rows = data.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  console.log(JSON.stringify(pairedReport(rows), null, 2));
}
