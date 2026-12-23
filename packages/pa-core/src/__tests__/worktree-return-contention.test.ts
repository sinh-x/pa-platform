import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runWorktreeReturnCommand } from "../cli/commands/worktree-return.js";
import { packagedObserver } from "../worktree-return/observer-selection.js";
import { createTreehousePoolFixture, fixtureObserver } from "./treehouse-pool-fixture.js";

test("both adapters discard contention, changed evidence, unknown visibility and malformed refusals", async t => {
  const pool = createTreehousePoolFixture();
  t.after(() => pool.cleanup());
  assert.throws(() => packagedObserver(pool.repo));
  const helper = fixtureObserver(pool, []);
  const calls = join(pool.dir, "calls");
  for (const [code, expected] of [
    ["LOCK_BUSY", /lock was busy/], ["STATE_CHANGED", /Evidence changed/],
    ["VISIBILITY_UNKNOWN", /current runtime.*saved evidence/], ["secret\n\x1b", /cause was not identified/],
    ["bad digest", /cause was not identified/], ["missing", /cause was not identified/],
  ] as const) {
    const selection = helper.install(`
      require("node:fs").appendFileSync(${JSON.stringify(calls)}, "x");
      process.stdout.write(JSON.stringify({ schema: "pa-treehouse-refusal/v1", code: ${JSON.stringify(code)} }));
      process.exitCode = 2;`);
    const bad = code === "bad digest" || code === "missing";
    const count = () => existsSync(calls) ? readFileSync(calls).length : 0;
    for (const name of ["ppa", "cpa"]) for (const argv of [["preview"], ["preview", "--json"]]) {
      const before = count();
      const out: string[] = [], err: string[] = [];
      const exit = await runWorktreeReturnCommand(argv, { stdout: s => out.push(s), stderr: s => err.push(s) }, name, {
        resolveRepository: () => ({ repoKey: "fixture", repoRoot: pool.repo, targetBranch: "develop" }),
        input: repo => ({ ...repo, selection: code === "missing" ? { ...selection, executable: join(pool.dir, "missing/treehouse-observe") }
          : bad ? { ...selection, sha256: "0".repeat(64) } : selection,
          bindings: [], manifest: [], ticketStatus: () => undefined, registry: () => assert.fail() }),
      });
      assert.deepEqual([exit, out, count() - before], [1, [], bad ? 0 : 1]);
      const text = err.join("\n");
      assert.match(text, expected);
      assert.doesNotMatch(text, /secret|\x1b|Returned|Available now/);
      assert.ok(text.length <= 2000);
    }
  }
});
