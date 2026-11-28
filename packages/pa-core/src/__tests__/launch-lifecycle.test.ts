import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getDb } from "../registry/db.js";
import { appendRegistryEvent, getDeploymentEvents, queryDeploymentStatus } from "../registry/index.js";
import { beginPiLaunchLifecycle, inspectTerminalDeployment, reconcileTerminalDeployment, terminalDeploymentReleased, type TerminalDeploymentScope } from "../registry/launch-lifecycle.js";

function fixture(run: (scope: TerminalDeploymentScope) => void): void {
  const prior = { ...process.env }, root = mkdtempSync(join(tmpdir(), "launch-lifecycle-")); closeDb();
  try {
    process.env.PA_AI_USAGE_HOME = root; process.env.PA_REGISTRY_DB = join(root, "registry.db");
    const scope = { deploymentId: "d-359001", ticket: "EX-1", repoRoot: join(root, "repo") };
    appendRegistryEvent({ deployment_id: scope.deploymentId, team: "rogue-one", mode: "rogue-one", runtime: "pi", binary: "ppa", rogue_one: true,
      invocation_channel: "cli", event: "started", timestamp: "2026-11-28T00:00:00.000Z", ticket_id: scope.ticket,
      repo_root: scope.repoRoot, repo: scope.repoRoot, worktree_root: scope.repoRoot });
    run(scope);
  } finally { closeDb(); process.env = prior; rmSync(root, { recursive: true, force: true }); }
}
function complete(s: TerminalDeploymentScope): void {
  appendRegistryEvent({ deployment_id: s.deploymentId, team: "rogue-one", event: "completed", timestamp: "2026-11-28T00:01:00.000Z", status: "failed", summary: "inert failure" });
}
test("original launcher seals no-start only after terminal publication; metadata and history survive", () => fixture(scope => {
  const owner = beginPiLaunchLifecycle(scope);
  assert.throws(() => owner.noStart());
  assert.equal(inspectTerminalDeployment(scope).outcome, "blocked");
  complete(scope); owner.noStart(); owner.noStart();
  assert.throws(() => owner.attempting());
  const before = getDeploymentEvents(scope.deploymentId), projection = queryDeploymentStatus(scope.deploymentId);
  const view = inspectTerminalDeployment(scope);
  assert.equal(view.outcome, "eligible"); assert.equal(terminalDeploymentReleased(scope), false);
  assert.equal(reconcileTerminalDeployment(scope, view.observationDigest!, () => "a".repeat(64)).outcome, "reconciled");
  assert.equal(terminalDeploymentReleased(scope), true);
  assert.deepEqual(getDeploymentEvents(scope.deploymentId), before); assert.deepEqual(queryDeploymentStatus(scope.deploymentId), projection);
  // Response loss: exact retry is idempotent and keeps the original actor audit.
  assert.equal(reconcileTerminalDeployment(scope, view.observationDigest!, () => "b".repeat(64)).outcome, "reconciled");
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM deployment_process_releases").get()!.n, 1);
}));
test("attempted spawn, interrupted prepare and legacy absent evidence never imply no-start", () => {
  fixture(scope => { const owner = beginPiLaunchLifecycle(scope); owner.attempting(); complete(scope); owner.noStart(); assert.equal(inspectTerminalDeployment(scope).outcome, "blocked"); });
  fixture(scope => { beginPiLaunchLifecycle(scope); complete(scope); assert.equal(inspectTerminalDeployment(scope).outcome, "blocked"); });
  fixture(scope => { complete(scope); assert.throws(() => beginPiLaunchLifecycle(scope)); assert.equal(inspectTerminalDeployment(scope).outcome, "blocked"); });
});
test("wrong tuple, stale CAS, failed authentication and forged release cannot settle custody", () => fixture(scope => {
  const owner = beginPiLaunchLifecycle(scope); complete(scope); owner.noStart(); const view = inspectTerminalDeployment(scope);
  for (const changed of [{ ...scope, ticket: "EX-2" }, { ...scope, repoRoot: "/wrong" }, { ...scope, deploymentId: "d-359002" }]) {
    assert.equal(inspectTerminalDeployment(changed).outcome, "blocked");
    assert.equal(reconcileTerminalDeployment(changed, view.observationDigest!, () => "a".repeat(64)).outcome, "blocked");
  }
  assert.equal(reconcileTerminalDeployment(scope, "0".repeat(64), () => "a".repeat(64)).outcome, "blocked");
  assert.equal(reconcileTerminalDeployment(scope, view.observationDigest!, () => { throw Error("unauthenticated"); }).outcome, "blocked");
  getDb().prepare("INSERT INTO deployment_process_releases VALUES (?, ?)").run(scope.deploymentId, JSON.stringify({ version: 1, observationDigest: view.observationDigest }));
  assert.equal(terminalDeploymentReleased(scope), false);
}));
test("two real native writers serialize exact reconciliation and retain one disposition", () => fixture(scope => {
  const owner = beginPiLaunchLifecycle(scope); complete(scope); owner.noStart();
  const expected = inspectTerminalDeployment(scope).observationDigest!;
  const worker = `import { reconcileTerminalDeployment } from ${JSON.stringify(new URL("../registry/launch-lifecycle.ts", import.meta.url).href)}; console.log(JSON.stringify(reconcileTerminalDeployment(${JSON.stringify(scope)}, ${JSON.stringify(expected)}, () => 'a'.repeat(64))));`;
  const coordinator = `import { spawn } from 'node:child_process'; const results = await Promise.all([1,2].map(() => new Promise((resolve,reject) => { const p = spawn(process.execPath, ['--import=tsx','--input-type=module','--eval',${JSON.stringify(worker)}], {stdio:['ignore','pipe','pipe']}); let out='',err=''; p.stdout.on('data', x => out+=x); p.stderr.on('data', x => err+=x); p.on('error',reject); p.on('close',code=>code===0 ? resolve(JSON.parse(out)) : reject(Error(err))); }))); console.log(JSON.stringify(results));`;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", coordinator], { env: process.env, encoding: "utf8", timeout: 20_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).map((r: { outcome: string }) => r.outcome), ["reconciled", "reconciled"]);
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM deployment_process_releases").get()!.n, 1);
}));
test("closed checkpoint inspection creates no missing registry sidecars", () => fixture(scope => {
  const owner = beginPiLaunchLifecycle(scope); complete(scope); owner.noStart(); closeDb();
  const root = process.env.PA_AI_USAGE_HOME!, before = readdirSync(root).sort();
  assert.equal(inspectTerminalDeployment(scope).outcome, "eligible");
  assert.deepEqual(readdirSync(root).sort(), before);
}));

test("PID evidence including live, reused or unreadable identities conflicts with no-start without any process probe", () => {
  for (const pid of [process.pid, 2147483647, -1]) fixture(scope => {
    const owner = beginPiLaunchLifecycle(scope); complete(scope); owner.noStart();
    getDb().prepare("UPDATE deployments SET pid = ? WHERE deployment_id = ?").run(pid, scope.deploymentId);
    assert.equal(inspectTerminalDeployment(scope).outcome, "blocked");
  });
});
test("corrupt/conflicting lifecycle, later metadata and duplicate starts invalidate proof", () => {
  for (const change of [
    () => getDb().prepare("UPDATE deployment_launch_lifecycle SET body = '{}' WHERE sequence = 1").run(),
    () => getDb().prepare("UPDATE deployment_launch_lifecycle SET body = 'invalid' WHERE sequence = 0").run(),
    () => getDb().prepare("UPDATE deployments SET worktree_root = '/foreign'").run(),
    () => getDb().prepare("UPDATE registry_events SET repo_root = '/foreign' WHERE event = 'started'").run(),
  ]) fixture(scope => { const owner = beginPiLaunchLifecycle(scope); complete(scope); owner.noStart(); change(); assert.equal(inspectTerminalDeployment(scope).outcome, "blocked"); });
  fixture(scope => {
    const owner = beginPiLaunchLifecycle(scope); complete(scope); owner.noStart(); const view = inspectTerminalDeployment(scope);
    assert.equal(reconcileTerminalDeployment(scope, view.observationDigest!, () => "a".repeat(64)).outcome, "reconciled");
    appendRegistryEvent({ deployment_id: scope.deploymentId, team: "rogue-one", event: "updated", timestamp: "2026-11-28T00:02:00.000Z", summary: "later change" });
    assert.equal(terminalDeploymentReleased(scope), false);
    assert.equal(reconcileTerminalDeployment(scope, view.observationDigest!, () => "a".repeat(64)).outcome, "blocked");
  });
});
