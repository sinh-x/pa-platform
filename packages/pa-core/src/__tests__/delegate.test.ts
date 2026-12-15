// PAP-406 V-10: the delegate operation of a running Builder Manager.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { mkdirSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import test from "node:test";
import { runDelegateCommand } from "../cli/commands/builder.js";
import { BuilderSessionError } from "../deploy/builder-session.js";
import { getDeployPaths } from "../deploy/paths.js";
import { repositoryMutationLeasePath } from "../deploy/repository-admission.js";
import { resolveBuilderManagerCaller } from "../operations/builder-manager-caller.js";
import { delegateCommand, delegateImplement, type DelegateOptions } from "../operations/delegate.js";
import type { DeploymentStatus, RuntimeName } from "../types.js";
import { REPO_KEY, TICKET, builderFixture, callerSeams, clearPaEnvironment, git, managerStatus, refusal, type BuilderFixture } from "./builder-session-fixture.js";

clearPaEnvironment();

const RUNTIMES: readonly RuntimeName[] = ["pi", "claudecode"];
const ID = "d-aaaaaa";
const NOT_RUN = "Delegate not run: it works only inside a running Builder Manager session with a ticket.";

function withFixture(run: (f: BuilderFixture) => void): void {
  const f = builderFixture();
  try { run(f); } finally { f.cleanup(); }
}

/** Nothing was started: no lease, no Treehouse call, no change in either checkout. */
function assertNothingStarted(f: BuilderFixture): void {
  assert.equal(existsSync(repositoryMutationLeasePath(f.checkout, "implement")), false);
  assert.equal(existsSync(repositoryMutationLeasePath(f.repo)), false);
  assert.deepEqual(f.treehouseCalls, []);
  assert.equal(git(["status", "--porcelain"], f.repo), "");
  assert.equal(git(["status", "--porcelain"], f.checkout), "");
}

test("delegateCommand is the operator launch command for the child Implement", () => {
  assert.equal(delegateCommand("PAP-406", "pa-platform"), "pa deploy builder --mode implement --ticket PAP-406 --repo pa-platform");
  assert.equal(delegateCommand("PAP-406", "pa-platform", "pi"), "pa deploy builder --mode implement --ticket PAP-406 --repo pa-platform --runtime pi");
  assert.equal(delegateCommand("PAP-406", "pa-platform", "claudecode"), "pa deploy builder --mode implement --ticket PAP-406 --repo pa-platform --runtime claudecode");
});

test("a caller that is not a running Builder Manager with a ticket is refused with five fields", () => withFixture((f) => {
  const row = (overrides: Partial<DeploymentStatus>): DeploymentStatus => managerStatus(f, ID, "pi", overrides);
  const cases: Array<[string, string | undefined, DeploymentStatus | null | (() => never), RegExp]> = [
    ["no deployment in the environment", undefined, row({}), /Reason: this shell is not inside a PA deployment\./],
    ["empty deployment ID", "", row({}), /Reason: this shell is not inside a PA deployment\./],
    ["malformed deployment ID", "d-XYZ", row({}), /Reason: this shell is not inside a PA deployment\./],
    ["deployment ID with a path", "../d-aaaaaa", row({}), /Reason: this shell is not inside a PA deployment\./],
    ["not in the registry", ID, null, /Reason: deployment d-aaaaaa is not in the registry\./],
    ["registry unreadable", ID, () => { throw new Error("database is locked"); }, /Reason: the registry record of deployment d-aaaaaa could not be read\./],
    ["another team", ID, row({ team: "requirements", mode: "analyze" }), /Reason: deployment d-aaaaaa is requirements\/analyze, not builder\/manager\./],
    ["builder implement", ID, row({ mode: "implement" }), /Reason: deployment d-aaaaaa is builder\/implement, not builder\/manager\./],
    ["builder without a mode", ID, row({ mode: undefined }), /Reason: deployment d-aaaaaa is builder\/default, not builder\/manager\./],
    ["finished", ID, row({ status: "success" }), /Reason: deployment d-aaaaaa is success, not running\./],
    ["crashed", ID, row({ status: "crashed" }), /Reason: deployment d-aaaaaa is crashed, not running\./],
    ["no ticket", ID, row({ ticket_id: undefined }), /Reason: deployment d-aaaaaa has no ticket\./],
    ["historical runtime", ID, row({ runtime: "opencode" as never }), /Reason: deployment d-aaaaaa runs on an unsupported runtime\./],
    ["no runtime", ID, row({ runtime: undefined }), /Reason: deployment d-aaaaaa runs on an unsupported runtime\./],
    ["no repository", ID, row({ repo_root: undefined }), /Reason: deployment d-aaaaaa is not bound to a registered repository\./],
    ["unregistered repository", ID, row({ repo_root: f.dir }), /Reason: deployment d-aaaaaa is not bound to a registered repository\./],
    ["a linked worktree as its root", ID, row({ repo_root: f.checkout }), /Reason: deployment d-aaaaaa is not bound to a registered repository\./],
  ];
  for (const [name, deploymentId, status, reason] of cases) {
    const seams = callerSeams(deploymentId, status as DeploymentStatus | null);
    const error = refusal(() => delegateImplement(seams), NOT_RUN);
    assert.match(error.message, reason, name);
    assert.match(error.message, /Condition: Nothing was started, claimed or changed\./, name);
    assert.match(error.message, /Correction: Run this from inside a Builder Manager session\./, name);
    assert.equal(error.holderDeploymentId, undefined);
    refusal(() => resolveBuilderManagerCaller("Writer claim", seams), "Writer claim not run: it works only inside a running Builder Manager session with a ticket.");
  }
  assert.deepEqual(f.activity(ID), [], "a refused caller records no activity");
  assert.equal(existsSync(getDeployPaths(ID).deployDir), false);
  assertNothingStarted(f);
}));

test("the caller is read from the deployment's registry row, never from the working directory", () => withFixture((f) => {
  for (const runtime of RUNTIMES) {
    const seams = callerSeams(ID, managerStatus(f, ID, runtime, { repo_root: undefined, repo: f.repo, pid: undefined }));
    const caller = resolveBuilderManagerCaller("Delegate", seams);
    assert.deepEqual(caller, { deploymentId: ID, deploymentDirectory: getDeployPaths(ID).deployDir, activityLogPath: getDeployPaths(ID).activityLogPath,
      ticket: TICKET, repoKey: REPO_KEY, repoRoot: f.repo, runtime });
    assert.ok(Object.isFrozen(caller));
    assert.deepEqual(seams.lookups, [ID]);
    assert.equal(resolveBuilderManagerCaller("Delegate", callerSeams(ID, managerStatus(f, ID, runtime, { pid: 4242 }))).pid, 4242);
  }
}));

for (const runtime of RUNTIMES) {
  test(`${runtime} Manager: print mode returns the launch command, starts nothing, and records one activity entry`, () => withFixture((f) => {
    const seams = callerSeams(ID, managerStatus(f, ID, runtime));
    const result = delegateImplement(seams);
    const command = `pa deploy builder --mode implement --ticket ${TICKET} --repo ${REPO_KEY}`;
    assert.deepEqual({ ...result, message: undefined }, { mode: "print", command, ticket: TICKET, repoKey: REPO_KEY, managerDeploymentId: ID, message: undefined });
    assert.equal("runtime" in result, false, "no --runtime: the team's configured runtime decides");
    assert.ok(Object.isFrozen(result));
    assert.match(result.message, /^Nothing was started\. Ask the operator to run this command in another terminal/);
    assert.ok(result.message.includes(`\n  ${command}\n`));
    assert.match(result.message, /holds its writer lease until it exits/);
    assertNothingStarted(f);

    const entries = f.activity(ID);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.kind, "text");
    assert.equal(entries[0]!.partType, "builder_delegate");
    assert.equal(entries[0]!.source, runtime);
    assert.equal(entries[0]!.body, `Delegate: ${command}`);
    assert.deepEqual(entries[0]!.metadata, { command, ticket: TICKET, repo: REPO_KEY });
    assert.deepEqual(readdirSync(getDeployPaths(ID).deployDir), ["activity.jsonl"], "the deployment directory gained the activity log only");

    for (const child of RUNTIMES) {
      const chosen = delegateImplement({ ...seams, runtime: child });
      assert.equal(chosen.command, `${command} --runtime ${child}`);
      assert.equal(chosen.runtime, child);
      assert.ok(chosen.message.includes(`${command} --runtime ${child}`));
    }
    const all = f.activity(ID);
    assert.equal(all.length, 3, "one entry per successful delegate call");
    assert.deepEqual(all[2]!.metadata, { command: `${command} --runtime claudecode`, ticket: TICKET, repo: REPO_KEY, runtime: "claudecode" });
    assertNothingStarted(f);
  }));
}

test("tracked Managers print a portable command from either checkout, using only the start event", () => withFixture(f => {
  writeFileSync(join(f.dir, "pa"), '#!/bin/sh\nprintf "%s\\0" "$PWD" "$@"\n', { mode: 0o755 });
  const objective = "Phase: it's here; $(x) \\ \\\\ '# !";
  for (const runtime of RUNTIMES) for (const root of [f.checkout, f.repo]) {
    const options = { ...callerSeams(ID, managerStatus(f, ID, runtime, { repo_root: root })),
      events: () => [{ event: "started" as const, team: "builder", deployment_id: ID, timestamp: "now", note: `${runtime === "pi" ? "ppa" : "cpa"}-run/v1 track-only` }] };
    const result = delegateImplement({ ...options, objective });
    assert.equal(result.message, result.command);
    assert.equal(result.objective, objective);
    for (const shell of ["bash", "fish"]) {
      const printed = execFileSync(shell, [shell === "bash" ? "--noprofile" : "--no-config", "-c", result.command], { cwd: f.checkout, env: { ...process.env, PATH: `${f.dir}:${process.env.PATH}` }, encoding: "utf8" });
      assert.deepEqual(printed.split("\0"), [f.repo, "run", runtime === "pi" ? "pi" : "claude", "--team", "builder", "--mode", "implement", "--ticket", TICKET, "--ticket-worktree", "--objective", objective, ""]);
    }
    assert.match(delegateImplement({ ...options, runtime: "claudecode" }).command, /pa run claude /);
    const background = delegateImplement({ ...options, headless: true });
    assert.equal(background.message, background.command);
    assert.match(background.command, / --ticket-worktree --headless$/);
    for (const invalid of ["x".repeat(1025), "a\nb"]) refusal(() => delegateImplement({ ...options, objective: invalid }));
  }
  assert.equal(f.activity(ID).length, 12);
  assertNothingStarted(f);
}));

test("a child runtime PA cannot launch is refused and records nothing", () => withFixture((f) => {
  const seams = callerSeams(ID, managerStatus(f, ID, "pi"));
  for (const runtime of ["opencode", "claude", "PI", "", " pi"]) {
    const error = refusal(() => delegateImplement({ ...seams, runtime }), "Delegate not run: the child runtime is not one PA can launch.");
    assert.match(error.message, /Reason: the runtime must be pi or claudecode\./, runtime);
    assert.match(error.message, /Condition: Nothing was started\./);
  }
  assert.deepEqual(f.activity(ID), []);
  assertNothingStarted(f);
}));

test("headless is refused unless the runtime profile declares it, and the refusal carries the command", () => withFixture((f) => {
  const seams = callerSeams(ID, managerStatus(f, ID, "claudecode"));
  const command = `pa deploy builder --mode implement --ticket ${TICKET} --repo ${REPO_KEY}`;
  const asked: Array<RuntimeName | undefined> = [];
  const unsupported: DelegateOptions[] = [
    { ...seams, headless: true },
    { ...seams, headless: true, headlessSupported: (runtime: RuntimeName | undefined) => { asked.push(runtime); return false; } },
    { ...seams, headless: true, runtime: "pi", headlessSupported: (runtime: RuntimeName | undefined) => { asked.push(runtime); return false; } },
  ];
  for (const options of unsupported) {
    const error = refusal(() => delegateImplement(options), "Delegate not run: a headless child session is not supported on this runtime.");
    assert.match(error.message, /Condition: No child session was started\./);
    assert.match(error.message, /declares delegate headless as unsupported/);
    assert.ok(error.message.includes(`Ask the operator to run this in another terminal: ${command}${options.runtime ? ` --runtime ${options.runtime}` : ""}.`));
    assert.match(error.message, /Resume Action: Call delegate without --headless to get the same command/);
  }
  assert.deepEqual(asked, [undefined, "pi"]);
  assert.deepEqual(f.activity(ID), [], "a refused headless request records nothing");
  assertNothingStarted(f);

  // A profile that declares headless support lets the call through; the operation itself still only prints.
  const supported = delegateImplement({ ...seams, headless: true, runtime: "pi", headlessSupported: runtime => runtime === "pi" });
  assert.equal(supported.mode, "print");
  assert.equal(supported.command, `${command} --runtime pi`);
  assert.equal(f.activity(ID).length, 1);
  assertNothingStarted(f);

  // headlessSupported is not consulted when headless was not asked for.
  assert.equal(delegateImplement({ ...seams, headless: false, headlessSupported: () => { throw new Error("must not be asked"); } }).command, command);
  // An invalid runtime is reported before the headless capability.
  refusal(() => delegateImplement({ ...seams, headless: true, runtime: "opencode", headlessSupported: () => true }), "Delegate not run: the child runtime is not one PA can launch.");
}));

test("the delegate command prints help without a session and refuses outside one", () => {
  const out: string[] = [], err: string[] = [];
  const io = { stdout: (text: string) => { out.push(text); }, stderr: (text: string) => { err.push(text); } };
  assert.equal(runDelegateCommand(["--help"], io, "cpa"), 0);
  assert.equal(out[0], "Usage: cpa delegate [options]");
  assert.ok(out.some(line => line.includes("Nothing is started.")));
  for (const flag of ["--runtime <pi|claudecode|codex>", "--headless", "--json"]) assert.ok(out.some(line => line.includes(flag)), flag);
  assert.deepEqual(err, []);

  out.length = 0;
  assert.equal(runDelegateCommand(["--bogus"], io, "ppa"), 1);
  assert.equal(err.length, 1);
  assert.deepEqual(out, []);

  assert.equal(process.env["PA_DEPLOYMENT_ID"], undefined);
  assert.throws(() => runDelegateCommand([], io, "ppa"), (error: unknown) => error instanceof BuilderSessionError && error.message.startsWith(NOT_RUN));
  assert.deepEqual(out, []);
});

test("tracked Codex Manager previews each child without writer authority or a launch", () => withFixture(f => {
  const dir = getDeployPaths(ID).deployDir;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "codex-launch.json"), JSON.stringify({ nonce: "fixture", cwd: f.repo }));
  const status = managerStatus(f, ID, "pi", { runtime: "codex", repo: f.repo });
  const start = { event: "started" as const, deployment_id: ID, team: "builder", mode: "manager", ticket_id: TICKET,
    runtime: "codex", binary: "cxpa", repo: f.repo, repo_root: f.repo, timestamp: status.started_at, note: "cxpa-run/v1 track-only" };
  const options = { ...callerSeams(ID, status), events: () => [start], headless: true,
    environment: { PA_DEPLOYMENT_ID: ID, PA_DEPLOYMENT_DIR: dir, PA_TICKET_ID: TICKET, PA_TRACK_ONLY: "1", PA_CODEX_LAUNCH: "fixture" },
    readTicket: () => ({ id: TICKET, project: REPO_KEY, status: "implementing" as const, linkedBranches: [] }) };
  const invalid = refusal(() => delegateImplement({ ...options, runtime: "unknown" }));
  assert.match(invalid.message, /Correction: Choose --runtime pi, --runtime claudecode or --runtime codex/);
  for (const [runtime, selector] of [[undefined, "codex"], ["pi", "pi"], ["claudecode", "claude"]] as const) {
    const result = delegateImplement({ ...options, runtime });
    assert.equal(result.mode, "print");
    assert.match(result.command, new RegExp("pa run " + selector + " .*--ticket-worktree --headless$"));
  }
  for (const runtime of RUNTIMES) {
    const parent = callerSeams(ID, managerStatus(f, ID, runtime));
    const events = () => [{ ...start, runtime, note: (runtime === "pi" ? "ppa" : "cpa") + "-run/v1 track-only" }];
    assert.match(delegateImplement({ ...parent, events, runtime: "codex", readTicket: options.readTicket }).command, /pa run codex /);
    refusal(() => delegateImplement({ ...parent, runtime: "codex" }));
  }
  refusal(() => resolveBuilderManagerCaller("Writer claim", options));
  refusal(() => delegateImplement({ ...options, events: () => [{ ...start, ticket_id: "PAP-999" }] }));
  refusal(() => delegateImplement({ ...options, readTicket: () => undefined }));
  refusal(() => delegateImplement({ ...options, readTicket: () => ({ ...options.readTicket(), project: "other" }) }));
  refusal(() => delegateImplement({ ...options, readTicket: () => ({ ...options.readTicket(), status: "done" }) }));
  refusal(() => delegateImplement({ ...options, environment: { ...options.environment, PA_CODEX_LAUNCH: "other" } }));
  assertNothingStarted(f);
}));
