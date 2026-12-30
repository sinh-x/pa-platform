import assert from "node:assert/strict";
import test from "node:test";
import { runDailyFactsChild } from "../../../../scripts/dev/daily-facts-isolated.mjs";

test("Daily Facts projects dated ticket and registry activity in an isolated store", () => {
  const child = new URL("./fixtures/daily-facts-activity.mts", import.meta.url);
  const result = runDailyFactsChild(child);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /# pass 8\b/);
});
