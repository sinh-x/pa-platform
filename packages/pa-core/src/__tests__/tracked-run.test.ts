import { writeRogueOne } from "./tracked-launch-fixture.js";
import { checkSelection, damagePrimer, writeMarkers } from "./team-instruction-fixture.js";
import { runRegistryCommand } from "../cli/commands/registry.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { rmSync, existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { observeTrackedCheckout } from "../deploy/tracked-checkout.js";
import { PA_HEADLESS_SUPERVISOR_ENV, runTrackedSession, type TrackedRuntime } from "../deploy/tracked-run.js";
import { queryDeploymentStatus } from "../registry/index.js";
import { holdTrackedLock, RegistryReadError } from "../registry/db.js";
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

test("a start lock survives contention but is released on abrupt launcher exit", async () => {
  const f = builderFixture();
  const path = join(f.dir, "start.sqlite");
  const module = new URL("../registry/db.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--import=tsx", "--input-type=module", "-e",
    `import { holdTrackedLock } from ${JSON.stringify(module)};
     const lock = holdTrackedLock(process.argv[1], "start");
     process.stdout.write("ready"); setInterval(() => void lock, 1000);`, path],
    { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const exited = once(child, "exit");
    const ready = await Promise.race([once(child.stdout!, "data"), exited]);
    assert.equal(String(ready[0]), "ready");
    assert.throws(() => holdTrackedLock(path, "start"), /locked/);
    child.kill("SIGKILL");
    await exited;
    using next = holdTrackedLock(path, "start");
    assert.ok(existsSync(path));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    f.cleanup();
  }
});

test("targeted recovery fences active and late supervisors and never guesses an unknown child", async () => {
  const f = builderFixture();
  const log: string[] = [];
  const io = { stdout: (s: string) => log.push(s), stderr: (s: string) => log.push(s) };
  const adapter: TrackedRuntime = { runtime: "codex", cli: "cxpa", label: "Codex", defaultModel: "fixture",
    sessionFileName: "fixture", command: input => ({ binary: "fixture", args: [], env: { PA_CODEX_LAUNCH: input.sessionId } }),
    background: { validate: () => true, events: assert.fail } };
  const fix = (id: string) => runRegistryCommand(["sweep", "--codex", id, "--fix"], io);
  try {
    let env: NodeJS.ProcessEnv = {};
    const launch = () => runTrackedSession(["--headless", "--objective", "fixture"], adapter, {
      cwd: f.repo, io, detach: async opts => {
        env = { ...opts.env, [PA_HEADLESS_SUPERVISOR_ENV]: opts.deploymentId };
        assert.equal(fix(opts.deploymentId), 1);
        assert.equal(queryDeploymentStatus(opts.deploymentId)?.status, "running");
        return true;
      },
    });
    assert.equal(await launch(), 0);
    const id = env.PA_DEPLOYMENT_ID!;
    assert.equal(runRegistryCommand(["sweep", "--codex", id], io), 1);
    {
      using active = holdTrackedLock(join(env.PA_DEPLOYMENT_DIR!, "codex-owner.sqlite"), "supervise",
        JSON.stringify([id, env.PA_CONTEXT_STARTED_AT]));
      assert.equal(fix(id), 1);
      assert.equal(queryDeploymentStatus(id)?.status, "running");
    }
    assert.equal(fix(id), 0);
    assert.equal(queryDeploymentStatus(id)?.status, "crashed");
    assert.equal(await runTrackedSession([], adapter, { env, io, run: assert.fail }), 1);
    assert.equal(fix(id), 1);
    assert.equal(await launch(), 0);
    writeFileSync(join(env.PA_DEPLOYMENT_DIR!, "codex-spawning"), env.PA_DEPLOYMENT_ID!);
    assert.equal(fix(env.PA_DEPLOYMENT_ID!), 1);
    assert.equal(queryDeploymentStatus(env.PA_DEPLOYMENT_ID!)?.status, "running");
    assert.match(log.at(-1)!, /child identity is unknown/);
    assert.equal(fix("private-marker"), 1);
    assert.doesNotMatch(log.at(-1)!, /private-marker/);
    for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(log.at(-1)!.split(label + ":").length, 2);
  } finally { f.cleanup(); }
});

test("PAP-469 no-field preview ignores the conventional file and preserves the task", async () => {
  const f = builderFixture();
  try {
    writeMarkers(join(f.dir, "home"), false);
    const adapter: TrackedRuntime = { runtime: "pi", cli: "ppa", label: "Pi", defaultModel: "fixture",
      sessionFileName: "id", command: () => ({ binary: "fake", args: [] }) };
    const output: string[] = [];
    const io = { stdout: (s: string) => output.push(s), stderr: assert.fail };
    assert.equal(await runTrackedSession(["--dry-run", "--team", "markers", "--objective", "TASK-469"],
      adapter, { cwd: f.repo, env: {}, io, run: assert.fail }), 0);
    const path = /^Primer: (.+)$/m.exec(output.join("\n"))?.[1];
    assert.ok(path);
    const text = readFileSync(path, "utf8");
    checkSelection(text, "a", true);
    assert.match(text, /TASK-469/);
    assert.match(text, /DESCRIPTION-469/);
    assert.doesNotMatch(text, /RULE-469/);
  } finally { f.cleanup(); }
});

for (const runtime of ["pi", "claudecode", "codex"] as const) test(`PAP-469 ${runtime} refuses invalid instruction before launch effects`, async () => {
  const f = builderFixture();
  try {
    const home = join(f.dir, "home");
    writeMarkers(home);
    const file = join(home, "docs/identity.md");
    const adapter: TrackedRuntime = { runtime, cli: runtime === "pi" ? "ppa" : runtime === "codex" ? "pa" : "cpa",
      label: runtime, defaultModel: "fixture", sessionFileName: "id", command: assert.fail };
    const worktree = { treehouse: f.treehouse, git: assert.fail, ticket: assert.fail };
    const ticketErrors: string[] = [];
    rmSync(file);
    assert.equal(await runTrackedSession(["--team", "markers", "--ticket-worktree"], adapter,
      { cwd: f.repo, env: {}, io: { stdout: assert.fail, stderr: s => ticketErrors.push(s) }, worktree, run: assert.fail }), 1);
    assert.match(ticketErrors[0]!, /explicit ticket/);
    for (const value of [undefined, " ", Buffer.from([255]), "x".repeat(1_048_577), null]) {
      if (value === undefined) rmSync(file, { force: true });
      else if (value === null) writeFileSync(join(home, "teams/markers.yaml"), "name: markers\ninstruction: null");
      else writeFileSync(file, value);
      for (const flags of [[], ["--dry-run"], ["--ticket-worktree", "--ticket", "PAP-469"], ["--headless"]]) {
        const errors: string[] = [];
        const io = { stdout: assert.fail, stderr: (line: string) => errors.push(line) };
        assert.equal(await runTrackedSession([...flags, "--team", "markers", "--objective", "PRIVATE-TASK"],
          adapter, { cwd: f.repo, env: {}, io, worktree, runningSessions: assert.fail, run: assert.fail }), 1);
        assert.equal(errors.length, 1);
        assert.match(errors[0]!, /Team markers, instruction/);
        assert.doesNotMatch(errors[0]!, /PRIVATE-TASK|\x1b|basic primer/);
        assert.ok(errors[0]!.length <= 2000);
        for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(errors[0]!.split(label + ":").length, 2);
        assert.equal(existsSync(join(f.dir, "ai-usage/deployments")), false);
        assert.deepEqual(f.treehouseCalls, []);
      }
    }
  } finally { f.cleanup(); }
});

import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { markerTeam, identityPath } from "./team-instruction-fixture.js";

for (const [runtime, cli] of [["pi", "ppa"], ["claudecode", "cpa"], ["codex", "pa"]] as const)
test(`PAP-469 ${runtime} blocks late role and save failures, then reads the repaired selection`, async () => {
  const f = builderFixture(), write = fs.writeFileSync;
  try {
    const root = join(f.dir, "home");
    writeMarkers(root);
    const errors: string[] = [], output: string[] = [];
    let commands = 0;
    const adapter: TrackedRuntime = { runtime, cli, label: cli, defaultModel: "fixture", sessionFileName: "id",
      command: () => { commands++; return { binary: "fake", args: [] }; } };
    const run = (flags: string[]) => runTrackedSession(["--team", "markers", "--objective", "PRIVATE-TASK", ...flags], adapter,
      { cwd: f.repo, env: {}, io: { stdout: s => output.push(s), stderr: s => errors.push(s) }, run: assert.fail });
    rmSync(join(root, "docs/role.md"));
    for (const stage of ["composition", "save"]) {
      if (stage === "save") {
        writeMarkers(root);
        fs.writeFileSync = (file, data, options) => {
          if (String(file).endsWith("/primer.md")) throw new Error("Condition: PRIVATE-TASK\x1b" + "x".repeat(2001));
          write(file, data, options);
        };
        syncBuiltinESMExports();
      }
      for (const flags of [["--dry-run"], [], ["--headless"]]) {
        errors.length = 0;
        assert.equal(await run(flags), 1);
        assert.equal(errors.length, 1);
        assert.match(errors[0]!, new RegExp("primer " + stage));
        if (stage === "composition") assert.match(errors[0]!, /selected role/i);
        assert.match(errors[0]!, /checkout changes may remain/);
        assert.doesNotMatch(errors[0]!, /PRIVATE-TASK|basic primer|\x1b/);
        assert.ok(errors[0]!.length <= 2000);
        for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(errors[0]!.split(label + ":").length, 2);
        assert.equal(commands, 0);
      }
    }
    fs.writeFileSync = write; syncBuiltinESMExports();
    // Inject a blank launch value after a successful, nonblank capture.
    write(join(root, identityPath), "{{TODAY}}");
    const iso = Date.prototype.toISOString;
    try {
      Date.prototype.toISOString = () => "          ";
      for (const flags of [["--dry-run"], [], ["--headless"]]) {
        errors.length = 0;
        assert.equal(await run(flags), 1);
        assert.equal(errors.length, 1);
        assert.match(errors[0]!, /primer composition/);
        assert.match(errors[0]!, /after expansion/);
        assert.equal(commands, 0);
      }
    } finally { Date.prototype.toISOString = iso; }
    write(join(root, identityPath), "{{TICKET_ID}}");
    write(join(root, "docs/project.md"), "PROJECT-ONLY");
    for (const key of ["fixture", "mismatch"]) {
      const base = markerTeam();
      write(join(root, "teams/markers.yaml"), JSON.stringify({ ...base, instruction: identityPath,
        deploy_modes: base.deploy_modes.map(mode => ({ ...mode, project_guides: { [key]: [identityPath, "docs/project.md"] } })) }));
      output.length = 0;
      assert.equal(await run(["--dry-run"]), 0, errors.join("\n"));
      const text = readFileSync(/^Primer: (.+)$/m.exec(output.join("\n"))![1]!, "utf8");
      assert.equal(text.split("{{TICKET_ID}}").length, 2);
      assert.equal(text.split("PROJECT-ONLY").length, runtime === "codex" && key === "fixture" ? 2 : 1);
    }
  } finally { fs.writeFileSync = write; syncBuiltinESMExports(); f.cleanup(); }
});

test("PAP-469 Codex preserves guide position, conflicts, aliases and broken boundaries without exposing inputs", async () => {
  const f = builderFixture();
  try {
    const root = join(f.dir, "home");
    writeMarkers(root);
    fs.symlinkSync("identity.md", join(root, "docs/alias.md"));
    const skill = "skills/global/shared/SKILL.md";
    mkdirSync(join(root, "skills/global/shared"), { recursive: true });
    writeFileSync(join(root, skill), "Team rules");
    const base = { ...markerTeam(), instruction: identityPath };
    const adapter: TrackedRuntime = { runtime: "codex", cli: "pa", label: "pa", defaultModel: "fixture", sessionFileName: "id", command: assert.fail };
    for (const [team, task, reason] of [
      [{ ...base, global_docs: ["docs/guide.md", "docs/role.md", "docs/PRIVATE.md"] }, "PRIVATE", /Required workflow guide #3 could not be read/],
      [{ ...base, global_docs: [identityPath, "docs/PRIVATE.md"] }, "PRIVATE", /Required workflow guide #2 could not be read/],
      [{ ...base, global_docs: ["docs/alias.md"] }, "PRIVATE", /alias/],
      [{ ...base, deploy_modes: base.deploy_modes.map(mode => ({ ...mode, objective: identityPath })) }, "PRIVATE", /Conflicting/],
      [{ ...base, instruction: skill, deploy_modes: base.deploy_modes.map(mode => ({ ...mode, skills: [{ name: "shared", "inject-as": "global-skill" }] })) }, "PRIVATE", /Conflicting/],
      [base, "```PRIVATE", /Markdown.*task/],
      [base, "<!-- PRIVATE", /Markdown.*task/],
    ] as const) {
      writeFileSync(join(root, "teams/markers.yaml"), JSON.stringify(team));
      const errors: string[] = [];
      assert.equal(await runTrackedSession(["--team", "markers", "--objective", task], adapter,
        { cwd: f.repo, env: {}, io: { stdout: assert.fail, stderr: line => errors.push(line) }, run: assert.fail }), 1);
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, reason);
      assert.match(errors[0]!, /checkout changes may remain/);
      assert.doesNotMatch(errors[0]!, /PRIVATE|\/docs\/|ENOENT/);
    }
  } finally { f.cleanup(); }
});

import { TeamInstructionError } from "../teams/team-instruction.js";
import { formatBoundedFiveFieldDiagnostic } from "../repos.js";

test("PAP-469 formatting uses only captured labels and bounds UTF-16 output without further file access", () => {
  const cause = new TeamInstructionError("home", "sample", "docs/team.md");
  const { readFileSync, lstatSync, writeFileSync } = fs;
  try {
    Object.assign(fs, { readFileSync: assert.fail, lstatSync: assert.fail, writeFileSync: assert.fail });
    syncBuiltinESMExports();
    for (const [action, headline] of [
      ["launch", "The tracked session did not start."],
      ["validate", "Team configuration validation failed."],
      ["list-modes", "PA could not list the deploy modes."],
      ["schedule-preview", "Schedule preview failed."],
      ["schedule", "Timer setup did not start."],
    ] as const) {
      const message = cause.diagnostic(action);
      assert.equal(message.split("\n")[0], headline);
      assert.match(message, /physical configuration folder/);
      assert.match(message, /configuration owner/);
      assert.ok(message.length <= 2000);
      for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(message.split(label + ":").length, 2);
    }
    for (const length of [2000, 2001]) {
      const full = "🙂".repeat(1100);
      const fields = { condition: full, source: full, reason: full, correction: full, resumeAction: full };
      const boundary = formatBoundedFiveFieldDiagnostic(fields, length);
      assert.equal(boundary.length, length);
      assert.equal(formatBoundedFiveFieldDiagnostic(fields, 2000).length, 2000);
    }
  } finally { Object.assign(fs, { readFileSync, lstatSync, writeFileSync }); syncBuiltinESMExports(); }
});

import { git, TICKET } from "./builder-session-fixture.js";
import type { Ticket } from "../tickets/types.js";

test("PAP-469 late refusal retains the ticket branch and a repaired retry dispatches once there", async () => {
  for (const [runtime, cli] of [["pi", "ppa"], ["claudecode", "cpa"], ["codex", "pa"]] as const) {
    const f = builderFixture();
    try {
      const branch = "feature/PAP-1-test";
      git(["branch", branch], f.repo);
      const home = join(f.dir, "home");
      writeMarkers(home);
      rmSync(join(home, "docs/role.md"));
      const errors: string[] = [], out: string[] = [];
      const primers: string[] = [], launches: string[] = [];
      const adapter: TrackedRuntime = { runtime, cli, label: cli, defaultModel: "fixture", sessionFileName: "id",
        command: launch => {
          primers.push(readFileSync(launch.primerPath, "utf8"));
          return { binary: "fake", args: [] };
        } };
      const run = () => runTrackedSession(["--team", "markers", "--ticket-worktree", "--ticket", TICKET], adapter, {
        cwd: f.repo, env: { PATH: process.env.PATH },
        run: async (_, __, { cwd }) => { launches.push(cwd); return { exitCode: 0 }; },
        io: { stdout: line => out.push(line), stderr: line => errors.push(line) },
        worktree: { treehouse: f.treehouse, ticket: () => ({ id: TICKET, linkedBranches: [{ repo: "fixture", branch }] } as Ticket) },
      });
      assert.equal(await run(), 1);
      assert.equal(errors.length, 1, errors.join("\n"));
      assert.match(errors[0]!, /primer composition/);
      assert.equal(git(["branch", "--show-current"], f.checkout), branch);
      assert.ok(out.some(line => line.includes(f.checkout)));
      assert.equal(primers.length, 0);
      assert.deepEqual(launches, []);
      writeFileSync(join(home, "docs/role.md"), "REPAIRED-ROLE");
      writeFileSync(join(home, identityPath), "FRESH-IDENTITY");
      assert.equal(await run(), 0, errors.join("\n"));
      assert.deepEqual(launches, [f.checkout]);
      assert.equal(primers.length, 1);
      assert.equal(primers[0]!.split("FRESH-IDENTITY").length, 2);
      assert.match(primers[0]!, /REPAIRED-ROLE/);
      assert.doesNotMatch(primers[0]!, /RULE-469/);
      assert.equal(git(["branch", "--show-current"], f.checkout), branch);
      assert.ok(!f.treehouseCalls.some(([command]) => command === "get"));
    } finally { f.cleanup(); }
  }
});

for (const [runtime, cli] of [["pi", "ppa"], ["claudecode", "cpa"], ["codex", "pa"]] as const)
test(`PAP-469 ${runtime} warns without promising startup and detects incomplete or malformed saves`, async () => {
  const f = builderFixture(), write = fs.writeFileSync;
  try {
    const home = join(f.dir, "home");
    writeMarkers(home);
    const base = markerTeam();
    fs.appendFileSync(join(home, identityPath), "\nLiteral \uFFFD");
    write(join(home, "teams/markers.yaml"), JSON.stringify({ ...base, instruction: identityPath,
      deploy_modes: base.deploy_modes.map(mode => ({ ...mode, skills: [{ name: "optional", "inject-as": "reference" }] })) }));
    const errors: string[] = [];
    let dispatches = 0;
    const adapter: TrackedRuntime = { runtime, cli, label: cli, defaultModel: "fixture", sessionFileName: "id",
      command: launch => {
        assert.match(readFileSync(launch.primerPath, "utf8"), /RULE-469-LAST/);
        return { binary: "fake", args: [] };
      } };
    const run = async (flags: string[]) => {
      errors.length = 0;
      const code = await runTrackedSession(["--team", "markers", ...flags], adapter, {
        cwd: f.repo, env: {}, io: { stdout() {}, stderr: text => errors.push(text) },
        run: async () => { dispatches++; return { exitCode: 0 }; },
      });
      assert.match(errors[0]!, /Skill optional is unavailable/);
      assert.doesNotMatch(errors.join("\n"), /starts without|SKILL\.md/);
      return code;
    };
    for (const damage of [(text: string) => text.split("RULE-469-LAST")[0]!, damagePrimer]) {
      fs.writeFileSync = (file, data, options) => {
        if (String(file).endsWith("/primer.md")) return write(file, damage(String(data)), options);
        write(file, data, options);
      };
      syncBuiltinESMExports();
      for (const flags of [[], ["--dry-run"], ["--headless"]]) {
        assert.equal(await run(flags), 1);
        assert.equal(errors.length, 2);
        assert.match(errors[1]!, /primer save/);
        assert.equal(dispatches, 0);
      }
    }
    fs.writeFileSync = write; syncBuiltinESMExports();
    assert.equal(await run(["--dry-run"]), 0);
    assert.equal(dispatches, 0);
    assert.equal(await run([]), 0);
    assert.equal(dispatches, 1);
  } finally { fs.writeFileSync = write; syncBuiltinESMExports(); f.cleanup(); }
});

test("PAP-469 a role quoting the complete team section preserves both the identity and the example", async () => {
  const f = builderFixture();
  try {
    const home = join(f.dir, "home");
    writeMarkers(home);
    writeFileSync(join(home, identityPath), "One line");
    const section = "### Team instruction\nOne line\n";
    for (const [runtime, cli] of [["pi", "ppa"], ["claudecode", "cpa"], ["codex", "pa"]] as const) {
      const adapter: TrackedRuntime = { runtime, cli, label: cli, defaultModel: "fixture", sessionFileName: "id",
        command: () => ({ binary: "fake", args: [] }) };
      for (const example of ["", "\n\n~~~md\n" + section + "~~~"]) {
        writeFileSync(join(home, "docs/role.md"), "Role example" + example);
        const lines: string[] = [];
        assert.equal(await runTrackedSession(["--dry-run", "--team", "markers", "--objective", "Task\r\n\r\n~~~md\n" + section + "~~~"], adapter,
          { cwd: f.repo, env: {}, run: assert.fail, io: { stdout: line => lines.push(line), stderr: assert.fail } }), 0);
        const text = readFileSync(/^Primer: (.+)$/m.exec(lines.join("\n"))![1]!, "utf8");
        const [team, agents] = text.split("\n## Team\n")[1]!.split("\n## Agents\n");
        assert.equal(team!.split(section).length, 2);
        assert.ok(agents!.includes("Role example" + example));
      }
    }
  } finally { f.cleanup(); }
});

test("PAP-469 saved agentless sections keep a repeated task marker separate and default to B", async () => {
  const f = builderFixture();
  try {
    const home = join(f.dir, "home");
    writeMarkers(home);
    const examples = "Example\n\n    ## Additional Instructions\n\n<!--\n## Additional Instructions\n-->";
    fs.appendFileSync(join(home, identityPath), "\n\n" + examples);
    for (const [runtime, cli] of [["pi", "ppa"], ["claudecode", "cpa"], ["codex", "pa"]] as const) {
      const adapter: TrackedRuntime = { runtime, cli, label: cli, defaultModel: "fixture", sessionFileName: "id",
        command: () => ({ binary: "fake", args: [] }) };
      for (const agents of ["empty", "omitted", "selected"] as const) {
        const base = markerTeam(agents);
        writeFileSync(join(home, "teams/markers.yaml"), JSON.stringify({ ...base, default_mode: "b", instruction: identityPath,
          deploy_modes: base.deploy_modes.map(mode => ({ ...mode, agents: agents === "selected" ? [] : undefined })) }));
        const lines: string[] = [];
        assert.equal(await runTrackedSession(["--dry-run", "--team", "markers", "--objective", "Task DESCRIPTION-469"], adapter,
          { cwd: f.repo, env: {}, run: assert.fail, io: { stdout: line => lines.push(line), stderr: assert.fail } }), 0);
        const text = readFileSync(/^Primer: (.+)$/m.exec(lines.join("\n"))![1]!, "utf8");
        assert.match(text, /Mode: b[\s\S]+Task DESCRIPTION-469[\s\S]+OBJECTIVE-469-b/);
        assert.doesNotMatch(text, /SELECTED-469|INACTIVE-469|OBJECTIVE-469-a/);
        const block = text.split("\n## Team\n")[1]!.split("\n## Agents")[0]!;
        assert.equal(block.split("DESCRIPTION-469").length, 2);
        assert.ok(block.includes(examples));
        assert.ok(block.includes(`RULE-469-FIRST\nGIT_PAGER=cat git status --short\n${cli} status\n${cli} ticket show {{TICKET_ID}}\nRULE-469-LAST`));
      }
    }
  } finally { f.cleanup(); }
});

test("a denied saved start blocks dispatch on all three adapters without leaking the database error", async () => {
  const f = builderFixture();
  try {
    const { getDb } = await import("../registry/db.js");
    const db = getDb();
    using cleanup = { [Symbol.dispose]() { db.exec("DROP TRIGGER IF EXISTS deny_receipt"); } };
    db.exec("CREATE TEMP TRIGGER deny_receipt BEFORE INSERT ON tracked_launch_receipts BEGIN SELECT RAISE(ABORT, 'PRIVATE'); END");
    for (const [runtime, cli] of [["pi", "ppa"], ["claudecode", "cpa"], ["codex", "cxpa"]] as const) {
      const errors: string[] = [];
      let id = "";
      const adapter: TrackedRuntime = { runtime, cli, label: cli, defaultModel: "fixture", sessionFileName: "id",
        command(launch) { id = launch.deploymentId; return { binary: cli, args: [] }; } };
      assert.equal(await runTrackedSession([], adapter, { cwd: f.repo, env: {}, run: assert.fail,
        io: { stdout() {}, stderr(line) { errors.push(line); } } }), 1);
      assert.equal(queryDeploymentStatus(id), null);
      const message = errors.at(-1)!;
      assert.match(message, /PA stopped before starting the runtime/);
      assert.ok(message.includes(id) && message.length <= 2000);
      assert.doesNotMatch(message, /PRIVATE|pa status|\x1b/);
      for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(message.split(label + ":").length, 2);
    }
  } finally { f.cleanup(); }
});

test("a changed primer invalidates a detached start before child entry", async () => {
  const f = builderFixture();
  try {
    const errors: string[] = [];
    const adapter: TrackedRuntime = { runtime: "pi", cli: "ppa", label: "Pi", defaultModel: "fixture",
      sessionFileName: "id", command: () => ({ binary: "pi", args: [] }) };
    const deps = { cwd: f.repo, io: { stdout() {}, stderr(line: string) { errors.push(line); } }, run: assert.fail };
    let env: NodeJS.ProcessEnv = {};
    assert.equal(await runTrackedSession(["--headless", "--objective", "fixture"], adapter, { ...deps,
      detach: async opts => {
        env = { ...opts.env, [PA_HEADLESS_SUPERVISOR_ENV]: opts.deploymentId };
        assert.equal(queryDeploymentStatus(opts.deploymentId)?.status, "running");
        writeFileSync(join(env.PA_DEPLOYMENT_DIR!, "primer.md"), "changed");
        return true;
      } }), 0);
    assert.equal(await runTrackedSession([], adapter, { ...deps, env }), 1);
    assert.match(errors.at(-1)!, /could not verify the saved start/);
  } finally { f.cleanup(); }
});

test("PAP-466 validates raw inputs first and requires a complete tracked role before dispatch", async () => {
  const f = builderFixture();
  const home = join(f.dir, "home");
  try {
    for (const runtime of ["pi", "claudecode", "codex"] as const) {
      const adapter: TrackedRuntime = { runtime, cli: "fixture", label: runtime, defaultModel: "fixture", sessionFileName: "id", command: assert.fail };
      const errors: string[] = [];
      const refuse = async (args: string[], reason: RegExp) => {
        errors.length = 0;
        assert.equal(await runTrackedSession(args, adapter, { cwd: f.repo, env: { NO_COLOR: "1" },
          run: assert.fail, detach: assert.fail, io: { stdout: assert.fail, stderr: s => errors.push(s) } }), 1);
        assert.equal(errors.length, 1);
        assert.match(errors[0]!, reason);
        assert.ok(errors[0]!.length <= 2000);
        assert.doesNotMatch(errors[0]!, /basic primer|PRIVATE|\x1b/);
        for (const field of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(errors[0]!.split(field + ":").length, 2);
      };
      rmSync(join(home, "teams/rogue-one.yaml"));
      await refuse(["--mode", "rogue-one"], /--mode needs --team/);
      await refuse(["--headless"], /--headless needs/);
      await refuse(["--headless", "--objective", "   "], /needs a value/);
      await refuse([], /default team rogue-one/);
      writeRogueOne(home);
      await refuse(["--team", "rogue-one", "--mode", "bad"], runtime === "codex"
        ? /the selected mode is unavailable/
        : /team rogue-one has no mode bad.*fixture deploy rogue-one --list-modes/s);
      for (const flags of [[], ["--team", "rogue-one"]]) {
        writeRogueOne(home, { agents: [{ name: "lead", role: "Lead", instruction: "PRIVATE.md" }] });
        await refuse(flags, /primer composition|team instructions/);
        writeRogueOne(home, { global_docs: ["PRIVATE.md"] });
        const guide = join(home, "PRIVATE.md");
        await refuse(flags, /Required workflow guide #1/);
        writeFileSync(guide, "# <Title>\n<Section>\n<Body>");
        await refuse(flags, /Required workflow guide #1 is empty or contains only a template/);
        rmSync(guide);
        const path = "docs/role.md";
        mkdirSync(join(home, "docs"), { recursive: true });
        for (const role of [{ instruction: path }, { deploy_modes: [{ id: "rogue-one", objective: path }] }, { objective: path }]) {
          writeRogueOne(home, role);
          if (role.objective) {
            rmSync(join(home, path), { force: true });
            await refuse(flags, /primer composition|team instructions/);
            writeFileSync(join(home, path), "  \n");
            await refuse(flags, /primer composition|team instructions/);
          }
          const body = "# Template: <Role>\n\n<Duty> <Rule>";
          writeFileSync(join(home, path), body);
          await refuse(flags, /primer composition|team instructions/);
          writeFileSync(join(home, path), "<!-- pa: keep-content -->\n" + body);
          let prepared = false;
          assert.equal(await runTrackedSession([...flags, "--dry-run"], {
            ...adapter, command(launch) {
              assert.equal(readFileSync(launch.primerPath, "utf8").split("<Duty> <Rule>").length, 2);
              prepared = true;
              return { binary: "fixture", args: [] };
            },
          }, { cwd: f.repo, env: { NO_COLOR: "1" }, run: assert.fail, detach: assert.fail,
            io: { stdout() {}, stderr: s => errors.push(s) } }), 0, errors.join("\n"));
          assert.ok(prepared);
        }
        writeRogueOne(home, { objective: "docs/absent.md", deploy_modes: [{ id: "rogue-one", objective: "Use literal prose." }] });
        let override = false;
        assert.equal(await runTrackedSession([...flags, "--dry-run", "--objective", "docs/operator.md"], {
          ...adapter, command(launch) {
            const primer = readFileSync(launch.primerPath, "utf8");
            assert.match(primer, /Use literal prose\./);
            assert.doesNotMatch(primer, /absent\.md/);
            override = true;
            return { binary: "fixture", args: [] };
          },
        }, { cwd: f.repo, env: { NO_COLOR: "1" }, run: assert.fail, detach: assert.fail,
          io: { stdout() {}, stderr: s => errors.push(s) } }), 0, errors.join("\n"));
        assert.ok(override);
      }
      assert.equal(existsSync(process.env.PA_REGISTRY_DB!), false);
    }
  } finally { f.cleanup(); }
});

test("PAP-466 independent requests beside legacy general use distinct bindings and the resolved PAP-438 input", async () => {
  const f = builderFixture();
  try {
    const adapter: TrackedRuntime = { runtime: "pi", cli: "ppa", label: "Pi", defaultModel: "fixture",
      sessionFileName: "id", command: () => ({ binary: "pi", args: [] }) };
    const prior: DeploymentStatus[] = [
      { deploy_id: "d-aaaaaa", status: "running", team: "general", repo: f.repo, started_at: new Date().toISOString() },
      { deploy_id: "d-bbbbbb", status: "running", team: "rogue-one", mode: "rogue-one", repo: f.dir, started_at: new Date().toISOString() },
    ];
    const before = structuredClone(prior);
    const ids = new Set<string>();
    const errors: string[] = [];
    const explicit = ["--team", "rogue-one"];
    for (const first of [[], explicit]) for (const second of [[], explicit]) {
      const args = ["--headless", "--objective", "same", ...first];
      let activeId = "";
      assert.equal(await runTrackedSession(args, adapter, {
        cwd: f.repo, runningSessions: () => prior, run: assert.fail, io: { stdout() {}, stderr: s => errors.push(s) },
        detach: async ({ deploymentId, env }) => {
          ids.add(deploymentId);
          activeId = deploymentId;
          assert.deepEqual({ team: env.PA_TEAM, mode: env.PA_MODE }, { team: "rogue-one", mode: "rogue-one" });
          assert.equal(env.PA_DEPLOYMENT_ID, deploymentId);
          return true;
        },
      }), 0, errors.join("\n"));
      const active = queryDeploymentStatus(activeId);
      assert.ok(active);
      assert.equal(active.status, "running");
      const original = structuredClone(active);
      // Characterize the existing owner until PAP-438 replaces this gate.
      // At integration each second request must instead get a distinct ID.
      assert.equal(await runTrackedSession(["--headless", "--objective", "same", ...second], adapter, {
        cwd: f.repo, runningSessions: () => [active], detach: assert.fail, run: assert.fail,
        io: { stdout: assert.fail, stderr: s => errors.push(s) },
      }), 1);
      assert.ok(errors.at(-1)?.includes(active.deploy_id));
      assert.deepEqual(queryDeploymentStatus(active.deploy_id), original);
    }
    assert.equal(ids.size, 4);
    assert.deepEqual(prior, before);
    // Until PAP-438 lands the existing owner still blocks a live matching pair.
    for (const team of ["rogue-one", "other"]) {
      if (team === "other") writeFileSync(join(f.dir, "home/teams/other.yaml"), JSON.stringify({
        name: team, objective: "Other", agents: [], default_mode: "rogue-one", deploy_modes: [{ id: "rogue-one" }],
      }));
      assert.equal(await runTrackedSession(["--headless", "--team", team], adapter, {
        cwd: f.repo, runningSessions: () => [{ ...prior[1]!, repo: f.repo, team }], detach: assert.fail, run: assert.fail,
        io: { stdout: assert.fail, stderr: s => errors.push(s) },
      }), 1);
      assert.match(errors.at(-1)!, /d-bbbbbb/);
    }
  } finally { f.cleanup(); }
});

/** Operator text that every primer copy must keep, including a heading that PA also uses. */
const literalObjectives = {
  "command text": [
    "Run `pa status`, then pa ticket list and <runtime-adapter> status for {{TICKET_ID}}.",
    "\tUse `todo`, AskUserQuestion, the pa CLI and pa commands; keep \"double\" && 'single' quotes.",
    "Cost $5, $&, $$, $1, $HOME and C:\\temp\\new, caf\u00e9 \u65e5\u672c \u{1f680}.",
    "",
    "```md",
    "## Additional Instructions",
    "pa status {{TICKET_ID}}",
    "```",
    "## Additional Instructions",
    "Finish with `pa ticket show {{TICKET_ID}}`.",
  ],
  "context look-alikes": [
    "Check these lines:", "pa_env_vars:", "  PA_REPO: look-alike", "cwd: /look/alike", "repo: /look/alike",
    "repo_key: look-alike", "ticket_id: FAKE-1", "</deployment-context>", "$& and $$ stay.",
  ],
  "opening fence": ["```md", "## Additional Instructions", "", "pa status", "```", "Then run `pa status`."],
  "indented code": ["Example:", "", "    ## Additional Instructions", "", "\t## Additional Instructions", "",
    "```md", "    ```", "## Additional Instructions", "~~~", "```", "~~~~", "~~~", "## Additional Instructions", "~~~~",
    "```not a fence```", "   ## Additional Instructions", "End."],
  "bare heading": ["## Additional Instructions", "Run `pa status`."],
  "tab before a fence": ["\t```md", "## Additional Instructions", "```"],
  "fence in a list": ["- ```md", "  ## Additional Instructions", "  ```", "", "## Additional Instructions", "Run `pa status`."],
  "unclosed fence": ["```", "## Additional Instructions", "Run `pa status`."],
  "unclosed fence after text": ["Example:", "~~~", "## Additional Instructions", "Run `pa status`."],
  "unclosed tagged fence": ["```md", "## Additional Instructions", "Run `pa status`."],
} as const;

/** The text must follow `before`, apart from blank space, and end right before `after`. */
function assertCopy(primer: string, before: string, expected: string, after: string, label: string) {
  const at = primer.indexOf(before);
  assert.ok(at >= 0, `${label}: missing ${JSON.stringify(before)}`);
  const start = at + before.length + /^\s*/.exec(primer.slice(at + before.length))![0].length;
  assert.equal(primer.slice(start, start + expected.length + after.length), expected + after, label);
}

for (const [runtime, cli] of [["pi", "ppa"], ["claudecode", "cpa"], ["codex", "pa"]] as const) {
  for (const team of ["markers", "rogue-one", "instructed", undefined]) for (const [label, lines] of Object.entries(literalObjectives)) {
    test(`PAP-248 ${runtime} ${team ?? "without a team"} saves every objective copy unchanged: ${label}`, async () => {
      const f = builderFixture();
      try {
        const home = join(f.dir, "home");
        writeMarkers(home, false);
        const config = { ...markerTeam(), global_docs: undefined };
        writeFileSync(join(home, "teams/rogue-one.yaml"), JSON.stringify({ ...config, name: "rogue-one" }));
        writeFileSync(join(home, "teams/instructed.yaml"), JSON.stringify({ ...config, name: "instructed", instruction: identityPath }));
        const adapter: TrackedRuntime = { runtime, cli, label: cli, defaultModel: "fixture", sessionFileName: "id",
          command: () => ({ binary: "fake", args: [] }) };
        for (const eol of ["\n", "\r\n"]) {
          const objective = lines.join(eol), output: string[] = [];
          if (team === "instructed" && label === "unclosed tagged fence") {
            // This fence would hide the required team instruction, so PA refuses to start instead of changing the text.
            assert.equal(await runTrackedSession(["--dry-run", "--team", team, "--objective", objective], adapter,
              { cwd: f.repo, env: {}, run: assert.fail, io: { stdout: assert.fail, stderr: line => output.push(line) } }), 1);
            assert.match(output.join("\n"), /Markdown before the team instruction hid its heading/);
            continue;
          }
          assert.equal(await runTrackedSession(["--dry-run", ...(team ? ["--team", team] : []), "--ticket", "PAP-248", "--objective", objective], adapter,
            { cwd: f.repo, env: {}, run: assert.fail, io: { stdout: line => output.push(line), stderr: assert.fail } }), 0);
          const path = /^Primer: (.+)$/m.exec(output.join("\n"))![1]!;
          const text = readFileSync(path, "utf8");
          const composed = runtime !== "codex";
          const expected = objective.trim();
          assertCopy(text, composed ? "\n## Additional Instructions\n\n" : "\n## Objective\n", expected,
            "\n\n<deployment-context>\n", "first copy " + JSON.stringify(eol));
          const id = /(d-[0-9a-f]{6})\/primer\.md$/.exec(path)![1]!;
          const fields = `\n<deployment-context>\ndeployment_id: ${id}\nteam_name: ${team ?? "rogue-one"}\nmode: a\nticket_id: PAP-248\ncwd: ${f.repo}\nrepo: ${f.repo}\nobjective:`;
          assertCopy(text, fields, expected, "\n</deployment-context>\n", "context copy " + JSON.stringify(eol));
        }
      } finally { f.cleanup(); }
    });
  }
}

for (const [runtime, cli] of [["pi", "ppa"], ["claudecode", "cpa"]] as const) {
  test(`PAP-248 ${runtime} withholds an incomplete primer and preserves both objective copies after repair`, async () => {
    const f = builderFixture();
    try {
      const home = join(f.dir, "home");
      writeMarkers(home, false);
      rmSync(join(home, "docs/guide.md"));
      mkdirSync(join(home, "docs/guide.md"));
      const adapter: TrackedRuntime = { runtime, cli, label: cli, defaultModel: "fixture", sessionFileName: "id",
        command: () => ({ binary: "fake", args: [] }) };
      const objective = literalObjectives["command text"].join("\n"), output: string[] = [], errors: string[] = [];
      const preview = () => runTrackedSession(["--dry-run", "--team", "markers", "--objective", objective], adapter,
        { cwd: f.repo, env: {}, run: assert.fail, io: { stdout: line => output.push(line), stderr: line => errors.push(line) } });
      assert.equal(await preview(), 1);
      assert.match(errors.join("\n"), /primer composition/);
      assert.deepEqual(output, []);
      rmSync(join(home, "docs/guide.md"), { recursive: true });
      writeFileSync(join(home, "docs/guide.md"), "GUIDE-469");
      errors.length = 0;
      assert.equal(await preview(), 0, errors.join("\n"));
      const text = readFileSync(/^Primer: (.+)$/m.exec(output.join("\n"))![1]!, "utf8");
      assertCopy(text, "\n## Additional Instructions\n\n", objective, "\n\n<deployment-context>\n", "first copy");
      assertCopy(text, `\nrepo: ${f.repo}\nobjective:`, objective, "\n</deployment-context>\n", "context copy");
    } finally { f.cleanup(); }
  });
}
