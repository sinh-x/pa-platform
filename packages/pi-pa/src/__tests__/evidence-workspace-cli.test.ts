import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { workspaceFixture } from "./evidence-workspace-fixture.js";

const entry = fileURLToPath(new URL("../cli.ts", import.meta.url));
const tsx = import.meta.resolve("tsx");

test("absolute-workspace configuration never turns the legacy CLI into a path reader", t => {
  const f = workspaceFixture(t, "absolute");
  const result = spawnSync(process.execPath, ["--import", tsx, entry, "evidence-workspace", "check"],
    { cwd: f.roots.alpha, env: { ...f.env, NO_COLOR: "1" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^Evidence workspace not verified\./);
  assert.ok(!result.stderr.includes(f.shared));
});

test("headless PPA dispatch keeps checkout, ticket, destination and raw errors out of both streams", t => {
  const f = workspaceFixture(t);
  const a = f.linked("alpha", "ALP-1");
  const treehouse = join(f.dir, "treehouse-fixture");
  const row = { path: a.worktree, status: "leased", lease_id: a.lease.leaseId, lease_holder: a.lease.leaseHolder };
  writeFileSync(treehouse, `#!/usr/bin/env node\nconst args = process.argv.slice(2).join(' ');\nif (args === '--version') console.log('v3.1.3');\nelse if (args === 'status --json') console.log(${JSON.stringify(JSON.stringify([row]))});\nelse process.exit(92);\n`, { mode: 0o700 });
  function command(cwd: string, ...args: string[]) {
    const result = spawnSync(process.execPath, ["--import", tsx, entry, "evidence-workspace", ...args],
      { cwd, env: { ...f.env, NO_COLOR: "1", PA_TREEHOUSE_BINARY: treehouse }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
    const capture = result.stdout + result.stderr;
    for (const value of [f.dir, "private-canary", "checkout-alpha", "ALP-1", "fixture-lease", "pa:alpha"]) assert.ok(!capture.includes(value));
    return result;
  }
  for (const [cwd, args] of [[f.roots.alpha, ["check"]], [f.roots.beta, ["check"]], [a.worktree, ["check", "--ticket", "ALP-1"]]] as const) {
    const ok = command(cwd, ...args);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stderr, "");
    assert.match(ok.stdout, /^Evidence workspace assignment verified/);
  }
  function blocked(cwd: string, expected: number, ...args: string[]) {
    const result = command(cwd, ...args);
    assert.equal(result.status, expected);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.length <= 2000);
    assert.match(result.stderr, /^Evidence workspace not verified\./);
    assert.deepEqual(result.stderr.match(/^(Condition|Source|Reason|Correction|Resume Action):/gm), ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"]);
    return result.stderr;
  }
  assert.match(blocked(f.roots.delta, 1, "check"), /no named workspace assignment/);
  assert.match(blocked(a.worktree, 1, "check", "--ticket", "BET-1"), /same live lease/);
  for (const args of [["open"], ["check", "--print-path"], ["check", "--repo", f.roots.alpha], ["check", "--ticket", "ALP-1", "--json"]]) blocked(f.roots.alpha, 2, ...args);
  const help = command(f.roots.alpha, "--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /verify.*without printing a path/i);
  mkdirSync(join(f.roots.alpha, ".local"));
  writeFileSync(join(f.roots.alpha, ".local/project-workspace.json"), f.shared);
  assert.match(blocked(f.roots.alpha, 1, "check"), /legacy marker is still present/);
  writeFileSync(treehouse, `#!/usr/bin/env node\nconsole.error(${JSON.stringify(f.shared)}); process.exit(91);\n`);
  blocked(a.worktree, 1, "check", "--ticket", "ALP-1");
});
