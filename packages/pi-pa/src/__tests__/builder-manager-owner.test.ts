import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BuilderManagerOwner, ManagerOwnerError, sampleManagerActor } from "../builder-manager-owner.js";
import { managerDiagnostic, prepareBuilderManagerLaunch, protectedPiUnavailable } from "../builder-manager.js";

const fixture = (t: TestContext) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pa-manager-owner-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", "-b", "develop", root]);
  return { repoKey: "fixture", repoRoot: root, gitCommonDir: join(root, ".git"), ticket: "FIX-1" };
};
const belongs = (state: string) => (error: unknown) => error instanceof ManagerOwnerError && error.state === state;
const actor = (deployment: string) => sampleManagerActor(deployment, "fixture-session", process.pid);

test("one winner per observed generation; superseded original reply cannot regrant coordination", t => {
  const key = fixture(t);
  const a = actor("d-100000"), b = actor("d-200000"), c = actor("d-300000");
  const states = new Map([[a.deploymentId, "live"], [b.deploymentId, "live"], [c.deploymentId, "live"]] as Array<[string, "live" | "unknown" | "dead"]>);
  const observe = (value: typeof a) => states.get(value.deploymentId) ?? "unknown";
  const owner = new BuilderManagerOwner(key, observe);
  const other = new BuilderManagerOwner(key, observe);
  const first = owner.expected();
  assert.equal(first, null);
  assert.equal(owner.status().state, "unbound");
  const original = owner.acquire(a, first, () => {});
  assert.equal(owner.status(a).state, "bound-to-caller");
  assert.equal(other.status(b).state, "live-contention");
  assert.equal(owner.release(a, original.generation), false);
  assert.throws(() => other.expected(), belongs("live-contention"));
  assert.deepEqual(owner.acquire(a, first, () => assert.fail("replayed admission")), original);
  states.set(a.deploymentId, "unknown");
  assert.equal(owner.status(a).state, "unknown");
  assert.throws(() => other.acquire(b, original.generation, () => assert.fail("unknown launch")), belongs("unknown"));
  states.set(a.deploymentId, "dead");
  const observedA = owner.expected();
  assert.equal(other.expected(), observedA);
  const successor = other.acquire(b, observedA, () => {});
  assert.notEqual(successor.generation, original.generation);
  assert.throws(() => owner.acquire(c, observedA, () => assert.fail("competing launch")), belongs("changed"));
  assert.deepEqual(owner.acquire(a, first, () => assert.fail("replayed admission")), { generation: original.generation, current: false });
  assert.throws(() => owner.assertCurrent(a, original.generation), belongs("changed"));
  assert.equal(owner.release(a, original.generation), false);
  other.assertCurrent(b, successor.generation);
  assert.equal(JSON.stringify(other.status()).includes("pid"), false);
  assert.equal(JSON.stringify(other.status()).includes(successor.generation), false);
  assert.equal(new BuilderManagerOwner({ ...key, ticket: "FIX-2" }, observe).status().state, "unbound");
});

test("real same-scope ESRCH permits release, corrupt chain holds and status does not mutate", async t => {
  const key = fixture(t), owner = new BuilderManagerOwner(key);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exit = once(child, "exit");
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  await once(child, "spawn");
  const a = sampleManagerActor("d-400000", "fixture-session", child.pid!);
  const original = owner.acquire(a, owner.expected(), () => {});
  assert.equal(owner.status().state, "live-contention");
  child.kill(); await exit;
  assert.equal(owner.status().state, "proven-stale");
  assert.equal(owner.release(a, original.generation), true);
  assert.equal(owner.release(a, original.generation), true);
  assert.equal(owner.status().state, "unbound");
  const storeRoot = join(key.gitCommonDir, "pa-builder-managers");
  const dir = join(storeRoot, readdirSync(storeRoot)[0]!);
  const file = join(dir, readdirSync(dir).sort()[0]!);
  writeFileSync(file, "{corrupt}\n");
  assert.equal(owner.status().state, "unknown");
  assert.throws(() => owner.acquire(actor("d-500000"), original.generation, () => assert.fail("corrupt launch")));
  assert.equal(readFileSync(file, "utf8"), "{corrupt}\n");
  assert.equal(readdirSync(dir).length, 2);
});

test("system Pi refuses protected launch without overriding invalid requests", () => {
  const request = { team: "builder", mode: "manager", ticket: "PAP-448", objective: "secret".repeat(2001) };
  assert.throws(() => prepareBuilderManagerLaunch(request, true), { message: protectedPiUnavailable("manager") });
  assert.throws(() => prepareBuilderManagerLaunch(request, false), { message: managerDiagnostic("launch") });
  assert.throws(() => prepareBuilderManagerLaunch({ ...request, background: true }, true), { message: managerDiagnostic("launch") });
  const hostile = { ...request, get mode(): string { throw new Error("secret"); } };
  assert.throws(() => prepareBuilderManagerLaunch(hostile, true), { message: managerDiagnostic("launch") });
  for (const route of ["manager", "phase", "delegate"] as const) {
    const text = protectedPiUnavailable(route);
    assert.match(text, /unavailable on system Pi/);
    assert.match(text, /private host proof/);
    assert.doesNotMatch(text, /secret|PATH|bundled|canonical develop/);
    assert.ok(text.length <= 2000);
    for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action", "Impact", "Actor", "New approval", "Prerequisite"])
      assert.equal(text.split(label + ":").length, 2);
  }
});

test("Manager diagnostics convey the outcome, owning check and safe next action", () => {
  for (const state of ["launch", "unknown", "changed", "live-contention"] as const) {
    const diagnostic = managerDiagnostic(state);
    assert.match(diagnostic, /^Builder Manager coordination was not admitted\./);
    for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(diagnostic.split(`${label}:`).length, 2);
    for (const action of ["Impact", "Actor", "New approval", "Prerequisite"]) assert.ok(diagnostic.includes(`${action}:`));
    assert.ok(diagnostic.length <= 2000);
    assert.doesNotMatch(diagnostic, /\u001b|force.unlock/);
  }
});
