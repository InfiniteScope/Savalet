import { readFileSync, writeFileSync } from "node:fs";

const arms = ["A", "B", "C", "D", "E"];

function validate(row, index) {
  const invalid = (field) => {
    throw new Error("Invalid " + field + " in record " + (index + 1));
  };
  if (!row || typeof row !== "object" || Array.isArray(row)) invalid("row");
  for (const key of ["id", "suite", "kind"]) {
    if (typeof row[key] !== "string" || !row[key].trim()) invalid(key);
  }
  if (!arms.includes(row.arm)) invalid("arm");
  for (const key of ["correct", "profile", "useProfile"]) {
    if (typeof row[key] !== "boolean") invalid(key);
  }
  if (row.error !== undefined && typeof row.error !== "boolean") invalid("error");
  for (const key of ["expected", "hits", "cited", "supported", "input", "output"]) {
    if (!Number.isSafeInteger(row[key]) || row[key] < 0) invalid(key);
  }
  if (!Number.isFinite(row.ms) || row.ms < 0) invalid("ms");
  if (row.hits > row.expected) invalid("hits");
  if (row.supported > row.cited) invalid("supported");
}

function rate(numerator, denominator) {
  return { numerator, denominator, rate: denominator ? numerator / denominator : null };
}

function correct(row) {
  return row.correct && !row.error;
}

function scoreArm(pairs, arm) {
  let right = 0, errors = 0, baseline = 0, lost = 0, gained = 0;
  let citations = 0, supported = 0, expected = 0, hits = 0;
  let figures = 0, figureRight = 0, unrelated = 0, injected = 0;
  let input = 0, output = 0, ms = 0;

  for (const pair of pairs) {
    const row = pair[arm];
    const base = correct(pair.A);
    const ok = correct(row);
    if (base) baseline++;
    if (ok) right++;
    if (base && !ok) lost++;
    if (!base && ok) gained++;
    if (row.error) {
      errors++;
    } else {
      hits += row.hits;
      supported += row.supported;
    }
    expected += row.expected;
    citations += row.cited;
    if (row.kind === "figure") {
      figures++;
      if (ok) figureRight++;
    }
    if (!row.useProfile) {
      unrelated++;
      if (row.profile) injected++;
    }
    input += row.input;
    output += row.output;
    ms += row.ms;
  }

  return {
    accuracy: rate(right, pairs.length),
    citationPrecision: rate(supported, citations),
    recall: rate(hits, expected),
    regression: rate(lost, baseline),
    gain: rate(gained, pairs.length - baseline),
    netCorrect: gained - lost,
    figureAccuracy: rate(figureRight, figures),
    irrelevantProfile: rate(injected, unrelated),
    errors,
    input,
    output,
    tokens: input + output,
    ms,
  };
}

function summarize(pairs) {
  return {
    tasks: pairs.length,
    arms: Object.fromEntries(arms.map((arm) => [arm, scoreArm(pairs, arm)])),
  };
}

// Join before counting so missing runs cannot silently change an arm's denominator.
export function scorePairedKnowledge(rows) {
  const suites = new Map();
  for (const [index, row] of rows.entries()) {
    validate(row, index);
    if (!suites.has(row.suite)) suites.set(row.suite, new Map());
    const suite = suites.get(row.suite);
    if (!suite.has(row.id)) suite.set(row.id, {});
    const pair = suite.get(row.id);
    if (pair[row.arm]) throw new Error("Duplicate arm " + row.arm + " in record " + (index + 1));
    pair[row.arm] = row;
  }
  if (!suites.size) throw new Error("No paired tasks");
  const all = [];
  const reports = [];
  for (const [name, suite] of suites) {
    const pairs = [];
    for (const [id, pair] of suite) {
      const missing = arms.filter((arm) => !pair[arm]);
      if (missing.length) {
        throw new Error("Missing " + missing.join(",") + " for " + JSON.stringify([name, id]));
      }
      for (const field of ["kind", "expected", "useProfile"]) {
        if (arms.some((arm) => pair[arm][field] !== pair.A[field])) {
          throw new Error("Inconsistent " + field + " for " + JSON.stringify([name, id]));
        }
      }
      pairs.push(pair);
      all.push(pair);
    }
    reports.push([name, summarize(pairs)]);
  }
  return { overall: summarize(all), suites: Object.fromEntries(reports) };
}

export function parseJsonl(text) {
  const rows = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line.trim()));
    } catch {
      throw new Error("Invalid JSON on line " + (index + 1));
    }
  }
  return rows;
}

if (import.meta.main) {
  try {
    const [source, dest, ...rest] = process.argv.slice(2);
    if (!source || rest.length) {
      throw new Error("Usage: node eval/runners/score-paired-knowledge.mjs INPUT.jsonl [OUTPUT.json]");
    }
    const text = readFileSync(source === "-" ? 0 : source, "utf8");
    const result = JSON.stringify(scorePairedKnowledge(parseJsonl(text)), null, 2) + "\n";
    if (dest && dest !== "-") writeFileSync(dest, result, { flag: "wx" });
    else process.stdout.write(result);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
