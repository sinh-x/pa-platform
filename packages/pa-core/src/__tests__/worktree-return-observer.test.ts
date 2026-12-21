import { writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { previewWorktreeReturns, PoolObservationError, type PreviewInput } from "../worktree-return/preview.js";
import { createTreehousePoolFixture, fixtureObserver } from "./treehouse-pool-fixture.js";

test("OC4 blocked-only lease, active count renewal, unleased capacity and owner drift", async t => {
  const pool = createTreehousePoolFixture();
  t.after(() => pool.cleanup());
  const lease = pool.lease("PAP-27");
  let id = 0;
  const run = (leased: boolean, change: string, registry: PreviewInput["registry"], processes = 3) => {
    const helper = fixtureObserver(pool, [{ ...lease, leased, state: processes ? "in-use" : leased ? "leased" : "available", processes }]);
    const mark = join(pool.dir, "pass-" + id++);
    const selection = helper.install(`
      const fs = require("node:fs"), mark = ${JSON.stringify(mark)};
      const slot = snapshot.slots[0];
      if (fs.existsSync(mark)) { ${change} } else fs.writeFileSync(mark, "");
      process.stdout.write(JSON.stringify(snapshot));`);
    return previewWorktreeReturns(() => ({ repoKey: "fixture", repoRoot: pool.repo, targetBranch: "develop",
      selection, bindings: [], manifest: [], ticketStatus: () => assert.fail(), registry }));
  };
  const clear = () => ({ kind: "clear" as const, owners: [] });
  const changed = (e: unknown) => e instanceof PoolObservationError && e.problem === "STATE_CHANGED";
  const stable = await run(true, "slot.processCount = 5", clear);
  assert.equal(stable.slots[0]!.verdict, "in-use");
  assert.doesNotMatch(stable.slots[0]!.reason, /[35]/);
  assert.equal(stable.totals.availableNow, 0);
  for (const mutation of ['slot.leaseId = "replacement"', 'snapshot.visibilityScopeId = "renewed"',
    'slot.processCount = 0; slot.state = "leased"', 'snapshot.snapshotIdentity = "d".repeat(64)']) {
    await assert.rejects(run(true, mutation, clear), changed);
  }
  await assert.rejects(run(false, "slot.processCount = 5", clear), changed);
  await assert.rejects(run(true, "delete snapshot.visibilityScopeId", clear));
  await assert.rejects(run(false, "", () => ({ kind: "unproven", reason: "live-wal-unsupported" }), 0), (e: unknown) => e instanceof PoolObservationError && e.problem === "registry");
  const busy = () => ({ kind: "busy" as const, owners: [{ deployId: "d-abc", paths: [lease.path], status: "running" }] });
  assert.equal((await run(false, "", busy, 0)).totals.availableNow, 0);
  assert.equal((await run(true, "", busy, 0)).slots[0]!.verdict, "in-use");
  let reads = 0;
  await assert.rejects(run(false, "", () => ++reads === 1 ? clear() : busy(), 0), changed);
});

test("a stable verdict cannot mask changed ticket, checkout, target, configuration or owner evidence", async t => {
  const pool = createTreehousePoolFixture();
  t.after(() => pool.cleanup());
  const row = pool.lease("PAP-42");
  const branch = "feature/PAP-42";
  pool.git(["checkout", "-qb", branch], row.path);
  const selection = fixtureObserver(pool, [{ ...row, leased: true, processes: 0, state: "leased" }]).install();
  const git = (args: string[]) => pool.git(args, pool.repo);
  const base = git(["rev-parse", "develop"]);
  const next = git(["commit-tree", "develop^{tree}", "-p", base, "-m", "advance"]);
  for (const change of ["binding", "manifest", "target", "config", "owner", "ticket", "file", "tip"]) {
    let pass = 0;
    await assert.rejects(previewWorktreeReturns(() => {
      const changed = (key: string) => pass === 2 && change === key;
      pass++;
      if (changed("target")) git(["update-ref", "refs/heads/develop", next]);
      if (changed("config")) git(["config", "user.name", "After"]);
      if (changed("file")) writeFileSync(join(row.path, "README.md"), "modified");
      if (changed("tip")) git(["update-ref", "refs/heads/" + branch, next]);
      return { repoKey: "fixture", repoRoot: pool.repo, targetBranch: "develop", selection,
        bindings: changed("binding") ? [] : [{ ...row, repoKey: "fixture", ticket: "PAP-42", branch }],
        manifest: changed("manifest") ? ["out/**"] : [], ticketStatus: () => changed("ticket") ? "implementing" : "done",
        registry: () => ({ kind: "clear", owners: changed("owner") ? [{ deployId: "d-other", paths: [pool.repo], status: "running" }] : [] }) };
    }), (e: unknown) => e instanceof PoolObservationError && e.problem === "STATE_CHANGED", change);
  }
});
