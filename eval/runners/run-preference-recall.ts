import { parseArgs } from "node:util";
import { validEmbedding } from "@savalet/contracts/embedding";
import { forProfileTask } from "../../packages/profile-user/src/index.ts";
import { selectTaskContext } from "../../packages/profile-user/src/task-profile.ts";
import { historyGroup, original, type RecallGroup } from "./lib/preference-recall-cases.ts";

export function recallOptions(args: string[]) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { model: { type: "string" }, port: { type: "string", default: "11434" } },
  });
  const model = values.model ?? positionals[0] ?? "qwen3-embedding:0.6b";
  if (positionals.length > 1 || values.model !== undefined && positionals.length ||
      !/^[\w][\w./:-]*$/.test(model) || model.includes("://") ||
      !/^\d{1,5}$/.test(values.port) || Number(values.port) < 1 || Number(values.port) > 65535) {
    throw new Error("Usage: run-preference-recall.ts [model | --model name] [--port 1..65535]");
  }
  const url = new URL("http://127.0.0.1:" + Number(values.port) + "/v1/embeddings").href;
  return { model, url, timeout_ms: 1500 };
}

// Selection intentionally falls back to rules on any embedding error. Count
// only complete, usable batches. A 200 response alone proves nothing.
function meter(endpoint: ReturnType<typeof recallOptions>, transport: typeof fetch) {
  let requests = 0, succeeded = 0, tokens = 0, reported = 0, dimensions: number | undefined;
  const send: typeof fetch = async (url, init) => {
    requests++;
    if (String(url) !== endpoint.url || init?.method !== "POST" || init.redirect !== "error" ||
      new Headers(init.headers).has("authorization")) throw new Error("Expected keyless local embedding");
    const input = JSON.parse(String(init.body)).input;
    const response = await transport(endpoint.url, {
      method: "POST", redirect: "error", signal: init.signal, headers: { "Content-Type": "application/json" }, body: init.body,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error("Local embedding unavailable");
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if ((bytes += value.byteLength) > 8 * 1024 * 1024) {
        await reader.cancel();
        throw new Error("Oversize embedding response");
      }
      chunks.push(value);
    }
    const data = Buffer.concat(chunks);
    const body = JSON.parse(data.toString("utf8"));
    const usage = body?.usage?.total_tokens ?? body?.usage?.prompt_tokens ?? body?.prompt_eval_count;
    if (Number.isSafeInteger(usage) && usage >= 0) {
      reported++;
      tokens += usage;
    }
    const rows: unknown[] = body?.embeddings ?? body?.data?.map((item: { embedding: unknown }) => item.embedding);
    const first = rows?.[0];
    if (!Array.isArray(rows) || rows.length !== input.length || !validEmbedding(first, dimensions) ||
        !rows.every(row => validEmbedding(row, first.length) && row.some(n => n * n > 0))) {
      throw new Error("Invalid embedding batch");
    }
    if (!body.embeddings) {
      const indices = body.data.map((item: { index?: number }) => item.index);
      if (indices.some((n: unknown) => n !== undefined) &&
          indices.sort((a: number, b: number) => a - b).some((n: unknown, i: number) => n !== i)) {
        throw new Error("Invalid embedding order");
      }
    }
    dimensions = first.length;
    succeeded++;
    return new Response(data);
  };
  return { send, stats: () => ({
    requests, succeeded, failed: requests - succeeded, tokenReports: reported,
    localTokens: reported === requests ? tokens : null,
    ...(reported < requests ? { reportedTokens: tokens } : {}),
  }) };
}

const round = (n: number) => Number(n.toFixed(3));
async function run(group: RecallGroup, endpoint: ReturnType<typeof recallOptions>, useEmbedding: boolean, transport: typeof fetch) {
  const tracker = meter(endpoint, transport);
  let tp = 0, fp = 0, fn = 0, exact = 0;
  const elapsed: number[] = [];
  const mismatches = [];
  for (const [query, ...expected] of group.cases) {
    const start = performance.now();
    const result = await selectTaskContext(group.entries, {
      query, user_id: "synthetic", domain: null, scopes: ["global"],
    }, useEmbedding ? forProfileTask(endpoint) : null, tracker.send);
    elapsed.push(performance.now() - start);
    if (result.entries.some(e => e.status !== "active")) throw new Error("Unreviewed preference selected");
    const actual = result.entries.map(e => e.value);
    const hits = expected.filter(value => actual.includes(value)).length;
    tp += hits;
    fp += actual.length - hits;
    fn += expected.length - hits;
    if (expected.length === hits && actual.length === hits) exact++;
    else mismatches.push({ query, expected, actual });
  }
  elapsed.sort((a, b) => a - b);
  const total = elapsed.length;
  const stats = tracker.stats();
  return {
    group: group.name, method: useEmbedding ? "embedding" : "rules",
    complete: !stats.failed && (useEmbedding ? stats.succeeded > 0 : stats.requests === 0),
    tp, fp, fn, precision: tp + fp ? round(tp / (tp + fp)) : null, recall: tp + fn ? round(tp / (tp + fn)) : null,
    exact, total, exactRate: round(exact / total), ...stats,
    totalMs: round(elapsed.reduce((a, b) => a + b, 0)), p50ms: round(elapsed[Math.ceil(total * 0.5) - 1]!),
    p95ms: round(elapsed[Math.ceil(total * 0.95) - 1]!), mismatches,
  };
}

export async function evaluatePreferenceRecall(args: string[], transport = fetch) {
  const endpoint = recallOptions(args);
  const results = [];
  for (const group of [original, await historyGroup()]) {
    for (const enabled of [false, true]) results.push(await run(group, endpoint, enabled, transport));
  }
  return { model: endpoint.model, url: endpoint.url, complete: results.every(row => row.complete), results };
}

if (import.meta.main) {
  const report = await evaluatePreferenceRecall(process.argv.slice(2));
  console.log(JSON.stringify(report, null, 2));
  if (!report.complete) process.exitCode = 1;
}
