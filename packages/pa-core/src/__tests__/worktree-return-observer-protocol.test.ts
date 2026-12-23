import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { observePair } from "../worktree-return/observer-protocol.js";

const unknown = { ok: false, code: "UNKNOWN" };
const changed = { ok: false, code: "STATE_CHANGED" };
const refusal = { schema: "pa-treehouse-refusal/v1", code: "VISIBILITY_UNKNOWN" };
const reply = (payload: unknown, exit = 0, stderr = "") => ({ payload, exit, stderr });

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "op1-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, "primary");
  const pool = join(home, ".treehouse", "primary-cdb114");
  const gitDirectory = join(home, "bin");
  const executable = join(gitDirectory, "treehouse-observe");
  const calls = join(repo, "calls");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(gitDirectory);
  writeFileSync(join(gitDirectory, "git"), "", { mode: 0o500 });
  const slot = {
    name: "1", path: join(pool, "1", "primary"), checkoutIdentity: "a".repeat(64),
    state: "in-use", leased: true, leaseId: "L1", holder: "Alice", ownerState: "none",
    processCoverage: "complete", processCount: 3, attention: [],
  };
  const free = {
    name: "2", path: join(pool, "2", "primary"), checkoutIdentity: "b".repeat(64),
    state: "available", leased: false, ownerState: "none",
    processCoverage: "complete", processCount: 0, attention: [],
  };
  for (const row of [slot, free]) mkdirSync(row.path, { recursive: true });
  const snapshot = {
    schema: "pa-treehouse-observation/v1", sourceVersion: "v3.1.8", canonicalRepo: repo,
    canonicalPool: pool, complete: true, snapshotIdentity: "c".repeat(64), slots: [slot, free],
    lockHeldNs: 100, visibilityScopeVerified: true, visibilityScopeId: "Scope_1-A",
  };
  const script = `#!${process.execPath}
    const fs = require("node:fs");
    const i = fs.existsSync("calls") ? fs.readFileSync("calls").length : 0;
    fs.appendFileSync("calls", "x");
    if (process.argv.slice(2).join() !== "--json" || fs.readFileSync(0).length ||
        process.env.PATH !== ${JSON.stringify(gitDirectory)} || process.env.HOME !== ${JSON.stringify(home)} ||
        process.env.TREEHOUSE_ROOT !== process.env.HOME || process.env.GIT_OPTIONAL_LOCKS !== "0" ||
        process.env.GIT_TRACE || process.env.NODE_OPTIONS || process.env.PA_TREEHOUSE_BINARY) process.exit(1);
    const row = JSON.parse(fs.readFileSync("responses"))[i];
    process.stdout.write(JSON.stringify(row.payload));
    process.stderr.write(row.stderr);
    process.exitCode = row.exit;
  `;
  writeFileSync(executable, script, { mode: 0o500 });
  const input = { executable, gitDirectory, repo, pool, home, root: home,
    sha256: createHash("sha256").update(script).digest("hex"), sourceVersion: "v3.1.8" };
  function prepare(...responses: ReturnType<typeof reply>[]) {
    writeFileSync(calls, "");
    writeFileSync(join(repo, "responses"), JSON.stringify(responses));
  }
  return { input, slot, free, snapshot, prepare, calls, count: () => readFileSync(calls).length };
}

test("simulated Go observation matches the paired TypeScript protocol", async t => {
  const { input, prepare } = fixture(t);
  const wire = readFileSync(new URL("../../../../nix/treehouse-observe/observation.golden.json", import.meta.url), "utf8");
  const snapshot = JSON.parse(wire.replaceAll("/pool", input.pool).replaceAll("/repo", input.repo));
  prepare(reply(snapshot), reply(snapshot));
  const result = await observePair(input, async slots => slots[0]!.state);
  assert.deepEqual(result, { ok: true, value: "in-use", lockHeldNs: 200 });
});

test("preflight rejects unbound executables, wrong pins and nonphysical selections without a probe", async t => {
  const { input, calls } = fixture(t);
  const alias = join(input.home, "alias");
  symlinkSync(input.repo, alias);
  for (const change of [{ executable: "treehouse-observe" }, { repo: alias }, { repo: input.pool },
    { sourceVersion: "v3.1.3" }, { sha256: "0".repeat(64) }, { gitDirectory: "." }, { root: input.pool }]) {
    assert.deepEqual(await observePair({ ...input, ...change }, async () => "private"), unknown);
  }
  assert.equal(existsSync(calls), false);
});

test("two private samples surround evaluation even for an empty pool", async t => {
  const { input, slot, free, snapshot, prepare, count } = fixture(t);
  for (const slots of [[], [slot, free], [{ ...slot, processCount: 0, state: "locked", attention: ["LOCKED"] }],
    [{ ...free, state: "unverified", ownerState: "reserved" }]]) {
    const final = slots.slice().reverse().map(row => row === slot ? { ...slot, processCount: 5 } : row);
    prepare(reply({ ...snapshot, slots }), reply({ ...snapshot, slots: final, lockHeldNs: 125_000_000 }));
    assert.deepEqual(await observePair(input, async rows => {
      assert.equal(count(), 1);
      assert.ok(Object.isFrozen(rows));
      return rows.length;
    }), { ok: true, value: slots.length, lockHeldNs: 125_000_100 });
    assert.equal(count(), 2);
  }
});

test("recheck proof, lease, hazards, count boundaries and exact unleased counts", async t => {
  const { input, slot, free, snapshot, prepare, count } = fixture(t);
  const busy = { ...slot, processCount: 5 };
  for (const delta of [{ visibilityScopeId: "scope_1-A", slots: [busy, free] },
    { snapshotIdentity: "d".repeat(64) }, { slots: [busy] },
    ...[{ processCount: 0, state: "leased" }, { holder: "Bob" }, { leaseId: "L2" },
      { attention: ["LOCKED"] }, { ownerState: "reserved" }, { checkoutIdentity: "e".repeat(64) }]
      .map(change => ({ slots: [{ ...busy, ...change }, free] }))]) {
    prepare(reply(snapshot), reply({ ...snapshot, ...delta }));
    assert.deepEqual(await observePair(input, async () => "private"), changed);
    assert.equal(count(), 2);
  }
  prepare(...[3, 5].map(processCount => reply({ ...snapshot, slots: [{ ...free, processCount, state: "in-use" }] })));
  assert.deepEqual(await observePair(input, async () => "private"), changed);
});

test("only exact refusal and exit combinations survive, even on the final call", async t => {
  const { input, snapshot, prepare, count } = fixture(t);
  for (const code of ["LOCK_BUSY", "STATE_CHANGED", "VISIBILITY_UNKNOWN", "LOCK_BUDGET", "POOL_UNVERIFIED"]) {
    prepare(reply(snapshot), reply({ ...refusal, code }, 2));
    assert.deepEqual(await observePair(input, async () => "private"), { ok: false, code });
    assert.equal(count(), 2);
  }
  for (const response of [reply(refusal), reply(snapshot, 2), reply({ ...refusal, code: "secret" }, 2),
    reply({ ...refusal, extra: true }, 2), reply({ schema: refusal.schema }, 2), reply(refusal, 2, "secret")]) {
    prepare(response);
    assert.deepEqual(await observePair(input, async () => "private"), unknown);
    assert.equal(count(), 1);
  }
});

test("invalid inventory or unverified scope discards all buffered facts", async t => {
  const { input, snapshot, prepare, count, slot, free } = fixture(t);
  const invalid = [{ sourceVersion: undefined }, { sourceVersion: "3.1.8" }, { extra: 1 }, { complete: 1 },
    { canonicalRepo: input.home }, { canonicalPool: input.home }, { lockHeldNs: 125_000_001 },
    { visibilityScopeVerified: false }, { visibilityScopeId: undefined }, { visibilityScopeId: "x".repeat(129) },
    { visibilityScopeId: "bad!" }, { slots: [slot, slot] }, { slots: [{ ...free, leaseId: "L1" }] },
    { slots: [slot, { ...free, checkoutIdentity: slot.checkoutIdentity }] },
    { slots: [slot, { ...slot, name: free.name, path: free.path, checkoutIdentity: free.checkoutIdentity }] },
    ...[{ path: input.home }, { name: "01" }, { checkoutIdentity: "" }, { holder: "" }, { leaseId: undefined },
      { ownerState: "unknown" }, { state: "leased" }, { attention: ["secret"] }, { raw: "secret" },
      { processCoverage: "unknown" }, { processCount: -1 }, { processCount: 2 ** 53 }, { processCount: "1" }]
      .map(change => ({ slots: [free, { ...slot, ...change }] }))];
  for (const delta of invalid) {
    prepare(reply({ ...snapshot, ...delta }));
    let evaluated = false;
    assert.deepEqual(await observePair(input, async () => { evaluated = true; }), unknown);
    assert.equal(evaluated, false);
    assert.equal(count(), 1);
  }
  prepare(reply(snapshot), reply({ ...snapshot, visibilityScopeVerified: false }));
  assert.deepEqual(await observePair(input, async () => "private"), unknown);
});
