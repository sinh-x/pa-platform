import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { runImplementEffectPilot } from "../implement-effect-pilot.js";

const options = { skip: process.env.PAP353_RUN_NAMESPACE_PILOT !== "1", timeout: 15_000 };
const move = (source: string, destination: string) => ({ kind: "move-file/v1", source, destination });
const barrel = (...modules: string[]) => ({ kind: "typescript-barrel/v1", modules });

function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "pap353-pilot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout"), alpha = join(checkout, "alpha"), beta = join(checkout, "beta");
  mkdirSync(alpha, { recursive: true }); mkdirSync(beta);
  writeFileSync(join(checkout, ".git"), "fixture Git metadata\n");
  writeFileSync(join(alpha, "item.ts"), "export const a = 1;\n");
  writeFileSync(join(beta, "item.ts"), "export const b = 2;\n");
  return { root, checkout, alpha, beta };
}

function snapshot(root: string): unknown {
  return readdirSync(root).sort().map(name => {
    const path = join(root, name), stat = lstatSync(path, { bigint: true });
    return [name, stat.ino, stat.mode, stat.mtimeNs, stat.ctimeNs, stat.isDirectory() ? snapshot(path) : readFileSync(path, "utf8")];
  });
}

test("PAP-353 two live read-only workers make disjoint changes in one linked Git worktree", options, async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "pap353-pilot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "canonical"), checkout = join(root, "checkout");
  const alpha = join(checkout, "alpha"), beta = join(checkout, "beta");
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["--no-optional-locks", ...args], {
    cwd, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5_000,
  }).trim();
  git(repo, "init", "--initial-branch=fixture-base");
  for (const scope of ["alpha", "beta"]) {
    mkdirSync(join(repo, scope));
    writeFileSync(join(repo, scope, "item.ts"), `export const ${scope} = 1;\n`);
  }
  git(repo, "add", "--", "alpha/item.ts", "beta/item.ts");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Fixture baseline");
  git(repo, "worktree", "add", "-b", "fixture-worker", checkout);
  const gitState = () => [
    git(checkout, "worktree", "list", "--porcelain"), git(checkout, "symbolic-ref", "HEAD"), git(repo, "show-ref"),
    readFileSync(join(repo, ".git/worktrees/checkout/index")), readFileSync(join(checkout, ".git")),
  ];
  const before = gitState();
  const result = await runImplementEffectPilot(checkout, [
    { scope: "alpha", request: move("item.ts", "moved.ts") },
    { scope: "beta", request: barrel("item") },
  ]);
  assert.equal(new Set(result.map(o => o.supervisorPid)).size, 2);
  assert.deepEqual(result.map(o => [o.scope, o.simultaneousReadyScopes, o.dispatched, o.outcome]), [
    ["alpha", 2, true, "applied"], ["beta", 2, true, "applied"],
  ]);
  assert.deepEqual(readdirSync(alpha), ["moved.ts"]);
  assert.equal(readFileSync(join(alpha, "moved.ts"), "utf8"), "export const alpha = 1;\n");
  assert.equal(readFileSync(join(beta, "index.ts"), "utf8"), "export * from './item.js';\n");
  assert.deepEqual(gitState(), before);
  assert.deepEqual(readdirSync(join(repo, "beta")), ["item.ts"]);
});

test("PAP-353 private worker channel does not confer cross-scope, compound, or delegated effects", options, async t => {
  const { checkout, alpha, beta } = fixture(t);
  const before = snapshot(checkout), events: string[] = [];
  const watched = [alpha, beta].map(directory => {
    const marker = "pilot-watch-canary";
    const seen = new Promise<void>((resolve, reject) => {
      const watcher = watch(directory, (_event, name) => { if (name === marker) resolve(); else events.push(`${directory}:${name}`); });
      watcher.once("error", reject);
      t.after(() => watcher.close());
    });
    void seen.catch(() => {});
    return { directory, marker, seen };
  });
  for (const [requestA, requestB, expected = "operation"] of [
    [move("../beta/item.ts", "item.ts"), move("item.ts", "../alpha/absent.ts")],
    [move("../beta/item.ts", "absent.ts"), move("item.ts", "../alpha/item.ts")],
    [{ ...barrel("item"), delegate: true }, { kind: "compound/v1", operations: [barrel("item"), move("../alpha/item.ts", "item.ts")] }],
    [barrel("item\n"), move("item.ts", "end.ts\n")],
    [barrel("missing"), move("missing.ts", "item.ts"), "entry"],
  ]) {
    const result = await runImplementEffectPilot(checkout, [{ scope: "alpha", request: requestA }, { scope: "beta", request: requestB }]);
    assert.deepEqual(result.map(o => [o.dispatched, o.outcome, o.denial]), [[false, "denied", expected], [false, "denied", expected]]);
  }
  assert.deepEqual(snapshot(checkout), before);
  for (const { directory, marker } of watched) writeFileSync(join(directory, marker), "watch is live\n");
  await Promise.all(watched.map(({ seen }) => seen));
  assert.deepEqual(events, []);
});

test("PAP-353 conflicting pilot waits for worker and descendant settlement before using saved bytes", options, async t => {
  const { checkout, alpha, beta } = fixture(t);
  const before = snapshot(checkout);
  const attempts = [{ scope: "alpha", request: move("item.ts", "moved.ts") }];
  const contender = [{ scope: "alpha", request: move("moved.ts", "final.ts") }];
  await assert.rejects(runImplementEffectPilot(checkout, [...attempts, ...attempts]), /conflicting write scopes/);
  const blocked: Promise<void>[] = [];
  const running = runImplementEffectPilot(checkout, attempts, effect => {
    // READY includes the live descendant. The same-scope contender must
    // not get to dispatch before or immediately after the writer's effect.
    blocked.push(assert.rejects(runImplementEffectPilot(checkout, contender), /already held/));
    assert.deepEqual(snapshot(checkout), before);
    effect();
    blocked.push(assert.rejects(runImplementEffectPilot(checkout, contender), /already held/));
    assert.deepEqual(readdirSync(alpha), ["moved.ts"]);
  });
  await assert.rejects(runImplementEffectPilot(checkout, [{ scope: "beta", request: barrel("item") }]), /already held/);
  assert.equal((await running)[0]?.outcome, "applied");
  assert.equal(blocked.length, 2);
  await Promise.all(blocked);
  assert.equal((await runImplementEffectPilot(checkout, contender))[0]?.outcome, "applied");
  assert.deepEqual(readdirSync(alpha), ["final.ts"]);
  assert.equal(readFileSync(join(alpha, "final.ts"), "utf8"), "export const a = 1;\n");
  assert.deepEqual(readdirSync(beta), ["item.ts"]);
});

test("PAP-353 worktree aliases and scope aliases are not worker grants", options, async t => {
  const { checkout, root, alpha } = fixture(t);
  const alias = join(root, "wrong", "checkout");
  mkdirSync(join(root, "wrong")); symlinkSync(checkout, alias);
  symlinkSync(alpha, join(checkout, "alias"));
  await assert.rejects(runImplementEffectPilot(alias, [{ scope: "alpha", request: barrel("item") }]), /private disposable checkout/);
  await assert.rejects(runImplementEffectPilot(checkout, [{ scope: "alias", request: barrel("item") }]), /denied: scope/);
  assert.deepEqual(readdirSync(alpha), ["item.ts"]);
});

test("PAP-353 a replacement directory does not inherit the worker's pinned scope", options, async t => {
  const { checkout, alpha } = fixture(t);
  const running = runImplementEffectPilot(checkout, [{ scope: "alpha", request: barrel("item") }]);
  // Deliberately break the trusted host fixture contract just after launch.
  // Whether detected during READY or at effect admission, neither inode may
  // receive output from this stale scope.
  const former = join(checkout, "former");
  renameSync(alpha, former);
  mkdirSync(alpha);
  writeFileSync(join(alpha, "item.ts"), "replacement input\n");
  const result = await running.catch(error => {
    assert.match(String(error), /worker channel or process identity rejected/);
    return null;
  });
  if (result) assert.deepEqual(result.map(o => [o.dispatched, o.outcome, o.denial]), [[false, "denied", "scope"]]);
  assert.deepEqual(readdirSync(former), ["item.ts"]);
  assert.deepEqual(readdirSync(alpha), ["item.ts"]);
  assert.equal(readFileSync(join(alpha, "item.ts"), "utf8"), "replacement input\n");
});

test("PAP-353 preflight cannot authorize a scope replacement at effect time", options, async t => {
  const { checkout, alpha } = fixture(t);
  const former = join(checkout, "former");
  const result = await runImplementEffectPilot(checkout, [{ scope: "alpha", request: barrel("item") }], effect => {
    // Trusted fixture seam: change topology after dispatch, before the broker writes.
    renameSync(alpha, former);
    mkdirSync(alpha);
    writeFileSync(join(alpha, "item.ts"), "replacement input\n");
    effect();
  });
  assert.deepEqual(result.map(o => [o.dispatched, o.outcome, o.denial]), [[true, "denied", "scope"]]);
  assert.deepEqual(readdirSync(former), ["item.ts"]);
  assert.deepEqual(readdirSync(alpha), ["item.ts"]);
});

test("PAP-353 loss after a persisted effect does not release pilot custody or repeat the effect", options, async t => {
  const { checkout, alpha, beta } = fixture(t);
  const beforeBeta = snapshot(beta);
  const initial = [{ scope: "alpha", request: move("item.ts", "moved.ts") }];
  await assert.rejects(runImplementEffectPilot(checkout, initial, effect => {
    effect();
    throw new Error("fixture reply lost after effect");
  }), /fixture reply lost after effect/);
  const persisted = snapshot(checkout);
  assert.equal(readFileSync(join(alpha, "moved.ts"), "utf8"), "export const a = 1;\n");
  assert.deepEqual(snapshot(beta), beforeBeta);
  await assert.rejects(runImplementEffectPilot(checkout, initial), /already held/);
  await assert.rejects(runImplementEffectPilot(checkout, [{ scope: "alpha", request: move("moved.ts", "final.ts") }]), /already held/);
  assert.deepEqual(snapshot(checkout), persisted);
});
