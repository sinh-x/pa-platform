import { runRegistryCommand } from "../cli/commands/registry.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { observeTrackedCheckout } from "../deploy/tracked-checkout.js";
import { PA_HEADLESS_SUPERVISOR_ENV, runTrackedSession, type TrackedRuntime } from "../deploy/tracked-run.js";
import { queryDeploymentStatus } from "../registry/index.js";
import { RegistryReadError } from "../registry/db.js";
import type { DeploymentStatus } from "../types.js";
import { builderFixture, clearPaEnvironment } from "./builder-session-fixture.js";

clearPaEnvironment();

test("launch observations distinguish checkout types; a missing or stalled Git returns unknown", () => {
  const f = builderFixture();
  try {
    assert.deepEqual(observeTrackedCheckout(f.repo, process.env), { kind: "primary checkout", checkoutRoot: f.repo, primaryRoot: f.repo, branch: "develop" });
    assert.deepEqual(observeTrackedCheckout(f.checkout, process.env), { kind: "linked worktree", checkoutRoot: f.checkout, primaryRoot: f.repo, branch: "detached HEAD" });
    assert.equal(observeTrackedCheckout(f.dir, process.env).kind, "not a Git repository");
    assert.equal(observeTrackedCheckout(f.repo, { PATH: f.dir }).kind, "unknown");
    writeFileSync(join(f.dir, "git"), "#!/bin/sh\nexec sleep 20\n", { mode: 0o755 });
    const started = Date.now();
    assert.equal(observeTrackedCheckout(f.repo, { PATH: `${f.dir}:${process.env.PATH}` }).kind, "unknown");
    assert.ok(Date.now() - started < 3000);
  } finally { f.cleanup(); }
});

test("the selected mode's ticket rule runs before worktree selection, registry, primer or child", async () => {
  const f = builderFixture();
  const teams = join(f.dir, "teams");
  process.env.PA_PLATFORM_TEAMS = teams;
  try {
    mkdirSync(teams);
    writeFileSync(join(teams, "sample.yaml"), JSON.stringify({ name: "sample", objective: "Sample", agents: [], default_mode: "needs-id", deploy_modes: [{ id: "needs-id", require_ticket: true }, { id: "open" }] }));
    const errors: string[] = [];
    let children = 0;
    const deps = { cwd: f.repo, env: {}, run: async () => { children++; return { exitCode: 0 }; }, io: { stdout() {}, stderr(s: string) { errors.push(s); } } };
    for (const [runtime, cli] of [["pi", "ppa"], ["claudecode", "cpa"]] as const) {
      const adapter: TrackedRuntime = { runtime, cli, label: cli, defaultModel: "fixture", sessionFileName: "id", command: () => ({ binary: cli, args: [] }) };
      for (const extra of [[], ["--dry-run"], ["--ticket-worktree"], ["--dry-run", "--ticket-worktree"]]) {
        assert.equal(await runTrackedSession(["--team", "sample", ...extra], adapter, deps), 1);
        const error = errors.pop()!;
        assert.match(error, /mode needs-id needs a ticket/);
        assert.match(error, /Add --ticket <ID>/);
        assert.ok(error.length <= 2000);
        for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(error.split(`${label}:`).length, 2);
      }
      if (runtime === "pi") {
        assert.equal(children, 0);
        assert.equal(existsSync(join(f.dir, "ai-usage", "deployments")), false);
        assert.equal(existsSync(process.env.PA_REGISTRY_DB!), false);
      }
      const start = children;
      for (const [args, env] of [[[], { PA_TICKET_ID: "ABSENT-1" }], [["--ticket", "ABSENT-2"], {}], [["--mode", "open"], {}]] as const) {
        assert.equal(await runTrackedSession(["--team", "sample", ...args], adapter, { ...deps, env }), 0);
      }
      assert.equal(children, start + 3);
    }
  } finally { delete process.env.PA_PLATFORM_TEAMS; f.cleanup(); }
});

test("--headless starts a detached supervisor, returns at once, and refuses a second same-work session in the folder", async () => {
  const f = builderFixture();
  const teams = join(f.dir, "teams");
  process.env.PA_PLATFORM_TEAMS = teams;
  try {
    mkdirSync(teams);
    writeFileSync(join(teams, "builder.yaml"), JSON.stringify({ name: "builder", objective: "Build", agents: [], default_mode: "implement", deploy_modes: [{ id: "implement" }] }));
    const out: string[] = [], errors: string[] = [];
    const io = { stdout(s: string) { out.push(s); }, stderr(s: string) { errors.push(s); } };
    const adapter: TrackedRuntime = { runtime: "claudecode", cli: "cpa", label: "Claude Code", defaultModel: "fixture", sessionFileName: "id", command: () => ({ binary: "claude", args: ["--x"] }) };
    const runs: string[][] = [];
    const run = async (_binary: string, args: readonly string[], opts: { env: NodeJS.ProcessEnv }) => {
      runs.push([...args]);
      assert.equal(opts.env[PA_HEADLESS_SUPERVISOR_ENV], undefined, "the runtime does not see the supervisor marker");
      return { exitCode: 0 };
    };
    const detached: Array<{ deploymentId: string; logPath: string; env: NodeJS.ProcessEnv }> = [];
    const detach = async (opts: { deploymentId: string; cwd: string; env: NodeJS.ProcessEnv; logPath: string }) => { detached.push(opts); return true; };
    const base = { cwd: f.repo, env: {}, io, run, detach, runningSessions: () => [] };

    // Option rules: needs work to start, and no runtime passthrough.
    assert.equal(await runTrackedSession(["--headless"], adapter, base), 1);
    assert.match(errors.pop()!, /--headless needs --team or --objective/);
    assert.equal(await runTrackedSession(["--headless", "--objective", "x", "--", "--y"], adapter, base), 1);
    assert.match(errors.pop()!, /cannot be combined with runtime arguments/);

    // Dry run shows the --print command and starts nothing.
    assert.equal(await runTrackedSession(["--team", "builder", "--headless", "--dry-run"], adapter, base), 0);
    assert.match(out.join("\n"), /claude --print --x/);
    assert.equal(detached.length, 0);

    // Start: parent hands off and returns without running the runtime.
    out.length = 0;
    assert.equal(await runTrackedSession(["--team", "builder", "--mode", "implement", "--ticket", "PAP-1", "--headless"], adapter, base), 0);
    assert.equal(runs.length, 0);
    assert.equal(detached.length, 1);
    const id = detached[0]!.deploymentId;
    assert.match(out.join("\n"), new RegExp(`Started in the background: ${id}`));
    assert.match(detached[0]!.logPath, /headless\.log$/);
    assert.equal(detached[0]!.env["PA_DEPLOYMENT_ID"], id);

    // Supervisor side: runs the recorded --print launch and records the outcome.
    assert.equal(await runTrackedSession([], adapter, { ...base, env: { [PA_HEADLESS_SUPERVISOR_ENV]: id } }), 0);
    assert.deepEqual(runs, [["--print", "--x"]]);
    const record = queryDeploymentStatus(id);
    assert.equal(record?.status, "partial");
    assert.equal(await runTrackedSession([], adapter, { ...base, env: { [PA_HEADLESS_SUPERVISOR_ENV]: "d-zzzzzz" } }), 1);

    // Busy: another live builder/implement session in the same folder blocks; the caller, a dead pid or another mode do not.
    const other = (extra: Partial<DeploymentStatus>) => () => [{ deploy_id: "d-aaaaaa", team: "builder", mode: "implement", status: "running", worktree_root: f.repo, pid: process.pid, ...extra } as DeploymentStatus];
    const start = (deps: object) => runTrackedSession(["--team", "builder", "--mode", "implement", "--headless"], adapter, { ...base, ...deps });
    detached.length = 0;
    assert.equal(await start({ runningSessions: other({}) }), 1);
    assert.match(errors.pop()!, /deployment d-aaaaaa \(builder\/implement\) is still running/);
    assert.equal(await start({ runningSessions: () => { throw new Error("no registry"); } }), 1);
    assert.match(errors.pop()!, /registry could not be read/);
    assert.equal(detached.length, 0);
    assert.equal(await start({ runningSessions: other({}), env: { PA_DEPLOYMENT_ID: "d-aaaaaa" } }), 0);
    assert.equal(await start({ runningSessions: () => { throw new RegistryReadError("registry-missing"); } }), 0, "no registry yet: nothing can be running");
    assert.equal(await start({ runningSessions: other({ pid: 2 ** 22 + 7 }) }), 0);
    assert.equal(await start({ runningSessions: other({ runtime: "codex", pid: 2 ** 22 + 7 }) }), 1);
    assert.equal(await start({ runningSessions: other({ mode: "manager" }) }), 0);
    assert.equal(detached.length, 4);

    // A supervisor that cannot start is reported and recorded as crashed.
    assert.equal(await start({ detach: async () => false }), 1);
    assert.match(errors.pop()!, /could not be started\. It is recorded as crashed/);
  } finally { delete process.env.PA_PLATFORM_TEAMS; f.cleanup(); }
});

test("registry complete stages Codex success only for its live launch and a signal still wins", async () => {
  const f = builderFixture();
  const saved = process.env;
  const output: string[] = [];
  const io = { stdout: (s: string) => output.push(s), stderr: (s: string) => output.push(s) };
  try {
    let id = "";
    const adapter: TrackedRuntime = { runtime: "codex", cli: "cxpa", label: "Codex", defaultModel: "fixture",
      sessionFileName: "session-id-codex.txt", command(launch) {
        id = launch.deploymentId;
        writeFileSync(join(launch.deployDir, "codex-launch.json"), JSON.stringify({ nonce: launch.sessionId, cwd: launch.cwd }));
        return { binary: "fixture", args: [], env: { PA_CODEX_LAUNCH: launch.sessionId } };
      } };
    const complete = () => runRegistryCommand(["complete", id, "--status", "success"], io);
    const code = await runTrackedSession([], adapter, { cwd: f.repo, io, run: async (_, __, { env }) => {
      assert.equal(complete(), 1);
      process.env = { ...env };
      assert.equal(complete(), 0);
      assert.match(output.at(-1)!, /Staged success/);
      assert.equal(queryDeploymentStatus(id)?.status, "running");
      return { exitCode: 1, signal: "SIGTERM" };
    } });
    assert.equal(code, 1);
    assert.equal(queryDeploymentStatus(id)?.status, "crashed");
    assert.equal(complete(), 1);
  } finally { process.env = saved; f.cleanup(); }
});
