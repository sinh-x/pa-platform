// PAP-335 P1 investigation only. These are inert Linux/Node mechanism probes,
// not policy grants, guard integration, a production file writer or human UAT.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const linuxOnly = { skip: process.platform !== "linux" ? "Linux descriptor route required" : false };
function fixture(run) {
  const root = fs.mkdtempSync(join(tmpdir(), "pap335-binding-"));
  const backend = join(root, "backend");
  fs.mkdirSync(backend);
  for (const [directory, location] of [[root, "root"], [backend, "backend"]]) {
    fs.writeFileSync(join(directory, "test.env"), `PAP335_FIXTURE_LOCATION=${location}\n`);
  }
  try { run({ root, backend, target: join(backend, "test.env") }); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}
function consume(fd, cwd, location, form = "equals") {
  const option = form === "equals" ? ["--env-file=/proc/self/fd/3"] : ["--env-file", "/proc/self/fd/3"];
  const result = spawnSync(process.execPath, [...option, "-e",
    'require("node:assert/strict").equal(process.env.PAP335_FIXTURE_LOCATION, process.argv[1])', location], {
    cwd, env: {}, stdio: ["ignore", "pipe", "pipe", fd], timeout: 5000,
  });
  // Never dump env contents or child output, even on a failed probe.
  assert.equal(result.error, undefined, "probe child must start successfully");
  assert.equal(result.signal, null, "probe child must not time out or be signalled");
  assert.equal(result.status, 0, "child assertion identifies the intended fixture without displaying values");
  assert.equal(result.stdout.length, 0, "no fixture values on stdout");
  assert.equal(result.stderr.length, 0, "no fixture values on stderr");
}
function withDescriptor(path, run) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { run(fd); } finally { fs.closeSync(fd); }
}

test("P3 design probe: sealed snapshots withstand source and descriptor mutation while preserving Node env semantics", linuxOnly, () => {
  const result = spawnSync("python3", [fileURLToPath(new URL("./fixtures/project-sensitive-sealed-env-probe.py", import.meta.url)), process.execPath], {
    env: { PATH: process.env.PATH ?? "" }, timeout: 15000, encoding: "utf8",
  });
  assert.equal(result.error, undefined, "Linux probe requires an available Python with memfd/sealing support");
  assert.equal(result.signal, null, "mechanism probe must not time out");
  assert.equal(result.status, 0, "sealing mechanism failed; raw subprocess output withheld");
  assert.equal(result.stderr, "", "probe must not disclose child output");
  const outcome = JSON.parse(result.stdout);
  assert.equal(outcome.checks, 24);
  assert.equal(outcome.contentsDisplayed, false);
  assert.equal(outcome.productionBindingQualified, false);
});

for (const [scenario, claim] of [
  ["advisory-locks", "file and parent flock do not exclude an uncoordinated process"],
  ["exchange", "RENAME_EXCHANGE changes a replaced destination before identity can be checked"],
  ["noreplace-parent", "RENAME_NOREPLACE can publish into a displaced pinned parent"],
]) {
  test(`P1 counterexample: ${claim}`, linuxOnly, () => {
    const result = spawnSync("python3", [fileURLToPath(new URL("./fixtures/project-sensitive-namespace-probe.py", import.meta.url)), scenario], {
      env: { PATH: process.env.PATH ?? "" }, timeout: 10000, encoding: "utf8",
    });
    assert.equal(result.error, undefined, "Linux namespace probe requires Python and libc renameat2 support");
    assert.equal(result.signal, null, "namespace probe must not time out");
    assert.equal(result.status, 0, "counterexample failed; raw subprocess output withheld");
    assert.equal(result.stderr, "", "probe must not disclose child output");
    assert.deepEqual(JSON.parse(result.stdout), {
      scenario, counterexampleObserved: true, contentsDisplayed: false, productionBindingQualified: false,
    });
  });
}

test("P1 mechanism: Node consumes inherited file descriptors with both env option forms and actual cwd", linuxOnly, () => fixture(({ root, backend, target }) => {
  for (const form of ["equals", "space"]) {
    withDescriptor(target, fd => {
      consume(fd, backend, "backend", form);
      consume(fd, root, "backend", form);
    });
    withDescriptor(join(root, "test.env"), fd => consume(fd, root, "root", form));
  }
}));

test("P1 mechanism: inherited descriptor retains selected backend inode after pathname replacement", linuxOnly, () => fixture(({ root, backend, target }) => {
  withDescriptor(target, fd => {
    fs.renameSync(target, join(backend, "previous.env"));
    fs.writeFileSync(target, "PAP335_FIXTURE_LOCATION=replacement\n");
    consume(fd, root, "backend");
  });
}));

test("P1 counterexample: a regular inherited descriptor does not freeze same-inode bytes", linuxOnly, () => fixture(({ backend, target }) => {
  withDescriptor(target, fd => {
    fs.writeFileSync(target, "PAP335_FIXTURE_LOCATION=changed\n");
    consume(fd, backend, "changed");
  });
}));

test("P1 counterexample: O_NOFOLLOW does not reject pre-existing hardlinks", linuxOnly, () => fixture(({ root, target }) => {
  fs.linkSync(target, join(root, "other.env"));
  withDescriptor(target, fd => assert.equal(fs.fstatSync(fd).nlink, 2));
}));

test("P1 counterexample: pinning a parent alone can create in a displaced directory", linuxOnly, () => fixture(({ root, backend }) => {
  const fd = fs.openSync(backend, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  const displaced = join(root, "displaced");
  try {
    fs.renameSync(backend, displaced);
    fs.mkdirSync(backend);
    fs.writeFileSync(`/proc/self/fd/${fd}/created.env`, "inert proposed write\n", { flag: "wx" });
    assert.equal(fs.existsSync(join(backend, "created.env")), false);
    assert.equal(fs.existsSync(join(displaced, "created.env")), true,
      "witness: an association check after mutation cannot undo the wrong-location effect");
  } finally { fs.closeSync(fd); }
}));

test("P1 counterexample: prechecked O_NOFOLLOW write can mutate a renamed target", linuxOnly, () => fixture(({ root, backend, target }) => {
  const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW);
  const displaced = join(root, "displaced.env");
  const before = fs.fstatSync(fd);
  assert.equal(fs.lstatSync(target).ino, before.ino);
  try {
    // Deterministic competing rename after the final pre-effect check.
    fs.renameSync(target, displaced);
    fs.writeFileSync(target, "replacement must stay unchanged\n");
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, "inert proposed overwrite\n");
    assert.notEqual(fs.lstatSync(target).ino, before.ino);
    assert.equal(fs.readFileSync(displaced, "utf8"), "inert proposed overwrite\n");
    assert.equal(fs.readFileSync(target, "utf8"), "replacement must stay unchanged\n");
    assert.equal(fs.existsSync(join(backend, "test.env")), true);
  } finally { fs.closeSync(fd); }
}));
