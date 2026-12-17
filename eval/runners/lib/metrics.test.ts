import assert from "node:assert/strict";
import test from "node:test";
import { percentile } from "./metrics.ts";

test("percentiles interpolate sorted samples, report empty groups and reject invalid quantiles", () => {
  assert.equal(percentile([], 0.95), null);
  assert.equal(percentile([4], 0.95), 4);
  assert.equal(percentile([3, 1, 4, 2], 0.5), 2.5);
  assert.equal(percentile([3, 1, 4, 2], 0), 1);
  assert.equal(percentile([3, 1, 4, 2], 1), 4);
  for (const p of [-1, 95, NaN]) assert.throws(() => percentile([3, 1], p), RangeError);
});
