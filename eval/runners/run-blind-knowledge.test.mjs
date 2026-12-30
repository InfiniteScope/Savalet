import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { parseArguments, runBlindKnowledge } from "./run-blind-knowledge.mjs";
import { parseJsonl, scorePairedKnowledge } from "./score-paired-knowledge.mjs";

test("requires explicit mock mode or one unambiguous IPv4 loopback target", () => {
  assert.deepEqual(parseArguments(["--mock"]), { suite: "blind", mock: true });
  assert.deepEqual(parseArguments(["--interference", "--mock"]), { suite: "interference", mock: true });
  assert.deepEqual(parseArguments(["--transfer", "--mock"]), { suite: "transfer", mock: true });
  assert.throws(() => parseArguments(["--transfer", "--interference", "--mock"]));
  assert.throws(() => parseArguments(["--interference", "--mock", "--interference"]));
  assert.equal(parseArguments(["--ollama", "http://127.0.0.1:11434"]).port, 11434);
  for (const args of [[], ["--mock", "other"], ["--ollama"], ["--ollama", "http://127.0.0.1:1", "path"]]) {
    assert.throws(() => parseArguments(args));
  }
  for (const target of ["http://localhost:11434", "https://127.0.0.1:1", "http://127.0.0.1:1/path",
    "http://127.0.0.1:0", "http://127.0.0.1:65536", "http://127.0.0.1:1@outside.invalid",
    "http://example.invalid", "http://127.0.0.1:80?x", "http://[::1]:11434"]) {
    assert.throws(() => parseArguments(["--ollama", target]));
  }
});

test("fixture generation, both retrieval versions, local mock transport and all 150 paired records", {
  skip: process.env.SAVALET_BLIND_FIXTURE_TEST !== "1" && "Requires the published PDF generator and Windows fonts",
}, async t => {
  const requests = [];
  const server = createServer(async (request, response) => {
    let payload = "";
    request.setEncoding("utf8");
    for await (const chunk of request) payload += chunk;
    const body = JSON.parse(payload);
    const [first, user] = body.messages;
    const planning = first.content.startsWith("请只选择下一次动作");
    const selected = user?.content.match(/用户指定编号 (.+)/)?.[1];
    const reply = planning ? selected ? "OPEN " + selected : "SEARCH 试验" : user ? "无依据 [1]" : "1";
    requests.push({ path: request.url, method: request.method, model: body.model, options: body.options,
      think: body.think, stream: body.stream, planning, image: !!user?.images?.[0], text: user?.content });
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ done: true, eval_count: 3, prompt_eval_count: 5, total_duration: 1e6,
      message: { content: reply } }));
  });
  await new Promise((ready, reject) => server.once("error", reject).listen(0, "127.0.0.1", ready));
  t.after(() => server.close());
  const { run, metadata, summary } = await runBlindKnowledge(
    ["--ollama", "http://127.0.0.1:" + server.address().port], { simulatedEndpoint: true });
  assert.equal(metadata.mock, true);
  assert.match(run, /knowledge-blind-mock-/);
  assert.equal(metadata.errors, 0);
  assert.equal(metadata.rows, 150);
  assert.equal(summary.overall.tasks, 30);
  assert.equal(requests.length, 181);
  assert.equal(requests.filter(r => r.planning).length, 30);
  for (const request of requests) {
    assert.equal(request.path, "/api/chat");
    assert.equal(request.method, "POST");
    assert.equal(request.model, "qwen3.5:4b");
    assert.equal(request.think, false);
    assert.equal(request.stream, false);
    assert.deepEqual(request.options, { num_ctx: 4096, num_predict: 192, temperature: 0, seed: 42 });
    if (request.text) assert.doesNotMatch(request.text, /"patterns"|"gold"|"useProfile"|archive\.sqlite/);
  }
  const rows = parseJsonl(readFileSync(join(run, "answers.jsonl"), "utf8"));
  assert.deepEqual(scorePairedKnowledge(rows), summary);
  assert.equal(parseJsonl(readFileSync(join(run, "human.jsonl"), "utf8")).length, 150);
  assert.equal(rows.slice(0, 10).map(row => row.arm).join(""), "ABCDEBCDEA");
  assert.equal(rows.filter(row => row.arm === "A" && (row.seen || row.profile || row.img)).length, 0);
  assert.equal(rows.filter(row => row.arm === "B" && row.profile).length, 4);
  assert.equal(rows.filter(row => row.arm === "B" && row.img).length, 10);
  assert.equal(rows.filter(row => row.arm === "C" && row.img).length, 0);
  assert.equal(rows.filter(row => row.arm === "D" && row.img).length, 10);
  assert.equal(rows.filter(row => row.arm === "E" && row.img).length, 10);
  assert.equal(rows.filter(row => row.img).length, requests.filter(r => r.image).length);
  for (const row of rows) {
    assert.equal(row.requests, row.arm === "D" ? 2 : 1);
    assert.equal(row.input, row.requests * 5);
    assert.equal(row.output, row.requests * 3);
  }
});

for (const [suite, size] of [["interference", 48], ["transfer", 36]]) {
  test(suite + " suite runs independently from A with only text and no external model", {
    skip: process.env.SAVALET_BLIND_FIXTURE_TEST !== "1" && "Requires the local Git baseline",
  }, async () => {
    const { run, metadata, summary } = await runBlindKnowledge(["--" + suite, "--mock"]);
    assert.equal(metadata.errors, 0);
    assert.equal(metadata.rows, size * 5);
    assert.equal(metadata.suite, suite);
    assert.equal(summary.overall.tasks, size);
    const rows = parseJsonl(readFileSync(join(run, "answers.jsonl"), "utf8"));
    assert.equal(rows.slice(0, 5).map(row => row.arm).join(""), "ABCDE");
    assert.ok(rows.every(row => !row.img && row.suite === suite));
    assert.equal(rows.reduce((count, row) => count + row.requests, metadata.warmup.requests), size * 6 + 1);
  });
}
