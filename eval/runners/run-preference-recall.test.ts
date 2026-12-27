import assert from "node:assert/strict";
import test from "node:test";
import { evaluatePreferenceRecall, recallOptions } from "./run-preference-recall.ts";

test("recall accepts a model name and a loopback port, never an arbitrary target", () => {
  assert.equal(recallOptions([]).url, "http://127.0.0.1:11434/v1/embeddings");
  assert.equal(recallOptions(["--port", "80"]).url, "http://127.0.0.1/v1/embeddings");
  assert.deepEqual(recallOptions(["qwen3-embedding:0.6b", "--port", "6001"]),
    recallOptions(["--port=6001", "--model", "qwen3-embedding:0.6b"]));
  for (const port of ["0", "65536", "1e3", "1/path", "123@remote.invalid", "http://localhost"]) {
    assert.throws(() => recallOptions(["--port", port]));
  }
  for (const args of [["--url", "http://remote.invalid"], ["http://host/model"], ["a", "--model", "b"]]) {
    assert.throws(() => recallOptions(args));
  }
});

test("paired original and reviewed-history cases use the same labels and account for local usage", async () => {
  let calls = 0;
  const report = await evaluatePreferenceRecall(["--port", "6001", "qwen3-embedding:test"], async (url, init) => {
    assert.equal(String(url), "http://127.0.0.1:6001/v1/embeddings");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    assert.doesNotMatch(String(init?.body), /先去除划痕|先确认续航|配音员|agent:demo/);
    const { input } = JSON.parse(String(init?.body));
    calls++;
    return Response.json({ usage: { total_tokens: 9, prompt_tokens: 9 },
      data: input.map((_: string, index: number) => ({ index, embedding: [1, 0] })).reverse() });
  });
  assert.equal(report.complete, true);
  assert.deepEqual(report.results.map(r => [r.group, r.method, r.total, r.tp + r.fn]), [
    ["original", "rules", 16, 6], ["original", "embedding", 16, 6],
    ["history", "rules", 18, 10], ["history", "embedding", 18, 10],
  ]);
  for (const row of report.results) {
    assert.equal(row.requests > 0, row.method === "embedding");
    assert.equal(row.localTokens, row.succeeded * 9);
    assert.equal(row.failed, 0);
    assert.equal(row.exact + row.mismatches.length, row.total);
    assert.equal(row.fp, row.mismatches.reduce((n, r) => n + r.actual.filter(v => !r.expected.includes(v)).length, 0));
  }
  assert.equal(report.results.reduce((sum, r) => sum + r.requests, 0), calls);
});

test("one failed embedding batch invalidates an otherwise successful run, including malformed 200 responses", async () => {
  let calls = 0;
  const report = await evaluatePreferenceRecall(["qwen3-embedding:failures"], async (_, init) => {
    const { input } = JSON.parse(String(init?.body));
    switch (++calls) {
      case 1: throw new DOMException("timeout", "TimeoutError");
      case 2: return new Response("", { status: 429 });
      case 3: return new Response("{");
      case 4: return Response.json({ embeddings: input.map(() => [0, 0]) });
      case 5: return Response.json({ data: input.map(() => ({ index: 999, embedding: [1, 0] })) });
      case 6: return Response.json({ embeddings: [] });
      default: return Response.json({ embeddings: input.map(() => [1, 0]) });
    }
  });
  const row = report.results[1]!;
  assert.equal(report.complete, false);
  assert.equal(row.failed, 6);
  assert.ok(row.succeeded > 0);
  assert.equal(row.succeeded + row.failed, row.requests);
  assert.equal(row.localTokens, null);
  assert.equal(row.tokenReports, 0);
});
