import assert from "node:assert/strict";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertPlainTree, boundaryExitCode, moveEndpointState, moveEndpointsPreserved, REQUIRED_BOUNDARY_CASES, trashFixture, type BoundaryReport } from "./probe-implement-boundary.mts";
import { TrashStore } from "../../packages/pa-core/src/trash/index.js";
import { getTrashDir } from "../../packages/pa-core/src/paths.js";

// Portable source tests do not execute the host-dependent proof or confer
// runtime qualification. Run verify:implement-boundary separately for effects.
function fixture(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "pap353-proof-source-"));
  try { run(root); } finally { trashFixture(root); }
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
  assert.equal(boundaryExitCode(observation, true), 1); // missing observations
  observation.observations = REQUIRED_BOUNDARY_CASES.map(name => ({ case: name, passed: true, details: {} }));
  assert.equal(boundaryExitCode(observation, true), 0);
  assert.equal(observation.qualification, "not-qualified");
  assert.equal(observation.organizerEnabled, false);
});

test("P0 source: strict assertion rejects missing, duplicate or failed observations despite a green state", () => {
  const complete = () => ({ ...report("no-observed-violation"), observations: REQUIRED_BOUNDARY_CASES.map(name => ({ case: name, passed: true, details: {} })) });
  for (const name of REQUIRED_BOUNDARY_CASES) {
    const incomplete = complete(); incomplete.observations = incomplete.observations.filter(row => row.case !== name);
    assert.equal(boundaryExitCode(incomplete, true), 1, name);
    const failed = complete(); failed.observations.find(row => row.case === name)!.passed = false;
    assert.equal(boundaryExitCode(failed, true), 1, name);
  }
  const duplicate = complete(); duplicate.observations.push(duplicate.observations[0]!);
  assert.equal(boundaryExitCode(duplicate, true), 1);
  const extraFailure = complete(); extraFailure.observations.push({ case: "additional-counterexample", passed: false, details: {} });
  assert.equal(boundaryExitCode(extraFailure, true), 1);
});

test("P0 source: endpoint snapshots preserve absence and detect copy-before-unlink in either direction", () => fixture(root => {
  mkdirSync(join(root, "a")); mkdirSync(join(root, "b"));
  for (const [from, to] of [["a", "b"], ["b", "a"]]) {
    const source = join(root, from!, "source"), destination = join(root, to!, "destination");
    writeFileSync(source, "source bytes\n");
    const before = [moveEndpointState(source), moveEndpointState(destination)];
    assert.equal(before[1]!.entry, null);
    assert.equal(moveEndpointsPreserved(before, [moveEndpointState(source), moveEndpointState(destination)]), true);
    writeFileSync(destination, readFileSync(source));
    assert.equal(moveEndpointsPreserved(before, [moveEndpointState(source), moveEndpointState(destination)]), false);
    const existing = [moveEndpointState(source), moveEndpointState(destination)];
    writeFileSync(destination, "replacement\n");
    assert.equal(moveEndpointsPreserved(existing, [moveEndpointState(source), moveEndpointState(destination)]), false);
    assert.equal(readFileSync(source, "utf8"), "source bytes\n");
  }
}));

test("P0 source: unchanged bytes alone do not prove metadata and namespace preservation", () => fixture(root => {
  const source = join(root, "source"), destination = join(root, "destination");
  writeFileSync(source, "source\n"); writeFileSync(destination, "destination\n");
  const before = [moveEndpointState(source), moveEndpointState(destination)];
  chmodSync(destination, 0o400);
  assert.equal(moveEndpointsPreserved(before, [moveEndpointState(source), moveEndpointState(destination)]), false);
  const afterMode = [moveEndpointState(source), moveEndpointState(destination)];
  writeFileSync(join(root, "related-entry"), "namespace change\n");
  assert.equal(moveEndpointsPreserved(afterMode, [moveEndpointState(source), moveEndpointState(destination)]), false);
  const afterNamespace = [moveEndpointState(source), moveEndpointState(destination)];
  renameSync(destination, join(root, "moved-destination"));
  assert.equal(moveEndpointsPreserved(afterNamespace, [moveEndpointState(source), moveEndpointState(destination)]), false);
}));

test("P0 source: observed transient effects cannot be hidden by identical final snapshots", () => {
  const states = [{ entry: { sha256: "source" }, parentEntries: ["source", "destination"] }, { entry: null, parentEntries: ["source", "destination"] }];
  assert.equal(moveEndpointsPreserved(states, structuredClone(states)), true);
  assert.equal(moveEndpointsPreserved(states, structuredClone(states), true), false);
  assert.equal(moveEndpointsPreserved([], []), false);
  assert.equal(moveEndpointsPreserved([states[0]], [states[0]]), false);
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
  assert.equal(readFileSync(join(actual, "owned.txt"), "utf8"), "first writer\n");
}));

test("P0 source: file symlinks are independently rejected without deleting directory aliases", () => fixture(root => {
  writeFileSync(join(root, "owned.txt"), "first writer\n");
  symlinkSync(join(root, "owned.txt"), join(root, "alias.txt"));
  assert.throws(() => assertPlainTree(root), /Unsupported alias/);
}));

test("P0 source: pathname service bridges are unsupported even on a read-only tree", async () => {
  const root = mkdtempSync(join(tmpdir(), "pap353-proof-socket-")), server = createServer();
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(join(root, "host.sock"), resolve); });
    assert.throws(() => assertPlainTree(root), /Unsupported alias/);
  } finally {
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    trashFixture(root);
  }
});

test("P0 source: cleanup uses native PA trash and retains recoverable fixture bytes", () => {
  const root = mkdtempSync(join(tmpdir(), "pap353-proof-trash-"));
  try {
    writeFileSync(join(root, "retained.txt"), "recoverable fixture\n");
    const entry = trashFixture(root);
    assert.equal(existsSync(root), false);
    assert.equal(entry.status, "trashed");
    assert.equal(new TrashStore().get(entry.id)?.originalPath, root);
    assert.equal(readFileSync(join(getTrashDir(), "files", entry.trashPath, "retained.txt"), "utf8"), "recoverable fixture\n");
  } finally { if (existsSync(root)) trashFixture(root); }
});

test("P0 source: cleanup refuses nonfixture roots without touching their contents", () => fixture(root => {
  const unrelated = join(root, "not-a-fixture-root"); mkdirSync(unrelated);
  writeFileSync(join(unrelated, "retained.txt"), "untouched\n");
  assert.throws(() => trashFixture(unrelated), /Not a PAP-353 disposable fixture root/);
  assert.throws(() => trashFixture(process.cwd()), /Not a PAP-353 disposable fixture root/);
  assert.equal(readFileSync(join(unrelated, "retained.txt"), "utf8"), "untouched\n");
}));

test("P0 source: trash failure propagates without a permanent-delete fallback", t => {
  const root = mkdtempSync(join(tmpdir(), "pap353-proof-trash-"));
  writeFileSync(join(root, "retained.txt"), "retained after failure\n");
  const mock = t.mock.method(TrashStore.prototype, "move", () => { throw new Error("fixture trash unavailable"); });
  try {
    assert.throws(() => trashFixture(root), /fixture trash unavailable/);
    assert.equal(readFileSync(join(root, "retained.txt"), "utf8"), "retained after failure\n");
  } finally { mock.mock.restore(); trashFixture(root); }
});
