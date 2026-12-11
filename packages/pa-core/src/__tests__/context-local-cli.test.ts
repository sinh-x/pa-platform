import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { runContextCommand } from "../cli/commands/context.js";

function fixture(t: { after(fn: () => void): void }) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pa-local-context-")));
  const oldDir = process.cwd(), deployment = process.env["PA_DEPLOYMENT_ID"];
  t.after(() => {
    process.chdir(oldDir);
    if (deployment === undefined) delete process.env["PA_DEPLOYMENT_ID"]; else process.env["PA_DEPLOYMENT_ID"] = deployment;
    rmSync(cwd, { recursive: true, force: true });
  });
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
  git("init", "--initial-branch=local-main");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "fixture");
  process.chdir(cwd);
  delete process.env["PA_DEPLOYMENT_ID"];
  const invoke = async (args: string[], input = "") => {
    const out: string[] = [], err: string[] = [];
    const code = await runContextCommand(args, { stdout: s => { out.push(s); }, stderr: s => { err.push(s); } }, "cpa", Readable.from([input]));
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { cwd, invoke };
}

test("plain local Git context does not require a registered repo or deployment", async t => {
  const f = fixture(t);
  const result = await f.invoke(["--view", "git", "--json"]);
  assert.equal(result.code, 0, result.err);
  const parsed = JSON.parse(result.out);
  assert.deepEqual(Object.keys(parsed), ["scope", "cwd", "gitComparison"]);
  assert.equal(parsed.scope, "local");
  assert.equal(parsed.cwd, f.cwd);
  assert.equal(parsed.gitComparison.status, "ready");
  assert.equal(parsed.gitComparison.snapshot.activeBranch, "local-main");
  assert.equal(parsed.gitComparison.snapshot.referenceSource, "current");
  process.env["PA_DEPLOYMENT_ID"] = "d-unknown";
  assert.match((await f.invoke(["--view", "git", "--local"])).out, /Path: .*\n.*ready\nActive: local-main/i);
  const conflict = await f.invoke(["--view", "git", "--local", "--deployment", "d-unknown"]);
  assert.equal(conflict.code, 1);
  assert.match(conflict.err, /Local Git context not opened:[\s\S]+Resume Action:/);
});

test("Claude's opt-in status line shows local Git without inventing PA metadata", async t => {
  const f = fixture(t);
  const result = await f.invoke(["--statusline"], JSON.stringify({ workspace: { current_dir: f.cwd }, model: { display_name: "Fixture" }, context_window: { used_percentage: 21 } }));
  assert.equal(result.code, 0);
  assert.equal(result.err, "");
  assert.match(result.out, /local-main > Fixture > ctx 21%/);
  assert.match(result.out, /PA:unavailable.*git:local-main/);
  assert.doesNotMatch(result.out, /ticket:|todo:/);
  const invalid = await f.invoke(["--statusline"], '{"cwd":"relative"}');
  assert.deepEqual(invalid, { code: 0, out: "PA:unavailable", err: "" });
});
