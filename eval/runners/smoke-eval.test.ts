import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("sample-cases.json matches basic eval schema", () => {
  const raw = readFileSync(new URL("../datasets/sample-cases.json", import.meta.url), "utf8");
  const cases = JSON.parse(raw) as Array<{ case_id: string; category: string }>;
  assert.ok(Array.isArray(cases) && cases.length >= 3);
  assert.ok(cases.some((c) => c.category === "security_canary"));
});
