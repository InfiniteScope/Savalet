import { parseArgs } from "node:util";
import { evaluateMemoryTransfer } from "./lib/memory-transfer.ts";

const { values } = parseArgs({ options: { json: { type: "boolean" } } });
const report = await evaluateMemoryTransfer();
if (values.json) {
  console.log(JSON.stringify(report));
} else {
  for (const key of ["extraction", "work", "mcp"] as const) {
    const { tp, fp, fn, exact, total } = report[key];
    console.log(key.padEnd(12), "TP", tp, " FP", fp, " FN", fn, " exact", exact + "/" + total);
  }
  console.log("Strict pairs", report.strictPairs.passed + "/" + report.strictPairs.total);
  console.log("Control observations", report.controls, " blocking failures", report.failures.length);
  for (const row of [...report.histories, ...report.observations]) {
    if (!row.exact) console.log("Mismatch", row.id, "channel" in row ? row.channel : "extraction",
      "expected", JSON.stringify(row.expected), "actual", JSON.stringify(row.actual));
  }
  for (const failure of report.failures) console.log("BLOCK", failure);
}
if (report.failures.length) process.exitCode = 1;
