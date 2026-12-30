import { writeRogueOne } from "../../../pa-core/src/__tests__/tracked-launch-fixture.js";
import { activityDrained, decisionTime } from "@pa-platform/pa-core/tracked-hooks";
import { checkTrackedToolCall } from "@pa-platform/pa-core/tracked-tool-safety";
import { faultCorpus, holdLock, isolationMatrix, ownerFaults, savedTasks, throughNested,
  type Change, type Row, type Surface } from "../../../pa-core/src/__tests__/tracked-adapter-faults.js";
import { fixtureOwner } from "../../../pa-core/src/__tests__/tracked-hooks-owner.js";
import { piHost } from "./tracked-pi-host.js";
import { checkFieldFailures, checkSavedPrimer, writeMarkers } from "../../../pa-core/src/__tests__/team-instruction-fixture.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PA_TRACK_ONLY_ENV, closeDb, creationDigest, getDeploymentEvents, queryDeploymentStatus, queryDeploymentStatuses, writePiForegroundCompletion, type TrackedRunner } from "@pa-platform/pa-core";
import registerStandaloneContext from "../context-extension.js";
import type { PiRuntime, PiToolDefinition } from "../pi-extension/index.js";
import { runLocalDataTool } from "../run-data-worker.js";
import { registerRunDataTools } from "../run-data-tools.js";
import { runTrackedPi } from "../run.js";
import { authorizeTrackedOrdinaryReference, TRACKED_PI_RUN_NOTE } from "../tracked-reference.js";
import registerSessionUtilities from "../session-utilities-extension.js";
import registerPaTrackExtension, { PI_SESSION_POINTER } from "../track-extension.js";

const builder = { name: "builder", description: "Builder", objective: "Build the approved change.", agents: [{ name: "lead", role: "Lead" }], default_mode: "implement",
  deploy_modes: [{ id: "implement", label: "Implement", mode_type: "interactive", skills: [{ name: "pa-session-log", "inject-as": "reference" }, { name: "absent-skill", "inject-as": "reference" }] }] };

interface Fixture { root: string; work: string; skills: string }
interface Launch { binary: string; args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv }

async function withFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const saved = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PA_|GIT_|HOME$)/.test(key)));
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ppa-run-"));
  // `work` is neither a Git repository nor a registered repository: a tracked launch needs neither.
  const work = join(root, "work"), aiUsage = join(root, "ai-usage"), config = join(root, "config"), teams = join(root, "teams"), skills = join(root, "skills"), home = join(root, "home");
  for (const dir of [work, join(aiUsage, "tickets"), config, teams, join(skills, "pa-session-log"), home]) mkdirSync(dir, { recursive: true });
  writeRogueOne(root);
  writeFileSync(join(teams, "builder.yaml"), JSON.stringify(builder));
  writeFileSync(join(skills, "pa-session-log", "SKILL.md"), "---\nname: pa-session-log\ndescription: Session log\n---\nWrite the log.\n");
  writeFileSync(join(config, "config.yaml"), "repos: {}\n");
  for (const key of Object.keys(process.env)) if (/^(PA_|GIT_)/.test(key)) delete process.env[key];
  Object.assign(process.env, { PA_PLATFORM_HOME: root, PA_PLATFORM_TEAMS: teams, PA_PLATFORM_SKILLS: skills, PA_PLATFORM_CONFIG: config, PA_AI_USAGE_HOME: aiUsage, PA_REGISTRY_DB: join(root, "registry.db"), HOME: home });
  try { await run({ root, work, skills }); }
  finally {
    closeDb();
    for (const key of Object.keys(process.env)) if (/^(PA_|GIT_)/.test(key)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  }
}

function harness(f: Fixture, script: (launch: Launch) => { exitCode: number; signal?: NodeJS.Signals; errorMessage?: string } = () => ({ exitCode: 0 })) {
  const launches: Launch[] = [], stdout: string[] = [], stderr: string[] = [];
  const run: TrackedRunner = async (binary, args, opts) => {
    const launch = { binary, args, cwd: opts.cwd, env: opts.env };
    launches.push(launch);
    opts.onPid?.(process.pid);
    return script(launch);
  };
  return { launches, stdout, stderr, deps: { releaseOwner: fixtureOwner(f.root), run, cwd: f.work, binary: "pi-fake", extensionPath: "/ext/track-extension.js", utilitiesExtensionPath: "/ext/session-utilities-extension.js", io: { stdout: (line: string) => { stdout.push(line); }, stderr: (line: string) => { stderr.push(line); } } } };
}

test("ambiguous alias stops before checkout or recording; qualified retry uses the same intent throughout", async () => {
  await withFixture(async f => {
    writeFileSync(join(f.root, "config.yaml"), 'model_aliases: {pi: {openai: {fast: first}, deepseek: {fast: second}}}');
    const h = harness(f);
    const before = readdirSync(f.root);
    assert.equal(await runTrackedPi(["--ticket-worktree", "--ticket", "PAP-427", "--model=fast"], h.deps), 1);
    assert.equal(h.launches.length, 0);
    assert.deepEqual(readdirSync(f.root), before);
    assert.deepEqual(readdirSync(join(f.root, "ai-usage")), ["tickets"]);
    assert.match(h.stderr[0]!, /more than one provider/);
    assert.ok(h.stderr[0]!.length <= 2000);
    for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(h.stderr[0]!.split(`${label}:`).length, 2);
    assert.equal(await runTrackedPi(["--dry-run", "--model=deepseek/fast"], h.deps), 0);
    assert.match(h.stdout.join("\n"), /--model second --provider deepseek/);
    assert.equal(await runTrackedPi(["--provider", "deepseek", "--model", "fast"], h.deps), 0);
    const { args, env } = h.launches[0]!;
    assert.deepEqual(args.slice(-4), ["--model", "second", "--provider", "deepseek"]);
    assert.equal(env.PA_MODEL, "second");
    assert.equal(env.PA_PROVIDER, "deepseek");
    assert.equal(getDeploymentEvents(env.PA_DEPLOYMENT_ID!)[0]!.models?.team, "second");
  });
});

test("ppa run identifies missing team and mode options without disclosing unsafe labels or misdiagnosing load errors", async () => {
  await withFixture(async f => {
    for (const [argv, reason] of [
      [["--team", "nobody"], /team nobody .*ppa teams/s],
      [["--team", "builder", "--mode", "none"], /team builder has no mode none.*ppa deploy builder --list-modes/s],
      [["--team", "private-token"], /ppa teams/],
      [["--team", "builder", "--mode", "private-token"], /ppa deploy builder --list-modes/],
      [["--team", "z".repeat(65)], /ppa teams/],
      [["--team", "bad\nReason: private-token"], /value of --team/],
      [["--team", "broken"], /could not load the selected team/],
    ] as const) {
      if (argv[1] === "broken") writeFileSync(join(f.root, "teams/broken.yaml"), "not: [valid");
      const h = harness(f);
      assert.equal(await runTrackedPi(argv, h.deps), 1);
      assert.deepEqual(h.stdout, []);
      assert.equal(h.stderr.length, 1);
      const message = h.stderr[0]!;
      assert.match(message, reason);
      assert.doesNotMatch(message, /private-token|z{65}|\x1b|broken.yaml/);
      assert.ok(message.length <= 2000);
      for (const key of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(message.split(key + ":").length, 2);
      assert.equal(h.launches.length, 0);
    }
    assert.equal(queryDeploymentStatuses().length, 0);
  });
});

test("ppa run keeps the operator's Pi profile, records the session and shares the selected skills", async () => {
  await withFixture(async f => {
    const h = harness(f);
    assert.equal(await runTrackedPi(["--team", "builder", "--ticket", "PAP-419", "--model", "gpt-test", "--provider", "openai"], h.deps), 0, h.stderr.join("\n"));
    const launch = h.launches[0]!;
    const id = launch.env["PA_DEPLOYMENT_ID"]!;
    assert.equal(launch.binary, "pi-fake");
    assert.equal(launch.cwd, f.work);
    assert.equal(launch.env[PA_TRACK_ONLY_ENV], "1");
    // The operator's own Pi setup stays in force: discovery is not switched off and no tool list is imposed.
    for (const flag of ["--no-skills", "--no-extensions", "--no-tools", "--tools", "--no-mcp", "--no-context-files"]) assert.equal(launch.args.includes(flag), false, flag);
    assert.deepEqual(launch.args.flatMap((arg, i) => arg === "--extension" ? [launch.args[i + 1]] : []), ["/ext/track-extension.js", "/ext/session-utilities-extension.js"]);
    assert.equal(launch.args[launch.args.indexOf("--skill") + 1], join(f.skills, "pa-session-log", "SKILL.md"));
    assert.equal(launch.args.filter(arg => arg === "--skill").length, 1);
    assert.match(h.stderr.join("\n"), /Skill not shared: absent-skill/);
    assert.equal(launch.args[launch.args.indexOf("--model") + 1], "gpt-test");
    assert.equal(launch.args[launch.args.indexOf("--provider") + 1], "openai");
    assert.equal(launch.args.at(-1), "Begin the work described in your system prompt.");
    const primer = readFileSync(launch.args[launch.args.indexOf("--append-system-prompt") + 1]!, "utf8");
    assert.match(primer, /Build the approved change/);
    assert.equal(primer.split("## Launch facts").length, 2);
    assert.match(primer, /PA helpers: Todo, Question, pa_bulletin, pa_registry, pa_status, pa_ticket/);
    assert.match(primer, new RegExp(`ppa registry complete ${id}`));

    const events = getDeploymentEvents(id);
    assert.deepEqual(events.map(event => event.event), ["started", "pid", "completed"]);
    assert.equal(events[0]!.runtime, "pi");
    assert.equal(events[0]!.binary, "ppa");
    assert.equal(events[0]!.team, "builder");
    assert.equal(events[0]!.provider, "openai");
    assert.equal(events[0]!.ticket_id, "PAP-419");
    assert.equal(events[2]!.status, "partial");
    assert.match(h.stdout.join("\n"), /recorded as partial: it ended without a completion record\. To set the outcome, run: ppa registry update/);
  });
});

test("ppa run keeps the agent's completion, reports a crash and defaults to Rogue-One", async () => {
  await withFixture(async f => {
    const done = harness(f, launch => {
      writePiForegroundCompletion(launch.env["PA_DEPLOYMENT_DIR"]!, { type: "registry_complete", deploymentId: launch.env["PA_DEPLOYMENT_ID"]!, status: "success", timestamp: new Date().toISOString(), summary: "All done" });
      mkdirSync(join(launch.env["PA_DEPLOYMENT_DIR"]!, "pi"), { recursive: true });
      writeFileSync(join(launch.env["PA_DEPLOYMENT_DIR"]!, PI_SESSION_POINTER), "/sessions/one.jsonl\n");
      return { exitCode: 0 };
    });
    assert.equal(await runTrackedPi(["--", "--thinking", "low"], done.deps), 0);
    const id = done.launches[0]!.env["PA_DEPLOYMENT_ID"]!;
    assert.equal(getDeploymentEvents(id).at(-1)!.status, "success");
    assert.equal(getDeploymentEvents(id)[0]!.team, "rogue-one");
    // Passthrough arguments reach Pi unchanged and no kickoff message is added.
    assert.deepEqual(done.launches[0]!.args.slice(-2), ["--thinking", "low"]);
    assert.ok(!done.launches[0]!.args.includes("--model") && !done.launches[0]!.args.includes("--provider"));
    assert.match(done.stdout.join("\n"), /Transcript: \/sessions\/one\.jsonl/);

    const optOut = harness(f);
    assert.equal(await runTrackedPi([], { ...optOut.deps, env: { PA_RUN_UTILITIES: "0" } }), 0);
    assert.ok(!optOut.launches[0]!.args.includes("/ext/session-utilities-extension.js"));
    assert.ok(optOut.launches[0]!.args.includes("/ext/track-extension.js"));
    const primerOf = (launch: Launch) => readFileSync(join(launch.env.PA_DEPLOYMENT_DIR!, "primer.md"), "utf8");
    assert.match(primerOf(optOut.launches[0]!), /PA helpers: omitted: Todo, Question, pa_bulletin/);
    const noTools = harness(f);
    assert.equal(await runTrackedPi([], { ...noTools.deps, env: { PA_RUN_TOOLS: "0" } }), 0);
    assert.match(primerOf(noTools.launches[0]!), /PA helpers: Todo, Question; omitted: pa_bulletin/);

    const toolsOnly = harness(f);
    assert.equal(await runTrackedPi([], { ...toolsOnly.deps, env: { PA_RUN_CONTEXT: "0" } }), 0);
    assert.ok(toolsOnly.launches[0]!.args.includes("/ext/session-utilities-extension.js"));
    assert.equal(toolsOnly.launches[0]!.env["PA_RUN_CONTEXT"], "0");

    const crash = harness(f, () => ({ exitCode: 2 }));
    assert.equal(await runTrackedPi([], crash.deps), 2);
    assert.equal(getDeploymentEvents(crash.launches[0]!.env["PA_DEPLOYMENT_ID"]!).at(-1)!.event, "crashed");
    assert.match(crash.stderr.join("\n"), /did not finish cleanly: Pi exited with code 2/);

    const bad = harness(f);
    assert.equal(await runTrackedPi(["--background"], bad.deps), 1);
    assert.match(bad.stderr.join("\n"), /^Session not started: no Pi process was started and nothing was recorded\./);
    assert.match(bad.stderr.join("\n"), /--background is not a ppa run option/);
    const dry = harness(f);
    const before = queryDeploymentStatuses().length;
    assert.equal(await runTrackedPi(["--help"], dry.deps), 0);
    assert.match(dry.stdout.join("\n"), /PA_RUN_UTILITIES=0.*PA_RUN_CONTEXT=0/);
    assert.equal(await runTrackedPi(["--dry-run"], dry.deps), 0);
    assert.equal(dry.launches.length, 0);
    assert.equal(queryDeploymentStatuses().length, before);
  });
});

test("tracked Pi applies one startup effort in previews, foreground and --print, without exporting the preference", async () => {
  await withFixture(async f => {
    const h = harness(f);
    const team = join(f.root, "teams", "effort.yaml");
    writeFileSync(team, "name: effort\nobjective: Fixture\nreasoning_effort: medium\npi_model: sample/fixture\ndefault_mode: analyze\ndeploy_modes:\n- id: analyze\n  reasoning_effort: high\n- id: inspect\n");
    const check = (level: string, source: string, headless = false) => {
      const launch = h.launches.at(-1)!;
      assert.equal(launch.args[0] === "--print", headless);
      assert.equal(launch.args.filter(token => token === "--thinking").length, 1);
      assert.equal(launch.args[launch.args.indexOf("--thinking") + 1], level);
      assert.equal(launch.env.PA_MODEL, "fixture");
      assert.equal(launch.env.PA_PROVIDER, "sample");
      assert.equal(launch.env.PA_THINKING, "minimal", "leave an inherited native/context setting untouched");
      assert.match(readFileSync(join(launch.env.PA_DEPLOYMENT_DIR!, "primer.md"), "utf8"), new RegExp(`Requested effort: ${level} \\(${source}\\)`));
      return launch.env;
    };
    const deps = { ...h.deps, env: { ...process.env, PA_THINKING: "minimal" } };
    const args = ["--team", "effort"];
    for (const [tail, level, source] of [[[], "high", "mode"], [["--mode", "analyze"], "high", "mode"], [["--mode", "inspect"], "medium", "team"],
      [["--effort=low"], "low", "launch override"], [[], "high", "mode"]] as const) {
      assert.equal(await runTrackedPi([...args, ...tail], deps), 0);
      check(level, source);
    }
    for (const level of ["low", "medium", "high", "xhigh", "max"]) {
      const headless = [...args, "--headless", "--effort", level];
      assert.equal(await runTrackedPi([...headless, "--dry-run"], { ...deps, run: assert.fail, detach: assert.fail }), 0);
      assert.match(h.stdout.at(-1)!, new RegExp(`--thinking ${level}`));
      let handoff: NodeJS.ProcessEnv = {};
      assert.equal(await runTrackedPi(headless, { ...deps, detach: async opts => {
        handoff = { ...opts.env, PA_RUN_HEADLESS_SUPERVISOR: opts.deploymentId };
        return true;
      } }), 0);
      assert.equal(await runTrackedPi([], { ...h.deps, env: handoff }), 0);
      check(level, "launch override", true);
    }
    assert.equal(await runTrackedPi([...args, "--effort=low"], deps), 0);
    const env = check("low", "launch override");
    assert.equal(await runTrackedPi([...args, "--mode", "inspect"], { ...h.deps, env }), 0);
    check("medium", "team");
    assert.equal(await runTrackedPi([], { ...h.deps, env }), 0);
    assert.ok(!h.launches.at(-1)!.args.includes("--thinking"));
    assert.equal(h.launches.at(-1)!.env.PA_THINKING, "minimal");
  });
});

test("tracked Pi respects native selectors and data boundaries, and catches inherited suffix conflicts", async () => {
  await withFixture(async f => {
    const h = harness(f);
    const team = join(f.root, "teams", "effort.yaml");
    const set = (model: string, level = "medium") => writeFileSync(team, `name: effort\nobjective: Fixture\npi_model: sample/${model}\n${level ? `reasoning_effort: ${level}\n` : ""}`);
    const args = ["--team", "effort"];
    set("fixture");
    for (const passthrough of [["--thinking", "off"], ["--thinking", "minimal"], ["--model", "fixture:high"]]) {
      assert.equal(await runTrackedPi([...args, "--", ...passthrough], h.deps), 0);
      assert.deepEqual(h.launches.at(-1)!.args.slice(-2), passthrough);
      assert.equal(h.launches.at(-1)!.args.filter(token => token === "--thinking").length, Number(passthrough[0] === "--thinking"));
    }
    for (const passthrough of [["--system-prompt", "--thinking"], ["--", "--thinking"]]) {
      assert.equal(await runTrackedPi([...args, "--", ...passthrough], h.deps), 0);
      assert.deepEqual(h.launches.at(-1)!.args.slice(-4), ["--thinking", "medium", ...passthrough]);
    }
    for (const tail of [["--effort", "low", "--", "--thinking", "low"], ["--", "--thinking", "off", "--thinking", "off"],
      ["--", "--model", "fixture:high", "--thinking", "high"], ["--", "--models", "fixture:high,other"]]) {
      assert.equal(await runTrackedPi([...args, ...tail], { ...h.deps, run: assert.fail }), 1);
      assert.match(h.stderr.at(-1)!, /effort selector|cycling list/);
    }
    set("fixture:high");
    assert.equal(await runTrackedPi(args, { ...h.deps, run: assert.fail }), 1);
    assert.match(h.stderr.at(-1)!, /resolved Pi model suffix/);
    set("fixture:high", "");
    for (const level of ["high", "low"]) {
      assert.equal(await runTrackedPi([...args, "--", "--thinking", level], { ...h.deps, run: assert.fail }), 1);
      assert.match(h.stderr.at(-1)!, /More than one effort selector/);
    }
    assert.equal(await runTrackedPi(args, h.deps), 0);
    assert.ok(!h.launches.at(-1)!.args.includes("--thinking"));
    const suffix = h.launches.at(-1)!.args;
    assert.equal(suffix[suffix.indexOf("--model") + 1], "fixture:high");
    set("fixture:unrelated");
    assert.equal(await runTrackedPi(args, h.deps), 0);
    assert.ok(h.launches.at(-1)!.args.includes("fixture:unrelated"));
    assert.ok(h.launches.at(-1)!.args.includes("--thinking"));
  });
});

test("Pi excludes non-reasoning models only with matching executable and model registry evidence", async () => {
  await withFixture(async f => {
    const h = harness(f);
    writeFileSync(join(f.root, "teams", "effort.yaml"), "name: effort\nobjective: Fixture\nreasoning_effort: high\npi_model: sample/chat-only\n");
    const binary = join(f.work, "fixture-pi");
    writeFileSync(binary, "fixture only", { mode: 0o700 });
    const args = ["--team", "effort"];
    for (const selection of [[], ["--", "--provider", "sample", "--model", "chat-only"]]) {
      const deps = { ...h.deps, binary, run: assert.fail, effortEvidence: ({ executable, model }: import("@pa-platform/pa-core").TrackedEffortContext) => {
        assert.equal(executable.path, binary);
        assert.deepEqual(model, { provider: "sample", model: "chat-only" });
        return { executable, model: { id: "chat-only", provider: "sample", levels: [] } };
      } };
      assert.equal(await runTrackedPi([...args, ...selection], deps), 1);
      assert.match(h.stderr.at(-1)!, /does not support high/);
      assert.deepEqual(readdirSync(join(f.root, "ai-usage")), ["tickets"]);
    }
    for (const [path, provider] of [["/other/build", "sample"], [binary, "other-provider"]]) {
      assert.equal(await runTrackedPi(args, { ...h.deps, binary, effortEvidence: ({ executable }) => ({
        executable: { ...executable, path: path! }, model: { id: "chat-only", provider, levels: [] },
      }) }), 0);
      assert.equal(h.launches.at(-1)!.binary, binary);
      assert.match(h.stdout.join("\n"), /effective effort are unverified/);
    }
  });
});

test("ppa run records one truthful terminal event without implicitly changing the checkout", async () => {
  await withFixture(async f => {
    const git = (...args: string[]) => execFileSync("git", ["--no-optional-locks", ...args], { cwd: f.work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-b", "topic");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Fixture");
    const localFile = join(f.work, "untracked.txt");
    writeFileSync(localFile, "local changes\n");
    const snapshot = () => ({ head: git("symbolic-ref", "HEAD"), refs: git("show-ref"),
      worktrees: git("worktree", "list", "--porcelain"), status: git("status", "--porcelain=v1"), contents: readFileSync(localFile, "utf8") });
    const before = snapshot();
    const worktree = { loadRepos: () => assert.fail("--ticket alone must not select a worktree") };
    const logFile = "sessions/fixture.md";

    for (const scenario of [
      { name: "clean", exitCode: 0, event: "completed", status: "partial" },
      { name: "own completion", exitCode: 7, event: "completed", status: "success" },
      { name: "foreign completion", exitCode: 1, signal: "SIGTERM", event: "crashed", status: "crashed" },
    ] as const) {
      const h = harness(f, launch => {
        assert.equal(launch.cwd, f.work);
        const id = launch.env.PA_DEPLOYMENT_ID!;
        assert.deepEqual(getDeploymentEvents(id).map(row => row.event), ["started", "pid"]);
        assert.equal(queryDeploymentStatus(id)?.status, "running");
        if (scenario.name !== "clean") {
          writePiForegroundCompletion(launch.env.PA_DEPLOYMENT_DIR!, {
            type: "registry_complete", deploymentId: scenario.name === "own completion" ? id : "d-foreign-fixture",
            status: "success", summary: "Recorded outcome", logFile, timestamp: new Date().toISOString(),
          });
        }
        return { exitCode: scenario.exitCode, ...("signal" in scenario ? { signal: scenario.signal } : {}) };
      });
      assert.equal(await runTrackedPi(["--ticket", "TST-1"], { ...h.deps, worktree }), scenario.exitCode, scenario.name);
      assert.equal(h.launches.length, 1);
      const id = h.launches[0]!.env.PA_DEPLOYMENT_ID!;
      const events = getDeploymentEvents(id);
      assert.deepEqual(events.map(row => row.event), ["started", "pid", scenario.event], scenario.name);
      assert.equal(queryDeploymentStatus(id)?.status, scenario.status);
      const terminal = events.at(-1)!;
      if (scenario.name === "clean") assert.equal(terminal.fallback, true);
      else if (scenario.name === "own completion") {
        assert.equal(terminal.summary, "Recorded outcome");
        assert.equal(terminal.log_file, logFile);
      } else {
        assert.equal(terminal.log_file, undefined);
        assert.equal(terminal.exit_code, scenario.exitCode);
        assert.match(terminal.error ?? "", /Pi was stopped by SIGTERM/);
      }
      assert.deepEqual(snapshot(), before, scenario.name);
    }
  });
});

test("the standalone Pi views register no tools or tool gates and cannot change the ticket", async () => {
  const events = new Map<string, Function[]>(), commands = new Map<string, { handler: (args: string, ctx: unknown) => unknown }>();
  const keys: string[] = [], status: Array<string | undefined> = [], notices: string[] = [];
  const host = {
    on: (event: string, callback: Function) => { events.set(event, [...events.get(event) ?? [], callback]); },
    registerCommand: (command: string, handler: { handler: (args: string, ctx: unknown) => unknown }) => { commands.set(command, handler); },
    registerShortcut: (key: string) => { keys.push(key); },
    registerTool: () => assert.fail("Must not register a managed tool"), setActiveTools: () => assert.fail("Must not change tool choices"),
  };
  registerStandaloneContext(host as never, { PA_DEPLOYMENT_ID: "d-123456" });
  assert.equal(commands.size, 0, "managed PA already owns these views");
  registerStandaloneContext(host as never, { PA_RUN_CONTEXT: "0" });
  assert.equal(commands.size, 0);
  registerStandaloneContext(host as never, {});
  assert.deepEqual([...commands.keys()], ["pa-context", "pa-git-context"]);
  assert.deepEqual(keys, ["alt+i", "alt+g"]);
  assert.ok(!events.has("tool_call"));
  const ctx = { cwd: process.cwd(), hasUI: true, mode: "tui", model: { provider: "demo", id: "test" }, sessionManager: { getBranch: () => [] },
    ui: { setStatus: (_: string, s?: string) => status.push(s), notify: (msg: string) => notices.push(msg), input: () => assert.fail("read-only view") } };
  try {
    for (const start of events.get("session_start")!) start({}, ctx);
    assert.match(status[0]!, /^PA unavailable/);
    assert.doesNotMatch(status[0]!, /todo:|Tasks|No task|demo\/test/);
    await commands.get("pa-context")!.handler("ticket PAP-419", ctx);
    assert.match(notices[0]!, /^No ticket changed/);
  } finally { await Promise.all(events.get("session_shutdown")!.map(end => end({}, ctx))); }
});

test("Pi lifecycle inventory matches actual registrations with and without context", () => {
  const inventory = JSON.parse(readFileSync(new URL("../../../../docs/pap-463/inventory.json", import.meta.url), "utf8"));
  const ids = inventory.rows.map((row: { id: string }) => row.id) as string[];
  for (const [context, mode] of [["0", "foreground"], ["1", "foreground"], ["1", "headless"]] as const) {
    const events: string[] = [];
    const host = { on: (event: string) => { events.push(event); }, registerTool() {}, registerCommand() {} } as PiRuntime;
    registerSessionUtilities(host, { PA_TRACK_ONLY: "1", PA_TASK_SOCKET: "unavailable", PA_DEPLOYMENT_ID: "d-abc123",
      PA_DEPLOYMENT_DIR: "/unused", PA_PI_EXECUTION_MODE: mode, PA_RUN_CONTEXT: context, PA_RUN_EDITORS: "0" });
    const matching = ids.filter(id => id.startsWith(context === "0" ? "pi-lifecycle:todo:" : "pi-lifecycle:") &&
      (mode === "foreground" || !id.startsWith("pi-lifecycle:agent-context-ui:")));
    const names = (rows: string[]) => rows.map(id => id.split(":")[2]).sort();
    assert.notDeepEqual(names(matching.filter(id => id !== "pi-lifecycle:todo:session_before_switch")), events.sort());
    assert.deepEqual(names(matching), events);
  }
});

test("session utilities add only todo, question and read-only panels; a tracked run publishes only its task list", async t => {
  const root = mkdtempSync(join(tmpdir(), "ppa-utilities-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { PA_TRACK_ONLY: "1", PA_DEPLOYMENT_ID: "d-abc123", PA_DEPLOYMENT_DIR: root };
  const tools = new Map<string, PiToolDefinition>(), commands = new Set<string>();
  const events = new Map<string, Array<(event: unknown, context: unknown) => unknown>>();
  const host = {
    on: (event: string, callback: (event: unknown, ctx: unknown) => unknown) => { events.set(event, [...events.get(event) ?? [], callback]); },
    registerCommand: (name: string) => { commands.add(name); },
    registerTool: (tool: PiToolDefinition) => { assert.ok(!tools.has(tool.name)); tools.set(tool.name, tool); },
    setActiveTools: () => assert.fail("Must not change active tools"),
  } as PiRuntime;
  registerSessionUtilities(host, { ...env, PA_TRACK_ONLY: undefined });
  registerSessionUtilities(host, { ...env, PA_RUN_UTILITIES: "0" });
  assert.deepEqual([tools.size, commands.size, events.size], [0, 0, 0]);
  registerSessionUtilities(host, { ...env, PA_RUN_CONTEXT: "0", PA_RUN_TOOLS: "0", PA_RUN_EDITORS: "0" });
  assert.deepEqual([...tools.keys()], ["todo", "question"]);
  assert.equal(commands.size, 0);
  assert.ok(!events.has("tool_call"));
  assert.doesNotMatch(tools.get("todo")!.promptGuidelines!.join(" "), /before shutdown|repository mutation/i);

  let branch: unknown[] = [];
  const ctx = { cwd: root, hasUI: false, mode: "print", sessionManager: { getBranch: () => branch } };
  const emit = async (name: string) => { for (const handler of events.get(name) ?? []) await handler({}, ctx); };
  const execute = (name: string, input: Record<string, unknown>) => tools.get(name)!.execute("fixture", input, undefined, undefined, ctx);
  await emit("session_start");
  const result = await execute("todo", { action: "add", text: "Check session utilities" });
  assert.match((await execute("todo", { action: "list" })).content[0]!.text, /Check session utilities/);
  branch = [{ type: "message", message: { role: "toolResult", toolName: "todo", details: result.details } }];
  await execute("todo", { action: "start", id: 1 });
  await emit("session_tree");
  assert.deepEqual((await execute("todo", { action: "list" })).details.tasks, result.details.tasks);
  branch = [];
  await emit("session_start");
  assert.deepEqual((await execute("todo", { action: "list" })).details.tasks, []);
  assert.equal((await execute("question", { question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] })).details.outcome, "ui_unavailable");
  assert.deepEqual(readdirSync(root), ["deployment-tasks.json"], "The task list is the only deployment artifact");

  tools.clear();
  events.clear();
  registerSessionUtilities(host, {});
  assert.deepEqual([...commands], ["pa-context", "pa-git-context"]);
  assert.deepEqual([...tools.keys()], ["todo", "question"]);
  const status: Array<string | undefined> = [];
  const interactive = { ...ctx, hasUI: true, mode: "tui", ui: { setStatus: (_: string, value: string | undefined) => status.push(value) } };
  branch = [{ type: "message", message: { role: "toolResult", toolName: "todo", details: result.details } }];
  try {
    for (const handler of events.get("session_start") ?? []) await handler({}, interactive);
    assert.match(status[0]!, /^PA unavailable · 0\/1/);
  } finally {
    for (const handler of events.get("session_shutdown") ?? []) await handler({}, interactive);
  }
});

function utilitiesHost(env: NodeJS.ProcessEnv, root: string) {
  const tools = new Map<string, PiToolDefinition>();
  const events = new Map<string, Array<(event: unknown, context: unknown) => unknown>>();
  const host = {
    on: (event: string, callback: (event: unknown, ctx: unknown) => unknown) => { events.set(event, [...events.get(event) ?? [], callback]); },
    registerCommand: () => undefined,
    registerTool: (tool: PiToolDefinition) => { tools.set(tool.name, tool); },
  } as PiRuntime;
  registerSessionUtilities(host, { PA_RUN_CONTEXT: "0", PA_RUN_TOOLS: "0", PA_RUN_EDITORS: "0", ...env });
  const state = { branch: [] as unknown[] };
  const ctx = { cwd: root, hasUI: false, mode: "print", sessionManager: { getBranch: () => state.branch } };
  return { tools, state,
    emit: async (name: string) => { for (const handler of events.get(name) ?? []) await handler({}, ctx); },
    todo: (input: Record<string, unknown>) => tools.get("todo")!.execute("fixture", input, undefined, undefined, ctx) };
}

test("a tracked pa run publishes every todo result and restored branch to its deployment (PAP-423)", async t => {
  const root = mkdtempSync(join(tmpdir(), "ppa-run-tasks-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const snapshot = () => JSON.parse(readFileSync(join(root, "deployment-tasks.json"), "utf8"));
  const h = utilitiesHost({ PA_TRACK_ONLY: "1", PA_DEPLOYMENT_ID: "d-abc123", PA_DEPLOYMENT_DIR: root }, root);
  // The tracked run keeps the lighter guidance of PAP-419.
  assert.doesNotMatch(h.tools.get("todo")!.promptGuidelines!.join(" "), /before shutdown|repository mutation/i);
  await h.emit("session_start");
  assert.deepEqual(snapshot().tasks, []);
  let first: unknown;
  for (const input of [{ action: "add", text: "A" }, { action: "add", text: "B" }, { action: "start", id: 1 }, { action: "complete", id: 1 }]) {
    const result = await h.todo(input);
    first ??= result.details;
    assert.deepEqual(snapshot().tasks, result.details.tasks, JSON.stringify(input));
    assert.equal(snapshot().nextId, result.details.nextId);
  }
  const final = snapshot();
  assert.equal(final.deploymentId, "d-abc123");
  assert.deepEqual(final.tasks.map((task: { id: number; status: string }) => [task.id, task.status]), [[1, "completed"], [2, "pending"]]);
  assert.equal(final.nextId, 3);

  // A restored branch wins over what was published before.
  h.state.branch = [{ type: "message", message: { role: "toolResult", toolName: "todo", details: first } }];
  await h.emit("session_tree");
  assert.deepEqual(snapshot().tasks.map((task: { id: number; text: string; status: string }) => [task.id, task.text, task.status]), [[1, "A", "pending"]]);
});

test("plain Pi and PA_RUN_UTILITIES=0 publish no task list (PAP-423)", async t => {
  const root = mkdtempSync(join(tmpdir(), "ppa-run-tasks-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const env of [{ PA_DEPLOYMENT_DIR: root }, { PA_TRACK_ONLY: "1", PA_DEPLOYMENT_DIR: root }, { PA_TRACK_ONLY: "1", PA_DEPLOYMENT_ID: " ", PA_DEPLOYMENT_DIR: root }]) {
    const plain = utilitiesHost(env, root);
    await plain.emit("session_start");
    assert.match((await plain.todo({ action: "add", text: "Private" })).content[0]!.text, /Task added/);
  }
  assert.deepEqual(readdirSync(root), []);
  const optOut = utilitiesHost({ PA_TRACK_ONLY: "1", PA_DEPLOYMENT_ID: "d-abc123", PA_DEPLOYMENT_DIR: root, PA_RUN_UTILITIES: "0" }, root);
  assert.equal(optOut.tools.size, 0);
  assert.deepEqual(readdirSync(root), []);
});

test("a failed task list write never fails the todo call and is recorded once (PAP-423)", async t => {
  const root = mkdtempSync(join(tmpdir(), "ppa-run-tasks-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const blocked = join(root, "not-a-directory"), log = join(root, "activity.jsonl");
  writeFileSync(blocked, "fixture");
  const h = utilitiesHost({ PA_TRACK_ONLY: "1", PA_DEPLOYMENT_ID: "d-abc123", PA_DEPLOYMENT_DIR: blocked, PA_ACTIVITY_LOG: log }, root);
  const result = await h.todo({ action: "add", text: "Still works" });
  assert.match(result.content[0]!.text, /^Task added\n.*Still works/);
  assert.equal(result.details.tasks.length, 1);
  const events = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(events.map(event => [event.kind, event.partType]), [["error", "task_snapshot_persistence"]]);
});

test("tracked data tools are additive and Agent Context does not install a gate", () => {
  const env = { PA_DEPLOYMENT_ID: "d-abc123", PA_TRACK_ONLY: "1", PA_PI_EXECUTION_MODE: "foreground", PA_RUN_EDITORS: "0" };
  const tools: string[] = [], commands: string[] = [];
  const host = { registerTool: (tool: PiToolDefinition) => {
    tools.push(tool.name);
    if (tool.name === "pa_ticket") {
      assert.match(tool.description, /document\(request\) attaches this session's own saved report or analysis package/);
      assert.doesNotMatch(tool.description, /--actor|ppa ticket attach/);
    }
  }, registerCommand: (name: string) => commands.push(name),
    on: (name: string) => assert.notEqual(name, "tool_call"), setActiveTools: () => assert.fail("No tool selection changes") } as PiRuntime;
  registerSessionUtilities(host, env);
  assert.deepEqual(tools, ["todo", "question", "pa_bulletin", "pa_registry", "pa_status", "pa_ticket"]);
  assert.deepEqual(commands, ["pa-context", "pa-git-context", "pa-agent-context"]);
  tools.length = commands.length = 0;
  registerSessionUtilities(host, { ...env, PA_RUN_TOOLS: "0" });
  assert.deepEqual(tools, ["todo", "question"]);
  assert.ok(commands.includes("pa-agent-context"));
});

test("worker failures do not expose raw errors or return a tool-call block", async () => {
  let status: PiToolDefinition | undefined;
  const host = { registerTool: (tool: PiToolDefinition) => { if (tool.name === "pa_status") status = tool; } } as PiRuntime;
  registerRunDataTools(host, { PA_TRACK_ONLY: "1" }, async () => { throw new Error("private subprocess output"); });
  const result = await status!.execute("fixture", { id: "d-abc123" }, undefined, undefined, {});
  assert.equal(result.isError, true);
  assert.doesNotMatch(JSON.stringify(result), /private subprocess output|"block"/);
});

test("tracked data worker uses the ordinary local ticket owner without managed attribution", async () => {
  await withFixture(async f => {
    writeFileSync(join(f.root, "config", "config.yaml"), `repos:\n  example:\n    path: ${f.work}\n    prefix: EXP\n`);
    process.env.PA_DEPLOYMENT_ID = "d-abc123";
    process.env.PA_TICKET_ID = "EXP-999";
    const invoke = (input: object) => runLocalDataTool("pa_ticket", input);
    const value = (result: ReturnType<typeof invoke>) => JSON.parse(result.content[0]!.text);
    assert.equal(runLocalDataTool("pa_bulletin", { action: "list" }).content[0]!.text, "[]");
    assert.equal(runLocalDataTool("pa_status", { id: "d-abc123" }).isError, true);
    assert.ok(!readdirSync(f.root).includes("registry.db"), "read-only data tools do not initialize an absent registry");
    const created = value(invoke({ action: "create", project: "example", requestId: "part-c-create", fields: { title: "Local idea" } }));
    const scope = { project: "example", id: created.id };
    assert.equal(created.status, "idea");
    assert.notEqual(created.id, process.env.PA_TICKET_ID);
    const inspected = value(invoke({ action: "inspect", ...scope }));
    const claim = { action: "set-status", ...scope, status: "requirement-review", expectedVersion: inspected.version, requestId: "part-c-status" };
    assert.equal(invoke({ ...claim, expectedVersion: "0".repeat(64) }).isError, true);
    const changed = value(invoke(claim));
    assert.equal(changed.status, "requirement-review");
    const comment = value(invoke({ action: "comment", ...scope, content: "Ordinary comment" }));
    assert.equal(comment.comment.author, "local");
    assert.equal(invoke({ action: "comment", id: created.id, author: "builder/implement", content: "Spoofed" }).isError, true);
    for (const action of ["document", "move", "archive", "update"]) assert.equal(invoke({ action, ...scope, request: "{}" }).isError, true);
    assert.equal(value(invoke({ action: "read", id: created.id })).comments.length, 1);
  });
});

test("Pi shutdown lets delayed activity finish without utilities before a real host exits", async () => {
  await withFixture(async f => {
    const path = join(f.root, "ending.jsonl");
    const extension = new URL("../../dist/track-extension.js", import.meta.url);
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const open = fs.open;
      fs.open = async (...args) => {
        await new Promise(resolve => setTimeout(resolve, 30));
        return open(...args);
      };
      syncBuiltinESMExports();
      const handlers = {};
      const register = (await import(${JSON.stringify(extension.href)})).default;
      register({ on: (name, h) => handlers[name] = h }, {
        PA_RUN_UTILITIES: "0", PA_HOOK_DUTIES: "pi.launch-tracking",
        PA_DEPLOYMENT_ID: "d-fixture", PA_ACTIVITY_LOG: ${JSON.stringify(path)}
      });
      handlers.input({ text: "hello" });
      await handlers.session_shutdown({ reason: "quit" });
      process.exit(0);
    `], { cwd: f.work, timeout: 5000 });
    assert.deepEqual(readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line).partType), ["user_prompt", "session_end"]);
  });
});

test("the Pi track extension blocks unsafe calls, not observation or ordinary tools", async () => {
  await withFixture(async f => {
    const h = harness(f);
    assert.equal(await runTrackedPi([], h.deps), 0);
    const { env, args } = h.launches[0]!;
    const root = env.PA_DEPLOYMENT_DIR!;
    const session = args[args.indexOf("--session-id") + 1]!;
    const log = join(root, "extension-activity.jsonl");
    const handlers = new Map<string, (event: Record<string, unknown>, ctx: unknown) => unknown>();
    const pi = { on: (event: string, handler: (event: Record<string, unknown>, ctx: unknown) => unknown) => { handlers.set(event, handler); } };
    registerPaTrackExtension(pi as never, { ...env, PA_ACTIVITY_LOG: log }, async call => checkTrackedToolCall(call.name, call.input, call.cwd));
    const ctx = { cwd: f.work, sessionManager: { getSessionFile: () => "/sessions/one.jsonl", getSessionId: () => session } };
    const results = [
      handlers.get("session_start")!({ reason: "startup" }, ctx),
      handlers.get("input")!({ text: "use api_key=abc123 please" }, ctx),
      await handlers.get("tool_call")!({ toolName: "bash", input: { command: "pwd" } }, ctx),
      handlers.get("tool_result")!({ toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false }, ctx),
      // A broken context must not throw into Pi.
      handlers.get("session_start")!({}, { sessionManager: { getSessionFile: () => { throw new Error("gone"); } } }),
      await handlers.get("session_shutdown")!({ reason: "quit" }, ctx),
    ];
    assert.deepEqual(results, [undefined, undefined, undefined, undefined, undefined, undefined]);
    assert.equal(readFileSync(join(root, PI_SESSION_POINTER), "utf8"), "/sessions/one.jsonl\n");
    for (const call of [
      { toolName: "functions.bash", input: { command: "rm private-marker" } },
      { toolName: "read", input: { path: "@.env.private-marker" } },
      { toolName: "edit", input: { path: 5 } },
    ]) {
      const decision = await handlers.get("tool_call")!(call, ctx) as { block: boolean; reason: string };
      assert.equal(decision.block, true);
      assert.match(decision.reason, /Tool call blocked before execution/);
      assert.doesNotMatch(decision.reason, /private-marker/);
    }
    await new Promise(resolve => setImmediate(resolve));
    await activityDrained();
    const lines = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(lines.map(line => line.partType), ["session_start", "user_prompt", "tool_call", "tool_result", "session_end", "tool_denied", "tool_denied", "tool_denied"]);
    assert.doesNotMatch(JSON.stringify(lines), /private-marker/);
    handlers.get("session_start")!({}, { sessionManager: { getSessionFile: () => "/wrong", getSessionId: () => "foreign" } });
    assert.equal(readFileSync(join(root, PI_SESSION_POINTER), "utf8"), "/sessions/one.jsonl\n");
    assert.equal(lines[1].body, "use [REDACTED] please");
    assert.equal(lines[2].body, "bash: pwd");
    assert.ok(lines.every(line => line.deployId === env.PA_DEPLOYMENT_ID && line.source === "pi"));

    // Logging is independent: both missing and unwritable logs retain the gate.
    for (const logPath of [undefined, root]) {
      registerPaTrackExtension(pi as never, { PA_DEPLOYMENT_ID: "d-abc123", PA_ACTIVITY_LOG: logPath, PA_HOOK_DUTIES: "pi.tool-check" });
      assert.equal((await handlers.get("tool_call")!({ toolName: "bash", input: { command: "rm fixture" } }, ctx) as { block: boolean }).block, true);
    }

    // Outside a PA deployment the extension registers nothing.
    const idle = new Map<string, unknown>();
    registerPaTrackExtension({ on: (event: string, handler: unknown) => { idle.set(event, handler); } } as never, {});
    assert.equal(idle.size, 0);
  });
});

test("tracked Pi session attaches only its own saved report and package to its worked ticket (PAP-435)", async () => {
  await withFixture(async f => {
    writeFileSync(join(f.root, "config", "config.yaml"), `repos:\n  example:\n    path: ${f.work}\n    prefix: EXP\n`);
    const tool = (input: object) => runLocalDataTool("pa_ticket", input);
    const value = (r: ReturnType<typeof tool>) => JSON.parse(r.content[0]!.text);
    const worked = value(tool({ action: "create", project: "example", requestId: "pap435-a", fields: { title: "Worked" } })).id as string;
    const other = value(tool({ action: "create", project: "example", requestId: "pap435-b", fields: { title: "Other" } })).id as string;
    let exercised = false;
    const h = harness(f, launch => {
      const saved = { ...process.env };
      Object.assign(process.env, launch.env);
      try {
        const id = launch.env.PA_DEPLOYMENT_ID!, artifacts = join(launch.env.PA_DEPLOYMENT_DIR!, "artifacts");
        mkdirSync(join(artifacts, "reports"), { recursive: true });
        for (const slug of ["slug", "wrong"]) mkdirSync(join(artifacts, "plans", slug), { recursive: true });
        writeFileSync(join(artifacts, "reports", "analysis.html"), "<!doctype html><title>Report</title><p>ok</p>\n");
        const pkg = (ticket: string) => {
          const content = { ticket, repository: "example" };
          return `${JSON.stringify({ schemaVersion: "pa-analysis-package/v2", artifactType: "analysis-package", id: "slug", revision: 1, content, contentSha256: creationDigest(content) })}\n`;
        };
        writeFileSync(join(artifacts, "plans", "slug", "analysis-package.json"), pkg(worked));
        writeFileSync(join(artifacts, "plans", "wrong", "analysis-package.json"), pkg(other));
        const sha = (path: string) => createHash("sha256").update(readFileSync(join(artifacts, path))).digest("hex");
        const reportArtifact = { kind: "report-html" as const, producer: id, path: "reports/analysis.html" };
        const packageArtifact = { kind: "analysis-package" as const, producer: id, path: "plans/slug/analysis-package.json", sha256: sha("plans/slug/analysis-package.json") };
        const doc = (body: object, ticket = worked) => tool({ action: "document", request: JSON.stringify({ schemaVersion: "pa-ticket-reference/v1", project: "example", ticket, ...body }) });
        const bytesBefore = [sha("reports/analysis.html"), packageArtifact.sha256];

        // Preflight the whole batch at one version, then Add in order.
        const pre = [reportArtifact, packageArtifact].map(artifact => value(doc({ action: "preflight", proposedAction: "add", artifact })));
        assert.deepEqual(pre.map(row => row.state), ["not-linked", "not-linked"]);
        assert.equal(pre[0].version, pre[1].version);
        let version = pre[0].version as string;
        for (const [index, artifact] of [reportArtifact, packageArtifact].entries()) {
          const added = doc({ action: "add", expectedVersion: version, requestId: `pap435-add-${index}`, artifact });
          assert.equal(added.isError, undefined, added.content[0]!.text);
          version = value(doc({ action: "list" })).version;
        }
        const ticket = value(tool({ action: "read", id: worked }));
        assert.equal(ticket.doc_refs.length, 2);
        assert.ok(ticket.doc_refs.every((ref: { primary: boolean; addedBy: string }) => ref.primary === false && ref.addedBy === "builder/implement"));
        assert.equal(ticket.status, "idea");
        // Repeated delivery reuses the exact link without restamping.
        const again = doc({ action: "add", expectedVersion: version, requestId: "pap435-again", artifact: reportArtifact });
        assert.equal(again.isError, undefined, again.content[0]!.text);
        assert.deepEqual(value(tool({ action: "read", id: worked })).doc_refs, ticket.doc_refs);
        for (const artifact of [reportArtifact, packageArtifact]) assert.equal(value(doc({ action: "resolve", artifact })).effect, "read-only");
        assert.deepEqual([sha("reports/analysis.html"), sha("plans/slug/analysis-package.json")], bytesBefore);

        // Refusals: another ticket, another producer, package for another ticket, remove.
        const otherVersion = value(doc({ action: "list" }, other)).version;
        assert.equal(doc({ action: "add", expectedVersion: otherVersion, requestId: "pap435-x1", artifact: reportArtifact }, other).isError, true);
        assert.equal(doc({ action: "preflight", proposedAction: "add", artifact: { ...reportArtifact, producer: "d-000000" } }).isError, true);
        const wrong = { kind: "analysis-package", producer: id, path: "plans/wrong/analysis-package.json", sha256: sha("plans/wrong/analysis-package.json") };
        assert.equal(doc({ action: "add", expectedVersion: version, requestId: "pap435-x2", artifact: wrong }).isError, true);
        const listed = value(doc({ action: "list" })).entries[0];
        const removed = doc({ action: "remove", expectedVersion: version, requestId: "pap435-x3", target: { ...listed.artifact, referenceSha256: listed.referenceSha256 } });
        assert.equal(removed.isError, true);
        assert.match(removed.content[0]!.text, /not available in a tracked session/);
        assert.equal(value(tool({ action: "read", id: other })).doc_refs?.length ?? 0, 0);
        assert.deepEqual(value(tool({ action: "read", id: worked })).doc_refs, ticket.doc_refs);

        // Environment labels alone are not proof.
        const scope = { project: "example", ticket: worked, artifact: reportArtifact };
        const first = authorizeTrackedOrdinaryReference(scope);
        assert.ok(first);
        assert.equal(authorizeTrackedOrdinaryReference(scope, launch.env, { inLineage: () => false }), undefined);
        assert.equal(authorizeTrackedOrdinaryReference(scope, { ...launch.env, PA_TRACK_ONLY: "" }), undefined);
        assert.equal(authorizeTrackedOrdinaryReference(scope, launch.env, { events: () => [] }), undefined);
        // A later association generation (even back to the same ticket) is a different admission.
        const later = authorizeTrackedOrdinaryReference(scope, launch.env, { events: deployment => [
          ...getDeploymentEvents(deployment), { event: "ticket-associated", deployment_id: deployment, timestamp: "2026-12-13T00:00:00Z" } as never] });
        assert.ok(later && later.identitySha256 !== first.identitySha256);
        assert.equal(getDeploymentEvents(id).find(event => event.event === "started")?.note, TRACKED_PI_RUN_NOTE);
        exercised = true;
      } finally {
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
      }
      return { exitCode: 0 };
    });
    assert.equal(await runTrackedPi(["--team", "builder", "--ticket", worked], h.deps), 0, h.stderr.join("\n"));
    assert.ok(exercised);
  });
});

test("PAP-469 saved team primer follows explicit and default modes", async () => {
  await withFixture(async f => {
    writeMarkers(f.root);
    for (const mode of ["b", "a", undefined]) {
      const h = harness(f);
      const args = ["--team", "markers", "--objective", "TASK-469", "--ticket", "PAP-469"];
      if (mode) args.push("--mode", mode);
      assert.equal(await runTrackedPi(args, h.deps), 0, h.stderr.join("\n"));
      assert.equal(h.launches.length, 1);
      const path = join(h.launches[0]!.env.PA_DEPLOYMENT_DIR!, "primer.md");
      checkSavedPrimer(readFileSync(path, "utf8"), mode ?? "a", "ppa");
    }
  });
});


test("PAP-469 selected field failures stay bounded at the tracked CLI", async () => {
  await withFixture(async f => {
    const h = harness(f);
    await checkFieldFailures(f.root, (argv, io) => runTrackedPi(argv, { ...h.deps, io }));
    assert.deepEqual(h.launches, []);
  });
});

test("the Pi bridge registers only surviving duties and never invokes an omitted check", async () => {
  for (const tracking of [false, true]) for (const check of [false, true]) {
    const events = new Map<string, Function>();
    let calls = 0;
    registerPaTrackExtension({ on(event, handler) {
      assert.ok(!events.has(event));
      events.set(event, handler);
    } }, { PA_DEPLOYMENT_ID: "d-abc123", PA_HOOK_DUTIES: [
      ...(tracking ? ["pi.launch-tracking"] : []), ...(check ? ["pi.tool-check"] : []),
    ].join(",") }, async () => { calls++; return "blocked"; });
    assert.equal(events.has("session_start"), tracking);
    assert.equal(events.has("tool_call"), tracking || check);
    const result = await events.get("tool_call")?.({ toolName: "Read", input: { path: "ordinary" } }, { cwd: process.cwd() });
    assert.equal(calls, Number(check));
    assert.equal(!!result?.block, check);
  }
});

test("Pi rejects late decisions and does not wait for activity writes", async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-time-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const end of [999, 1000, 1001, -1]) {
    let now = end < 0 ? 1000 : 0, calls = 0;
    const events = new Map<string, Function>();
    const log = join(root, String(end));
    registerPaTrackExtension({ on(event, handler) { events.set(event, handler); } }, {
      PA_HOOK_DUTIES: "pi.launch-tracking,pi.tool-check", PA_DEPLOYMENT_ID: "d-abc123",
      PA_ACTIVITY_LOG: log, PA_HOOK_SOCKET: "/tmp/pa-hook-1000-fixture/peer",
    }, async () => { calls++; now = end; return undefined; }, env => decisionTime(env, 0, () => now));
    const result = await events.get("tool_call")!({ toolName: "Read", input: {} }, { cwd: root });
    assert.equal(!!result?.block, end !== 999);
    assert.equal(calls, Number(end >= 0));
    assert.equal(existsSync(log), false);
    await activityDrained();
    assert.equal(JSON.parse(readFileSync(log, "utf8")).partType, end === 999 ? "tool_call" : "tool_denied");
  }
});

test("F3 Pi Todo keeps launch order and timing through X/Y/X and detaches on shutdown", async t => {
  await withFixture(async f => {
    const h = harness(f);
    const { spawn } = await import("node:child_process");
    const { once } = await import("node:events");
    const module = new URL("../../dist/pi-extension/todo.js", import.meta.url).href;
    const run: TrackedRunner = async (_binary, _args, opts) => {
      const host = spawn(process.execPath, ["--input-type=module", "-e", `
        import assert from "node:assert/strict";
        import { createTodoModule } from ${JSON.stringify(module)};
        const handlers = {};
        let tool;
        createTodoModule({ sessionLocalOnly: true, publishSnapshot: true })({
          on(event, handler) { handlers[event] = handler; },
          registerTool(value) { tool = value; },
        });
        let id = 0;
        const call = async input => (await tool.execute(String(++id), input)).details;
        const missInvalidation = async event => {
          const socket = process.env.PA_TASK_SOCKET;
          delete process.env.PA_TASK_SOCKET;
          try { await handlers[event](); } finally { process.env.PA_TASK_SOCKET = socket; }
        };
        await missInvalidation("session_start");
        assert.deepEqual((await call({ action: "list" })).tasks, []);
        for (let i = 0; i < 8; i++) await call({ action: "add", text: "same" });
        for (let i = 1; i <= 3; i++) {
          await call({ action: "start", id: i });
          await call({ action: "complete", id: i });
        }
        const original = await call({ action: "start", id: 7 });
        await assert.rejects(call({ action: "start", id: 8 }), /did not change the saved list.*#7 is already in progress/s);
        await assert.rejects(call({ action: "delete", id: 7 }), /unstarted/);
        await assert.rejects(call({ action: "complete", id: 1 }), /#1 is already closed/);
        await assert.rejects(call({ action: "cancel", id: 99 }), /#99 does not exist/);
        const count = data => data.tasks.filter(t => t.status === "completed").length;
        assert.equal(count(original), 3);
        const late = assert.rejects(call({ action: "list" }));
        await handlers.session_before_switch();
        await late;
        await handlers.session_start();
        assert.deepEqual((await call({ action: "list" })).tasks, original.tasks);
        const nested = (await import("node:child_process")).spawnSync(process.execPath, ["--input-type=module", "-e",
          'import { taskCall } from ${JSON.stringify(new URL("../../../pa-core/dist/tracked-hooks/task-client.js", import.meta.url).href)}; await taskCall(process.env, {action:"list"}).then(() => process.exit(1), () => process.exit(0));'
        ], { encoding: "utf8" });
        assert.equal(nested.status, 0, nested.stderr);
        await handlers.session_before_tree();
        await missInvalidation("session_tree");
        assert.deepEqual((await call({ action: "list" })).tasks, original.tasks);
        await call({ action: "complete", id: 7 });
        await handlers.session_before_fork();
        await handlers.session_start();
        const back = await call({ action: "list" });
        assert.equal(count(back), 4);
        assert.equal(back.tasks[6].startedAt, original.tasks[6].startedAt);
        await assert.rejects(call({ action: "delete", id: 7 }));
        await call({ action: "update", id: 8, text: "edited" });
        await call({ action: "delete", id: 8 });
        assert.equal((await call({ action: "add", text: "next" })).tasks.at(-1).id, 9);
        await call({ action: "cancel", id: 9 });
        await assert.rejects(call({ action: "delete", id: 9 }));
        const pending = assert.rejects(call({ action: "list" }));
        await handlers.session_shutdown();
        await pending;
        await handlers.session_start();
        assert.equal(count(await call({ action: "list" })), 4);
        await handlers.session_shutdown();
        await assert.rejects(call({ action: "list" }));
        console.log(JSON.stringify({ progress: count(back), total: back.tasks.length }));
      `], { env: opts.env, cwd: f.work, stdio: ["ignore", "pipe", "pipe"] });
      opts.onPid!(host.pid!);
      let stderr = "", output = "";
      host.stderr.on("data", chunk => { stderr += chunk; });
      host.stdout.on("data", chunk => { output += chunk; });
      const [exitCode] = await once(host, "close");
      assert.equal(exitCode, 0, stderr);
      assert.deepEqual(JSON.parse(output), { progress: 4, total: 8 });
      t.diagnostic(output);
      return { exitCode };
    };
    assert.equal(await runTrackedPi([], { ...h.deps, run }), 0, h.stderr.join("\n"));
  });
});

test("F3 V3 Pi Todo recovers from each owner fault without losing or repeating history", async t => {
  await withFixture(async f => {
    const faults = ownerFaults(t);
    const h = harness(f);
    const result = await runTrackedPi([], { ...h.deps, run: async (_, __, opts) => {
      const host = piHost(f.work, opts.env);
      opts.onPid!(host.pid);
      const dir = opts.env.PA_DEPLOYMENT_DIR!;
      let serial = 0;
      const apply = (operation: string, change: Change | { action: "list" }) => host.todo("L", operation, change).then(() => true, error => {
        const uncertain = /^PA could not confirm this task operation\. Inspect the list before retrying\.$/;
        if (operation === "fault-ack" || operation === "fault-writer" || operation === "fault-pointer" ||
            operation === "fault-switched") assert.match(String(error.message), uncertain);
        else if (operation === "fault-lock") assert.match(String(error.message), /holds the task list lock/);
        else assert.match(String(error.message), /^(?:PA refused this task change|PA could not confirm this task operation)/);
        return false;
      });
      const read = () => host.todo("L", "read-" + ++serial, { action: "list" }).then(
        ({ details }) => details.tasks as unknown as Row[], () => undefined);
      try {
        await host.load("L");
        await host.event("L", "session_start");
        assert.deepEqual(await read(), []);
        await faultCorpus(t, faults, { host: "pi", dir, replays: true, apply, read, async refuse(operation, change) {
          const before = savedTasks(dir);
          assert.equal(await apply(operation, change), false);
          assert.deepEqual(savedTasks(dir), before);
        } });
        const release = await holdLock(dir, true);
        const retry = host.todo("L", "overlap", { action: "update", id: 6, text: "updated" });
        const released = new Promise<void>(resolve => setTimeout(resolve, 30)).then(release);
        const [saved] = await Promise.all([retry, released]);
        assert.equal(saved.details.tasks[5]!.text, "updated");
        await assert.rejects(host.todo("L", "close-parent", { action: "cancel", id: 8 }),
          /Task #8 remains open.*Unfinished children block closure \(#9\)/s);
        // A reply computed for branch X arrives after X to Y to X. Matching
        // text and a familiar branch do not make the old frame current.
        const held = faults.delay();
        const late = read();
        await held.computed;
        for (const event of ["session_before_tree", "session_tree", "session_before_tree", "session_tree"]) await host.event("L", event);
        assert.equal(await apply("newest", { action: "update", id: 6, text: "newest" }), true);
        held.release();
        assert.equal(await late, undefined);
        assert.equal((await read())![5]!.text, "newest");
        for (const order of [["start", "delete"], ["delete", "start"]] as const) {
          assert.equal(await apply("race-" + order[0], { action: "add", text: "Race" }), true);
          const { id } = (await read())!.at(-1)!;
          const [first, second] = await Promise.all(order.map(action => apply(action + id, { action, id })));
          assert.notEqual(first, second);
          const started = (order[0] === "start") === first;
          assert.equal((await read())!.find(row => row.id === id)?.status, started ? "in_progress" : undefined);
          if (started) {
            assert.equal(await apply("protected-" + id, { action: "delete", id }), false);
            assert.equal(await apply("cancel-" + id, { action: "cancel", id }), true);
          } else {
            // Replaying the accepted delete or a stale add restores nothing.
            assert.equal(await apply("delete" + id, { action: "delete", id }), true);
            assert.equal(await apply("race-" + order[0], { action: "add", text: "Race" }), true);
            assert.equal((await read())!.some(row => row.id === id), false);
          }
        }
        return { exitCode: 0 };
      } finally { host.kill(); }
    } });
    assert.equal(result, 0, h.stderr.join("\n"));
  });
});

test("F3 V4 Pi withholds every implicit surface from nested and copied launches", async t => {
  await withFixture(async f => {
    writeFileSync(join(f.root, "config", "config.yaml"), `repos:\n  registered:\n    path: ${f.work}\n`);
    execFileSync("git", ["init", "-q", f.work]);
    const h = harness(f);
    const cli = fileURLToPath(new URL("../../../claudecode-pa/dist/cli.js", import.meta.url));
    const client = new URL("../../../pa-core/dist/tracked-hooks/task-client.js", import.meta.url).href;
    for (const headless of [false, true]) {
      const args = headless ? ["--headless", "--objective", "Observe"] : [];
      const start = async (ticket: string, inherited: NodeJS.ProcessEnv, run: (env: NodeJS.ProcessEnv, host: ReturnType<typeof piHost>) => Promise<void>) => {
        let env = inherited;
        if (headless) assert.equal(await runTrackedPi([...args, "--ticket", ticket], { ...h.deps, env, run: assert.fail as never, detach: async opts => {
          env = { ...opts.env, PA_RUN_HEADLESS_SUPERVISOR: opts.deploymentId };
          return true;
        } }), 0, h.stderr.join("\n"));
        assert.equal(await runTrackedPi(headless ? [] : ["--ticket", ticket], { ...h.deps, env, run: async (_, __, opts) => {
          const host = piHost(f.work, opts.env);
          opts.onPid!(host.pid);
          try { await run(opts.env, host); } finally { host.kill(); }
          return { exitCode: 0 };
        } }), 0, h.stderr.join("\n"));
      };
      await start("TST-1", process.env, async (L, outer) => {
        await start("TST-2", L, async (M, inner) => {
          assert.notEqual(M.PA_DEPLOYMENT_ID, L.PA_DEPLOYMENT_ID);
          assert.notEqual(M.PA_TASK_SOCKET, L.PA_TASK_SOCKET);
          const dirs = [L.PA_DEPLOYMENT_DIR!, M.PA_DEPLOYMENT_DIR!] as const;
          type From = "owner" | "nested" | "copied" | "own";
          // Pi runs its tools in process. A nested Pi is a child of L's Pi, so
          // the same client call goes through another process there.
          const nested = async (command: object) => {
            const reply = await outer.run(["--input-type=module", "-e",
              `import { taskCall } from ${JSON.stringify(client)};
               taskCall(process.env, ${JSON.stringify(command)}).then(r => console.log(JSON.stringify(r)), () => { process.exitCode = 1; });`]);
            return { ok: reply.status === 0, text: reply.out + reply.err };
          };
          await inner.load("copied", L);
          for (const command of [{ action: "initialize" }, { action: "invalidate" }]) assert.equal((await nested(command)).ok, false);
          await inner.event("copied", "session_start");
          for (const dir of dirs) assert.equal(savedTasks(dir).pointer, undefined);
          await outer.load("owner");
          await inner.load("own");
          await outer.event("owner", "session_start");
          await inner.event("own", "session_start");
          for (const dir of dirs) assert.equal(savedTasks(dir).pointer?.revision, 1);
          let serial = 0;
          const todo = async (who: From, input: { action: string; text?: string; id?: number }) => {
            if (who === "nested") return nested(input);
            const host = who === "owner" ? outer : inner;
            return host.todo(who, "matrix-" + ++serial, input).then(({ text }) => ({ ok: true, text }), error => ({ ok: false, text: String(error.message) }));
          };
          for (const [who, text] of [["owner", "L-private"], ["own", "M-own"]] as const) {
            assert.ok((await todo(who, { action: "add", text })).ok);
            assert.ok((await todo(who, { action: "start", id: 1 })).ok);
          }
          const command = async (who: From, argv: string[]) => {
            const reply = who === "owner" ? await outer.run([cli, ...argv]) : who === "nested" ? await outer.run(throughNested([cli, ...argv]))
              : await inner.run([cli, ...argv], "", who === "copied" ? L : M);
            return { ok: reply.status === 0, text: reply.out + reply.err };
          };
          const seen = /L-private|M-own/;
          const footer = async (who: From) => {
            // The nested process has no Pi screen. Its display request is the
            // same observation that the status refresh sends.
            if (who === "nested") return nested({ action: "observe" });
            const host = who === "owner" ? outer : inner;
            const { draws } = await host.screen(who);
            await host.event(who, "turn_end");
            let view = await host.screen(who);
            for (let i = 0; i < 100 && (view.draws === draws || (who !== "copied" && !seen.test(view.status ?? ""))); i++) {
              await new Promise(resolve => setTimeout(resolve, 100));
              view = await host.screen(who);
            }
            assert.ok(view.draws > draws, "the status was not refreshed");
            return { ok: seen.test(view.status ?? ""), text: view.status ?? "" };
          };
          const surfaces: Surface[] = [
            { name: "todo list", shows: seen, run: who => todo(who, { action: "list" }) },
            { name: "todo add", shows: seen, run: who => todo(who, { action: "add", text: "Extra" }) },
            { name: "session start", silent: true, run: async who => {
              if (who === "nested") return nested({ action: "initialize" });
              const host = who === "owner" ? outer : inner;
              const before = (await host.screen(who)).draws;
              await host.event(who, "session_start");
              assert.doesNotMatch((await host.screen(who)).frames.slice(before).join(" "), /No task added yet/);
              return { ok: true, text: "" };
            } },
            { name: "context text", shows: seen, run: who => command(who, ["context"]) },
            { name: "context JSON", shows: seen, run: who => command(who, ["context", "--json"]) },
            ...(headless ? [] : [{ name: "status footer", shows: seen, run: footer }]),
          ];
          await isolationMatrix(t, headless ? "pi headless" : "pi interactive", dirs[0], dirs[1], surfaces, /L-private/, /M-own/);
          if (!headless) {
            const frames = (await inner.screen("copied")).frames.join(" ");
            assert.doesNotMatch(frames, /TST-1|L-private/);
            assert.ok(!frames.includes(L.PA_DEPLOYMENT_ID!));
            assert.match((await inner.screen("own")).status!, /M-own/);
          }
          const saved = savedTasks(dirs[0]);
          for (const argv of [["status", L.PA_DEPLOYMENT_ID!], ["context", "--deployment", L.PA_DEPLOYMENT_ID!, "--json"]]) {
            const named = await command("own", argv);
            assert.ok(named.ok, named.text);
            assert.match(named.text, /L-private/);
          }
          assert.equal((await command("own", ["context", "--deployment", "d-000fff", "--json"])).ok, false);
          assert.deepEqual(savedTasks(dirs[0]), saved);
        });
        assert.match((await outer.todo("owner", "after", { action: "list" })).text, /L-private/);
      });
    }
  });
});

test("PAP-466 bare and explicit Rogue-One share the role, only explicit requests kickoff", async () => {
  await withFixture(async f => {
    for (const args of [[], ["--team", "rogue-one"], ["--objective", "User work"]]) {
      const h = harness(f);
      assert.equal(await runTrackedPi(args, h.deps), 0, h.stderr.join("\n"));
      assert.equal(h.launches.length, 1);
      const { args: argv, env } = h.launches[0]!;
      assert.deepEqual([env.PA_TEAM, env.PA_MODE], ["rogue-one", "rogue-one"]);
      const path = argv[argv.indexOf("--append-system-prompt") + 1]!;
      assert.match(readFileSync(path, "utf8"), /ROLE-466/);
      assert.equal(argv.filter(arg => /Begin the work|wait for the user/.test(arg)).length, args.length ? 1 : 0);
      if (!args.length) assert.ok(argv.slice(argv.indexOf(path) + 1).every((arg, i) => i % 2 ? arg.startsWith("/") : arg === "--extension"));
    }
  });
});
