import { strict as assert } from "node:assert";
import test from "node:test";
import { cases, compareAnswers, prepareComparison } from "./lib/personalization.ts";
import { MockLlmGateway } from "./lib/deps.ts";

test("chat and MCP select the same applicable preferences including a neutral control", async () => {
  const rows = await prepareComparison();
  assert.equal(rows.length, cases.length);
  for (const row of rows) {
    assert.equal(row.chatHit, true, row.id);
    assert.equal(row.briefHit, true, row.id);
    assert.equal(row.unrelated, 0, row.id);
    assert.deepEqual(row.warnings, []);
    assert.ok(row.selectedTokens < row.fullTokens);
  }
  assert.equal(rows.find(row => row.id === "neutral")?.external, "");
});

test("quality evaluation counts only one correction and includes both attempts in usage", async () => {
  const rows = await prepareComparison();
  const llm = new MockLlmGateway({ handler: () => ({ text: "51", input_tokens: 15, output_tokens: 2 }) });
  await assert.rejects(compareAnswers(llm, rows.slice(1)), /misaligned comparison/);
  const results = await compareAnswers(llm, rows);
  assert.equal(results.length, cases.length * 2);
  for (const row of results) {
    const neutral = row.id === "neutral";
    assert.equal(row.passed, neutral);
    assert.equal(row.extraTurns, neutral ? 0 : 1);
    assert.equal(row.input, neutral ? 15 : 30);
    assert.equal(row.output, neutral ? 2 : 4);
    assert.equal(row.firstTokens, 17);
  }
});
