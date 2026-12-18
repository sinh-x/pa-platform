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
  const oldDir = process.cwd(), deployment = process.env["PA_DEPLOYMENT_ID"], tracked = process.env["PA_TRACK_ONLY"];
  t.after(() => {
    process.chdir(oldDir);
    if (deployment === undefined) delete process.env["PA_DEPLOYMENT_ID"]; else process.env["PA_DEPLOYMENT_ID"] = deployment;
    if (tracked === undefined) delete process.env["PA_TRACK_ONLY"]; else process.env["PA_TRACK_ONLY"] = tracked;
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
  const previous = process.env;
  process.env = { ...previous, HOME: f.cwd, PA_PLATFORM_CONFIG: f.cwd, PA_PLATFORM_HOME: f.cwd };
  t.after(() => { process.env = previous; });
  const prior = process.env["NO_COLOR"];
  process.env["NO_COLOR"] = "1";
  t.after(() => { if (prior === undefined) delete process.env["NO_COLOR"]; else process.env["NO_COLOR"] = prior; });
  const result = await f.invoke(["--statusline"], JSON.stringify({ workspace: { current_dir: f.cwd }, model: { display_name: "Fixture" }, context_window: { used_percentage: 21 } }));
  assert.equal(result.code, 0);
  assert.equal(result.err, "");
  assert.match(result.out, /^Fixture effort \? · .* · local-main · .*ctx 21%/);
  assert.match(result.out, /comparison \?/);
  assert.match(result.out.split("\n")[1] ?? "", /^PA unavailable · C \? · L clean$/);
  assert.doesNotMatch(result.out, /ticket|Tasks|No task/);
  const invalid = await f.invoke(["--statusline"], '{"cwd":"relative"}');
  assert.equal(invalid.code, 0);
  assert.equal(invalid.err, "");
  assert.match(invalid.out.split("\n")[1] ?? "", /^PA unavailable( · |$)/);
});

test("tracked Claude has a local status line even without a verified deployment location", async t => {
  const f = fixture(t);
  process.env["PA_DEPLOYMENT_ID"] = "d-00a91e";
  process.env["PA_TRACK_ONLY"] = "1";
  const prior = process.env["NO_COLOR"];
  process.env["NO_COLOR"] = "1";
  t.after(() => { if (prior === undefined) delete process.env["NO_COLOR"]; else process.env["NO_COLOR"] = prior; });
  const input = JSON.stringify({ cwd: f.cwd, model: { display_name: "Fixture" } });
  const automatic = await f.invoke(["--statusline"], input);
  assert.match(automatic.out, /^Fixture effort \? · .* · local-main/);
  // Launch identity shows; the unverified ticket is unknown, not none, and a tracked launch without tasks hides them.
  assert.match(automatic.out.split("\n")[1] ?? "", /^d-00a91e · ticket \?/);
  assert.doesNotMatch(automatic.out, /<>|Tasks|No task/);
  const explicit = await f.invoke(["--statusline", "--deployment", "d-00a91e"], input);
  assert.equal(explicit.code, 0);
  assert.equal(explicit.err, "");
  assert.match(explicit.out.split("\n")[1] ?? "", /^PA unavailable( · L \?)?$/);
});
