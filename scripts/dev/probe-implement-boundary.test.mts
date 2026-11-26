import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertPlainTree, boundaryExitCode, type BoundaryReport } from "./probe-implement-boundary.mts";

// Portable source tests do not execute the host-dependent proof or confer
// runtime qualification. Run verify:implement-boundary separately for effects.
function fixture(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "pap353-proof-source-"));
  try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
const report = (state: BoundaryReport["state"], unproved: readonly string[] = []): BoundaryReport => ({
  schemaVersion: "pap353-executor-investigation/v1", state, fixtureOnly: true, qualification: "not-qualified", organizerEnabled: false,
  nativeAdmissionExercised: false, installedPairExercised: false, unproved,
  host: { platform: "source-fixture", kernel: "not-observed", node: "not-observed", bubblewrap: null, move: null }, observations: [],
});

test("P0 source: setup failures cannot become behavioral reds or successful characterizations", () => {
  assert.equal(boundaryExitCode(report("setup-blocked"), false), 2);
  assert.equal(boundaryExitCode(report("setup-blocked"), true), 2);
});

test("P0 source: characterization success is not the strict boundary assertion", () => {
  assert.equal(boundaryExitCode(report("boundary-red"), false), 0);
  assert.equal(boundaryExitCode(report("boundary-red"), true), 1);
  assert.equal(boundaryExitCode(report("no-observed-violation", ["native custody"]), false), 0);
  assert.equal(boundaryExitCode(report("no-observed-violation", ["native custody"]), true), 1);
  const observation = report("no-observed-violation");
  assert.equal(boundaryExitCode(observation, true), 0);
  assert.equal(observation.qualification, "not-qualified");
  assert.equal(observation.organizerEnabled, false);
});

test("P0 source: plain physical tree permits ordinary generated files without changing bytes", () => fixture(root => {
  mkdirSync(join(root, "a")); writeFileSync(join(root, "a", "generated.txt"), "generated\n");
  assert.doesNotThrow(() => assertPlainTree(root));
  assert.equal(readFileSync(join(root, "a", "generated.txt"), "utf8"), "generated\n");
  assert.throws(() => assertPlainTree(join(root, "a", "generated.txt")), /Nonphysical root/);
  assert.throws(() => assertPlainTree("relative-root"), /Nonphysical root/);
}));

test("P0 source: pre-existing hardlink aliases are rejected regardless of declared scope spelling", () => fixture(root => {
  mkdirSync(join(root, "a")); mkdirSync(join(root, "b"));
  writeFileSync(join(root, "b", "owned.txt"), "first writer\n");
  linkSync(join(root, "b", "owned.txt"), join(root, "a", "alias.txt"));
  assert.throws(() => assertPlainTree(root), /Unsupported alias/);
  assert.equal(readFileSync(join(root, "b", "owned.txt"), "utf8"), "first writer\n");
}));

test("P0 source: symlink files, symlink directories and symlink roots are never followed", () => fixture(root => {
  const actual = join(root, "actual"), alias = join(root, "alias");
  mkdirSync(actual); writeFileSync(join(actual, "owned.txt"), "first writer\n");
  symlinkSync(actual, alias);
  assert.throws(() => assertPlainTree(alias), /Nonphysical root/);
  assert.throws(() => assertPlainTree(root), /Unsupported alias/);
  rmSync(alias); symlinkSync(join(actual, "owned.txt"), join(actual, "alias.txt"));
  assert.throws(() => assertPlainTree(root), /Unsupported alias/);
}));

test("P0 source: pathname service bridges are unsupported even on a read-only tree", async () => {
  const root = mkdtempSync(join(tmpdir(), "pap353-proof-socket-")), server = createServer();
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(join(root, "host.sock"), resolve); });
    assert.throws(() => assertPlainTree(root), /Unsupported alias/);
  } finally {
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
