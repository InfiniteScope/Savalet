import assert from "node:assert/strict";
import test from "node:test";
import { assemblePromptMessages, zeroModelUsage } from "./index.ts";

test("assembles stable prefix separately from dynamic suffix", () => {
  const assembled = assemblePromptMessages({
    stable_prefix: ["core-rules", "tool-specs"],
    dynamic_suffix: ["time:now", "user:hello"],
  });
  assert.equal(assembled.system, "core-rules\n\ntool-specs");
  assert.equal(assembled.user, "time:now\n\nuser:hello");
  assert.equal(zeroModelUsage(5).model_calls, 0);
});
