import { activityDrained, decisionTime } from "@pa-platform/pa-core/tracked-hooks";
import { commandHost, faultCorpus, isolationMatrix, ownerFaults, savedTasks, throughNested,
  type Change, type Row, type Surface } from "../../../pa-core/src/__tests__/tracked-adapter-faults.js";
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
import { PA_TRACK_ONLY_ENV, UNASSIGNED_TEAM, appendRegistryEvent, closeDb, getDeploymentEvents, parseTrackedRunArgs, queryDeploymentStatuses, runCoreCommand, runTrackedSession, writePiForegroundCompletion } from "@pa-platform/pa-core";
import { CLAUDE_SESSION_FILE, type ClaudeRunner } from "../adapter.js";
import { handle, trackedPreTool } from "../bridge/hook.js";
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
    assert.equal(started.team, UNASSIGNED_TEAM);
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
    type Reader = NonNullable<NonNullable<Parameters<typeof runTrackedClaude>[1]>["nativeReader"]>;
    let frame: ReturnType<Reader["read"]>;
    let mixed = false, scans = 0;
    const reader: Reader = { source: "fixture-owner", read() {
      if (mixed && frame && ++scans === 3) return { ...frame, rows: [] };
      return frame;
    } };
    const dist = fileURLToPath(new URL("../../dist/", import.meta.url));
    const deps: Parameters<typeof runTrackedClaude>[1] = { ...h.deps, hookScriptPath: join(dist, "bridge/hook.js"),
      nativeReader: reader,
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
          const add = { session_id: "new-chat", tool_name: "TaskCreate", tool_use_id: "create-1",
            tool_input: { subject: "Fresh" }, tool_response: { task: { id: "1", subject: "Fresh" } } };
          const list = opts.env.CLAUDE_CODE_TASK_LIST_ID!;
          const rows: NonNullable<typeof frame>["rows"] = [];
          const publish = (sequence: number, operation: string, id: number, restored = false) => {
            frame = { version: 1, source: reader.source, list, generation: list, sequence, session: "new-chat",
              clean: true, result: { operation, id, success: true, restored }, rows: structuredClone(rows) };
          };
          const post = (payload: object) => call([hook, "PostToolUse", "--track-only"], payload);
          const cli = join(dist, "cli.js");
          assert.match((await call([cli, "task", "--help"], {})).stdout, /native task remains unchanged/);
          const stale = async (notice: string) => assert.ok(
            (await call([cli, "status", opts.env.PA_DEPLOYMENT_ID!], {})).stdout.includes(notice));
          rows.push({ id: 1, text: "Fresh", status: "pending", dependencies: [] });
          publish(1, "create-1", 1);
          const good = frame!;
          for (const bad of [{ clean: false }, { source: "foreign" }, { session: "wrong" }, { generation: "old" },
            { list: "other" }, { sequence: 2 }, { result: undefined }, { result: { ...good.result!, id: 2 } }]) {
            frame = { ...good, ...bad };
            await post(add);
            await stale(unconfirmed);
          }
          frame = good;
          mixed = true;
          await post(add);
          await stale(unconfirmed);
          mixed = false;
          for (let i = 0; i < 2; i++) assert.equal((await post(add)).stdout, "");
          const cancelled = await call([join(dist, "cli.js"), "task", "cancel", "1"], {});
          assert.match(cancelled.stdout, /PA cancelled task #1/);
          const bad = await call([cli, "task", "cancel", "private-marker"], {}, false);
          assert.ok(bad.stderr.length <= 2000);
          for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"])
            assert.equal(bad.stderr.split(label + ":").length, 2);
          const context = async () => JSON.parse((await call([cli, "context", "--json"], {})).stdout);
          const current = await context();
          assert.equal(current.todo.tasks[0].status, "cancelled");
          assert.doesNotMatch(JSON.stringify(current.todo), /generation|token|createdAt|startedAt/);
          const nested = ["-e", 'const r = require("node:child_process").spawnSync(process.execPath, process.argv.slice(1)); process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = r.status', cli];
          await call([...nested, "context", "--json"], {}, false);
          await call([...nested, "task", "cancel", "1"], {}, false);
          const denied = await call([...nested.slice(0, -1), join(dist, "bridge/statusline.js")], {});
          assert.match(denied.stdout, /PA unavailable/);
          assert.doesNotMatch(denied.stdout, /Fresh|TST-1/);
          assert.match((await call([...nested, "status", opts.env.PA_DEPLOYMENT_ID!], {})).stdout, /cancelled/i);
          const named = await call([...nested, "context", "--deployment", opts.env.PA_DEPLOYMENT_ID!, "--json"], {});
          assert.deepEqual(JSON.parse(named.stdout).todo, current.todo);
          await call([...nested, "context", "--deployment", "d-622fff", "--json"], {}, false);
          const change = (operation: string, id: string, input: object) => call([hook, "PostToolUse", "--track-only"], {
            session_id: "new-chat", tool_use_id: operation, tool_name: "TaskUpdate",
            tool_input: { taskId: id, ...input }, tool_response: { taskId: id, success: true },
          });
          publish(2, "delete-1", 1);
          frame!.rows = [];
          await change("delete-1", "1", { status: "deleted" });
          await stale(difference);
          publish(2, "delete-1", 1, true);
          await change("delete-1", "1", { status: "deleted" });
          rows.push({ ...rows[0]!, id: 2 });
          publish(3, "create-2", 2);
          await call([hook, "PostToolUse", "--track-only"], { ...add, tool_use_id: "create-2",
            tool_response: { task: { id: "2", subject: "Fresh" } } });
          rows[1]!.text = "Revised";
          publish(4, "edit-2", 2);
          await change("edit-2", "2", { subject: "Revised" });
          assert.equal((await context()).todo.tasks[1].text, "Revised");
          rows.pop();
          publish(5, "delete-2", 2);
          await change("delete-2", "2", { status: "deleted" });
          assert.deepEqual((await context()).todo, current.todo);
          let sequence = 5;
          for (let id = 3; id <= 9; id++) {
            rows.push({ ...rows[0]!, id });
            publish(++sequence, "create-" + id, id);
            await post({ ...add, tool_use_id: "create-" + id, tool_response: { task: { id: String(id), subject: "Fresh" } } });
          }
          const transition = async (id: number, status: "in_progress" | "completed") => {
            rows.find(row => row.id === id)!.status = status;
            publish(++sequence, status + id, id);
            await change(status + id, String(id), { status });
          };
          for (const id of [3, 4, 5]) {
            await transition(id, "in_progress");
            await transition(id, "completed");
          }
          await transition(7, "in_progress");
          const progress = async (done: number) => {
            const { tasks } = (await context()).todo;
            assert.equal(tasks.length, 8);
            assert.equal(tasks.filter((row: { status: string }) => row.status === "completed").length, done);
          };
          await progress(3);
          for (const source of ["resume", "fork", "resume"]) {
            await call([hook, "SessionStart", "--track-only"], { source, session_id: "new-chat" });
            await progress(3);
          }
          await transition(7, "completed");
          await change("completed7", "7", { status: "completed" });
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
    assert.match(identity!, new RegExp(`^builder/implement · ${id} · ${ticket} · No task added yet`));
    assert.equal(plain(runCallback(launch, statusLine.command, "not JSON")).split("\n")[1], "PA unavailable");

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
      appendRegistryEvent({ deployment_id: launch.env["PA_DEPLOYMENT_ID"]!, team: UNASSIGNED_TEAM,
        event: "completed", status: "success", timestamp: new Date().toISOString() });
      return { exitCode: 3 };
    });
    assert.equal(await runTrackedClaude([], retained.deps), 3);
    const rows = getDeploymentEvents(retained.launches[0]!.env["PA_DEPLOYMENT_ID"]!);
    assert.deepEqual(rows.map(row => row.event), ["started", "pid", "completed"]);
    assert.equal(rows.at(-1)!.status, "success");
    assert.match(retained.stdout.join("\n"), /recorded as success/);
    assert.equal(retained.stderr.length, 1);
    assert.match(retained.stderr[0]!, /Unavailable for this launch: accepted task updates\./);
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
    for (const [argv, reason] of [[["--team", "nobody"], /team nobody is not in the PA configuration/], [["--team", "builder", "--mode", "none"], /has no mode none/],
      [["--force"], /--force is not a cpa run option/], [["--mode", "implement"], /--mode needs --team/]] as const) {
      const h = harness(f);
      assert.equal(await runTrackedClaude(argv, h.deps), 1);
      const message = h.stderr.join("\n");
      assert.match(message, /^Session not started: /);
      assert.match(message, reason);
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
        const warnings = 1; // The packaged dependencies have no ordered task reader.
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
        assert.match(h.stderr[0]!, /accepted task updates/);
        assert.ok(!launch!.env.PA_HOOK_DUTIES?.includes("accepted-task-events"));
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

test("overlapping Claude checks each run once and omitted task updates never reserve", async () => {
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
        assert.equal(existsSync(join(env.PA_DEPLOYMENT_DIR!, "tasks-v2-native")), false);
        const [hung, healthy] = await Promise.all([read("hung"), read("c")]);
        assert.match(hung, /could not evaluate its security rules/);
        assert.equal(healthy, "");
        assert.deepEqual(readFileSync(counter, "utf8").trim().split("\n").sort(), ["a", "b", "c", "hung", "task", "task"]);
        return { exitCode: 0 };
      } finally { host.kill(); }
    } }), 0, h.stderr.join("\n"));
    assert.match(h.stderr[0]!, /accepted task updates/);
  });
});

test("headless Claude denies before reservation and withholds unconfirmed native changes", async () => {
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
    const deps = { ...h.deps, hookScriptPath: hook, nativeReader: { source: "fixture", read() { return undefined; } } };
    assert.equal(await runTrackedClaude(["--headless", "--objective", "Observe"], { ...deps, detach: async opts => {
      handoff = { ...opts.env, PA_RUN_HEADLESS_SUPERVISOR: opts.deploymentId };
      return true;
    } }), 0, h.stderr.join("\n"));
    let ready = false;
    const result = await runTrackedClaude([], { ...deps, env: handoff,
      nativeReader: { source: "fixture", read(list) {
        if (!ready) return;
        return { version: 1, generation: list, list, session: list, source: "fixture", sequence: 1, clean: true,
          result: { operation: "accepted", id: 1, success: true, restored: false },
          rows: [{ id: 1, text: "Plan", status: "pending", dependencies: [] }] };
      } },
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
          assert.equal(view().notice, undefined);
          assert.equal(view().snapshot?.tasks.length, 0);
          assert.equal(await invoke("PreToolUse", add), "");
          assert.equal(view().notice, unconfirmed);
          const response = { ...add, tool_response: { task: { id: "1", subject: "Plan" } } };
          await invoke("PostToolUse", response);
          assert.equal(view().notice, unconfirmed);
          ready = true;
          await invoke("PostToolUse", response);
          assert.equal(view().notice, undefined);
          assert.equal(view().snapshot?.tasks[0]?.text, "Plan");
          return { exitCode: 0 };
        } finally { host.kill(); }
      } });
    assert.equal(result, 0, h.stderr.join("\n"));
  });
});

type NativeReader = NonNullable<NonNullable<Parameters<typeof runTrackedClaude>[1]>["nativeReader"]>;
type NativeFrame = NonNullable<ReturnType<NativeReader["read"]>>;
const built = (name: string) => fileURLToPath(new URL("../../dist/" + name, import.meta.url));
const unconfirmed = "Task progress unconfirmed. Timer stopped. Check the original operation with the session owner before retrying.";
const noSavedProgress = "Task progress unconfirmed. Check the original operation with the session owner before retrying.";
const difference = "Native tasks differ from the PA save. Timer stopped. Ask the session owner to reconcile the change.";

/** Claude's own task store and the installation owner's trusted view of it. */
function nativeStore() {
  let frame: NativeFrame | undefined;
  let rows: NativeFrame["rows"] = [], prior = rows;
  let sequence = 0, next = 1;
  const ids = new Map<string, number>();
  const reader: NativeReader = { source: "fixture-owner", read: () => frame };
  return {
    reader,
    /** Change the native list once per operation. */
    accept(operation: string, change: Change) {
      if (ids.has(operation)) return;
      const id = change.action === "add" ? next++ : change.id;
      ids.set(operation, id);
      sequence++;
      prior = structuredClone(rows);
      if (change.action === "add") rows.push({ id, text: change.text, status: "pending", dependencies: [], ...(change.parentId ? { parentId: change.parentId } : {}) });
      else if (change.action === "delete") rows = rows.filter(row => row.id !== id);
      else {
        const row = rows.find(item => item.id === id)!;
        if (change.action === "update") row.text = change.text;
        else row.status = change.action === "start" ? "in_progress" : "completed";
      }
    },
    restore() { rows = structuredClone(prior); },
    disconnect() { frame = undefined; },
    prove(list: string, operation: string, overrides: Partial<NativeFrame> = {}, restored = false) {
      frame = { version: 1, source: reader.source, generation: list, list, session: list, sequence, clean: true,
        result: { operation, id: ids.get(operation)!, success: true, restored }, rows: structuredClone(rows), ...overrides };
    },
    event(cwd: string, list: string, operation: string, change: Change) {
      const id = ids.get(operation) ?? (change.action === "add" ? next : change.id);
      return JSON.stringify({ cwd, session_id: list, tool_use_id: operation, ...(change.action === "add"
        ? { tool_name: "TaskCreate", tool_input: { subject: change.text, ...(change.parentId ? { metadata: { parentId: change.parentId } } : {}) },
          tool_response: { task: { id: String(id), subject: change.text } } }
        : { tool_name: "TaskUpdate", tool_input: { taskId: String(id), ...(change.action === "update" ? { subject: change.text }
          : { status: { start: "in_progress", complete: "completed", delete: "deleted", cancel: "cancelled" }[change.action] }) },
          tool_response: { taskId: String(id), success: true } }) });
    },
  };
}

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

test("Claude reserves task changes without an evaluator and withholds history until the result", async () => {
  await withFixture(async f => {
    const h = harness(f);
    allowCalls(f, h);
    rmSync(join(h.deps.releaseOwner().root, "hooks/shared/tool-check/rules.mjs"));
    const store = nativeStore();
    const { readTaskPublication, deploymentTaskSnapshotPath } = await import("@pa-platform/pa-core/task-snapshot");
    assert.equal(await runTrackedClaude([], { ...h.deps, nativeReader: store.reader, hookScriptPath: built("bridge/hook.js"),
      run: async (binary, args, { env, onPid, cwd }) => {
        const settings = readSettings({ binary, args, env, cwd });
        assert.match(JSON.stringify(settings.hooks.PreToolUse), /--track-only --observe-only/);
        assert.equal(env.PA_HOOK_SOCKET, undefined);
        const host = commandHost(f.work, env);
        onPid!(host.pid);
        const list = env.CLAUDE_CODE_TASK_LIST_ID!;
        const view = () => readTaskPublication(deploymentTaskSnapshotPath(env.PA_DEPLOYMENT_DIR!), env.PA_DEPLOYMENT_ID!, "claudecode");
        try {
          for (const operation of ["first", "second"]) {
            const change = { action: "add", text: operation } as const;
            const payload = store.event(f.work, list, operation, change);
            assert.deepEqual(await host.run([built("bridge/hook.js"), "PreToolUse", "--track-only", "--observe-only"], payload),
              { status: 0, out: "", err: "" });
            store.accept(operation, change);
            assert.equal(view().notice, operation === "first" ? noSavedProgress : unconfirmed);
            if (operation === "first") {
              assert.equal(view().snapshot, undefined);
              assert.equal(view().frozenAt, undefined);
              const status = await host.run([built("cli.js"), "status", env.PA_DEPLOYMENT_ID!]);
              assert.equal(status.status, 0);
              assert.equal(status.err, "");
              assert.ok(status.out.includes(noSavedProgress));
              assert.doesNotMatch(status.out, /Session tasks: 0\/0|Native tasks differ|Timer stopped/);
            }
            store.prove(list, operation);
            assert.deepEqual(await host.run([built("bridge/hook.js"), "PostToolUse", "--track-only"], payload),
              { status: 0, out: "", err: "" });
            assert.equal(view().snapshot?.tasks.at(-1)?.text, operation);
          }
          return { exitCode: 0 };
        } finally { host.kill(); }
      } }), 0, h.stderr.join("\n"));
  });
});

test("two accepted Claude updates without an intermediate observation withhold the list in either order", async () => {
  await withFixture(async f => {
    const h = harness(f);
    allowCalls(f, h);
    const { readTaskPublication, deploymentTaskSnapshotPath } = await import("@pa-platform/pa-core/task-snapshot");
    for (const order of [[1, 2], [2, 1]]) {
      const store = nativeStore();
      assert.equal(await runTrackedClaude([], { ...h.deps, nativeReader: store.reader, hookScriptPath: built("bridge/hook.js"),
        run: async (_, __, { env, onPid }) => {
          const host = commandHost(f.work, env);
          onPid!(host.pid);
          const list = env.CLAUDE_CODE_TASK_LIST_ID!;
          const view = () => readTaskPublication(deploymentTaskSnapshotPath(env.PA_DEPLOYMENT_DIR!), env.PA_DEPLOYMENT_ID!, "claudecode");
          const send = async (phase: string, operation: string, change: Change) => {
            const payload = store.event(f.work, list, operation, change);
            assert.deepEqual(await host.run([built("bridge/hook.js"), phase, "--track-only"], payload), { status: 0, out: "", err: "" });
          };
          try {
            for (const id of [1, 2]) {
              const change = { action: "add", text: "Row " + id } as const;
              store.accept("add" + id, change);
              store.prove(list, "add" + id);
              await send("PostToolUse", "add" + id, change);
            }
            assert.equal(view().snapshot?.tasks.length, 2);
            const edit = (id: number) => ({ action: "update", id, text: "Edited " + id } as const);
            for (const id of [1, 2]) await send("PreToolUse", "edit" + id, edit(id));
            for (const id of [1, 2]) store.accept("edit" + id, edit(id));
            for (const id of order) {
              store.prove(list, "edit" + id);
              await send("PostToolUse", "edit" + id, edit(id));
              assert.equal(view().notice, unconfirmed);
            }
            return { exitCode: 0 };
          } finally { host.kill(); }
        } }), 0, h.stderr.join("\n"));
    }
  });
});

test("Claude status and context distinguish a reserved operation from a proven difference", async () => {
  await withFixture(async f => {
    const h = harness(f);
    allowCalls(f, h);
    const store = nativeStore();
    const result = await runTrackedClaude([], { ...h.deps, nativeReader: store.reader, hookScriptPath: built("bridge/hook.js"),
      run: async (_, __, { env, onPid }) => {
        const host = commandHost(f.work, env);
        onPid!(host.pid);
        const id = env.PA_DEPLOYMENT_ID!, list = env.CLAUDE_CODE_TASK_LIST_ID!, dir = env.PA_DEPLOYMENT_DIR!;
        const send = async (phase: string, operation: string, change: Change) => {
          const payload = store.event(f.work, list, operation, change);
          assert.deepEqual(await host.run([built("bridge/hook.js"), phase, "--track-only"], payload), { status: 0, out: "", err: "" });
        };
        const apply = async (operation: string, change: Change) => {
          store.accept(operation, change);
          store.prove(list, operation);
          await send("PostToolUse", operation, change);
        };
        const cli = async (args: string[], noColor = false) => {
          const reply = await host.run([built("cli.js"), ...args], "", noColor ? { ...env, NO_COLOR: "1" } : env);
          assert.equal(reply.status, 0, reply.err);
          assert.equal(reply.err, "");
          return reply.out;
        };
        const context = async (named: boolean) => JSON.parse(await cli(["context", "--json", ...(named ? ["--deployment", id] : [])]));
        try {
          await apply("plan", { action: "add", text: "Plan" });
          await apply("verify", { action: "add", text: "Verify" });
          await apply("start", { action: "start", id: 1 });
          const current = (await context(false)).todo;
          const { active, ...savedTodo } = current;
          assert.equal(savedTodo.completed, 0);
          assert.equal(savedTodo.total, 2);
          assert.equal(active.id, 1);
          const pointer = JSON.parse(readFileSync(join(dir, "tasks-v2-current"), "utf8"));
          const saved = readFileSync(join(dir, "tasks-v2-revision-" + pointer.revision), "utf8");
          const frozenAt = JSON.parse(saved).result.snapshot.updatedAt;
          const inspect = async (notice: string) => {
            const outputs = await Promise.all([
              context(false), context(true), cli(["status", id]), cli(["status", id], true),
              cli(["context"], true), cli(["context", "--deployment", id], true),
            ]);
            for (const json of outputs.slice(0, 2)) assert.deepEqual(json.todo, { ...savedTodo, notice, frozenAt });
            for (const plain of outputs.slice(2)) {
              assert.ok(plain.includes(notice), plain);
              assert.match(plain, /0\/2 completed/);
              assert.doesNotMatch(plain, /\x1b|fixture-owner|tasks-v2|\(running\)/);
              if (notice === unconfirmed) assert.doesNotMatch(plain, /Native tasks differ|reconcile the change/);
            }
            assert.equal(readFileSync(join(dir, "tasks-v2-revision-" + pointer.revision), "utf8"), saved);
            assert.deepEqual(JSON.parse(readFileSync(join(dir, "tasks-v2-current"), "utf8")), pointer);
          };
          const change = { action: "delete", id: 1 } as const;
          await send("PreToolUse", "delete", change);
          await inspect(unconfirmed);
          store.accept("delete", change);
          store.disconnect();
          await send("PostToolUse", "delete", change);
          await inspect(unconfirmed);
          store.prove(list, "delete", { rows: [{ ...savedTodo.tasks[1], dependencies: [0] }] });
          await send("PostToolUse", "delete", change);
          await inspect(unconfirmed);
          store.prove(list, "delete");
          await send("PostToolUse", "delete", change);
          await inspect(difference);
          store.restore();
          store.prove(list, "delete", {}, true);
          await send("PostToolUse", "delete", change);
          assert.deepEqual((await context(false)).todo, current);
          assert.deepEqual((await context(true)).todo, current);
          assert.doesNotMatch(await cli(["status", id], true), /Task progress unconfirmed|Native tasks differ/);
        } finally { host.kill(); }
        return { exitCode: 0 };
      } });
    assert.equal(result, 0, h.stderr.join("\n"));
  });
});

test("F3 V3 Claude native events recover from each owner fault with independent evidence only", async t => {
  await withFixture(async f => {
    const faults = ownerFaults(t);
    const h = harness(f);
    allowCalls(f, h);
    const store = nativeStore();
    const result = await runTrackedClaude([], { ...h.deps, hookScriptPath: built("bridge/hook.js"), nativeReader: store.reader, run: async (_, __, opts) => {
      const host = commandHost(f.work, opts.env);
      opts.onPid!(host.pid);
      const dir = opts.env.PA_DEPLOYMENT_DIR!, list = opts.env.CLAUDE_CODE_TASK_LIST_ID!;
      const hook = async (event: string, payload: string) => {
        // A failed observation stays silent and never becomes a native decision.
        assert.deepEqual(await host.run([built("bridge/hook.js"), event, "--track-only"], payload), { status: 0, out: "", err: "" });
      };
      const send = (event: string, operation: string, change: Change) => hook(event, store.event(f.work, list, operation, change));
      const saved = (operation: string) => {
        const { native, pending, requests } = savedTasks(dir);
        return !native && !pending && requests.some(row => row.operation === operation);
      };
      const apply = async (operation: string, change: Change) => {
        store.accept(operation, change);
        store.prove(list, operation);
        await send("PostToolUse", operation, change);
        return saved(operation);
      };
      const read = async (): Promise<Row[] | undefined> => {
        const reply = await host.run([built("cli.js"), "context", "--json"]);
        if (reply.status !== 0) return;
        const { todo } = JSON.parse(reply.out);
        return todo.notice ? undefined : todo.tasks;
      };
      const reserve = (operation: string, change: Change) => send("PreToolUse", operation, change);
      const refuse = async (operation: string, change: Change) => {
        const { requests } = savedTasks(dir);
        assert.equal(await apply(operation, change), false);
        // PA cannot undo Claude's own deletion. It withholds the list until the
        // source owner proves the restored native row.
        assert.equal(await read(), undefined);
        assert.deepEqual(savedTasks(dir).requests, requests);
        store.restore();
        store.prove(list, operation, {}, true);
        await send("PostToolUse", operation, change);
        assert.ok(saved(operation));
      };
      try {
        await hook("SessionStart", JSON.stringify({ cwd: f.work, session_id: list, source: "startup" }));
        assert.deepEqual(await read(), []);
        await faultCorpus(t, faults, { host: "claudecode", dir, replays: true, apply, read, refuse, prepare: reserve,
          async unproven(operation, change) {
            for (const bad of [{ clean: false }, { source: "foreign" }, { sequence: 999 }, { result: undefined }]) {
              store.prove(list, operation, bad);
              await send("PostToolUse", operation, change);
              assert.equal(await read(), undefined, "unknown native state was shown");
            }
          } });
        // A context read holding an older owner reply cannot return that frame.
        const held = faults.delay();
        const late = read();
        await held.computed;
        assert.ok(await apply("late", { action: "update", id: 6, text: "newest" }));
        held.release();
        assert.equal(await late, undefined);
        assert.equal((await read())![5]!.text, "newest");
        // Two overlapping preflights compete. Only one intent can be reserved.
        for (const order of [["start", "delete"], ["delete", "start"]] as const) {
          assert.ok(await apply("race-" + order[0], { action: "add", text: "Race" }));
          const { id } = (await read())!.at(-1)!;
          for (const reply of await Promise.all(order.map(action => host.run([built("bridge/hook.js"), "PreToolUse", "--track-only"],
            store.event(f.work, list, action + id, { action, id }))))) {
            // An overlapping check can also reach its decision deadline. PA then
            // blocks that call before it starts, so it cannot become an effect.
            assert.equal(reply.status, 0);
            assert.equal(reply.err, "");
            if (reply.out) assert.match(reply.out, /could not evaluate its security rules/);
          }
          const winner = JSON.parse(readFileSync(join(dir, "tasks-v2-native"), "utf8")).request.operation as string;
          const action = winner.startsWith("start") ? "start" : "delete";
          assert.ok(await apply(winner, { action, id }));
          assert.equal((await read())!.find(row => row.id === id)?.status, action === "start" ? "in_progress" : undefined);
          if (action === "start") {
            await refuse("protected-" + id, { action: "delete", id });
            assert.equal((await read())!.find(row => row.id === id)?.status, "in_progress");
            assert.ok(await apply("end-" + id, { action: "complete", id }));
          }
        }
        return { exitCode: 0 };
      } finally { host.kill(); }
    } });
    assert.equal(result, 0, h.stderr.join("\n"));
  });
});

test("F3 V4 Claude withholds every implicit surface from nested and copied launches", async t => {
  await withFixture(async f => {
    const h = harness(f);
    allowCalls(f, h);
    for (const headless of [false, true]) {
      const start = async (ticket: string, inherited: NodeJS.ProcessEnv, nativeReader: NativeReader,
        run: (env: NodeJS.ProcessEnv, host: ReturnType<typeof commandHost>) => Promise<void>) => {
        let env = inherited;
        const deps = { ...h.deps, hookScriptPath: built("bridge/hook.js"), nativeReader };
        const args = ["--ticket", ticket, ...(headless ? ["--headless", "--objective", "Observe"] : [])];
        if (headless) assert.equal(await runTrackedClaude(args, { ...deps, env, run: assert.fail, detach: async opts => {
          env = { ...opts.env, PA_RUN_HEADLESS_SUPERVISOR: opts.deploymentId };
          return true;
        } }), 0, h.stderr.join("\n"));
        assert.equal(await runTrackedClaude(headless ? [] : args, { ...deps, env, nativeReader, run: async (_, __, opts) => {
          const host = commandHost(f.work, opts.env);
          opts.onPid!(host.pid);
          try { await run(opts.env, host); } finally { host.kill(); }
          return { exitCode: 0 };
        } }), 0, h.stderr.join("\n"));
      };
      const stores = { L: nativeStore(), M: nativeStore() };
      await start("TST-1", process.env, stores.L.reader, async (L, outer) => {
        await start("TST-2", L, stores.M.reader, async (M, inner) => {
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
          const side = (who: From) => who === "own" ? { env: M, store: stores.M, dir: dirs[1] } : { env: L, store: stores.L, dir: dirs[0] };
          const startup = async (who: From) => {
            const list = side(who).env.CLAUDE_CODE_TASK_LIST_ID!;
            return call(who, [built("bridge/hook.js"), "SessionStart", "--track-only"], JSON.stringify({ cwd: f.work, session_id: list, source: "startup" }));
          };
          for (const who of ["nested", "copied"] as const) {
            assert.deepEqual(await startup(who), { ok: true, text: "" });
            for (const dir of dirs) assert.equal(savedTasks(dir).pointer, undefined);
          }
          for (const who of ["owner", "own"] as const) await startup(who);
          for (const dir of dirs) assert.equal(savedTasks(dir).pointer?.revision, 1);
          const serial = { L: 0, M: 0 };
          // The trusted reader holds valid evidence for this exact operation.
          // Only the owning runtime's direct callback may use it.
          const native = async (who: From) => {
            const { env, store, dir } = side(who);
            const list = env.CLAUDE_CODE_TASK_LIST_ID!;
            const launch = who === "own" ? "M" : "L";
            const operation = "native-" + serial[launch];
            const change: Change = { action: "add", text: who === "own" ? "M-own" : "L-private" };
            store.accept(operation, change);
            store.prove(list, operation);
            const input = store.event(f.work, list, operation, change);
            let text = "";
            for (const event of ["PreToolUse", "PostToolUse"]) {
              const reply = await call(who, [built("bridge/hook.js"), event, "--track-only"], input);
              assert.ok(reply.ok);
              text += reply.text;
            }
            const ok = savedTasks(dir).requests.some(row => row.operation === operation);
            if (ok) {
              serial[launch]++;
              assert.equal(text, "");
            }
            return { ok, text };
          };
          for (let i = 0; i < 3; i++) for (const who of ["owner", "own"] as const) assert.ok((await native(who)).ok);
          for (const who of ["owner", "own"] as const) {
            const { env, store } = side(who);
            const change: Change = { action: "start", id: 1 };
            store.accept("begin", change);
            store.prove(env.CLAUDE_CODE_TASK_LIST_ID!, "begin");
            await call(who, [built("bridge/hook.js"), "PostToolUse", "--track-only"], store.event(f.work, env.CLAUDE_CODE_TASK_LIST_ID!, "begin", change));
          }
          const seen = /L-private|M-own/;
          const cancelled = { owner: 1, own: 1 };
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
            { name: "startup callback", silent: true, run: startup },
            { name: "native task callback", silent: true, run: async who => {
              const reply = await native(who);
              if (who === "nested" || who === "copied") assert.equal(reply.ok, false);
              return reply;
            } },
            { name: "task cancel", run: who => call(who, [built("cli.js"), "task", "cancel", String(who === "own" ? ++cancelled.own : who === "owner" ? ++cancelled.owner : 3)]) },
            ...(headless ? [] : [{ name: "status line", shows: seen, run: status }]),
          ], new RegExp("L-private|TST-1|" + L.PA_DEPLOYMENT_ID), /M-own/);
          const saved = savedTasks(dirs[0]);
          for (const argv of [["status", L.PA_DEPLOYMENT_ID!], ["context", "--deployment", L.PA_DEPLOYMENT_ID!, "--json"]]) {
            const named = await call("own", [built("cli.js"), ...argv]);
            assert.ok(named.ok, named.text);
            assert.match(named.text, /L-private/);
          }
          assert.equal((await call("own", [built("cli.js"), "context", "--deployment", "d-000fff", "--json"])).ok, false);
          assert.deepEqual(savedTasks(dirs[0]), saved);
        });
        const after = await outer.run([built("cli.js"), "context", "--json"]);
        assert.match(after.out, /L-private/);
      });
    }
  });
});
