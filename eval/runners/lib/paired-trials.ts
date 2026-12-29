// A manifest fixes the denominator before clients run. Grade facts independently
// of the tool trace. A completed call need not have answered the user's question.
export interface BlindTask {
  id: string;
  question: string;
  required: string[]; // independent positive facts, or [] for a negative control
}

export interface Trial {
  id: string;
  answer: string;
  status: "answered" | "denied" | "failed" | "timeout";
  ms: number;
  tokens: number | null; // null for unavailable, never imputed as zero
  hits: string[];
  falseClaims: number;
  // Graded separately, for example respecting an explicit override, citing
  // the source, or abstaining. Required even if all facts are present.
  compliant: boolean;
}

function unique(values: string[]) {
  return Array.isArray(values) && values.every(x => typeof x === "string" && x.trim()) &&
    new Set(values).size === values.length;
}

function ratio(a:number,b:number) {
  return b ? a / b : null;
}

function measure(tasks: BlindTask[], trials: Trial[]) {
  if (!Array.isArray(trials) || tasks.length !== trials.length || !unique(trials.map(r => r.id)))
    throw Error("Expected exactly one trial per task, including failures");
  const index = new Map(trials.map(r => [r.id, r]));
  let correct = 0, answered = 0, hits = 0, expected = 0, wrong = 0, tokens = 0, reported = 0;
  const times:number[] = [];
  const passes = tasks.map(task => {
    const r = index.get(task.id);
    if (!r || !unique(r.hits) || r.hits.some(k => !task.required.includes(k)) ||
        typeof r.compliant !== "boolean" || typeof r.answer !== "string" ||
        !["answered","denied","failed","timeout"].includes(r.status) ||
        !Number.isSafeInteger(r.falseClaims) || r.falseClaims < 0 ||
        !Number.isFinite(r.ms) || r.ms < 0 ||
        (r.tokens !== null && (!Number.isSafeInteger(r.tokens) || r.tokens < 0)))
      throw Error("Invalid trial or unsupported hit");
    const ok = r.status === "answered";
    if ((ok && !r.answer.trim()) || (!ok && (r.hits.length || r.compliant)))
      throw Error("Cannot credit an unanswered trial");
    answered += Number(ok);
    expected += task.required.length;
    hits += r.hits.length;
    wrong += r.falseClaims;
    times.push(r.ms);
    if (r.tokens !== null) {
      tokens += r.tokens;
      reported++;
    }
    const pass = ok && r.compliant && !r.falseClaims && r.hits.length === task.required.length;
    correct += Number(pass);
    return pass;
  });
  times.sort((a,b) => a-b);
  const n = tasks.length;
  return { passes, stats: {
    n, answered, correct, accuracy:correct/n, hits, expected, recall:ratio(hits,expected),
    falseClaims:wrong, precision:ratio(hits,hits+wrong),
    reported, knownTokens:tokens, tokensPerRequest:reported === n ? tokens/n : null,
    tokensPerSuccess:reported === n ? ratio(tokens,correct) : null,
    p50Ms:times[Math.ceil(.5*n)-1], p95Ms:times[Math.ceil(.95*n)-1],
  }};
}

export function compareTrials(tasks:BlindTask[], control:Trial[], candidate:Trial[]) {
  if (!Array.isArray(tasks) || !tasks.length || !unique(tasks.map(t => t.id)) ||
      tasks.some(t => !unique(t.required) || typeof t.question !== "string" || !t.question.trim()))
    throw Error("Invalid task manifest");
  const a = measure(tasks,control), b = measure(tasks,candidate);
  let gained = 0, lost = 0;
  for (let i=0; i<tasks.length; i++) {
    gained += Number(!a.passes[i] && b.passes[i]);
    lost += Number(a.passes[i] && !b.passes[i]);
  }
  return {control:a.stats, candidate:b.stats, gained, lost};
}
