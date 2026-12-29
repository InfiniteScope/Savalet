import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { LlmGateway } from "@savalet/llm-gateway";
import { createBackgroundUsage } from "./background-usage.ts";

test("background usage counts the actual tier and expires minutes without retaining prompt data", async () => {
  let minute = 100;
  const usage = createBackgroundUsage(() => minute * 60_000);
  const gateway = usage.wrap({
    generate: async () => ({ text: "private", usage: { input_tokens: 30, output_tokens: 2 } }),
  } as LlmGateway, tier => tier === "fast");
  const run = (model_tier: "fast" | "main") =>
    gateway.generate({} as Parameters<LlmGateway["generate"]>[0], { model_tier } as Parameters<LlmGateway["generate"]>[1]);
  await run("fast");
  minute++;
  await run("main");
  await run("fast");
  assert.deepEqual(usage.snapshot(), { calls: 3, tokens: 96, nonlocal: 32 });
  minute = 160;
  assert.deepEqual(usage.snapshot(), { calls: 2, tokens: 64, nonlocal: 32 });
  minute++;
  assert.deepEqual(usage.snapshot(), { calls: 0, tokens: 0, nonlocal: 0 });
  await run("main");
  minute -= 2;
  assert.equal(usage.snapshot().calls, 0);
});
