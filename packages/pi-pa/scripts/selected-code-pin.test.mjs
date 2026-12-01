import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pinSelectedCode } from "../runtime/selected-code-pin.mjs";

function fixture(run) {
  const dir = fs.mkdtempSync(join(tmpdir(), "selected-code-pin-"));
  const path = join(fs.realpathSync(dir), "code.mjs"), alias = `${path}.alias`;
  fs.writeFileSync(path, "inert code bytes\n", { mode: 0o444 });
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = () => fs.fstatSync(fd, { bigint: true });
    const before = stat();
    run({ path, alias, before, stat, check: pinSelectedCode(fd, path, before) });
  } finally { fs.closeSync(fd); fs.rmSync(dir, { recursive: true, force: true }); }
}

test("PAP-371: unchanged pinned code survives real link addition and removal", { skip: process.platform !== "linux" }, () => fixture(f => {
  fs.linkSync(f.path, f.alias);
  assert.equal(f.stat().nlink, f.before.nlink + 1n);
  f.check();
  fs.unlinkSync(f.alias);
  assert.equal(f.stat().nlink, f.before.nlink);
  f.check();
  f.check();
}));

test("PAP-371: same-length byte drift with restored mtime is not link maintenance", { skip: process.platform !== "linux" }, () => fixture(f => {
  // Use a timestamp exactly representable by utimes, including on restore.
  const seconds = 1700000000;
  fs.utimesSync(f.path, seconds, seconds);
  const fd = fs.openSync(f.path, "r");
  try {
    const before = fs.fstatSync(fd, { bigint: true }), check = pinSelectedCode(fd, f.path, before);
    fs.chmodSync(f.path, 0o644);
    fs.writeFileSync(f.path, "other code bytes\n");
    fs.chmodSync(f.path, 0o444);
    fs.utimesSync(f.path, seconds, seconds);
    fs.linkSync(f.path, f.alias);
    const now = fs.fstatSync(fd, { bigint: true });
    for (const key of ["size", "mtimeNs", "mode", "ino"]) assert.equal(now[key], before[key]);
    assert.throws(check, /changed during revalidation/);
    assert.throws(check, /changed during revalidation/, "a failed check must not rebaseline the pin");
  } finally { fs.closeSync(fd); }
}));

test("PAP-371: identical bytes at a replacement path and changed mode still fail", { skip: process.platform !== "linux" }, () => {
  fixture(f => {
    fs.renameSync(f.path, f.alias);
    fs.copyFileSync(f.alias, f.path);
    assert.throws(f.check, /association changed/);
  });
  fixture(f => {
    fs.chmodSync(f.path, 0o644);
    assert.throws(f.check, /identity changed/);
  });
});
