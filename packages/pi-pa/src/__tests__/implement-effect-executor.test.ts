import assert from "node:assert/strict";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { applyOrganizerMove, executeImplementEffect, holdImplementScope, ImplementEffectDenied, observeOrganizerMove, type HeldImplementScope } from "../implement-effect-executor.js";

const linux = { skip: process.platform !== "linux" };
const move = (source: string, destination: string) => ({ kind: "move-file/v1", source, destination });
const barrel = (...modules: string[]) => ({ kind: "typescript-barrel/v1", modules });

function identity(path: string) {
  const { dev, ino } = statSync(path, { bigint: true });
  return { device: dev, inode: ino };
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "pap353-typed-effects-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = join(root, "worktree"), a = join(worktree, "alpha"), b = join(worktree, "beta");
  mkdirSync(a, { recursive: true }); mkdirSync(b);
  writeFileSync(join(worktree, ".git"), "untouched fixture metadata\n");
  writeFileSync(join(a, "keep.ts"), "export const first = 1;\n");
  writeFileSync(join(a, "second.ts"), "export const second = 2;\n");
  writeFileSync(join(b, "keep.ts"), "export const other = 3;\n");
  const scope: HeldImplementScope = {
    worktree: { path: worktree, ...identity(worktree) },
    directory: { name: "alpha", ...identity(a) },
  };
  return { root, a, b, worktree, scope };
}

function snapshot(directory: string) {
  return readdirSync(directory).sort().map(name => {
    const path = join(directory, name), stat = lstatSync(path, { bigint: true });
    return { name, ino: stat.ino, mode: stat.mode, nlink: stat.nlink, size: stat.size,
      mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, content: stat.isFile() ? readFileSync(path, "utf8") : null };
  });
}

function assertDenied(run: () => void, code: ImplementEffectDenied["code"]) {
  assert.throws(run, error => error instanceof ImplementEffectDenied && error.code === code);
}

test("PAP-353 bounded same-scope moves rename a file in the original directory", linux, t => {
  const { a, b, scope, worktree } = fixture(t);
  const before = snapshot(b), original = identity(join(a, "keep.ts"));
  executeImplementEffect(scope, move("keep.ts", "renamed.ts"));
  assert.deepEqual(identity(join(a, "renamed.ts")), original);
  assert.throws(() => lstatSync(join(a, "keep.ts")), { code: "ENOENT" });
  executeImplementEffect(scope, move("renamed.ts", "second.ts"));
  assert.deepEqual(identity(join(a, "second.ts")), original);
  assert.equal(readFileSync(join(a, "second.ts"), "utf8"), "export const first = 1;\n");
  assert.deepEqual(snapshot(b), before);
  assert.equal(readFileSync(join(worktree, ".git"), "utf8"), "untouched fixture metadata\n");
});

test("PAP-353 built-in generator creates and replaces a useful barrel in place", linux, t => {
  const { a, b, scope } = fixture(t);
  const before = snapshot(b);
  const output = join(a, "index.ts");
  executeImplementEffect(scope, barrel("second", "keep"));
  assert.equal(readFileSync(output, "utf8"), "export * from './keep.js';\nexport * from './second.js';\n");
  chmodSync(output, 0o640);
  executeImplementEffect(scope, barrel("second"));
  assert.equal(readFileSync(output, "utf8"), "export * from './second.js';\n");
  assert.equal(statSync(output).mode & 0o777, 0o640);
  assert.deepEqual(readdirSync(a).sort(), ["index.ts", "keep.ts", "second.ts"]);
  assert.deepEqual(snapshot(b), before);
});

test("PAP-353 invalid operations produce no endpoint or namespace events", { ...linux, timeout: 5000 }, async t => {
  const { a, b, scope, worktree } = fixture(t);
  const requests: [unknown, ImplementEffectDenied["code"]][] = [
    [move("../beta/keep.ts", "keep.ts"), "operation"], [move("../beta/keep.ts", "absent.ts"), "operation"],
    [move("keep.ts", "../beta/keep.ts"), "operation"], [move("keep.ts", "../beta/absent.ts"), "operation"],
    [move(join(b, "keep.ts"), "keep.ts"), "operation"], [move("keep.ts", ".git"), "operation"],
    [move("keep.ts", "keep.ts"), "operation"], [move("absent.ts", "keep.ts"), "entry"],
    [{ kind: "delegate/v1" }, "operation"], [{ ...barrel("keep"), delegate: {} }, "operation"],
    [{ ...move("keep.ts", "absent.ts"), effects: [] }, "operation"],
    [barrel("keep", "missing"), "entry"], [barrel("keep", "../beta/keep"), "operation"],
    [barrel("keep", "KEEP"), "operation"], [barrel("Index"), "operation"], [barrel(), "operation"],
  ];
  const events: string[] = [];
  const watches = [a, b, worktree].map(path => {
    const marker = `monitor-${path === a ? "a" : path === b ? "b" : "root"}`;
    let watcher: ReturnType<typeof watch>;
    const seen = new Promise<void>((resolve, reject) => {
      watcher = watch(path, (_event, name) => {
        if (name === marker) resolve();
        else events.push(`${path}:${name}`);
      });
      watcher.once("error", reject);
    });
    t.after(() => watcher.close());
    return { path, marker, seen };
  });
  const before = [snapshot(a), snapshot(b), snapshot(worktree)];
  for (const [request, code] of requests) assertDenied(() => executeImplementEffect(scope, request), code);
  assert.deepEqual([snapshot(a), snapshot(b), snapshot(worktree)], before);
  // Canary after all calls proves these watches actually saw namespace events;
  // event ordering on each watch drains earlier events before its canary.
  for (const { path, marker } of watches) writeFileSync(join(path, marker), "watch is live\n");
  await Promise.all(watches.map(({ seen }) => seen));
  assert.deepEqual(events, []);
});

test("PAP-353 aliases and non-file operands are refused before effects", linux, t => {
  const { a, b, scope } = fixture(t);
  symlinkSync(join(b, "keep.ts"), join(a, "linked.ts"));
  linkSync(join(b, "keep.ts"), join(a, "shared.ts"));
  mkdirSync(join(a, "directory.ts"));
  symlinkSync(join(b, "keep.ts"), join(a, "index.ts"));
  const before = [snapshot(a), snapshot(b)];
  for (const request of [move("linked.ts", "keep.ts"), move("keep.ts", "linked.ts"), move("shared.ts", "keep.ts"),
    move("keep.ts", "shared.ts"), move("directory.ts", "keep.ts"), move("keep.ts", "directory.ts"),
    barrel("linked"), barrel("shared"), barrel("directory"), barrel("keep")]) {
    assertDenied(() => executeImplementEffect(scope, request), "entry");
  }
  assert.deepEqual([snapshot(a), snapshot(b)], before);
});

test("PAP-353 worktree and directory identities must match without following aliases", linux, t => {
  const { a, b, root, scope, worktree } = fixture(t);
  const alias = join(root, "alias");
  symlinkSync(worktree, alias);
  const before = [snapshot(a), snapshot(b)];
  assertDenied(() => executeImplementEffect({ ...scope, worktree: { ...scope.worktree, path: alias } }, barrel("keep")), "worktree");
  assertDenied(() => executeImplementEffect({ ...scope, worktree: { ...scope.worktree, inode: scope.worktree.inode + 1n } }, barrel("keep")), "worktree");
  assertDenied(() => executeImplementEffect({ ...scope, directory: { ...scope.directory, name: "beta" } }, barrel("keep")), "scope");
  assertDenied(() => executeImplementEffect({ ...scope, directory: { ...scope.directory, name: ".git" } }, barrel("keep")), "scope");
  renameSync(a, join(worktree, "previous"));
  symlinkSync(b, a);
  assertDenied(() => executeImplementEffect(scope, barrel("keep")), "scope");
  assert.deepEqual([snapshot(join(worktree, "previous")), snapshot(b)], before);
});

test("PAP-353 exclusive move primitive verifies both pinned endpoint versions", linux, t => {
  const { a, b, worktree } = fixture(t);
  const source = holdImplementScope(worktree, "alpha"), destination = holdImplementScope(worktree, "beta");
  t.after(() => { source.close(); destination.close(); });
  const observe = () => observeOrganizerMove(source.scope, "keep.ts", destination.scope, "keep.ts");
  const before = observe();
  const foreign = [...snapshot(b)];
  assertDenied(() => applyOrganizerMove(source.scope, "keep.ts", destination.scope, "../alpha/keep.ts", before), "operation");
  assert.deepEqual(snapshot(b), foreign);
  writeFileSync(join(b, "keep.ts"), "changed by fixture\n");
  assertDenied(() => applyOrganizerMove(source.scope, "keep.ts", destination.scope, "keep.ts", before), "entry");
  assert.equal(readFileSync(join(a, "keep.ts"), "utf8"), "export const first = 1;\n");
  const current = observe();
  applyOrganizerMove(source.scope, "keep.ts", destination.scope, "keep.ts", current);
  assert.deepEqual(observe(), { source: null, destination: current.source });
  assert.deepEqual(readdirSync(a), ["second.ts"]);
  assert.equal(readFileSync(join(worktree, ".git"), "utf8"), "untouched fixture metadata\n");
});
