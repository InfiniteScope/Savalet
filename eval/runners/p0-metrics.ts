/** One observation per attempted task. Never include prompts, output or source identifiers.
 * For extraction, "matched" means a correct positive group. For client invocation
 * it means the expected information channel was actually queried. Do not mix them.
 */
export interface Measurement {
  variant: "before" | "after";
  client: string;
  group: string;
  task: string;
  rep?: number;
  passed: boolean;
  expected: number;
  matched: number;
  returned: number;
  ms: number;
  firstMs?: number;
  tokens?: number;
  input?: number;
  output?: number;
  cached?: number;
  requests?: number;
  toolMs?: number;
  toolChars?: number;
  toolErrors?: number;
  remoteEmbeddings?: number;
  remoteReranks?: number;
}

const counters = ["tokens", "input", "output", "cached", "requests", "toolMs", "toolChars", "toolErrors",
  "remoteEmbeddings", "remoteReranks"] as const;
const ratio = (a: number, b: number) => b ? a / b : null;
const sum = (values: number[]) => values.reduce((n, value) => n + value, 0);
function percentile(values: number[], p: number) {
  if (!values.length) return null;
  const ordered = values.toSorted((a,b) => a - b);
  const i = (ordered.length - 1) * p;
  const lower = ordered[Math.floor(i)]!, upper = ordered[Math.ceil(i)]!;
  return lower + (upper - lower) * (i % 1);
}

function validate(row: Measurement) {
  const valid = (n: number) => Number.isFinite(n) && n >= 0;
  if (!row || !["before","after"].includes(row.variant) || typeof row.passed !== "boolean" ||
      [row.client,row.group,row.task].some(id => typeof id !== "string" || !/^[a-z0-9_.-]{1,80}$/i.test(id)) ||
      ![row.expected,row.returned,row.matched,row.rep ?? 1].every(n => Number.isSafeInteger(n) && n >= 0) ||
      row.matched > Math.min(row.expected, row.returned) || !valid(row.ms) ||
      (row.firstMs !== undefined && (!valid(row.firstMs) || row.firstMs > row.ms)) ||
      counters.some(k => row[k] !== undefined && !valid(row[k]!))) throw Error("Invalid evaluation measurement");
}

export function summarize(rows: readonly Measurement[]) {
  rows.forEach(validate);
  const successes = rows.filter(row => row.passed).length;
  const expected = sum(rows.map(row => row.expected));
  const matched = sum(rows.map(row => row.matched));
  const returned = sum(rows.map(row => row.returned));
  // Unknown usage on a failed attempt is not zero. Do not add cache reads or
  // characters to the provider's total. Preserve separate accounting columns.
  const totals = Object.fromEntries(counters.map(k => [k, rows.length && rows.every(r => r[k] !== undefined)
    ? sum(rows.map(r => r[k]!)) : null])) as Record<typeof counters[number], number | null>;
  const ms = rows.map(row => row.ms);
  const first = rows.flatMap(r => r.firstMs === undefined ? [] : [r.firstMs]);
  return {
    n: rows.length, successes, accuracy: ratio(successes, rows.length), matched, expected, returned,
    precision: ratio(matched, returned), recall: ratio(matched, expected), totals,
    tokensPerSuccess: totals.tokens === null ? null : ratio(totals.tokens, successes),
    tokensPerMatch: totals.tokens === null ? null : ratio(totals.tokens, matched),
    firstObserved: first.length, firstP50: percentile(first, .5),
    p50: percentile(ms, .5), p95: percentile(ms, .95), elapsedSum: sum(ms),
  };
}

// Resample independent tasks, never model turns. Average the repetitions for
// each task first so that frequently repeated cases get no extra votes.
function interval(deltas: number[]) {
  if (deltas.length < 10) return null;
  let seed = 37;
  const means = Array.from({ length: 1200 }, () => {
    let total = 0;
    for (let i=0; i<deltas.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      total += deltas[Math.floor(seed / 4294967296 * deltas.length)]!;
    }
    return total / deltas.length;
  });
  return [percentile(means, .025), percentile(means, .975)];
}

export function compareMeasurements(rows: readonly Measurement[]) {
  type Pair = Partial<Record<Measurement["variant"], Measurement>>;
  const groups = new Map<string, Map<string, Pair>>();
  for (const row of rows) {
    validate(row);
    const group = JSON.stringify([row.client, row.group]);
    const key = JSON.stringify([row.task, row.rep ?? 1]);
    const pairs = groups.get(group) ?? new Map<string, Pair>();
    const pair = pairs.get(key) ?? {};
    if (pair[row.variant]) throw Error("Duplicate paired measurement");
    pair[row.variant] = row;
    pairs.set(key, pair);
    groups.set(group, pairs);
  }
  return [...groups.values()].map(pairs => {
    const before: Measurement[] = [], after: Measurement[] = [];
    const changes = new Map<string, number[]>();
    for (const {before: left, after: right} of pairs.values()) {
      if (!left || !right || left.expected !== right.expected) throw Error("Unpaired measurement or changed target");
      before.push(left);
      after.push(right);
      const values = changes.get(left.task) ?? [];
      values.push(Number(right.passed) - Number(left.passed));
      changes.set(left.task, values);
    }
    const deltas = [...changes].sort(([a],[b]) => a.localeCompare(b)).map(([,v]) => sum(v)/v.length);
    return {
      client: before[0]!.client, group: before[0]!.group, tasks: deltas.length,
      before: summarize(before), after: summarize(after),
      accuracyDelta: sum(deltas) / deltas.length, pairedInterval95: interval(deltas),
      improved: after.filter((r,i) => r.passed && !before[i]!.passed).length,
      regressed: after.filter((r,i) => !r.passed && before[i]!.passed).length,
      pairedP50Ms: percentile(after.map((r,i) => r.ms - before[i]!.ms), .5),
    };
  });
}
