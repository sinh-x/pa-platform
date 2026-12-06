import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { after, test } from "node:test";

const root = process.env.PA_TEST_PPA_ROOT;
assert.ok(root && isAbsolute(root), "set PA_TEST_PPA_ROOT to the exact built PPA output");
const ppa = join(root, "bin/ppa");
const host = join(root, "bin/.ppa-selected-pi");
const addon = join(root, "share/pa-platform/native-addons/pi-node-24/better_sqlite3.node");
const scratch = mkdtempSync(join(tmpdir(), "ppa-wrapper-env-"));
const bin = join(scratch, "bin");
const marker = join(scratch, "path-pi-executed");
after(() => rmSync(scratch, { recursive: true, force: true }));
mkdirSync(bin);
writeFileSync(join(bin, "pi"), '#!/bin/sh\n: > "$HOME/path-pi-executed"\nexit 87\n', { mode: 0o700 });
const env = { HOME: scratch, TMPDIR: scratch, PATH: bin, NO_COLOR: "1", PI_OFFLINE: "1" };
const inertPath = join(scratch, "unused-node-modules");
const startupConflict = /startup environment conflicts with the bundled Pi host contract/;

function probe(command, args, overrides = {}) {
  const result = spawnSync(command, args, { cwd: scratch, env: { ...env, ...overrides }, encoding: "utf8", timeout: 20_000 });
  assert.ifError(result.error);
  assert.ok(!existsSync(marker), "must not run Pi found on PATH");
  return result;
}

for (const [label, overrides] of [
  ["absent", {}],
  ["empty", { NODE_PATH: "" }],
  ["nonempty", { NODE_PATH: inertPath, LD_LIBRARY_PATH: "" }],
]) {
  test(`packaged PPA preflight passes with NODE_PATH ${label}`, () => {
    const result = probe(ppa, ["pi", "preflight"], overrides);
    assert.equal(result.status, 0, result.stderr);
    const evidence = JSON.parse(result.stdout);
    assert.equal(evidence.addonPath, addon);
    assert.equal(evidence.registryQuery, "PRAGMA user_version");
    assert.equal(evidence.close, "explicit");
  });
}

test("packaged PPA still refuses empty NODE_OPTIONS alongside NODE_PATH", () => {
  const result = probe(ppa, ["pi", "preflight"], { NODE_PATH: inertPath, NODE_OPTIONS: "" });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, startupConflict);
});

test("raw bundled host still refuses NODE_PATH before Pi starts", () => {
  const clean = probe(host, ["--version"]);
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout.trim(), /^\d+\.\d+\.\d+$/);
  for (const value of ["", inertPath]) {
    const result = probe(host, ["--version"], { NODE_PATH: value });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /SELECTED_HOST_ENTRY/);
  }
});
