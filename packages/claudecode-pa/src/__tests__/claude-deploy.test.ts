import { damagePrimer } from "../../../pa-core/src/__tests__/team-instruction-fixture.js";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { BUILDER_WRITER_CLAIM_FILE, REPOSITORY_WRITE_GUARD_ENV, SUPPORTED_TREEHOUSE_VERSION, TreehouseClient, closeDb, getDeploymentEvents, inspectTicketCheckoutWriter, queryDeploymentStatuses, repositoryMutationLeasePath, runBuilderWriter, runCoreCommand, writePiForegroundCompletion, type BuilderSessionDependencies, type RegistryEvent } from "@pa-platform/pa-core";
import { ClaudeCodeAdapter, CLAUDE_SESSION_FILE, CLAUDE_TRANSCRIPT_FILE, buildClaudeArgs, copyClaudeTranscript, defaultClaudeTranscriptPath, type ClaudeRunner } from "../adapter.js";
import { createClaudeHooks, deployWithClaude, resolveClaudeModel } from "../deploy.js";
import { claudeCodeBuilderCapabilities, claudeCodeProfile } from "../profile.js";
import { CLAUDE_HOOK_EVENTS, writeClaudeEnvelope } from "../envelope.js";
import { gate, handle, redact } from "../bridge/hook.js";

const hookSource = resolve(dirname(fileURLToPath(import.meta.url)), "../bridge/hook.ts");

interface Fixture { root: string; repo: string; aiUsage: string; home: string }

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const coordinator = {
  name: "coordinator", description: "Coordinator", objective: "Analyze the request with the operator.", agents: [{ name: "analyst", role: "Analyst" }], default_mode: "analyze",
  deploy_modes: [
    { id: "analyze", label: "Analyze", mode_type: "interactive", provider: "openai", model: "openai/gpt-test", agents: ["coordinator"] },
    { id: "claude", label: "Claude", mode_type: "interactive", provider: "anthropic", model: "anthropic/claude-test-model" },
    { id: "work", label: "Work", mode_type: "work" },
  ],
};

const analystTeam = { name: "analyst", description: "Analyst", objective: "Analyze with the operator.", agents: [], default_mode: "analyze", claudecode_model: "claude-team-model",
  deploy_modes: [{ id: "analyze", label: "Analyze", mode_type: "interactive", provider: "openai", model: "openai/gpt-test" }] };
const managerTeam = { name: "builder", description: "Builder", objective: "Build.", agents: [], default_mode: "manager",
  deploy_modes: [{ id: "manager", label: "Manager", mode_type: "interactive" }, { id: "implement", label: "Implement", mode_type: "interactive" }] };

async function withFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const saved = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PA_|GIT_|HOME$)/.test(key)));
  const cwd = process.cwd();
  const root = mkdtempSync(join(tmpdir(), "cpa-deploy-"));
  const repo = join(root, "repo"), aiUsage = join(root, "ai-usage"), config = join(root, "config"), teams = join(root, "teams"), home = join(root, "home");
  for (const dir of [repo, join(aiUsage, "tickets"), config, teams, home]) mkdirSync(dir, { recursive: true });
  git(["init", "-b", "develop"], repo); git(["config", "user.email", "test@example.com"], repo); git(["config", "user.name", "Test"], repo);
  writeFileSync(join(repo, "README.md"), "# Test\n"); git(["add", "README.md"], repo); git(["commit", "-m", "initial"], repo);
  writeFileSync(join(teams, "coordinator.yaml"), JSON.stringify(coordinator));
  writeFileSync(join(teams, "analyst.yaml"), JSON.stringify(analystTeam)); writeFileSync(join(teams, "builder.yaml"), JSON.stringify(managerTeam));
  writeFileSync(join(config, "config.yaml"), `repos:\n  registered:\n    path: ${repo}\n`);
  for (const key of Object.keys(process.env)) if (/^(PA_|GIT_)/.test(key)) delete process.env[key];
  Object.assign(process.env, { PA_PLATFORM_HOME: root, PA_PLATFORM_TEAMS: teams, PA_PLATFORM_CONFIG: config, PA_AI_USAGE_HOME: aiUsage, PA_REGISTRY_DB: join(root, "registry.db"), HOME: home });
  process.chdir(repo);
  try { await run({ root, repo, aiUsage, home }); }
  finally {
    closeDb(); process.chdir(cwd);
    for (const key of Object.keys(process.env)) if (/^(PA_|GIT_)/.test(key)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  }
}

function capture() {
  const stdout: string[] = [], stderr: string[] = [];
  return { stdout, stderr, io: { stdout: (line: string) => { stdout.push(line); }, stderr: (line: string) => { stderr.push(line); } } };
}

interface Launch { binary: string; args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv }

/** Fake Claude Code: records the launch and plays a scripted session through the real hook handler. */
function fakeClaude(script: (launch: Launch) => { exitCode: number; signal?: NodeJS.Signals; errorMessage?: string }) {
  const launches: Launch[] = [];
  const run: ClaudeRunner = async (binary, args, opts) => {
    const launch = { binary, args, cwd: opts.cwd, env: opts.env };
    launches.push(launch);
    opts.onPid?.(process.pid);
    return script(launch);
  };
  return { launches, adapter: new ClaudeCodeAdapter({ run, binary: "claude-fake", hookScriptPath: hookSource }) };
}

function writeGeneralTeam(root: string, name: string, declaration: Record<string, unknown> = { session_kind: "general" }): void {
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs/general.md"), "Selected PAPC guide fixture\n");
  writeFileSync(join(root, `teams/${name}.yaml`), JSON.stringify({
    name, description: "General task team", objective: "Configured PAPC objective", agents: [], default_mode: "direct",
    instruction: "docs/general.md", global_docs: ["docs/general.md"],
    deploy_modes: [{ id: "direct", label: "Direct", mode_type: "interactive", claudecode_model: "claude-general-fixture", ...declaration }],
  }));
}

function flag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function events(): RegistryEvent[] {
  return queryDeploymentStatuses().flatMap(status => getDeploymentEvents(status.deploy_id));
}

async function deploy(adapter: ClaudeCodeAdapter, args: string[], builderSession?: BuilderSessionDependencies) {
  const out = capture();
  const code = await runCoreCommand(["deploy", ...args], { hooks: createClaudeHooks(adapter, builderSession), binaryName: "cpa", io: out.io });
  return { code, ...out };
}

/** Bare Builder seams: a ticket of the fixture repository and a Treehouse that leased one real linked checkout to it. */
function builderFixture(fixture: Fixture, docRefs: Array<{ path: string; type?: string; primary?: boolean }> = []) {
  const checkout = join(fixture.root, "pool", "1", "repo");
  mkdirSync(dirname(checkout), { recursive: true });
  git(["worktree", "add", "--detach", checkout], fixture.repo);
  const calls: string[][] = [];
  const treehouse = new TreehouseClient({ run: (args) => {
    calls.push([...args]);
    const out = args[0] === "--version" ? `v${SUPPORTED_TREEHOUSE_VERSION}\n`
      : JSON.stringify([{ path: checkout, status: "leased", leased: true, lease_id: "lease-1", lease_holder: "pa:registered:TST-1" }]);
    return { status: 0, stdout: Buffer.from(out), stderr: Buffer.alloc(0) };
  } });
  const tickets = { get: (id: string) => id === "TST-1" ? { id, project: "registered", doc_refs: docRefs } : null } as unknown as NonNullable<BuilderSessionDependencies["tickets"]>;
  return { checkout, calls, dependencies: { treehouse, tickets } satisfies BuilderSessionDependencies };
}

test("CPA ticket-worktree selection is read-only, binds launch roots, and requires the sandbox", async () => {
  await withFixture(async f => {
    const selected = builderFixture(f);
    const head = git(["rev-parse", "HEAD"], f.repo);
    const branch = "feature/TST-1-work";
    git(["switch", "-c", branch], selected.checkout);
    const ticket = join(f.aiUsage, "tickets", "TST-1.json");
    const row = { id: "TST-1", project: "registered", title: "Selection fixture", linkedBranches: [] as unknown[] };
    writeFileSync(ticket, JSON.stringify(row));
    const fake = fakeClaude(launch => {
      assert.equal(launch.cwd, selected.checkout);
      assert.equal(launch.env["PA_REPO"], selected.checkout);
      assert.equal(launch.env["PA_REPO_ROOT"], f.repo);
      assert.equal(launch.env["PA_TICKET_SLOT"], "");
      const settings = JSON.parse(readFileSync(flag(launch.args, "--settings")!, "utf8"));
      assert.equal(settings.sandbox.enabled, true);
      assert.equal(settings.sandbox.allowUnsandboxedCommands, false);
      assert.equal(settings.sandbox.failIfUnavailable, true);
      assert.deepEqual(settings.sandbox.filesystem.allowWrite, [selected.checkout, join(f.repo, ".git"), launch.env["PA_DEPLOYMENT_DIR"]]);
      const check = (tool_name: string, tool_input: Record<string, unknown>) => gate({ session_id: launch.env["PA_CPA_SESSION_ID"], cwd: launch.cwd, tool_name, tool_input }, launch.env["PA_CPA_SESSION_ID"], launch.env);
      assert.equal(check("Bash", { command: "printf '%s' 'git worktree add'" }).allow, true);
      assert.equal(check("Bash", { command: "cat <<'EOF'\ngit worktree add\nEOF" }).allow, true);
      assert.equal(check("Bash", { command: "git commit -m 'git switch as text'" }).allow, true);
      assert.equal(check("Bash", { command: "git status", dangerouslyDisableSandbox: true }).allow, false);
      assert.equal(check("Bash", { command: "command git -C . switch other" }).allow, false);
      assert.equal(check("Bash", { command: "git worktree add new" }).allow, false);
      assert.equal(check("Edit", { file_path: join(f.repo, "README.md") }).allow, false);
      assert.equal(check("Edit", { file_path: "README.md" }).allow, true);
      symlinkSync(f.repo, join(selected.checkout, "outside"), "dir");
      assert.equal(check("Write", { file_path: "outside/new" }).allow, false);
      return { exitCode: 0 };
    });
    const args = ["coordinator", "--ticket", "TST-1", "--ticket-worktree"];
    const missing = await deploy(fake.adapter, args, selected.dependencies);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr.join("\n"), /Builder Manager/);
    assert.equal(existsSync(join(f.aiUsage, "deployments")), false);
    row.linkedBranches.push({ repo: "registered", branch, state: "materialized", baseSha: head, headSha: head });
    writeFileSync(ticket, JSON.stringify(row));
    const result = await deploy(fake.adapter, args, selected.dependencies);
    assert.equal(result.code, 0, result.stderr.join("\n"));
    assert.equal(fake.launches.length, 1);
    const started = events().find(event => event.event === "started")!;
    assert.equal(started.repo_root, f.repo);
    assert.equal(started.worktree_root, selected.checkout);
    assert.equal(started.branch_head_sha, head);
    assert.equal(started.builder_authority, undefined);
    assert.match(started.ticket_worktree_selection ?? "", /lease-1/);
    assert.ok(selected.calls.every(args => args[0] === "status" || args[0] === "--version"));
    assert.deepEqual(JSON.parse(readFileSync(ticket, "utf8")), row);
  });
});

test("envelope: per-launch config stays inside the deploy dir with private modes and all six hooks", () => {
  const root = mkdtempSync(join(tmpdir(), "cpa-envelope-"));
  try {
    const skill = join(root, "skills", "pa-demo"); mkdirSync(skill, { recursive: true }); writeFileSync(join(skill, "SKILL.md"), "---\nname: pa-demo\ndescription: demo\n---\nbody\n");
    const deployDir = join(root, "d-abc123"); mkdirSync(deployDir);
    const envelope = writeClaudeEnvelope({ deployDir, plan: { skills: [{ name: "pa-demo", injectAs: "reference", path: skill }, { name: "missing", injectAs: "reference", path: join(root, "nope") }] } as never, hookScriptPath: "/opt/pa/hook.js", nodePath: "/usr/bin/node" });
    const settings = JSON.parse(readFileSync(envelope.settingsPath, "utf8"));
    assert.deepEqual(Object.keys(settings.hooks).sort(), [...CLAUDE_HOOK_EVENTS].sort());
    assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, "'/usr/bin/node' '/opt/pa/hook.js' PreToolUse");
    assert.deepEqual(settings.permissions.deny, ["EnterWorktree", "ExitWorktree"]);
    assert.equal(settings.statusLine.refreshInterval, 5);
    assert.match(settings.statusLine.command, /bridge\/statusline\.js/);
    assert.match(readFileSync(join(envelope.pluginDir, "commands", "context.md"), "utf8"), /cpa context --view git/);
    assert.equal(statSync(envelope.settingsPath).mode & 0o777, 0o600);
    assert.equal(statSync(envelope.root).mode & 0o777, 0o700);
    assert.deepEqual(envelope.skills, ["pa-demo"]);
    assert.ok(existsSync(join(envelope.pluginDir, "skills", "pa-demo", "SKILL.md")));
    assert.ok(envelope.files.every(file => file.startsWith(deployDir)));
    const args = buildClaudeArgs({ sessionId: "11111111-1111-4111-8111-111111111111", primerPath: join(deployDir, "primer.md"), envelope, deployDir, model: "claude-x" });
    assert.equal(flag(args, "--session-id"), "11111111-1111-4111-8111-111111111111");
    assert.equal(flag(args, "--settings"), envelope.settingsPath);
    assert.equal(flag(args, "--plugin-dir"), envelope.pluginDir);
    assert.equal(flag(args, "--append-system-prompt-file"), join(deployDir, "primer.md"));
    assert.equal(flag(args, "--model"), "claude-x");
    for (const required of ["--restricted", "--strict-mcp-config"]) assert.ok(args.includes(required));
    assert.ok(!args.includes("--resume") && !args.includes("--worktree"));
    assert.equal(args.at(-2), "--", "the prompt must be separated from the multi-value --add-dir");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("hook gate: worktree tools, git worktree changes and foreign sessions are denied; ordinary calls pass", () => {
  assert.equal(gate({ tool_name: "EnterWorktree", session_id: "s" }, "s").allow, false);
  assert.equal(gate({ tool_name: "ExitWorktree", session_id: "s" }, "s").allow, false);
  assert.equal(gate({ tool_name: "Bash", session_id: "s", tool_input: { command: "git -C /x worktree add ../w" } }, "s").allow, false);
  assert.equal(gate({ tool_name: "Bash", session_id: "s", tool_input: { command: "git worktree list" } }, "s").allow, true);
  assert.equal(gate({ tool_name: "Bash", session_id: "s", tool_input: { command: "git status" } }, "s").allow, true);
  assert.equal(gate({ tool_name: "Read", session_id: "other" }, "s").allow, false);
  assert.equal(gate({ tool_name: "Read", session_id: "s" }, undefined).allow, true);
  assert.equal(redact("Authorization: Bearer abc.def api_key=sekret sk-abcdefghijklmnopq"), "Authorization: [REDACTED] [REDACTED] [REDACTED]");
});

test("hook handler: writes PA activity events, records the transcript pointer and fails closed", () => {
  const root = mkdtempSync(join(tmpdir(), "cpa-hook-"));
  try {
    const env = { PA_DEPLOYMENT_ID: "d-abc123", PA_DEPLOYMENT_DIR: root, PA_ACTIVITY_LOG: join(root, "activity.jsonl"), PA_CPA_SESSION_ID: "s" };
    assert.equal(handle("SessionStart", { session_id: "s", transcript_path: "/t/s.jsonl", source: "startup" }, env), undefined);
    assert.equal(handle("UserPromptSubmit", { session_id: "s", prompt: "hello api_key=sekret" }, env), undefined);
    assert.equal(handle("PreToolUse", { session_id: "s", tool_name: "Bash", tool_input: { command: "ls" } }, env), undefined);
    const denied = JSON.parse(handle("PreToolUse", { session_id: "s", tool_name: "EnterWorktree" }, env)!);
    assert.equal(denied.hookSpecificOutput.permissionDecision, "deny");
    handle("PostToolUse", { session_id: "s", tool_name: "Bash", tool_response: { stdout: "x".repeat(5000) } }, env);
    handle("SessionEnd", { session_id: "s", reason: "exit" }, env);
    const rows = readFileSync(env.PA_ACTIVITY_LOG, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(rows.map(row => row.partType), ["session_start", "user_prompt", "tool_call", "tool_denied", "tool_result", "session_end"]);
    assert.ok(rows.every(row => row.deployId === "d-abc123" && row.source === "claudecode" && row.body.length <= 2000));
    assert.ok(!rows[1].body.includes("sekret"));
    assert.equal(readFileSync(join(root, "claudecode", "transcript-path.txt"), "utf8").trim(), "/t/s.jsonl");
    // As a real script: an unreadable payload must deny, never allow.
    const script = spawnSync(process.execPath, ["--import", "tsx", hookSource, "PreToolUse"], { input: "not json", encoding: "utf8", env: { ...process.env, ...env } });
    assert.equal(JSON.parse(script.stdout).hookSpecificOutput.permissionDecision, "deny");
    const observed = spawnSync(process.execPath, ["--import", "tsx", hookSource, "PostToolUse"], { input: "not json", encoding: "utf8", env: { ...process.env, ...env } });
    assert.equal(observed.status, 0); assert.equal(observed.stdout, "");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("model selection: CLI, configured claudecode_model, anthropic pair, platform config, environment, then the Claude Code default", () => {
  const openai = coordinator.deploy_modes[0] as never, claude = coordinator.deploy_modes[1] as never;
  assert.deepEqual(resolveClaudeModel({ model: "claude-a" }, openai, {}), { model: "claude-a", source: "cli" });
  assert.deepEqual(resolveClaudeModel({ model: "anthropic/claude-b" }, openai, {}), { model: "claude-b", source: "cli" });
  assert.deepEqual(resolveClaudeModel({}, { id: "m", label: "M", claudecode_model: "claude-mode" }, {}, { claudecode_model: "claude-team" }), { model: "claude-mode", source: "mode" });
  assert.deepEqual(resolveClaudeModel({}, openai, {}, { claudecode_model: "claude-team" }, "claude-config"), { model: "claude-team", source: "team" });
  assert.deepEqual(resolveClaudeModel({}, claude, {}), { model: "claude-test-model", source: "mode" });
  assert.deepEqual(resolveClaudeModel({}, openai, { PA_CPA_DEFAULT_MODEL: "claude-env" }, {}, "claude-config"), { model: "claude-config", source: "config" });
  assert.deepEqual(resolveClaudeModel({}, openai, { PA_CPA_DEFAULT_MODEL: "claude-env" }), { model: "claude-env", source: "environment" });
  // A pair pinned to another provider belongs to another runtime: the runtime default is used.
  assert.deepEqual(resolveClaudeModel({}, openai, {}), { source: "claude-default" });
  assert.ok("error" in resolveClaudeModel({ provider: "openai", model: "gpt" }, claude, {}));
  assert.ok("error" in resolveClaudeModel({ model: "openai/gpt" }, claude, {}));
});

test("cpa deploy: staged completion publishes started, pid and one completed success for runtime claudecode", async () => {
  await withFixture(async (fixture) => {
    const inherited = ["PA_TRACK_ONLY", "PA_TASK_SOCKET", "PA_TASK_OWNER", "PA_HOOK_DUTIES", "PA_HOOK_OWNER", "PA_HOOK_SOCKET", "PA_HOOK_GENERATION"];
    for (const key of inherited) process.env[key] = "1";
    const { adapter, launches } = fakeClaude((launch) => {
      for (const key of inherited) assert.equal(launch.env[key], undefined, key);
      const deployDir = launch.env["PA_DEPLOYMENT_DIR"]!, session = launch.env["PA_CPA_SESSION_ID"]!;
      const transcript = defaultClaudeTranscriptPath(launch.cwd, session, fixture.home);
      mkdirSync(dirname(transcript), { recursive: true }); writeFileSync(transcript, '{"type":"user"}\n');
      handle("SessionStart", { session_id: session, transcript_path: transcript }, launch.env);
      handle("PostToolUse", { session_id: session, tool_name: "Read", tool_response: "ok" }, launch.env);
      writePiForegroundCompletion(deployDir, { type: "registry_complete", deploymentId: launch.env["PA_DEPLOYMENT_ID"]!, status: "success", timestamp: new Date().toISOString(), summary: "analysis done", logFile: "sessions/x-session.md" });
      handle("SessionEnd", { session_id: session, reason: "exit" }, launch.env);
      return { exitCode: 0 };
    });
    const result = await deploy(adapter, ["coordinator", "--ticket", "TST-1", "--objective", "Check the thing"]);
    assert.equal(result.code, 0, result.stderr.join("\n"));
    assert.equal(launches.length, 1);
    const launch = launches[0]!;
    assert.equal(launch.cwd, fixture.repo);
    assert.equal(launch.env["PA_TEAM"], "coordinator"); assert.equal(launch.env["PA_MODE"], "analyze"); assert.equal(launch.env["PA_TICKET_ID"], "TST-1");
    assert.equal(launch.env["PA_PI_EXECUTION_MODE"], "foreground");
    assert.ok(!launch.args.includes("--model"), "an openai-pinned mode falls back to the Claude Code default");
    const rows = events();
    assert.deepEqual(rows.map(row => row.event), ["started", "pid", "completed"]);
    const [started, , completed] = rows;
    assert.equal(started!.runtime, "claudecode"); assert.equal(started!.binary, "cpa"); assert.equal(started!.mode, "analyze");
    assert.equal(started!.ticket_id, "TST-1"); assert.equal(started!.repo, fixture.repo); assert.match(started!.note ?? "", /runtime-profile:claudecode\/v2/);
    assert.equal(completed!.status, "success"); assert.equal(completed!.summary, "analysis done"); assert.equal(completed!.log_file, "sessions/x-session.md");
    const deployDir = launch.env["PA_DEPLOYMENT_DIR"]!;
    const primer = readFileSync(join(deployDir, "primer.md"), "utf8");
    assert.equal(primer.split("## Team\nCoordinator\n").length, 2);
    assert.match(primer, /Runtime: claudecode/); assert.match(primer, /Check the thing/); assert.match(primer, /cpa bulletin list/); assert.ok(!/\bppa\b/.test(primer), "the CPA primer must not send the agent to ppa");
    assert.equal(readFileSync(join(deployDir, CLAUDE_SESSION_FILE), "utf8").trim(), flag(launch.args, "--session-id"));
    assert.ok(existsSync(join(deployDir, CLAUDE_TRANSCRIPT_FILE)));
    assert.ok(readFileSync(join(deployDir, "activity.jsonl"), "utf8").includes("session_start"));
    // Nothing PA-owned is written into the operator's Claude Code configuration.
    assert.deepEqual(readdirSync(join(fixture.home, ".claude")), ["projects"]);
  });
});

test("cpa deploy: a clean exit without completion is partial; a failed or signalled exit is a crash; exactly one terminal event", async () => {
  await withFixture(async () => {
    const clean = fakeClaude(() => ({ exitCode: 0 }));
    assert.equal((await deploy(clean.adapter, ["coordinator", "--mode", "claude"])).code, 0);
    assert.equal(flag(clean.launches[0]!.args, "--model"), "claude-test-model");
    const failing = fakeClaude(() => ({ exitCode: 3 }));
    const failure = await deploy(failing.adapter, ["coordinator"]);
    assert.equal(failure.code, 1); assert.match(failure.stderr.join("\n"), /did not finish cleanly: Claude Code exited with code 3/);
    const killed = fakeClaude(() => ({ exitCode: 1, signal: "SIGTERM" }));
    assert.equal((await deploy(killed.adapter, ["coordinator"])).code, 1);
    const byDeployment = queryDeploymentStatuses().map(status => getDeploymentEvents(status.deploy_id));
    assert.equal(byDeployment.length, 3);
    for (const rows of byDeployment) assert.equal(rows.filter(row => row.event === "completed" || row.event === "crashed").length, 1);
    const terminals = byDeployment.map(rows => rows.find(row => row.event === "completed" || row.event === "crashed")!);
    assert.equal(terminals.filter(row => row.event === "completed" && row.status === "partial" && row.fallback === true).length, 1);
    assert.equal(terminals.filter(row => row.event === "crashed").length, 2);
    assert.ok(terminals.some(row => /stopped by SIGTERM/.test(row.error ?? "")));
  });
});

test("cpa deploy: unsupported routes are rejected before any registry event or launch", async () => {
  await withFixture(async () => {
    const { adapter, launches } = fakeClaude(() => ({ exitCode: 0 }));
    for (const [args, pattern] of [
      [["coordinator", "--resume", "d-abcdef"], /cannot be resumed/],
      [["coordinator", "--background"], /foreground sessions only/],
      [["coordinator", "--mode", "work"], /only Pi provides/],
      [["coordinator", "--provider", "openai", "--model", "gpt"], /anthropic provider only/],
      [["coordinator", "--ticket", "TST-1", "--ticket-worktree"], /exact canonical ticket record/],
    ] as const) {
      const result = await deploy(adapter, [...args]);
      assert.equal(result.code, 1, args.join(" "));
      assert.match(result.stderr.join("\n"), pattern, args.join(" "));
    }
    assert.equal(launches.length, 0);
    assert.equal(events().length, 0);
  });
});

test("cpa deploy --dry-run writes the primer and plan without a registry start or launch", async () => {
  await withFixture(async (fixture) => {
    const { adapter, launches } = fakeClaude(() => ({ exitCode: 0 }));
    const result = await deploy(adapter, ["coordinator", "--dry-run"]);
    assert.equal(result.code, 0, result.stderr.join("\n"));
    assert.equal(launches.length, 0); assert.equal(events().length, 0);
    const [deployment] = readdirSync(join(fixture.aiUsage, "deployments"));
    const primer = readFileSync(join(fixture.aiUsage, "deployments", deployment!, "primer.md"), "utf8");
    assert.equal(primer.split("## Team\nCoordinator\n").length, 2);
  });
});

test("general CPA dry-runs use PAPC content and audit; only the compatibility selection warns", async () => {
  await withFixture(async ({ root, aiUsage }) => {
    const { adapter, launches } = fakeClaude(() => assert.fail("dry run must not start Claude"));
    for (const [name, declaration] of [["rogue-one", {}], ["rogue-one", { session_kind: "general" }], ["helper", { session_kind: "general" }]] as const) {
      const before = new Set(existsSync(join(aiUsage, "deployments")) ? readdirSync(join(aiUsage, "deployments")) : []);
      writeGeneralTeam(root, name, declaration);
      for (const binaryName of ["ppa", "cpa"] as const) {
        const { io, stderr } = capture();
        assert.equal(await runCoreCommand(["deploy", name, "--validate"], { binaryName, io }), 0, stderr.join("\n"));
      }
      const result = await deploy(adapter, [name, "--objective", "Extra task", "--dry-run"]);
      assert.equal(result.code, 0, result.stderr.join("\n"));
      assert.equal(result.stderr.filter(line => line.includes("session_kind: general")).length, Object.hasOwn(declaration, "session_kind") ? 0 : 1);
      const [id] = readdirSync(join(aiUsage, "deployments")).filter(id => !before.has(id));
      const dir = join(aiUsage, "deployments", id!);
      const primer = readFileSync(join(dir, "primer.md"), "utf8");
      for (const marker of ["Configured PAPC objective", "Extra task", "Selected PAPC guide fixture", "## Evidence Routes", "GENERAL SESSION ACTIVE", "Invocation channel: cli", "PA_ROGUE_ONE: 1"]) assert.ok(primer.includes(marker), marker);
      assert.equal(primer.split("Selected PAPC guide fixture").length, 2);
      assert.match(primer, /### Team instruction\nSelected PAPC guide fixture/);
      assert.match(primer, /gate checks worktree changes and session identity\. It does not apply general command or file-path blocking/);
      assert.ok(existsSync(join(dir, "rogue-one-config.json")));
      assert.equal(readFileSync(join(dir, "rogue-one-config/docs/general.md"), "utf8"), "Selected PAPC guide fixture\n");
    }
    assert.deepEqual(events(), []); assert.deepEqual(launches, []);
  });
});

test("CPA capability mismatch and malformed configuration stop before allocating a deployment", async () => {
  await withFixture(async ({ root, aiUsage }) => {
    const { adapter, launches } = fakeClaude(() => assert.fail("unexpected launch"));
    for (const [id, diagnostic] of [["RC-HEADLESS", /RC-HEADLESS is unsupported; provided by Pi/], ["RC-TOOLS", /RC-TOOLS is degraded; provided by Pi/], ["RC-GATE", /RC-GATE is degraded; provided by Pi/]] as const) {
      writeGeneralTeam(root, "helper", { session_kind: "general", requires: [id] });
      const result = await deploy(adapter, ["helper"]);
      assert.equal(result.code, 1); assert.match(result.stderr.join("\n"), diagnostic);
      assert.equal(result.stderr.length, 1);
      const direct = await deployWithClaude({ team: "helper" }, adapter);
      assert.equal(direct.status, "failed"); assert.match(direct.reason ?? "", diagnostic);
    }
    for (const [declaration, diagnostic] of [[{ session_kind: "free" }, /session_kind.*free/], [{ requires: ["RC-FOO"] }, /requires.*RC-FOO/], [{ session_kind: "general", require_ticket: true }, /cannot require a ticket/]] as const) {
      writeGeneralTeam(root, "helper", declaration);
      for (const binaryName of ["ppa", "cpa"] as const) {
        const { io, stderr } = capture();
        assert.equal(await runCoreCommand(["deploy", "helper", "--validate"], { binaryName, io }), 1);
        assert.match(stderr.join("\n"), diagnostic);
        assert.equal(stderr.join("\n").split("Reason:").length, 2);
      }
    }
    assert.equal(existsSync(join(aiUsage, "deployments")), false);
    assert.equal(existsSync(join(root, "registry.db")), false);
    assert.deepEqual(launches, []);
  });
});

test("CPA general launch preserves held custody, checks repository identity, and records a normal lifecycle", async () => {
  await withFixture(async ({ root, repo }) => {
    writeGeneralTeam(root, "rogue-one");
    const worktree = join(root, "held");
    git(["worktree", "add", "--detach", worktree], repo);
    const custody = repositoryMutationLeasePath(worktree), evidence = "synthetic retained custody fixture";
    writeFileSync(custody, evidence);
    process.chdir(worktree);
    const { adapter, launches } = fakeClaude(() => ({ exitCode: 0 }));
    const result = await deploy(adapter, ["rogue-one", "--ticket", "TST-1"]);
    assert.equal(result.code, 0, result.stderr.join("\n"));
    assert.equal(launches.length, 1);
    const launch = launches[0]!, dir = launch.env.PA_DEPLOYMENT_DIR!;
    assert.equal(launch.cwd, worktree);
    assert.equal(launch.env.PA_WORKTREE_ROOT, worktree); assert.equal(launch.env.PA_REPO, worktree);
    assert.equal(launch.env.PA_REPO_ROOT, repo); assert.equal(launch.env.PA_ROGUE_ONE, "1");
    assert.equal(flag(launch.args, "--model"), "claude-general-fixture");
    assert.deepEqual(events().map(row => row.event), ["started", "pid", "completed"]);
    const [start, , terminal] = events();
    assert.equal(start?.runtime, "claudecode"); assert.equal(start?.binary, "cpa"); assert.equal(start?.rogue_one, true); assert.equal(start?.invocation_channel, "cli");
    assert.equal(terminal?.status, "partial");
    assert.match(start?.note ?? "", /^pa-rogue-one-config\/v1:/);
    assert.match(readFileSync(join(dir, "activity.jsonl"), "utf8"), /GENERAL SESSION ACTIVE.*Invocation channel: cli/);
    assert.ok(existsSync(join(dir, "rogue-one-config.json")));
      assert.equal(readFileSync(join(dir, "rogue-one-config/docs/general.md"), "utf8"), "Selected PAPC guide fixture\n");
    const denied = await deploy(adapter, ["analyst"]);
    assert.equal(denied.code, 1); assert.match(denied.stderr.join("\n"), /checkout has retained execution custody/);
    assert.equal(launches.length, 1); assert.equal(events().length, 3);
    assert.equal(readFileSync(custody, "utf8"), evidence);
  });
});

test("CPA general sessions reject sensitive input and unsupported flags before start", async () => {
  await withFixture(async ({ root, aiUsage }) => {
    writeGeneralTeam(root, "rogue-one");
    const { adapter, launches } = fakeClaude(() => assert.fail("unexpected launch"));
    const objective = ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ");
    const input = await deploy(adapter, ["rogue-one", "--objective", objective]);
    assert.equal(input.code, 1); assert.ok(!input.stderr.join("\n").includes(objective));
    assert.equal((await deployWithClaude({ team: "rogue-one", objective }, adapter)).status, "failed");
    for (const [args, diagnostic] of [[["--resume", "d-abcdef"], /cannot be resumed/], [["--background"], /foreground sessions only/]] as const) {
      const denied = await deploy(adapter, ["rogue-one", ...args]);
      assert.equal(denied.code, 1); assert.match(denied.stderr.join("\n"), diagnostic);
    }
    assert.equal(existsSync(join(aiUsage, "deployments")), false);
    assert.equal(existsSync(join(root, "registry.db")), false);
    assert.deepEqual(launches, []);
  });
});

test("CPA general declarations cannot reclassify the native Builder launch modes", async () => {
  await withFixture(async ({ root, aiUsage }) => {
    const { adapter, launches } = fakeClaude(() => assert.fail("unexpected launch"));
    for (const mode of ["implement", "manager"]) {
      writeGeneralTeam(root, "builder", { id: mode, session_kind: "general" });
      const result = await deploy(adapter, ["builder", "--mode", mode, "--ticket", "TST-1"]);
      assert.equal(result.code, 1);
      assert.match(result.stderr.join("\n"), /native Builder implement and manager modes cannot be declared general/);
    }
    assert.deepEqual(launches, []);
    assert.equal(existsSync(join(aiUsage, "deployments")), false);
  });
});

test("adapter: resume always refuses; transcript copy accepts only this session's file", () => {
  const adapter = new ClaudeCodeAdapter({ run: async () => ({ exitCode: 0 }) });
  assert.throws(() => adapter.resume({} as never), /Session not resumed[\s\S]*Condition:[\s\S]*Resume Action:/);
  assert.match(adapter.allocateSessionId(), /^[0-9a-f-]{36}$/);
  const root = mkdtempSync(join(tmpdir(), "cpa-transcript-"));
  try {
    const deployDir = join(root, "deploy"); mkdirSync(join(deployDir, "claudecode"), { recursive: true });
    const other = join(root, "other-session.jsonl"); writeFileSync(other, "{}\n");
    writeFileSync(join(deployDir, "claudecode", "transcript-path.txt"), `${other}\n`);
    assert.equal(copyClaudeTranscript(deployDir, "/nowhere", "sess-1"), undefined);
    const mine = join(root, "sess-1.jsonl"); writeFileSync(mine, "{}\n");
    writeFileSync(join(deployDir, "claudecode", "transcript-path.txt"), `${mine}\n`);
    assert.equal(copyClaudeTranscript(deployDir, "/nowhere", "sess-1"), join(deployDir, CLAUDE_TRANSCRIPT_FILE));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("cpa deploy: Analyst runs as an instruction-only foreground session with the team's Claude model; a Builder without a known ticket is refused", async () => {
  await withFixture(async () => {
    const { adapter, launches } = fakeClaude(() => ({ exitCode: 0 }));
    const analyst = await deploy(adapter, ["analyst"]);
    assert.equal(analyst.code, 0, analyst.stderr.join("\n"));
    assert.equal(launches.length, 1);
    assert.equal(flag(launches[0]!.args, "--model"), "claude-team-model");
    const manager = await deploy(adapter, ["builder", "--ticket", "TST-1"]);
    assert.equal(manager.code, 1); assert.equal(launches.length, 1);
    const refusal = manager.stderr.join("\n");
    assert.match(refusal, /Builder Manager not started: ticket TST-1 does not belong to repository registered\./);
    for (const field of ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"]) assert.ok(refusal.includes(field), field);
    const noTicket = await deploy(adapter, ["builder", "--mode", "implement"]);
    assert.equal(noTicket.code, 1); assert.equal(launches.length, 1);
    assert.match(noTicket.stderr.join("\n"), /Builder Implement not started: a ticket is required\./);
    assert.deepEqual(events().filter(row => row.team === "builder"), [], "a refused Builder leaves no registry event");
    const background = await deploy(adapter, ["analyst", "--background"]);
    assert.equal(background.code, 1); assert.equal(launches.length, 1);
  });
});

test("cpa deploy builder/implement (PAP-406): runs in the ticket checkout under its writer lease and frees it at exit", async () => {
  await withFixture(async (fixture) => {
    const builder = builderFixture(fixture, [{ path: "/plans/r2/analysis-package.json", type: "analysis", primary: true }, { path: "/reports/analyst.html" }]);
    let during: ReturnType<typeof inspectTicketCheckoutWriter> | undefined;
    const { adapter, launches } = fakeClaude((launch) => {
      during = inspectTicketCheckoutWriter(fixture.repo, builder.checkout);
      return { exitCode: 0 };
    });
    const result = await deploy(adapter, ["builder", "--mode", "implement", "--ticket", "TST-1", "--repo", "registered"], builder.dependencies);
    assert.equal(result.code, 0, result.stderr.join("\n"));
    assert.equal(launches.length, 1);
    const launch = launches[0]!;
    assert.equal(launch.cwd, builder.checkout, "the session starts in the ticket checkout");
    assert.equal(launch.env["PA_TICKET_ID"], "TST-1");
    assert.equal(launch.env[REPOSITORY_WRITE_GUARD_ENV], undefined, "Implement has no write guard");
    assert.equal(during?.state, "live");
    assert.equal(during?.holder?.deploymentId, launch.env["PA_DEPLOYMENT_ID"]);
    assert.equal(during?.holder?.runtime, "claudecode");
    assert.equal(inspectTicketCheckoutWriter(fixture.repo, builder.checkout).state, "absent", "the lease is released when the session ends");
    const primer = readFileSync(join(launch.env["PA_DEPLOYMENT_DIR"]!, "primer.md"), "utf8");
    assert.match(primer, /## Approved plan\n[^\n]*TST-1/);
    assert.match(primer, /- Analysis package \(primary\): \/plans\/r2\/analysis-package\.json/);
    assert.match(primer, /- Report: \/reports\/analyst\.html/);
    assert.ok(!primer.includes("## Manager working rules"));
    assert.ok(primer.indexOf("## Approved plan") < primer.indexOf("## Runtime Tools"));
    const started = events().find(row => row.event === "started")!;
    assert.match(started.note ?? "", /bare-builder\/implement/);

    // A second Implement while a live session holds the lease is refused by name and starts nothing.
    const holder = fakeClaude(() => ({ exitCode: 0 }));
    let second: Awaited<ReturnType<typeof deploy>> | undefined;
    const first = fakeClaude(() => ({ exitCode: 0 }));
    const outer = new ClaudeCodeAdapter({ binary: "claude-fake", hookScriptPath: hookSource, run: async (_binary, _args, opts) => {
      opts.onPid?.(process.pid);
      second = await deploy(holder.adapter, ["builder", "--mode", "implement", "--ticket", "TST-1", "--repo", "registered"], builder.dependencies);
      return { exitCode: 0 };
    } });
    void first;
    const outerResult = await deploy(outer, ["builder", "--mode", "implement", "--ticket", "TST-1", "--repo", "registered"], builder.dependencies);
    assert.equal(outerResult.code, 0, outerResult.stderr.join("\n"));
    assert.equal(second?.code, 1); assert.equal(holder.launches.length, 0);
    const refusal = second!.stderr.join("\n");
    assert.match(refusal, /Builder Implement not started/);
    assert.match(refusal, /d-[0-9a-f]{6}/, "the refusal names the holding deployment");
    assert.ok(refusal.length <= 2100);
    assert.equal(inspectTicketCheckoutWriter(fixture.repo, builder.checkout).state, "absent");
  });
});

test("cpa deploy builder/manager (PAP-406): canonical root, write guard, Treehouse pool add-dir, claim-aware hook gate", async () => {
  await withFixture(async (fixture) => {
    const builder = builderFixture(fixture);
    const seen: Record<string, unknown> = {};
    const { adapter, launches } = fakeClaude((launch) => {
      const session = launch.env["PA_CPA_SESSION_ID"]!;
      const write = (path: string) => gate({ session_id: session, tool_name: "Write", tool_input: { file_path: path }, cwd: launch.cwd }, session, launch.env);
      const shell = (command: string) => gate({ session_id: session, tool_name: "Bash", tool_input: { command }, cwd: launch.cwd }, session, launch.env);
      seen["canonicalWrite"] = write(join(fixture.repo, "README.md"));
      seen["checkoutWriteBeforeClaim"] = write(join(builder.checkout, "a.txt"));
      seen["deployDirWrite"] = write(join(launch.env["PA_DEPLOYMENT_DIR"]!, "notes.md"));
      seen["shellWrite"] = shell("echo x > README.md");
      seen["gitCommit"] = shell("git commit -am x");
      seen["gitStatus"] = shell("git status");
      seen["read"] = gate({ session_id: session, tool_name: "Read", tool_input: { file_path: join(fixture.repo, "README.md") }, cwd: launch.cwd }, session, launch.env);
      const claim = runBuilderWriter("claim", { managerWriteSupported: claudeCodeBuilderCapabilities.managerWriteSupported, environment: launch.env,
        session: builder.dependencies });
      seen["claimCheckout"] = claim.checkout;
      seen["checkoutWriteAfterClaim"] = write(join(builder.checkout, "a.txt"));
      seen["canonicalWriteAfterClaim"] = write(join(fixture.repo, "README.md"));
      seen["holderDuring"] = inspectTicketCheckoutWriter(fixture.repo, builder.checkout);
      seen["claimFile"] = existsSync(join(launch.env["PA_DEPLOYMENT_DIR"]!, BUILDER_WRITER_CLAIM_FILE));
      return { exitCode: 0 };
    });
    const result = await deploy(adapter, ["builder", "--ticket", "TST-1"], builder.dependencies);
    assert.equal(result.code, 0, result.stderr.join("\n"));
    const launch = launches[0]!;
    assert.equal(launch.cwd, fixture.repo, "the Manager starts at the canonical root");
    assert.ok(launch.env[REPOSITORY_WRITE_GUARD_ENV]?.startsWith(launch.env["PA_DEPLOYMENT_DIR"]!));
    const addDirs = launch.args.slice(launch.args.indexOf("--add-dir") + 1);
    assert.ok(addDirs.includes(join(fixture.root, "pool")), `the Treehouse pool is an added directory: ${addDirs.join(" ")}`);
    for (const key of ["canonicalWrite", "checkoutWriteBeforeClaim", "shellWrite", "gitCommit", "canonicalWriteAfterClaim"]) {
      const decision = seen[key] as { allow: boolean; reason?: string };
      assert.equal(decision.allow, false, key); assert.match(decision.reason ?? "", /REPOSITORY_WRITE_GUARD/, key);
    }
    for (const key of ["deployDirWrite", "gitStatus", "read", "checkoutWriteAfterClaim"]) assert.deepEqual(seen[key], { allow: true }, key);
    assert.equal(seen["claimCheckout"], builder.checkout);
    assert.equal(seen["claimFile"], true);
    const during = seen["holderDuring"] as ReturnType<typeof inspectTicketCheckoutWriter>;
    assert.equal(during.state, "live"); assert.equal(during.holder?.deploymentId, launch.env["PA_DEPLOYMENT_ID"]);
    // Finalize frees a claim the Manager still holds.
    assert.equal(inspectTicketCheckoutWriter(fixture.repo, builder.checkout).state, "absent");
    assert.ok(!existsSync(join(launch.env["PA_DEPLOYMENT_DIR"]!, BUILDER_WRITER_CLAIM_FILE)));
    const primer = readFileSync(join(launch.env["PA_DEPLOYMENT_DIR"]!, "primer.md"), "utf8");
    assert.match(primer, /No approved plan is attached to this ticket\./);
    assert.match(primer, /## Manager working rules/); assert.match(primer, /cpa delegate/); assert.match(primer, /cpa builder-writer claim/);
    assert.ok(!/\bppa\b/.test(primer));

    // From a linked worktree the Manager is refused before any launch.
    process.chdir(builder.checkout);
    const linked = await deploy(adapter, ["builder", "--ticket", "TST-1"], builder.dependencies);
    process.chdir(fixture.repo);
    assert.equal(linked.code, 1); assert.equal(launches.length, 1);
  });
});

test("cpa profile (PAP-406): five bare Builder capabilities, each with a tier", () => {
  for (const id of ["BB-CHECKOUT-LEASE", "BB-WRITE-GUARD", "BB-DELEGATE-HEADLESS", "BB-PA-TOOLS", "BB-MANAGER-WRITE"]) {
    assert.ok(["native", "emulated", "degraded", "unsupported"].includes(claudeCodeProfile[id]!.tier), id);
  }
  assert.equal(claudeCodeProfile["BB-DELEGATE-HEADLESS"]!.tier, "unsupported");
  assert.equal(claudeCodeBuilderCapabilities.headlessSupported(), false);
  assert.equal(claudeCodeBuilderCapabilities.managerWriteSupported, true);
});

for (const fault of ["instruction", "role", "save", "short write", "malformed"] as const) test(`PAP-469 Claude releases the checkout on ${fault} failure without dispatch`, async () => {
  await withFixture(async fixture => {
    const builder = builderFixture(fixture);
    const { adapter, launches } = fakeClaude(assert.fail);
    writeFileSync(join(fixture.root, "teams/builder.yaml"), JSON.stringify({ ...managerTeam, instruction: "teams/identity.md",
      agents: [{ name: "worker", role: "Worker", instruction: "teams/role.md" }] }));
    if (fault !== "instruction") writeFileSync(join(fixture.root, "teams/identity.md"), "Team identity \uFFFD");
    if (fault !== "role") writeFileSync(join(fixture.root, "teams/role.md"), "Role instructions");
    const write = fs.writeFileSync;
    try {
      if (fault === "save" || fault === "short write" || fault === "malformed") {
        fs.writeFileSync = (file, data, options) => {
          if (String(file).endsWith("/primer.md")) {
            if (fault === "save") throw new Error("primer save fixture");
            if (fault === "malformed") return write(file, damagePrimer(String(data)), options);
            return write(file, String(data).split("Team identity")[0]!, options);
          }
          write(file, data, options);
        };
        syncBuiltinESMExports();
      }
      const result = await deploy(adapter, ["builder", "--mode", "implement", "--ticket", "TST-1", "--repo", "registered"], builder.dependencies);
      assert.equal(result.code, 1);
      const reasons = { save: /primer save fixture/, "short write": /saved intact/, malformed: /saved intact/, role: /role/i, instruction: /instruction/i };
      assert.match(result.stderr.join("\n"), reasons[fault]);
      assert.equal(launches.length, 0);
      assert.equal(inspectTicketCheckoutWriter(fixture.repo, builder.checkout).state, "absent");
    } finally { fs.writeFileSync = write; syncBuiltinESMExports(); }
  });
});

for (const project of ["registered", "mismatch"]) test(`PAP-469 Claude preview and spawn both save the configured team instruction for ${project}`, async () => {
  await withFixture(async ({ root, aiUsage }) => {
    writeFileSync(join(root, "teams/coordinator.yaml"), JSON.stringify({ ...coordinator, instruction: "teams/identity.md",
      deploy_modes: coordinator.deploy_modes.map(mode => ({ ...mode, project_guides: { [project]: ["teams/identity.md", "teams/project.md"], other: ["teams/missing.md"] } })) }));
    writeFileSync(join(root, "teams/project.md"), "PROJECT-ONLY");
    writeFileSync(join(root, "teams/identity.md"), "DEPLOY-IDENTITY-469 \uFFFD");
    const { adapter, launches } = fakeClaude(launch => {
      writePiForegroundCompletion(launch.env.PA_DEPLOYMENT_DIR!, { type: "registry_complete",
        deploymentId: launch.env.PA_DEPLOYMENT_ID!, status: "success", timestamp: new Date().toISOString(), summary: "fixture" });
      return { exitCode: 0 };
    });
    const preview = await deploy(adapter, ["coordinator", "--repo", "registered", "--dry-run"]);
    assert.equal(preview.code, 0, preview.stderr.join("\n"));
    assert.equal(launches.length, 0);
    const [id] = readdirSync(join(aiUsage, "deployments"));
    const result = await deploy(adapter, ["coordinator", "--repo", "registered"]);
    assert.equal(result.code, 0, result.stderr.join("\n"));
    assert.equal(launches.length, 1);
    for (const dir of [join(aiUsage, "deployments", id!), launches[0]!.env.PA_DEPLOYMENT_DIR!]) {
      assert.equal(readFileSync(join(dir, "primer.md"), "utf8").split("PROJECT-ONLY").length, project === "registered" ? 2 : 1);
      assert.equal(readFileSync(join(dir, "primer.md"), "utf8").split("DEPLOY-IDENTITY-469 \uFFFD").length, 2);
    }
  });
});
