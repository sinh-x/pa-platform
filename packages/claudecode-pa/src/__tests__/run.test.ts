import { writeRogueOne } from "../../../pa-core/src/__tests__/tracked-launch-fixture.js";
import { activityDrained, decisionTime } from "@pa-platform/pa-core/tracked-hooks";
import { commandHost, isolationMatrix, savedTasks, throughNested, type Surface } from "../../../pa-core/src/__tests__/tracked-adapter-faults.js";
import { fixtureOwner } from "../../../pa-core/src/__tests__/tracked-hooks-owner.js";
import { checkFieldFailures, checkSavedPrimer, writeMarkers } from "../../../pa-core/src/__tests__/team-instruction-fixture.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import test from "node:test";
import { PA_TRACK_ONLY_ENV, appendRegistryEvent, closeDb, getDeploymentEvents, parseTrackedRunArgs, queryDeploymentStatuses, runCoreCommand, runTrackedSession, writePiForegroundCompletion } from "@pa-platform/pa-core";
import { CLAUDE_SESSION_FILE, type ClaudeRunner } from "../adapter.js";
import { handle, trackedPreTool } from "../bridge/hook.js";
import { built, nativeList, pause } from "./task-list-fixture.mjs";
import { CLAUDE_TASK_TOOLS_ENV, claudeTrackedRuntime, runTrackedClaude } from "../run.js";

const hookSource = resolve(dirname(fileURLToPath(import.meta.url)), "../bridge/hook.ts");

const builder = { name: "builder", description: "Builder", objective: "Build the approved change.", agents: [{ name: "lead", role: "Lead" }], default_mode: "implement",
  deploy_modes: [{ id: "implement", label: "Implement", mode_type: "interactive", skills: [{ name: "pa-session-log", "inject-as": "reference" }, { name: "absent-skill", "inject-as": "reference" }] }] };

interface Fixture { root: string; work: string }
interface Launch { binary: string; args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv }
interface Settings {
  hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  statusLine?: { command: string };
}

async function withFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const saved = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PA_|GIT_|HOME$|CLAUDE_CONFIG_DIR$)/.test(key)));
  const root = mkdtempSync(join(realpathSync(tmpdir()), "cpa-run-"));
  // `work` is neither a Git repository nor a registered repository: a tracked launch needs neither.
  const work = join(root, "work"), aiUsage = join(root, "ai-usage"), config = join(root, "config"), teams = join(root, "teams"), skills = join(root, "skills"), home = join(root, "home");
  for (const dir of [work, join(aiUsage, "tickets"), config, teams, join(skills, "pa-session-log"), home]) mkdirSync(dir, { recursive: true });
  writeRogueOne(root);
  writeFileSync(join(teams, "builder.yaml"), JSON.stringify(builder));
  writeFileSync(join(skills, "pa-session-log", "SKILL.md"), "---\nname: pa-session-log\ndescription: Session log\n---\nWrite the log.\n");
  writeFileSync(join(config, "config.yaml"), "repos: {}\n");
  for (const key of Object.keys(process.env)) if (/^(PA_|GIT_)/.test(key)) delete process.env[key];
  Object.assign(process.env, { PA_PLATFORM_HOME: root, PA_PLATFORM_TEAMS: teams, PA_PLATFORM_SKILLS: skills, PA_PLATFORM_CONFIG: config, PA_AI_USAGE_HOME: aiUsage, PA_REGISTRY_DB: join(root, "registry.db"), HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") });
  try { await run({ root, work }); }
  finally {
    closeDb();
    for (const key of Object.keys(process.env)) if (/^(PA_|GIT_|CLAUDE_CONFIG_DIR$)/.test(key)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  }
}

function capture() {
  const stdout: string[] = [], stderr: string[] = [];
  return { stdout, stderr, io: { stdout: (line: string) => { stdout.push(line); }, stderr: (line: string) => { stderr.push(line); } } };
}

function harness(f: Fixture, script: (launch: Launch) => { exitCode: number; signal?: NodeJS.Signals; errorMessage?: string } = () => ({ exitCode: 0 })) {
  const launches: Launch[] = [];
  const out = capture();
  const run: ClaudeRunner = async (binary, args, opts) => {
    const launch = { binary, args, cwd: opts.cwd, env: opts.env };
    launches.push(launch);
    opts.onPid?.(process.pid);
    return script(launch);
  };
  return { launches, ...out, deps: { releaseOwner: fixtureOwner(f.root), run, cwd: f.work, binary: "claude-fake", hookScriptPath: hookSource, io: out.io } };
}

function readSettings(launch: Launch): Settings {
  return JSON.parse(readFileSync(launch.args[launch.args.indexOf("--settings") + 1]!, "utf8"));
}

function runCallback(launch: Launch, command: string, input: string): string {
  // Use the generated command as Claude Code would. The source suite needs tsx
  // to resolve its .js entry points to .ts; packaged callbacks don't need it.
  const env = { ...launch.env, NODE_OPTIONS: [launch.env.NODE_OPTIONS, `--import=${import.meta.resolve("tsx")}`].filter(Boolean).join(" ") };
  return execFileSync("/bin/sh", ["-c", command], { cwd: launch.cwd, env, input, encoding: "utf8", timeout: 5_000 });
}

test("cpa run records a session in an unregistered, non-Git directory with the operator's Claude profile", async () => {
  await withFixture(async f => {
    const h = harness(f);
    assert.equal(await runTrackedClaude(["--ticket", "PAP-419", "--objective", "Continue the thin launch"], h.deps), 0, h.stderr.join("\n"));
    const launch = h.launches[0]!;
    const id = launch.env["PA_DEPLOYMENT_ID"]!;
    assert.match(id, /^d-[0-9a-f]{6}$/);
    assert.equal(launch.cwd, f.work);
    assert.equal(launch.env[PA_TRACK_ONLY_ENV], "1");
    assert.equal(launch.env["PA_TICKET_ID"], "PAP-419");
    // The operator's own Claude Code setup stays in force: no isolation flags, no fixed tool list.
    for (const flag of ["--restricted", "--strict-mcp-config", "--mcp-config", "--tools"]) assert.equal(launch.args.includes(flag), false, flag);
    const settings = readSettings(launch);
    assert.deepEqual(Object.keys(settings), ["hooks", "statusLine"]);
    assert.match(settings.statusLine!.command, /statusline\.js/);
    assert.match(settings.hooks.PreToolUse![0]!.hooks[0]!.command, /PreToolUse --track-only$/);
    const primer = readFileSync(launch.args[launch.args.indexOf("--append-system-prompt-file") + 1]!, "utf8");
    assert.match(primer, /Continue the thin launch/);
    assert.equal(primer.split("## Launch facts").length, 2);
    assert.match(primer, /Checkout kind: not a Git repository/);
    assert.match(primer, /PA helpers: TaskCreate accepts optional numeric metadata\.parentId and metadata\.estimateSeconds\./);
    assert.match(primer, /set it to pending with TaskUpdate before starting its child.*\nCLI: cpa/);
    assert.match(primer, new RegExp(`cpa registry complete ${id}`));

    const events = getDeploymentEvents(id);
    assert.deepEqual(events.map(event => event.event), ["started", "pid", "completed"]);
    const started = events[0]!;
    assert.equal(started.team, "rogue-one");
    assert.equal(started.ticket_id, "PAP-419");
    assert.equal(started.runtime, "claudecode");
    assert.equal(started.repo, f.work);
    assert.equal(events[2]!.status, "partial");
    assert.equal(events[2]!.fallback, true);
    assert.equal(queryDeploymentStatuses().find(row => row.deploy_id === id)?.status, "partial");
    assert.match(h.stdout.join("\n"), new RegExp(`Deployment: ${id} \\(ticket PAP-419\\)`));
    assert.match(h.stdout.join("\n"), /recorded as partial/);

    const own = harness(f);
    assert.equal(await runTrackedClaude([], { ...own.deps, env: { ...process.env, PA_RUN_CONTEXT: "0" } }), 0);
    assert.deepEqual(Object.keys(readSettings(own.launches[0]!)), ["hooks"]);
  });
});

test("cpa run supplies verified context and the configured Claude status callback", async t => {
  await withFixture(async f => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: f.work, stdio: "pipe" });
    git("init", "-b", "develop");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Fixture");
    writeFileSync(join(f.work, "untracked.txt"), "dirty fixture");
    writeFileSync(join(f.root, "config", "config.yaml"), `repos:\n  registered:\n    path: ${f.work}\n`);

    const ticket = "TST-1";
    const h = harness(f);
    let line = "";
    const dist = fileURLToPath(new URL("../../dist/", import.meta.url));
    const deps: Parameters<typeof runTrackedClaude>[1] = { ...h.deps, hookScriptPath: join(dist, "bridge/hook.js"),
      run: async (binary, args, opts) => {
        const launch = { binary, args, cwd: opts.cwd, env: opts.env };
        h.launches.push(launch);
        const host = spawn(process.execPath, ["-e", `
          process.on("message", ({ argv, input }) => {
            const start = performance.now();
            const { status, stdout, stderr } = require("node:child_process").spawnSync(process.execPath, argv,
              { input, encoding: "utf8", timeout: 4000 });
            process.send({ status, stdout, stderr, elapsed: performance.now() - start });
          });
        `], { cwd: f.work, env: opts.env, stdio: ["ignore", "ignore", "ignore", "ipc"] });
        opts.onPid!(host.pid!);
        const call = async (argv: string[], payload: object, success = true) => {
          const result = once(host, "message");
          host.send({ argv, input: JSON.stringify({ cwd: f.work, ...payload }) });
          const [reply] = await result;
          assert.equal(reply.status, success ? 0 : 1, reply.stderr);
          if (success) assert.equal(reply.stderr, "");
          else {
            assert.equal(reply.stdout, "");
            assert.doesNotMatch(reply.stderr, /Fresh|private-marker|622ff|\x1b/);
          }
          return reply;
        };
        try {
          const hook = join(dist, "bridge/hook.js");
          const start = await call([hook, "SessionStart", "--track-only"], { session_id: opts.env.PA_CPA_SESSION_ID });
          assert.equal(start.stdout, "");
          const status = await call([join(dist, "bridge/statusline.js")], { model: { display_name: "Claude Test" },
            effort: { level: "high" }, context_window: { used_percentage: 20 } });
          line = status.stdout;
          assert.ok(status.elapsed < 500, "status took " + status.elapsed + " ms");
          const cli = join(dist, "cli.js"), list = nativeList(opts.env);
          const context = async () => JSON.parse((await call([cli, "context", "--json"], {})).stdout);
          /** Another conversation of the same launch changes a task, and its hook tells PA. */
          const news = (tool_name: string, id: number, tool_input: object) => call([hook, "PostToolUse", "--track-only"], {
            session_id: "new-chat", tool_name, tool_input: { taskId: String(id), ...tool_input },
            tool_response: tool_name === "TaskCreate" ? { task: { id: String(id), subject: "Fresh" } } : { taskId: String(id), success: true } });
          const until = async (good: (todo: { tasks: Array<{ status: string; text: string }>; completed: number }) => boolean) => {
            for (const end = performance.now() + 20_000;;) {
              const current = await context();
              if (good(current.todo)) return current;
              assert.ok(performance.now() < end, JSON.stringify(current.todo));
              await pause(50);
            }
          };
          list.put(1, { subject: "Fresh" });
          assert.equal((await news("TaskCreate", 1, { subject: "Fresh" })).stdout, "");
          const current = await until(todo => todo.tasks.length === 1);
          assert.doesNotMatch(JSON.stringify(current.todo), /generation|token|createdAt|startedAt/);
          const nested = ["-e", 'const r = require("node:child_process").spawnSync(process.execPath, process.argv.slice(1)); process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = r.status', cli];
          await call([...nested, "context", "--json"], {}, false);
          const denied = await call([...nested.slice(0, -1), join(dist, "bridge/statusline.js")], {});
          assert.match(denied.stdout, /PA unavailable/);
          assert.doesNotMatch(denied.stdout, /Fresh|TST-1/);
          assert.match((await call([...nested, "status", opts.env.PA_DEPLOYMENT_ID!], {})).stdout, /#1 Fresh/);
          const named = await call([...nested, "context", "--deployment", opts.env.PA_DEPLOYMENT_ID!, "--json"], {});
          assert.deepEqual(JSON.parse(named.stdout).todo, current.todo);
          await call([...nested, "context", "--deployment", "d-622fff", "--json"], {}, false);
          list.put(2, { subject: "Fresh" });
          await news("TaskCreate", 2, { subject: "Fresh" });
          list.put(2, { subject: "Revised" });
          await news("TaskUpdate", 2, { subject: "Revised" });
          await until(todo => todo.tasks[1]?.text === "Revised");
          rmSync(join(list.dir, "2.json"));
          await news("TaskUpdate", 2, { status: "deleted" });
          await until(todo => todo.tasks[1]?.status === "cancelled");
          for (let id = 3; id <= 9; id++) list.put(id, { subject: "Fresh" });
          for (const id of [3, 4, 5]) list.put(id, { status: "completed" });
          list.put(7, { status: "in_progress" });
          const progress = (done: number) => until(({ tasks, completed }) => tasks.length === 9 && completed === done);
          await progress(3);
          for (const source of ["resume", "fork", "resume"]) {
            await call([hook, "SessionStart", "--track-only"], { source, session_id: "new-chat" });
            assert.equal((await context()).todo.completed, 3);
          }
          list.put(7, { status: "completed" });
          for (let i = 0; i < 2; i++) await news("TaskUpdate", 7, { status: "completed" });
          await progress(4);
          for (let i = 0; i < 2; i++) {
            const timed = await call([join(dist, "bridge/statusline.js")], {});
            t.diagnostic("Tracked history status ms " + timed.elapsed);
            assert.ok(timed.elapsed <= 500);
            assert.match(timed.stdout, /TST-1/);
          }
          return { exitCode: 0 };
        } finally { host.kill(); }
      } };
    assert.equal(await runTrackedClaude(["--team", "builder", "--ticket", ticket], deps), 0, h.stderr.join("\n"));
    const launch = h.launches[0]!;
    const id = launch.env["PA_DEPLOYMENT_ID"]!;
    assert.equal(getDeploymentEvents(id)[0]?.runtime, "claudecode");
    for (const binaryName of ["cpa", "ppa"]) {
      const out = capture();
      assert.equal(await runCoreCommand(["context", "--deployment", id, "--json"], { binaryName, io: out.io }), 0, out.stderr.join("\n"));
      const { repository, git, deployment } = JSON.parse(out.stdout.join("\n"));
      assert.equal(repository.cwd, f.work);
      assert.equal(repository.key, "registered");
      assert.equal(git.branch, "develop");
      assert.equal(git.dirty, true);
      assert.equal(deployment.id, id);
      assert.equal(deployment.ticket, ticket);
      assert.equal(deployment.projectionAvailable, true);
    }
    const gitView = capture();
    assert.equal(await runCoreCommand(["context", "--deployment", id, "--view", "git"], { binaryName: "cpa", io: gitView.io }), 0);
    assert.match(gitView.stdout.join("\n"), /Active: develop/);

    const { statusLine } = readSettings(launch);
    assert.ok(statusLine);
    const plain = (text: string) => text.replace(/\u001b\[\d+m/g, "").trimEnd();
    const [first, identity] = plain(line).split("\n");
    assert.match(first!, /^Claude Test high · .* · develop · .*ctx 20%$/);
    assert.match(identity!, new RegExp(`^builder/implement · ${id} · ${ticket} · Waiting for first task`));
    // PA has ended. Only this launch's own saved list is shown.
    assert.match(plain(runCallback(launch, statusLine.command, "not JSON")).split("\n")[1]!, new RegExp(`^builder/implement · ${id} · ${ticket} · 4/9`));

    // The wrong origin exists but its root is not registered. An explicit read
    // must not fall back to the current session's valid context.
    const wrong = "d-unregistered";
    appendRegistryEvent({ deployment_id: wrong, team: "builder", runtime: "claudecode", event: "started",
      timestamp: new Date().toISOString(), repo: f.root, repo_root: f.root, worktree_root: f.root });
    process.env.PA_DEPLOYMENT_ID = id;
    for (const requested of [wrong, "d-no-such-deployment"]) {
      const rejected = capture();
      assert.equal(await runCoreCommand(["context", "--deployment", requested, "--json"], { binaryName: "cpa", io: rejected.io }), 1);
      assert.deepEqual(rejected.stdout, []);
      assert.match(rejected.stderr.join("\n"), /^Context unavailable:/);
    }
  });
});

test("cpa run records activity and keeps a private pointer to the original Claude transcript", async () => {
  await withFixture(async f => {
    const transcript = join(f.root, "session.jsonl");
    const contents = '{"type":"user"}\n';
    writeFileSync(transcript, contents);
    const h = harness(f, launch => {
      const session = launch.args[launch.args.indexOf("--session-id") + 1]!;
      const deployDir = launch.env["PA_DEPLOYMENT_DIR"]!;
      assert.equal(launch.env.PA_CPA_SESSION_ID, session);
      assert.equal(readFileSync(join(deployDir, CLAUDE_SESSION_FILE), "utf8").trim(), session);
      const envelope = join(deployDir, "claudecode");
      const settingsPath = launch.args[launch.args.indexOf("--settings") + 1]!;
      assert.equal(settingsPath, join(envelope, "settings.json"));
      assert.equal(statSync(settingsPath).mode & 0o777, 0o600);
      assert.equal(statSync(envelope).mode & 0o777, 0o700);
      const { hooks } = readSettings(launch);
      assert.deepEqual(Object.keys(hooks).sort(), ["PostToolUse", "PreToolUse", "SessionEnd", "SessionStart", "Stop", "UserPromptSubmit"]);
      for (const [event, entries] of Object.entries(hooks)) {
        assert.ok(entries[0]!.hooks[0]!.command.endsWith(` ${event} --track-only`));
      }
      assert.equal(runCallback(launch, hooks.SessionStart![0]!.hooks[0]!.command,
        JSON.stringify({ session_id: session, transcript_path: transcript, source: "startup" })), "");
      handle("PostToolUse", { tool_name: "Read", tool_response: "ok" }, launch.env, true);
      handle("SessionEnd", { reason: "exit" }, launch.env, true);
      const pointer = join(envelope, "transcript-path.txt");
      handle("SessionStart", { session_id: "foreign", transcript_path: "/wrong" }, launch.env, true);
      handle("SessionStart", { session_id: session, cwd: "/wrong", transcript_path: "/wrong" }, launch.env, true);
      assert.equal(readFileSync(pointer, "utf8"), `${transcript}\n`);
      assert.equal(statSync(pointer).mode & 0o777, 0o600);
      return { exitCode: 0 };
    });
    assert.equal(await runTrackedClaude([], h.deps), 0, h.stderr.join("\n"));
    const { env } = h.launches[0]!;
    assert.ok(h.stdout.includes(`Transcript: ${transcript}`));
    assert.equal(readFileSync(transcript, "utf8"), contents);
    assert.equal(existsSync(join(env.PA_DEPLOYMENT_DIR!, "transcript.claudecode.jsonl")), false);
    assert.equal(existsSync(join(f.root, "home", ".claude")), false);
    const activity = readFileSync(env.PA_ACTIVITY_LOG!, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(activity.slice(0, 3).map(row => row.partType), ["session_start", "tool_result", "session_end"]);
    assert.ok(activity.every(row => row.deployId === env.PA_DEPLOYMENT_ID && row.source === "claudecode"));
  });
});

test("cpa run keeps the agent's own completion and reports a crash without hiding the exit code", async () => {
  await withFixture(async f => {
    const done = harness(f, launch => {
      writePiForegroundCompletion(launch.env["PA_DEPLOYMENT_DIR"]!, { type: "registry_complete", deploymentId: launch.env["PA_DEPLOYMENT_ID"]!, status: "success", timestamp: new Date().toISOString(), summary: "All done", logFile: "sessions/log.md" });
      return { exitCode: 0 };
    });
    assert.equal(await runTrackedClaude([], done.deps), 0);
    const completed = getDeploymentEvents(done.launches[0]!.env["PA_DEPLOYMENT_ID"]!).at(-1)!;
    assert.equal(completed.status, "success");
    assert.equal(completed.summary, "All done");
    assert.equal(completed.log_file, "sessions/log.md");
    // No team and no objective: Claude Code opens without a kickoff prompt.
    assert.equal(done.launches[0]!.args.includes("--"), false);

    const crash = harness(f, () => ({ exitCode: 3 }));
    assert.equal(await runTrackedClaude([], crash.deps), 3);
    const last = getDeploymentEvents(crash.launches[0]!.env["PA_DEPLOYMENT_ID"]!).at(-1)!;
    assert.equal(last.event, "crashed");
    assert.match(crash.stderr.join("\n"), /did not finish cleanly: Claude Code exited with code 3/);

    const retained = harness(f, launch => {
      appendRegistryEvent({ deployment_id: launch.env["PA_DEPLOYMENT_ID"]!, team: "rogue-one",
        event: "completed", status: "success", timestamp: new Date().toISOString() });
      return { exitCode: 3 };
    });
    assert.equal(await runTrackedClaude([], retained.deps), 3);
    const rows = getDeploymentEvents(retained.launches[0]!.env["PA_DEPLOYMENT_ID"]!);
    assert.deepEqual(rows.map(row => row.event), ["started", "pid", "completed"]);
    assert.equal(rows.at(-1)!.status, "success");
    assert.match(retained.stdout.join("\n"), /recorded as success/);
    assert.deepEqual(retained.stderr, []);
  });
});

test("cpa run reloads PAPC Claude defaults and leaves native-only selectors untouched", async () => {
  await withFixture(async f => {
    const h = harness(f);
    for (const model of ["first", "second"]) {
      writeFileSync(join(f.root, "config.yaml"), `defaults: {pi_model: null, claudecode_model: ${model}}`);
      assert.equal(await runTrackedClaude([], h.deps), 0);
      const launch = h.launches.at(-1)!;
      assert.equal(launch.args[launch.args.indexOf("--model") + 1], model);
      assert.equal(launch.env.PA_MODEL, model);
      assert.ok(!launch.args.includes("--provider"));
    }
    assert.equal(await runTrackedClaude(["--", "--model", "opus"], h.deps), 0);
    const native = h.launches.at(-1)!;
    assert.equal(native.args.filter(arg => arg === "--model").length, 1);
    assert.deepEqual(native.args.slice(-2), ["--model", "opus"]);
    assert.equal(native.env.PA_MODEL, "native-selected");
  });
});

test("cpa run keeps a positional prompt out of --add-dir and accepts bracketed model aliases", async () => {
  await withFixture(async f => {
    const h = harness(f);
    assert.equal(await runTrackedClaude(["--model", "opus[1m]", "--", "Explain this repo"], h.deps), 0);
    const { args, env } = h.launches[0]!;
    assert.deepEqual(args.slice(0, 3), ["--add-dir", env["PA_DEPLOYMENT_DIR"], "--session-id"]);
    assert.deepEqual(args.slice(-3), ["--model", "opus[1m]", "Explain this repo"]);
    assert.match((parseTrackedRunArgs(["--team", "builder[1m]"], { cli: "cpa" }) as { error: string }).error, /the value of --team must start/);
  });
});

test("tracked Claude applies effort before kickoff and preserves the requested model in --print", async () => {
  await withFixture(async f => {
    const h = harness(f);
    const team = join(f.root, "teams", "effort.yaml");
    writeFileSync(team, "name: effort\nobjective: Fixture\nreasoning_effort: medium\nclaudecode_model: fixed\ndefault_mode: analyze\ndeploy_modes:\n- id: analyze\n  reasoning_effort: high\n- id: inspect\n");
    const args = ["--team", "effort"];
    for (const [tail, level] of [[[], "high"], [["--mode", "analyze"], "high"], [["--mode", "inspect"], "medium"],
      [["--effort", "low"], "low"], [[], "high"]] as const) {
      assert.equal(await runTrackedClaude([...args, ...tail], h.deps), 0);
      const launch = h.launches.at(-1)!;
      assert.deepEqual(launch.args.slice(-6), ["--model", "fixed", "--effort", level, "--", "Begin the work described in your system prompt."]);
      assert.equal(launch.env.PA_THINKING, undefined);
      assert.equal(getDeploymentEvents(launch.env.PA_DEPLOYMENT_ID!)[0]!.models?.team, "fixed");
      assert.deepEqual(Object.keys(readSettings(launch)), ["hooks", "statusLine"]);
    }
    for (const level of ["low", "medium", "high", "xhigh", "max"]) {
      const background = [...args, "--headless", `--effort=${level}`];
      assert.equal(await runTrackedClaude([...background, "--dry-run"], { ...h.deps, detach: assert.fail, run: assert.fail }), 0);
      assert.match(h.stdout.at(-1)!, new RegExp(`--print .*--model fixed --effort ${level} --`));
      assert.match(h.stdout.at(-1)!, /Runtime acceptance and effective effort are unverified/);
      let handoff: NodeJS.ProcessEnv = {};
      assert.equal(await runTrackedClaude(background, { ...h.deps, detach: async opts => {
        handoff = { ...opts.env, PA_RUN_HEADLESS_SUPERVISOR: opts.deploymentId };
        return true;
      } }), 0);
      assert.equal(await runTrackedClaude([], { ...h.deps, env: handoff }), 0);
      const launch = h.launches.at(-1)!;
      assert.equal(launch.args[0], "--print");
      assert.deepEqual(launch.args.slice(-6), ["--model", "fixed", "--effort", level, "--", "Begin the work described in your system prompt."]);
    }
    assert.equal(await runTrackedClaude([], h.deps), 0);
    assert.ok(!h.launches.at(-1)!.args.includes("--effort"));
  });
});

test("tracked Claude never rewrites native effort and checks evidence for exact selected models", async () => {
  await withFixture(async f => {
    const h = harness(f);
    writeFileSync(join(f.root, "teams", "effort.yaml"), "name: effort\nobjective: Fixture\nreasoning_effort: xhigh\n");
    const args = ["--team", "effort"];
    for (const native of [["--effort=low"], ["--effort", "high"]]) {
      assert.equal(await runTrackedClaude([...args, "--", ...native], h.deps), 0);
      assert.deepEqual(h.launches.at(-1)!.args.filter(arg => arg.startsWith("--effort")), [native[0]]);
      assert.deepEqual(h.launches.at(-1)!.args.slice(-native.length), native);
    }
    for (const native of [["--system-prompt", "--effort"], ["--plugin-dir", "--effort"], ["--", "--effort=high"]]) {
      assert.equal(await runTrackedClaude([...args, "--", ...native], h.deps), 0);
      assert.deepEqual(h.launches.at(-1)!.args.slice(-4), ["--effort", "xhigh", ...native]);
    }
    for (const tail of [["--effort=low", "--", "--effort=low"], ["--", "--effort=low", "--effort", "low"]]) {
      assert.equal(await runTrackedClaude([...args, ...tail], { ...h.deps, run: assert.fail }), 1);
      assert.match(h.stderr.at(-1)!, /More than one effort selector/);
    }
    const binary = join(f.work, "claude-exact");
    writeFileSync(binary, "fixture only", { mode: 0o700 });
    const model = "claude-opus-4-6";
    const effortEvidence: import("@pa-platform/pa-core").TrackedEffortEvidenceReader = ({ executable }) => ({ executable,
      model: { id: model, provider: "anthropic", levels: ["low", "medium", "high", "max"] },
    });
    const before = queryDeploymentStatuses().length;
    for (const select of [["--model", model], ["--", `--model=${model}`]]) {
      for (const preview of [[], ["--dry-run"]]) {
        assert.equal(await runTrackedClaude([...args, ...preview, ...select], { ...h.deps, binary, effortEvidence, run: assert.fail }), 1);
        assert.match(h.stderr.at(-1)!, /does not support xhigh/);
      }
    }
    assert.equal(queryDeploymentStatuses().length, before);
    assert.equal(await runTrackedClaude([...args, "--effort=high", "--", "--model", model], { ...h.deps, binary, effortEvidence }), 0);
    assert.deepEqual(h.launches.at(-1)!.args.slice(-4), ["--effort", "high", "--model", model]);
    assert.equal(h.launches.at(-1)!.env.PA_MODEL, "native-selected");
    assert.equal(await runTrackedClaude([...args, "--", "--model=opus"], { ...h.deps, binary, effortEvidence }), 0);
    assert.deepEqual(h.launches.at(-1)!.args.slice(-3), ["--effort", "xhigh", "--model=opus"]);
  });
});

test("a session ID file write failure does not strand a started registry row", async () => {
  await withFixture(async f => {
    const h = harness(f);
    const runtime = claudeTrackedRuntime(h.deps);
    assert.equal(await runTrackedSession([], { ...runtime, command(launch) {
      mkdirSync(join(launch.deployDir, runtime.sessionFileName));
      return runtime.command(launch);
    } }, h.deps), 1);
    assert.equal(h.launches.length, 0);
    assert.match(h.stderr.join("\n"), /could not confirm the session identity/);
    assert.doesNotMatch(h.stderr.join("\n"), /Session not recorded|EISDIR/);
  });
});

test("the tracked runner forwards SIGHUP and observes the child exit", { skip: process.platform === "win32" }, () => {
  const code = `import { runTrackedChild } from ${JSON.stringify(import.meta.resolve("@pa-platform/pa-core"))};
    const result = await runTrackedChild(process.execPath, ["-e", "setTimeout(() => {}, 2500)"], {
      cwd: process.cwd(), env: process.env, onPid: () => process.kill(process.pid, "SIGHUP")
    });
    console.log(JSON.stringify(result));`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 6000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { exitCode: 1, signal: "SIGHUP" });
});

test("cpa run shares team instructions and skills, and starts when a skill is missing", async () => {
  await withFixture(async f => {
    const h = harness(f);
    assert.equal(await runTrackedClaude(["--team", "builder", "--", "--verbose"], h.deps), 0, h.stderr.join("\n"));
    const launch = h.launches[0]!;
    const pluginDir = launch.args[launch.args.indexOf("--plugin-dir") + 1]!;
    assert.equal(existsSync(join(pluginDir, "skills", "pa-session-log", "SKILL.md")), true);
    assert.match(h.stderr.join("\n"), /Skill not shared: absent-skill/);
    assert.match(readFileSync(launch.args[launch.args.indexOf("--append-system-prompt-file") + 1]!, "utf8"), /Build the approved change/);
    assert.equal(launch.args.at(-1), "--verbose");
    const started = getDeploymentEvents(launch.env["PA_DEPLOYMENT_ID"]!)[0]!;
    assert.equal(started.team, "builder");
    assert.equal(started.mode, "implement");
  });
});

test("cpa run refuses only unusable input, and a dry run records nothing", async () => {
  await withFixture(async f => {
    for (const [argv, reason] of [[["--team", "nobody"], /team nobody .*cpa teams/s], [["--team", "builder", "--mode", "none"], /team builder has no mode none.*cpa deploy builder --list-modes/s],
      [["--force"], /--force is not a cpa run option/], [["--mode", "implement"], /--mode needs --team/]] as const) {
      const h = harness(f);
      assert.equal(await runTrackedClaude(argv, h.deps), 1);
      const message = h.stderr.join("\n");
      assert.match(message, /^Session not started: /);
      assert.match(message, reason);
      assert.deepEqual(h.stdout, []);
      assert.doesNotMatch(message, /\x1b/);
      for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(message.split(`${label}:`).length, 2, label);
      assert.ok(message.length <= 2000);
      assert.equal(h.launches.length, 0);
    }
    const dry = harness(f);
    assert.equal(await runTrackedClaude(["--dry-run", "--objective", "Plan"], dry.deps), 0);
    assert.equal(dry.launches.length, 0);
    assert.equal(queryDeploymentStatuses().length, 0);
    assert.match(dry.stdout.join("\n"), /Dry run: nothing was started or recorded/);
    assert.deepEqual(parseTrackedRunArgs(["--help"], { cli: "cpa" }), { help: true });
    // --provider belongs to runtimes that can use it; Claude Code is Anthropic only.
    assert.deepEqual(parseTrackedRunArgs(["--provider", "openai"], { cli: "cpa" }), { error: "the option --provider is not a cpa run option" });
  });
});

test("cpa run turns on Claude Code's Task tools unless the operator already chose (PAP-423)", async () => {
  await withFixture(async f => {
    // Pins the internal Claude Code switch: recheck live after a Claude Code upgrade.
    assert.equal(CLAUDE_TASK_TOOLS_ENV, "CLAUDE_CODE_ENABLE_TODO_TOOLS");
    const unset = { ...process.env };
    delete unset[CLAUDE_TASK_TOOLS_ENV];
    const on = harness(f);
    assert.equal(await runTrackedClaude([], { ...on.deps, env: unset }), 0, on.stderr.join("\n"));
    assert.equal(on.launches[0]!.env[CLAUDE_TASK_TOOLS_ENV], "1");
    assert.equal(on.launches[0]!.args.includes("--tools"), false);

    for (const chosen of ["0", ""]) {
      const env = { ...unset, [CLAUDE_TASK_TOOLS_ENV]: chosen };
      const launch = { hooks: { valid: true, selected: new Map() }, deploymentId: "d-123456", deployDir: join(f.root, `deploy-${chosen || "empty"}`), sessionId: "session-a", primerPath: join(f.root, "primer.md"), skills: [], request: { passthrough: [] } };
      mkdirSync(launch.deployDir, { recursive: true });
      const command = claudeTrackedRuntime({ env, hookScriptPath: hookSource }).command(launch as never);
      assert.equal(Object.hasOwn(command.env ?? {}, CLAUDE_TASK_TOOLS_ENV), false, `operator value ${JSON.stringify(chosen)}`);
      assert.equal(command.args.includes("--tools"), false);
      const off = harness(f);
      assert.equal(await runTrackedClaude([], { ...off.deps, env }), 0);
      assert.equal(off.launches[0]!.env[CLAUDE_TASK_TOOLS_ENV], chosen);
      assert.deepEqual(off.stderr, []);
    }
  });
});

test("the tracked hook applies per-call safety, not session or checkout gates", async () => {
  const root = mkdtempSync(join(tmpdir(), "cpa-run-hook-"));
  try {
    const log = join(root, "activity.jsonl");
    const base = { PA_DEPLOYMENT_ID: "d-abc123", PA_ACTIVITY_LOG: log, PA_CPA_SESSION_ID: "session-a", [PA_TRACK_ONLY_ENV]: "1" };
    const payload = { session_id: "another-session", tool_name: "EnterWorktree", tool_input: {} };
    assert.match(handle("PreToolUse", payload, base) ?? "", /"permissionDecision":"deny"/);
    assert.equal(await trackedPreTool(payload, base, async () => undefined), undefined);
    assert.equal(await trackedPreTool({ session_id: "session-a", tool_name: "Bash", tool_input: { command: "git checkout -b feature/x" } }, base, async () => undefined), undefined);
    await activityDrained();
    const failedLog = { ...base, PA_ACTIVITY_LOG: root };
    assert.match(handle("PreToolUse", { tool_name: "Read", tool_input: { file_path: ".env" } }, failedLog, true) ?? "", /"permissionDecision":"deny"/);
    const script = ["--import=tsx", hookSource, "PreToolUse"];
    const request = { encoding: "utf8" as const, input: "not JSON", env: { ...process.env, ...base } };
    assert.match(spawnSync(process.execPath, script, request).stdout, /"permissionDecision":"deny"/);
    for (const input of [request.input, "{}", JSON.stringify({ tool_name: "Bash", tool_input: { command: "rm private-marker" } }),
      JSON.stringify({ tool_name: "Read", tool_input: { file_path: ".env.private-marker" } })]) {
      const result = spawnSync(process.execPath, [...script, "--track-only"], { ...request, input });
      assert.equal(result.status, 0);
      assert.equal(result.stderr, "");
      const output = JSON.parse(result.stdout).hookSpecificOutput;
      assert.equal(output.permissionDecision, "deny");
      assert.match(output.permissionDecisionReason, /Tool call blocked before execution/);
      assert.doesNotMatch(output.permissionDecisionReason, /private-marker/);
    }
    assert.doesNotMatch(readFileSync(log, "utf8"), /private-marker/);
    const kinds = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line).partType);
    assert.deepEqual(kinds, ["tool_denied", "tool_call", "tool_call", "tool_denied", "tool_denied", "tool_denied", "tool_denied"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("PAP-469 saved team primer follows explicit and default modes", async () => {
  await withFixture(async f => {
    writeMarkers(f.root);
    for (const mode of ["b", "a", undefined]) {
      const h = harness(f);
      const args = ["--team", "markers", "--objective", "TASK-469", "--ticket", "PAP-469"];
      if (mode) args.push("--mode", mode);
      assert.equal(await runTrackedClaude(args, h.deps), 0, h.stderr.join("\n"));
      assert.equal(h.launches.length, 1);
      const path = join(h.launches[0]!.env.PA_DEPLOYMENT_DIR!, "primer.md");
      checkSavedPrimer(readFileSync(path, "utf8"), mode ?? "a", "cpa");
    }
  });
});


test("PAP-469 selected field failures stay bounded at the tracked CLI", async () => {
  await withFixture(async f => {
    const h = harness(f);
    await checkFieldFailures(f.root, (argv, io) => runTrackedClaude(argv, { ...h.deps, io }));
    assert.deepEqual(h.launches, []);
  });
});

test("Claude catalog settings, omissions and restoration precede both kinds of handoff", async () => {
  await withFixture(async f => {
    for (const headless of [false, true]) for (const value of [undefined, "", "0", "1"]) {
      for (const state of ["healthy", "context-off", "missing-check", "absent", "restored"]) {
        const h = harness(f);
        const env = { ...process.env, PA_RUN_CONTEXT: state === "context-off" ? "0" : "1",
          PA_HOOK_SOCKET: "/inherited", PA_HOOK_OWNER: "123", PA_HOOK_GENERATION: "foreign" };
        if (value === undefined) delete env[CLAUDE_TASK_TOOLS_ENV];
        else env[CLAUDE_TASK_TOOLS_ENV] = value;
        const owner = h.deps.releaseOwner;
        if (state === "missing-check") rmSync(join(owner().root, "hooks/shared/tool-check/rules.mjs"));
        const missing = state === "absent";
        const warnings = missing || state === "missing-check" ? 1 : 0;
        const deps = { ...h.deps, env, releaseOwner: missing ? undefined : owner };
        let handoff: NodeJS.ProcessEnv | undefined;
        const args = headless ? ["--headless", "--objective", "Check the fixture"] : [];
        assert.equal(await runTrackedClaude(args, { ...deps, detach: async opts => {
          assert.equal(h.stderr.length, warnings);
          assert.equal(opts.env.PA_HOOK_SOCKET, undefined);
          handoff = { ...opts.env, PA_RUN_HEADLESS_SUPERVISOR: opts.deploymentId };
          return true;
        } }), 0, h.stderr.join("\n"));
        if (headless) assert.equal(await runTrackedClaude([], { ...deps, env: handoff }), 0);
        assert.equal(h.stderr.length, warnings);
        assert.doesNotMatch(h.stdout.join(" "), /PA tool protection is unavailable/);
        const [launch] = h.launches;
        // PA reads Claude Code's own list also without the package, and Claude Code gets its task tools.
        assert.doesNotMatch(h.stderr.join(" "), /task updates|task list|task tool/i);
        if (warnings) assert.match(h.stderr[0]!, /^PA will continue with native permissions\. Unavailable for this launch: .*the tool check/);
        if (missing) assert.equal(/the context view/.test(h.stderr[0]!), !headless);
        assert.equal(launch!.env.PA_HOOK_DUTIES?.includes("claudecode.accepted-task-events"), !missing);
        const settings = readSettings(launch!);
        assert.equal(launch!.env[CLAUDE_TASK_TOOLS_ENV], value ?? "1");
        assert.equal(launch!.env.PA_CPA_SESSION_ID, launch!.env.CLAUDE_CODE_TASK_LIST_ID);
        const plugin = launch!.args[launch!.args.indexOf("--plugin-dir") + 1]!;
        assert.equal(existsSync(join(plugin, "commands/context.md")), !missing);
        assert.equal(!!settings.statusLine, !missing && !headless && state !== "context-off");
        assert.equal(!!settings.hooks.PreToolUse, !missing);
        if (state === "missing-check") {
          const before = settings.hooks.PreToolUse![0]!.hooks[0]!.command;
          assert.match(before, /--track-only --observe-only$/);
          if (value === undefined) {
            // The second tool fails before PostToolUse. Both attempts count.
            for (const tool_name of ["Read", "Write"]) {
              assert.equal(runCallback(launch!, before, JSON.stringify({ tool_name, tool_input: { file_path: ".env" } })), "");
              if (tool_name === "Read") assert.equal(runCallback(launch!, settings.hooks.PostToolUse![0]!.hooks[0]!.command,
                JSON.stringify({ tool_name, tool_response: "ok" })), "");
            }
            const rows = readFileSync(launch!.env.PA_ACTIVITY_LOG!, "utf8").trim().split("\n").map(line => JSON.parse(line));
            assert.deepEqual(rows.filter(row => row.partType === "tool_call").map(row => row.metadata.tool), ["Read", "Write"]);
            assert.equal(rows.filter(row => row.partType === "tool_result").length, 1);
            assert.equal(rows.some(row => row.partType === "tool_denied"), false);
          }
        }
        assert.equal(!!settings.hooks.PostToolUse, !missing);
        assert.equal(!!settings.hooks.SessionStart, !missing);
        assert.notEqual(launch!.env.PA_HOOK_GENERATION, "foreign");
      }
    }
  });
});

test("Claude rejects expired calls before delivery even with unavailable evidence", async t => {
  const root = mkdtempSync(join(tmpdir(), "claude-time-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { PA_HOOK_SOCKET: "/tmp/pa-hook-1000-fixture/peer", PA_ACTIVITY_LOG: root, PA_DEPLOYMENT_ID: "d-abc123" };
  for (const end of [999, 1000, 1001, -1]) {
    let now = end < 0 ? 1000 : 0, calls = 0, deliveries = 0;
    const reply = await trackedPreTool({ cwd: root, tool_name: "Read", tool_input: {} }, env,
      async () => { calls++; now = end; return undefined; }, () => { deliveries++; }, decisionTime(env, 0, () => now));
    assert.equal(!!reply, end !== 999);
    assert.equal(deliveries, Number(end !== 999));
    assert.equal(calls, Number(end >= 0));
  }
  await activityDrained();
  const malformed = spawnSync(process.execPath, ["--import=tsx", hookSource, "PreToolUse", "--track-only"],
    { input: "{", encoding: "utf8", env: { ...process.env, ...env }, timeout: 5000 });
  assert.equal(malformed.status, 0);
  assert.equal(malformed.stderr, "");
  assert.equal(JSON.parse(malformed.stdout).hookSpecificOutput.permissionDecision, "deny");
});

test("Claude status bounds process lifetime and reaps delayed Git even on cold entry", async t => {
  await withFixture(async f => {
    const entry = fileURLToPath(new URL("../../dist/bridge/statusline.js", import.meta.url));
    const marker = join(f.root, "pid");
    for (const mode of ["cold", "warm", "slow", "hung", "stdin"]) {
      const delayed = mode === "slow" || mode === "hung";
      if (delayed) writeFileSync(join(f.root, "git"),
        '#!/bin/sh\necho $$ > "$HOME/pid"\nexec sleep ' + (mode === "slow" ? "1" : "30") + "\n", { mode: 0o700 });
      rmSync(marker, { force: true });
      const start = performance.now();
      const child = spawn(process.execPath, [entry], { cwd: f.work, timeout: 2000,
        env: { ...process.env, HOME: f.root, NO_COLOR: "1", PATH: f.root + ":" + process.env.PATH } });
      let output = "", errors = "";
      child.stdout.on("data", chunk => { output += chunk; });
      child.stderr.on("data", chunk => { errors += chunk; });
      if (mode !== "stdin") child.stdin.end(JSON.stringify({ cwd: f.work }));
      const [code] = await once(child, "close");
      const elapsed = performance.now() - start;
      t.diagnostic(mode + " invocation through exit ms " + elapsed);
      assert.equal(code, 0);
      assert.equal(errors, "");
      assert.equal(existsSync(marker), delayed);
      if (delayed) assert.equal(existsSync("/proc/" + readFileSync(marker, "utf8").trim()), false);
      if (delayed || mode === "stdin") assert.match(output, /git \?/);
      assert.ok(elapsed <= 500);
    }
  });
});

test("Claude settles a rejected release handoff and admits the next launch", async () => {
  await withFixture(async f => {
    for (const phase of ["offer", "claim"] as const) {
      const h = harness(f);
      const owner = h.deps.releaseOwner;
      owner[phase] = () => { throw Error("private fixture"); };
      let handoff: NodeJS.ProcessEnv | undefined;
      const args = ["--headless", "--objective", "Observe"];
      const start = () => runTrackedClaude(args, { ...h.deps, detach: async opts => {
        handoff = { ...opts.env, PA_RUN_HEADLESS_SUPERVISOR: opts.deploymentId };
        return true;
      } });
      assert.equal(await start(), phase === "offer" ? 1 : 0);
      if (phase === "claim") assert.equal(await runTrackedClaude([], { ...h.deps, env: handoff }), 1);
      assert.equal(h.launches.length, 0);
      const failure = h.stderr.at(-1)!;
      assert.match(failure, /selected hook connection/);
      assert.doesNotMatch(failure, /private fixture|deployment registry/);
      assert.ok(failure.length <= 2000);
      for (const field of ["Condition", "Source", "Reason", "Correction", "Resume Action"])
        assert.equal(failure.split(field + ":").length, 2);
      const id = failure.match(/d-[0-9a-f]{6}/)![0];
      assert.equal(queryDeploymentStatuses().find(row => row.deploy_id === id)?.status, "failed");
      h.deps.releaseOwner = fixtureOwner(f.root);
      assert.equal(await start(), 0, h.stderr.join("\n"));
      assert.equal(await runTrackedClaude([], { ...h.deps, env: handoff }), 0);
      assert.equal(h.launches.length, 1);
    }
  });
});

test("overlapping Claude checks each run once and a task call saves nothing", async () => {
  await withFixture(async f => {
    const h = harness(f);
    const lease = h.deps.releaseOwner();
    const entry = "hooks/shared/tool-check/index.mjs";
    const counter = join(f.root, "evaluations");
    const code = `import { appendFileSync } from "node:fs";
      export const api = "pa-tool-check/v1";
      export const createContext = options => options;
      export async function evaluate(req) {
        const name = req.paths[0] ?? "task";
        appendFileSync(${JSON.stringify(counter)}, name + "\\n");
        await new Promise(resolve => setTimeout(resolve, name === "hung" ? 5000 : 250));
        return { api, decision: "pass" };
      }`;
    writeFileSync(join(lease.root, entry), code);
    lease.pins[entry] = createHash("sha256").update(code).digest("hex");
    const hook = built("bridge/hook.js");
    assert.equal(await runTrackedClaude([], { ...h.deps, hookScriptPath: hook, run: async (_, __, { env, onPid }) => {
      const host = commandHost(f.work, env);
      onPid!(host.pid);
      const invoke = async (fields: object, event = "PreToolUse") => {
        const reply = await host.run([hook, event, "--track-only"],
          JSON.stringify({ cwd: f.work, session_id: env.PA_CPA_SESSION_ID, ...fields }));
        assert.equal(reply.status, 0, reply.err);
        return reply.out;
      };
      const read = (path: string) => invoke({ tool_use_id: path, tool_name: "Read", tool_input: { path } });
      try {
        assert.deepEqual(await Promise.all([read("a"), read("b")]), ["", ""]);
        const add = { tool_use_id: "one", tool_name: "TaskCreate", tool_input: { subject: "Plan" } };
        assert.equal(await invoke(add), "");
        await invoke({ ...add, tool_response: { task: { id: "1", subject: "Plan" } } }, "PostToolUse");
        assert.equal(await invoke({ ...add, tool_use_id: "two" }), "");
        assert.equal(savedTasks(env.PA_DEPLOYMENT_DIR!).pointer, undefined);
        const [hung, healthy] = await Promise.all([read("hung"), read("c")]);
        assert.match(hung, /could not evaluate its security rules/);
        assert.equal(healthy, "");
        assert.deepEqual(readFileSync(counter, "utf8").trim().split("\n").sort(), ["a", "b", "c", "hung", "task", "task"]);
        return { exitCode: 0 };
      } finally { host.kill(); }
    } }), 0, h.stderr.join("\n"));
    assert.deepEqual(h.stderr, []);
  });
});

test("headless Claude denies a protected task call and shows only what its own list has", async () => {
  await withFixture(async f => {
    const h = harness(f);
    const { readTaskPublication, deploymentTaskSnapshotPath } = await import("@pa-platform/pa-core/task-snapshot");
    const lease = h.deps.releaseOwner();
    const entry = "hooks/shared/tool-check/index.mjs";
    const code = `export const api = "pa-tool-check/v1";
      export function createContext(options) { return options; }
      export function evaluate(req) {
        return req.paths.includes("protected") ? { api, decision: "deny", reason: "protected-path" } : { api, decision: "pass" };
      }`;
    writeFileSync(join(lease.root, entry), code);
    lease.pins[entry] = createHash("sha256").update(code).digest("hex");
    let handoff: NodeJS.ProcessEnv | undefined;
    const hook = fileURLToPath(new URL("../../dist/bridge/hook.js", import.meta.url));
    const deps = { ...h.deps, hookScriptPath: hook };
    assert.equal(await runTrackedClaude(["--headless", "--objective", "Observe"], { ...deps, detach: async opts => {
      handoff = { ...opts.env, PA_RUN_HEADLESS_SUPERVISOR: opts.deploymentId };
      return true;
    } }), 0, h.stderr.join("\n"));
    const result = await runTrackedClaude([], { ...deps, env: handoff,
      run: async (_, __, opts) => {
        const host = spawn(process.execPath, ["-e", `
          process.on("message", ({ event, payload }) => {
            const { status, stdout, stderr } = require("node:child_process").spawnSync(process.execPath,
              [process.argv[1], event, "--track-only"], { input: JSON.stringify(payload), encoding: "utf8", timeout: 4000 });
            process.send({ status, stdout, stderr });
          });
        `, hook], { env: opts.env, cwd: f.work, stdio: ["ignore", "ignore", "ignore", "ipc"] });
        opts.onPid!(host.pid!);
        const invoke = async (event: string, fields = {}) => {
          const reply = once(host, "message");
          host.send({ event, payload: { cwd: f.work, session_id: opts.env.PA_CPA_SESSION_ID, ...fields } });
          const [r] = await reply;
          assert.equal(r.status, 0);
          assert.equal(r.stderr, "");
          return r.stdout;
        };
        const view = () => readTaskPublication(deploymentTaskSnapshotPath(opts.env.PA_DEPLOYMENT_DIR!),
          opts.env.PA_DEPLOYMENT_ID!, "claudecode");
        try {
          await invoke("SessionStart");
          const sub = join(f.work, "nested");
          mkdirSync(sub);
          const add = { cwd: sub, tool_use_id: "accepted", tool_name: "TaskCreate", tool_input: { subject: "Plan" } };
          const deny = await invoke("PreToolUse", { ...add, tool_use_id: "denied", tool_input: { ...add.tool_input, path: "protected" } });
          assert.equal(JSON.parse(deny).hookSpecificOutput.permissionDecision, "deny");
          assert.equal(await invoke("PreToolUse", add), "");
          assert.equal(view().notice, "Waiting for first task");
          nativeList(opts.env).put(1, { subject: "Plan" });
          assert.equal(await invoke("PostToolUse", { ...add, tool_response: { task: { id: "1", subject: "Plan" } } }), "");
          for (let i = 0; i < 40 && !view().snapshot; i++) await pause(50);
          assert.deepEqual(view().snapshot?.tasks.map(task => task.text), ["Plan"]);
          return { exitCode: 0 };
        } finally { host.kill(); }
      } });
    assert.equal(result, 0, h.stderr.join("\n"));
  });
});

/** Allow ordinary calls and give context a registered repository. */
function allowCalls(f: Fixture, h: ReturnType<typeof harness>) {
  const lease = h.deps.releaseOwner();
  const entry = "hooks/shared/tool-check/index.mjs";
  const code = `export const api = "pa-tool-check/v1"; export const createContext = options => options;
    export const evaluate = () => ({ api, decision: "pass" });`;
  writeFileSync(join(lease.root, entry), code);
  lease.pins[entry] = createHash("sha256").update(code).digest("hex");
  writeFileSync(join(f.root, "config", "config.yaml"), `repos:\n  registered:\n    path: ${f.work}\n`);
  execFileSync("git", ["init", "-q", f.work]);
}

test("without the tool check Claude Code's task calls stay silent and the list is shown", async () => {
  await withFixture(async f => {
    const h = harness(f);
    allowCalls(f, h);
    rmSync(join(h.deps.releaseOwner().root, "hooks/shared/tool-check/rules.mjs"));
    assert.equal(await runTrackedClaude([], { ...h.deps, hookScriptPath: built("bridge/hook.js"),
      run: async (binary, args, { env, onPid, cwd }) => {
        const settings = readSettings({ binary, args, env, cwd });
        assert.match(JSON.stringify(settings.hooks.PreToolUse), /--track-only --observe-only/);
        assert.equal(env.PA_HOOK_SOCKET, undefined);
        const host = commandHost(f.work, env);
        onPid!(host.pid);
        const payload = JSON.stringify({ cwd: f.work, session_id: env.PA_CPA_SESSION_ID, tool_use_id: "one", tool_name: "TaskCreate",
          tool_input: { subject: "First" }, tool_response: { task: { id: "1", subject: "First" } } });
        try {
          assert.deepEqual(await host.run([built("bridge/hook.js"), "PreToolUse", "--track-only", "--observe-only"], payload), { status: 0, out: "", err: "" });
          nativeList(env).put(1, { subject: "First" });
          assert.deepEqual(await host.run([built("bridge/hook.js"), "PostToolUse", "--track-only"], payload), { status: 0, out: "", err: "" });
          let shown = "";
          for (let i = 0; i < 10 && !shown.includes("#1 First"); i++) shown = (await host.run([built("cli.js"), "status", env.PA_DEPLOYMENT_ID!])).out;
          assert.match(shown, /Session tasks: 0\/1 completed[^]*#1 First/);
          return { exitCode: 0 };
        } finally { host.kill(); }
      } }), 0, h.stderr.join("\n"));
  });
});

test("only 1, true, yes and on switch the task tools on", () => {
  const read = (value: string) => {
    const env = { ...process.env, [CLAUDE_TASK_TOOLS_ENV]: value }, runtime = claudeTrackedRuntime({ env });
    return { list: runtime.taskList!("list", env, process.cwd()), helpers: String(runtime.sessionHelpers) };
  };
  for (const value of ["1", "true", "YES", " On "]) {
    const { list, helpers } = read(value);
    assert.equal(typeof list, "function", value);
    assert.match(helpers, /^TaskCreate accepts/, value);
  }
  for (const value of ["no", "maybe", "2", "y", "t", "enabled"]) {
    const { list, helpers } = read(value);
    assert.equal(list, "off", value);
    assert.match(helpers, /^This session has no task tools/, value);
  }
});

test("a session without task tools says so everywhere, starts no reader and keeps the caller's value", async () => {
  await withFixture(async f => {
    const sentence = "This session has no task tools";
    allowCalls(f, harness(f));
    for (const [index, value] of ["", "0", "false", "disabled", " OFF "].entries()) {
      const h = harness(f), headless = index % 2 === 1;
      let handoff: NodeJS.ProcessEnv | undefined, id = "";
      const deps = { ...h.deps, hookScriptPath: built("bridge/hook.js"), env: { ...process.env, [CLAUDE_TASK_TOOLS_ENV]: value } };
      assert.equal(claudeTrackedRuntime(deps).taskList!("list", deps.env, f.work), "off");
      if (headless) assert.equal(await runTrackedClaude(["--headless", "--objective", "Observe"], { ...deps, detach: async opts => {
        handoff = { ...opts.env, PA_RUN_HEADLESS_SUPERVISOR: opts.deploymentId };
        return true;
      } }), 0, h.stderr.join("\n"));
      const show = async (argv: string[]) => {
        const out = capture();
        assert.equal(await runCoreCommand(argv, { binaryName: "cpa", io: out.io }), 0, out.stderr.join("\n"));
        return out.stdout.join("\n");
      };
      assert.equal(await runTrackedClaude([], { ...deps, ...(headless ? { env: handoff } : {}), run: async (_, __, { env, onPid }) => {
        id = env.PA_DEPLOYMENT_ID!;
        assert.equal(env[CLAUDE_TASK_TOOLS_ENV], value);
        const primer = readFileSync(join(env.PA_DEPLOYMENT_DIR!, "primer.md"), "utf8");
        assert.match(primer, /PA helpers: This session has no task tools, because CLAUDE_CODE_ENABLE_TODO_TOOLS switches them off\./);
        assert.doesNotMatch(primer, /TaskCreate accepts/);
        const file = join(env.PA_DEPLOYMENT_DIR!, "deployment-tasks.json.claude"), bytes = readFileSync(file, "utf8");
        // Even a list in Claude Code's folder is not read.
        nativeList(env).put(1);
        const host = commandHost(f.work, env);
        onPid!(host.pid);
        try {
          await pause(index ? 0 : 2500);
          assert.ok((await show(["status", id])).endsWith("\n\n" + sentence));
          assert.ok((await host.run([built("cli.js"), "context"])).out.trimEnd().endsWith("\n" + sentence));
          if (!headless) for (const columns of ["", "70"]) {
            let line = "";
            // A busy computer can reach the program's own time limit. Only then ask again.
            for (const end = performance.now() + 30_000; !line.includes(sentence) && performance.now() < end;) line = (await host.run([built("bridge/statusline.js")], JSON.stringify({ cwd: f.work }), { ...env, COLUMNS: columns })).out;
            assert.ok(line.includes(sentence), line);
          }
          assert.equal(readFileSync(file, "utf8"), bytes);
        } finally { host.kill(); }
        return { exitCode: 0 };
      } }), 0, h.stderr.join("\n"));
      assert.ok((await show(["status", id])).endsWith("\n\n" + sentence));
      assert.ok((await show(["context", "--deployment", id])).includes(sentence));
      assert.deepEqual(h.stderr, []);
    }
  });
});

test("cpa task changes nothing in or outside a launch and names the way in Claude Code", async () => {
  await withFixture(async f => {
    const h = harness(f);
    allowCalls(f, h);
    const calls = [[], ["--help"], ["cancel"], ["cancel", "1"], ["cancel", "private-marker"], ["list"], ["add", "New"]];
    const refused = ({ status, out, err }: { status: number | null; out: string; err: string }) => {
      assert.equal(status, 1);
      assert.equal(out, "");
      assert.match(err, /^PA changed no task\. Close or delete the task in Claude Code\.\nCondition: /);
      assert.ok(err.length <= 2000);
      for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(err.split(label + ":").length, 2);
      assert.doesNotMatch(err, /private-marker|\x1b|Usage/);
    };
    assert.equal(await runTrackedClaude([], { ...h.deps, hookScriptPath: built("bridge/hook.js"), run: async (_, __, { env, onPid }) => {
      const host = commandHost(f.work, env), list = nativeList(env), dir = env.PA_DEPLOYMENT_DIR!;
      onPid!(host.pid);
      try {
        list.put(1);
        for (let i = 0; i < 80 && savedTasks(dir).copy?.tasks.length !== 1; i++) await pause(50);
        const before = savedTasks(dir), native = readFileSync(join(list.dir, "1.json"), "utf8");
        assert.equal(before.copy?.tasks[0]?.status, "pending");
        for (const reply of await Promise.all(calls.map(args => host.run([built("cli.js"), "task", ...args])))) refused(reply);
        assert.deepEqual(savedTasks(dir), before);
        assert.equal(readFileSync(join(list.dir, "1.json"), "utf8"), native);
      } finally { host.kill(); }
      return { exitCode: 0 };
    } }), 0, h.stderr.join("\n"));
    for (const args of [["cancel", "1"], []]) {
      const { status, stdout, stderr } = spawnSync(process.execPath, [built("cli.js"), "task", ...args], { cwd: f.work, encoding: "utf8" });
      refused({ status, out: stdout, err: stderr });
    }
  });
});

test("F3 V4 Claude withholds every implicit surface from nested and copied launches", async t => {
  await withFixture(async f => {
    const h = harness(f);
    allowCalls(f, h);
    for (const headless of [false, true]) {
      const start = async (ticket: string, inherited: NodeJS.ProcessEnv,
        run: (env: NodeJS.ProcessEnv, host: ReturnType<typeof commandHost>) => Promise<void>) => {
        let env = inherited;
        const deps = { ...h.deps, hookScriptPath: built("bridge/hook.js") };
        const args = ["--ticket", ticket, ...(headless ? ["--headless", "--objective", "Observe"] : [])];
        if (headless) assert.equal(await runTrackedClaude(args, { ...deps, env, run: assert.fail, detach: async opts => {
          env = { ...opts.env, PA_RUN_HEADLESS_SUPERVISOR: opts.deploymentId };
          return true;
        } }), 0, h.stderr.join("\n"));
        assert.equal(await runTrackedClaude(headless ? [] : args, { ...deps, env, run: async (_, __, opts) => {
          const host = commandHost(f.work, opts.env);
          opts.onPid!(host.pid);
          try { await run(opts.env, host); } finally { host.kill(); }
          return { exitCode: 0 };
        } }), 0, h.stderr.join("\n"));
      };
      await start("TST-1", process.env, async (L, outer) => {
        await start("TST-2", L, async (M, inner) => {
          assert.notEqual(M.PA_DEPLOYMENT_ID, L.PA_DEPLOYMENT_ID);
          assert.notEqual(M.CLAUDE_CODE_TASK_LIST_ID, L.CLAUDE_CODE_TASK_LIST_ID);
          const from = {
            owner: (argv: string[], input: string) => outer.run(argv, input),
            nested: (argv: string[], input: string) => outer.run(throughNested(argv), input),
            copied: (argv: string[], input: string) => inner.run(argv, input, L),
            own: (argv: string[], input: string) => inner.run(argv, input),
          };
          type From = keyof typeof from;
          const call = async (who: From, argv: string[], input = "") => {
            const { status, out, err } = await from[who](argv, input);
            return { ok: status === 0, text: out + err };
          };
          const dirs = [L.PA_DEPLOYMENT_DIR!, M.PA_DEPLOYMENT_DIR!] as const;
          const theirs = { env: L, list: nativeList(L), dir: dirs[0], name: "L-private", count: 0 };
          const mine = { env: M, list: nativeList(M), dir: dirs[1], name: "M-own", count: 0 };
          const side = (who: From) => who === "own" ? mine : theirs;
          const news = (who: From, id: number) => {
            const { env, name } = side(who);
            return call(who, [built("bridge/hook.js"), "PostToolUse", "--track-only"], JSON.stringify({ cwd: f.work, session_id: env.PA_CPA_SESSION_ID,
              tool_use_id: "task-" + id, tool_name: "TaskCreate", tool_input: { subject: name }, tool_response: { task: { id: String(id), subject: name } } }));
          };
          const add = async (who: "owner" | "own", tell: boolean) => {
            const at = side(who), id = ++at.count;
            at.list.put(id, { subject: at.name, status: id === 1 ? "in_progress" : "pending" });
            const reply = tell ? await news(who, id) : { ok: true, text: "" };
            for (let i = 0; i < 80 && savedTasks(at.dir).copy?.tasks.length !== id; i++) await pause(50);
            assert.equal(savedTasks(at.dir).copy?.tasks.length, id);
            return reply;
          };
          for (const who of ["owner", "own"] as const) for (let i = 0; i < 3; i++) await add(who, false);
          const seen = /L-private|M-own/;
          const status = async (who: From) => {
            // A busy machine may exhaust the 500 ms budget. That view must
            // still be the safe one, and a healthy owner call must follow.
            for (let attempt = 0; ; attempt++) {
              const reply = await call(who, [built("bridge/statusline.js")], JSON.stringify({ cwd: f.work }));
              assert.ok(reply.ok);
              const text = reply.text.replace(/\u001b\[\d+m/g, "");
              const ok = !text.includes("PA unavailable");
              if (ok || who === "nested" || who === "copied" || attempt === 9) return { ok, text };
            }
          };
          const command = (name: string, argv: string[]): Surface => ({ name, shows: seen, run: who => call(who, [built("cli.js"), ...argv]) });
          await isolationMatrix(t, headless ? "claudecode headless" : "claudecode interactive", dirs[0], dirs[1], [
            command("context text", ["context"]),
            command("context JSON", ["context", "--json"]),
            { name: "startup callback", silent: true, run: who => call(who, [built("bridge/hook.js"), "SessionStart", "--track-only"],
              JSON.stringify({ cwd: f.work, session_id: side(who).env.PA_CPA_SESSION_ID, source: "startup" })) },
            // A foreign sender names a task that the list does not have. If PA
            // accepted that, it would call the list unreadable below.
            { name: "task news", silent: true, run: who => who === "owner" || who === "own" ? add(who, true) : news(who, 99) },
            ...(headless ? [] : [{ name: "status line", shows: seen, run: status }]),
          ], new RegExp("L-private|TST-1|" + L.PA_DEPLOYMENT_ID), /M-own/);
          const saved = savedTasks(dirs[0]);
          for (const argv of [["status", L.PA_DEPLOYMENT_ID!], ["context", "--deployment", L.PA_DEPLOYMENT_ID!, "--json"]]) {
            const named = await call("own", [built("cli.js"), ...argv]);
            assert.ok(named.ok, named.text);
            assert.match(named.text, /L-private/);
          }
          assert.equal((await call("own", [built("cli.js"), "context", "--deployment", "d-000fff", "--json"])).ok, false);
          await pause(6000);
          assert.deepEqual(savedTasks(dirs[0]), saved);
          assert.equal(saved.copy?.state, "current");
          // The same message from the owner is accepted, so the silence above was a refusal.
          assert.ok((await news("owner", 99)).ok);
          for (let i = 0; i < 160 && savedTasks(dirs[0]).copy?.state === "current"; i++) await pause(50);
          assert.equal(savedTasks(dirs[0]).copy?.state, "unreadable");
          assert.equal(savedTasks(dirs[1]).copy?.state, "current");
        });
        const after = await outer.run([built("cli.js"), "context", "--json"]);
        assert.match(after.out, /L-private/);
      });
    }
  });
});

test("PAP-466 bare and explicit Rogue-One share the role, only explicit requests kickoff", async () => {
  await withFixture(async f => {
    for (const args of [[], ["--team", "rogue-one"], ["--objective", "User work"]]) {
      const h = harness(f);
      assert.equal(await runTrackedClaude(args, h.deps), 0, h.stderr.join("\n"));
      assert.equal(h.launches.length, 1);
      const { args: argv, env } = h.launches[0]!;
      assert.deepEqual([env.PA_TEAM, env.PA_MODE], ["rogue-one", "rogue-one"]);
      const path = argv[argv.indexOf("--append-system-prompt-file") + 1]!;
      assert.match(readFileSync(path, "utf8"), /ROLE-466/);
      assert.equal(argv.filter(arg => /Begin the work|wait for the user/.test(arg)).length, args.length ? 1 : 0);
      if (!args.length) assert.equal(argv.at(-1), path);
    }
  });
});
