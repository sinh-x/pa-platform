import assert from "node:assert/strict";
import test from "node:test";
import { runDailyFactsChild } from "../../../../scripts/dev/daily-facts-isolated.mjs";

const child = new URL("./fixtures/daily-facts-legacy.mts", import.meta.url);

test("Daily Facts rejects a poisoned source before application import", () => {
  const result = runDailyFactsChild(child, { poison: true });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stdout, /Daily Facts fixture path leaves its disposable root/);
});

test("Daily Facts fixtures run with private data mounts and no outside decoy access", () => {
  const result = runDailyFactsChild(child);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /# pass [1-9]\d*/);
});

test("Daily Facts loads the built Linux filesystem binding inside the isolated child", () => {
  const result = runDailyFactsChild(new URL("./fixtures/daily-facts-native.mts", import.meta.url));
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /# pass 1\b/);
});

test("Daily Facts validates and publishes compact snapshots inside the isolated child", () => {
  const result = runDailyFactsChild(new URL("./fixtures/daily-facts-compact.mts", import.meta.url));
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /# pass 10\b/);
});
