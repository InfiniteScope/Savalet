import { readFileSync } from "node:fs";
import { compareMeasurements } from "./p0-metrics.ts";

if (process.argv.length !== 3) throw Error("Expected a paired measurements JSONL file");
const lines = readFileSync(process.argv[2]!, "utf8").trim().split(/\r?\n/);
const report = compareMeasurements(lines.map((line,i) => {
  try { return JSON.parse(line); }
  catch { throw Error("Invalid JSONL line " + (i + 1)); }
}));
console.log(JSON.stringify(report, null, 2));
