import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { acquireRepositoryMutationLease, appendRegistryEvent, closeDb, composeRuntimeHooks, createAgentApiApp, getDeploymentEvents, inspectRepositoryMutationLease, queryDeploymentStatuses, readActivityEvents, releaseRepositoryMutationLease, repositoryMutationLeasePath, runCoreCommand, withOrdinaryRepositoryStartup, type ExecutionPlan, type ActivityEvent, type RuntimeAdapter, type SpawnOpts, type SpawnResult } from "@pa-platform/pa-core";
import { buildPrimerLoadPrompt, createOpencodeActivityWriter, createOpencodeSessionIdParser, normalizeProvider, OpencodeAdapter, opencodeJsonToActivityEvent, resolveOpencodeModel, resolveOpencodeRuntimeConfig } from "../adapter.js";
import { createDefaultOpencodeHooks, createOpencodeHooks, deployWithOpencode, deriveSessionName, sanitizeSessionTitle } from "../deploy.js";
import { runBackgroundEntry } from "../background-runner.js";
import { PA_SAFETY_ACTIVITY_PLUGIN_SOURCE, resolvePaSafetyActivityPluginPath } from "../plugins/pa-safety-activity.js";
import { assertNonLockingRepositoryAdmission, installGitStateRecorder, type GitStateRecorder } from "../../../../test/helpers/git-state-recorder.js";

interface StubAdapterOpts {
  exitCode: number;
  errorMessage?: string;
  preSeedPluginLines?: number;
}

function createStubAdapter(opts: StubAdapterOpts): RuntimeAdapter {
  let activityLogPath = "";
  let deploymentId = "";
  return {
    name: "opencode",
    defaultModel: "stub/model",
    sessionFileName: "session-id-opencode.txt",
    installHooks(_targetDir, config) {
      activityLogPath = config.activityLogPath;
      deploymentId = config.deploymentId;
      if (opts.preSeedPluginLines && opts.preSeedPluginLines > 0) {
        mkdirSync(dirname(activityLogPath), { recursive: true });
        const lines: string[] = [];
        for (let i = 0; i < opts.preSeedPluginLines; i++) {
          lines.push(JSON.stringify({ ts: 1714000000000 + i, deploy_id: deploymentId, agent: "opencode", event: i === 0 ? "session_started" : "tool_call", data: { idx: i } }));
        }
        writeFileSync(activityLogPath, lines.join("\n") + "\n");
      }
    },
    spawn(spawnOpts): SpawnResult {
      return { sessionId: spawnOpts.deployId, exitCode: opts.exitCode, ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}) };
    },
    resume(spawnOpts): SpawnResult {
      return { sessionId: spawnOpts.sessionId, exitCode: opts.exitCode, ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}) };
    },
    extractActivity(): ActivityEvent[] {
      return [];
    },
    describeTools() {
      return { runtime: "opencode", markdown: "stub" };
    },
  };
}


function initializeGitRepo(path: string): void {
  execFileSync("git", ["init", "-b", "develop"], { cwd: path, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: path });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: path });
  writeFileSync(join(path, "README.md"), "# Test\n");
  execFileSync("git", ["add", "README.md"], { cwd: path });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: path, stdio: "ignore" });
}

function withOpaEnv(fn: (root: string, gitState: GitStateRecorder) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "opa-adapter-"));
  const config = join(root, "config");
  const teams = join(root, "teams");
  const repo = join(root, "repo");
  mkdirSync(config, { recursive: true });
  mkdirSync(teams, { recursive: true });
  mkdirSync(repo, { recursive: true });
  initializeGitRepo(repo);
  writeFileSync(join(config, "config.yaml"), `config_dir: ${root}\n`);
  writeFileSync(join(config, "repos.yaml"), `repos:\n  pa-platform:\n    path: ${repo}\n    description: Test repo\n    prefix: PAP\n`);
  writeFileSync(join(teams, "daily.yaml"), `name: daily\ndescription: Daily\nobjective: Plan\nagents:\n  - name: team-manager\n    role: manage\ndeploy_modes:\n  - id: plan\n    label: Plan\n`);
  const previous = { cwd: process.cwd(), config: process.env["PA_PLATFORM_CONFIG"], teams: process.env["PA_PLATFORM_TEAMS"], registry: process.env["PA_REGISTRY_DB"], aiUsage: process.env["PA_AI_USAGE_HOME"], maxRuntime: process.env["PA_MAX_RUNTIME"], ticketId: process.env["PA_TICKET_ID"], path: process.env["PATH"] };
  const gitState = installGitStateRecorder(root);
  process.env["PA_PLATFORM_CONFIG"] = config;
  process.env["PA_PLATFORM_TEAMS"] = teams;
  process.env["PA_REGISTRY_DB"] = join(root, "registry.db");
  process.env["PA_AI_USAGE_HOME"] = root;
  process.env["PA_TICKET_ID"] = "PAP-TEST";
  process.env["PATH"] = `${gitState.binDir}:${previous.path ?? ""}`;
  delete process.env["PA_MAX_RUNTIME"];
  process.chdir(repo);
  return fn(root, gitState).finally(() => {
    process.chdir(previous.cwd);
    closeDb();
    restore("PA_PLATFORM_CONFIG", previous.config);
    restore("PA_PLATFORM_TEAMS", previous.teams);
    restore("PA_REGISTRY_DB", previous.registry);
    restore("PA_AI_USAGE_HOME", previous.aiUsage);
    restore("PA_MAX_RUNTIME", previous.maxRuntime);
    restore("PA_TICKET_ID", previous.ticketId);
    restore("PATH", previous.path);
    rmSync(root, { recursive: true, force: true });
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function writeBuilderTeamConfig(root: string): void {
  writeFileSync(join(root, "teams", "builder.yaml"), [
    "name: builder",
    "description: Builder",
    "default_mode: implement",
    "objective: Build",
    "agents:",
    "  - name: builder-agent",
    "    role: Builds things",
    "deploy_modes:",
    "  - id: implement",
    "    label: Implement",
    "    mode_type: work",
    "    provider: openai",
    "    model: gpt-5.3-codex-spark",
    "    require_ticket: true",
    "  - id: orchestrator",
    "    label: Orchestrator",
    "    mode_type: work",
    "    provider: openai",
    "    model: gpt-5.3-codex-spark",
    "    require_ticket: true",
    "  - id: routine",
    "    label: Routine",
    "    mode_type: work",
    "    provider: minimax",
    "    model: opus",
    "  - id: data-analysis",
    "    label: Data Analysis",
    "    mode_type: interactive",
    "    provider: openai",
    "    model: gpt-5.5",
  ].join("\n"));
}

test("PAP-329 OpenCode shares profile-free interactive startup without Builder workflow authority", () => withOpaEnv(async (root) => {
  writeBuilderTeamConfig(root);
  const config = join(root, "teams", "builder.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace("mode_type: work", "mode_type: interactive"));
  delete process.env.PA_TICKET_ID;
  let spawns = 0;
  const result = await deployWithOpencode({ team: "builder", mode: "implement", repo: "pa-platform" }, {
    ...createStubAdapter({ exitCode: 0 }),
    spawn(options) {
      spawns++;
      assert.equal(options.executionPlan?.ticket, undefined);
      assert.equal(options.executionPlan?.repositoryAdmission.access, "non-locking");
      assert.equal(options.executionPlan?.modeCapabilityBinding, undefined);
      assert.doesNotMatch(readFileSync(options.primerPath, "utf8"), /status transitions belong to the parent flow/i);
      return { sessionId: options.deployId, exitCode: 0 };
    },
  });
  assert.equal(result.status, "success", result.reason);
  assert.equal(spawns, 1);
  const start = getDeploymentEvents(result.deploymentId!).find(event => event.event === "started");
  assert.ok(start);
  assert.equal(start.note, undefined);
  assert.equal(start.repository_slot, undefined);
  const leasePath = repositoryMutationLeasePath(join(root, "repo"));
  const delayed = await deployWithOpencode({ team: "builder", mode: "implement", repo: "pa-platform" }, {
    ...createStubAdapter({ exitCode: 0 }),
    async installHooks() { await Promise.resolve(); writeFileSync(leasePath, "late fixture custody"); },
    spawn(options) { spawns++; return { sessionId: options.deployId, exitCode: 0 }; },
  });
  assert.equal(delayed.status, "failed");
  assert.match(delayed.reason ?? "", /checkout has retained execution custody/);
  assert.equal(spawns, 1);
  assert.equal(readFileSync(leasePath, "utf8"), "late fixture custody");
}));

test("PAP-329 production foreground OpenCode releases startup mutex while its child is running", () => withOpaEnv(async root => {
  writeBuilderTeamConfig(root);
  const config = join(root, "teams", "builder.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace("mode_type: work", "mode_type: interactive"));
  const bin = join(root, "bin"), ready = join(root, "ready"), release = join(root, "release");
  mkdirSync(bin);
  const executable = join(bin, "opencode");
  writeFileSync(executable, `#!${process.execPath}\nconst fs=require('node:fs'); fs.writeFileSync(${JSON.stringify(ready)},'ready'); let ticks=0; const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(timer);process.exit(0)}if(++ticks>400){clearInterval(timer);process.exit(1)}},10);\n`);
  chmodSync(executable, 0o700);
  const adapter = new OpencodeAdapter({ cwd: join(root, "repo"), env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  let plan!: ExecutionPlan, settled = false;
  adapter.installHooks = (_target, config) => { plan = config.executionPlan!; };
  const launch = deployWithOpencode({ team: "builder", mode: "implement", repo: "pa-platform" }, adapter);
  void launch.then(() => { settled = true; });
  try {
    const deadline = Date.now() + 2500;
    while (!existsSync(ready) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(existsSync(ready), "disposable child must reach its foreground wait");
    assert.equal(settled, false, "foreground wait must not block the event loop until child exit");
    withOrdinaryRepositoryStartup(plan, () => undefined);
  } finally { writeFileSync(release, "release"); }
  const result = await launch;
  assert.equal(result.status, "success", result.reason);
  assert.ok(getDeploymentEvents(result.deploymentId!).some(event => event.event === "pid"));
}));

function writeRogueOneTeamConfig(root: string): void {
  writeFileSync(join(root, "teams", "rogue-one.yaml"), [
    "name: rogue-one",
    "description: configured workflow must be omitted",
    "default_mode: direct",
    "objective: configured objective must be omitted",
    "agents: []",
    "deploy_modes:",
    "  - id: direct",
    "    label: Direct",
    "    provider: openai",
    "    model: gpt-5.5",
    "    require_ticket: true",
  ].join("\n"));
}

function writeRequirementsTeamConfig(root: string): void {
  writeFileSync(join(root, "teams", "requirements.yaml"), [
    "name: requirements",
    "description: Requirements",
    "default_mode: analyze",
    "objective: Analyze",
    "agents:",
    "  - name: researcher",
    "    role: Researches",
    "deploy_modes:",
    "  - id: analyze",
    "    label: Analyze",
    "    mode_type: work",
    "    provider: openai",
    "    model: gpt-5.5",
    "  - id: consult",
    "    label: Consult",
  ].join("\n"));
}

const CONFIG_ROOT = process.env["PA_PHASE5_CONFIG_ROOT"];
const DATA_ANALYSIS_PRIMER_PATH = CONFIG_ROOT ? join(CONFIG_ROOT, "teams", "builder", "modes", "data-analysis.md") : "";

function readDryRunBody(root: string, stdout: string[]): string {
  const deployId = stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
  assert.ok(deployId);
  const activity = readActivityEvents(join(root, "deployments", deployId, "activity.jsonl"));
  return activity.map((event) => event.body).join("\n");
}

test("OPA strict mode admission rejects retired/unknown/default, force, resume and inherited requests without effects", async () => {
  await withOpaEnv(async (root, gitState) => {
    const effects: string[] = [];
    const adapter: RuntimeAdapter = { ...createStubAdapter({ exitCode: 0 }),
      describeTools: () => { effects.push("tools"); return { runtime: "opencode", markdown: "stub" }; },
      installHooks: () => { effects.push("hooks"); }, spawn: () => { effects.push("spawn"); return { exitCode: 0 }; },
      resume: () => { effects.push("resume"); return { exitCode: 0 }; } };
    const snapshots = (): Record<string, string> => {
      const files: Record<string, string> = {};
      const walk = (dir: string): void => { for (const item of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, item.name); if (item.isDirectory()) walk(path); else files[path] = readFileSync(path).toString("base64");
      } }; walk(root); return files;
    };
    const keys = ["PA_TEAM", "PA_MODE", "PA_DEPLOYMENT_ID", "PA_DEPLOYMENT_DIR"] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    try {
      for (const inherited of [false, true]) {
        for (const key of keys) delete process.env[key];
        if (inherited) Object.assign(process.env, { PA_TEAM: "builder", PA_MODE: "orchestrator", PA_DEPLOYMENT_ID: "d-111111", PA_DEPLOYMENT_DIR: join(root, "parent") });
        for (const request of [
          { mode: "implement" }, { mode: "implement", force: true }, { mode: "implement", resume: "d-111111", force: true },
          { mode: "implement", background: true }, { mode: "private-sentinel" }, { mode: "x".repeat(5000) }, {},
        ]) {
          writeFileSync(join(root, "teams", "builder.yaml"), ["name: builder", "description: fixture", "objective: Build", "agents: []",
            `default_mode: ${Object.keys(request).length ? "orchestrator" : "private-sentinel"}`, "deploy_modes:", "  - id: orchestrator", "    label: Orchestrator"].join("\n"));
          const before = snapshots();
          const result = await deployWithOpencode({ team: "builder", ...request }, adapter);
          assert.equal(result.status, "failed"); assert.equal(result.mode, null); assert.equal(result.deploymentId, undefined);
          assert.match(result.reason!, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
          assert.ok(result.reason!.length <= 2000); assert.doesNotMatch(result.reason!, /private-sentinel|x{50}|d-111111/);
          assert.deepEqual(snapshots(), before, "rejected gate has zero deployment, registry, lease, branch or project effects");
        }
      }
      assert.deepEqual(effects, []); assert.deepEqual(gitState.readCommands(), []);
      writeFileSync(join(root, "teams", "builder.yaml"), ["name: builder", "description: fixture", "objective: Build", "agents: []",
        "default_mode: orchestrator", "deploy_modes:", "  - id: orchestrator", "    label: Orchestrator"].join("\n"));
      appendRegistryEvent({ deployment_id: "d-222222", team: "builder", mode: "implement", runtime: "opencode", event: "started", timestamp: new Date().toISOString() });
      const history = getDeploymentEvents("d-222222");
      for (const mode of [undefined, "orchestrator"]) {
        const result = await deployWithOpencode({ team: "builder", ...(mode ? { mode } : {}), resume: "d-222222", force: true }, adapter);
        assert.equal(result.status, "failed"); assert.equal(result.deploymentId, undefined);
        assert.match(result.reason!, /deployment mode selection rejected/);
      }
      assert.deepEqual(getDeploymentEvents("d-222222"), history);
      assert.deepEqual(effects, []); assert.deepEqual(gitState.readCommands(), []);
      assert.equal(existsSync(join(root, "deployments")), false);
      for (const id of ["orchestrator", "implement"]) {
        writeFileSync(join(root, "teams", "builder.yaml"), ["name: builder", "description: fixture", "objective: Build", "agents: []",
          `default_mode: ${id}`, "deploy_modes:", `  - id: ${id}`, "    label: Selected"].join("\n"));
        let mode: string | undefined;
        const result = await deployWithOpencode({ team: "builder" }, { ...createStubAdapter({ exitCode: 0 }),
          spawn: (options) => { mode = options.executionPlan?.mode; assert.equal(options.executionPlan?.treehouse, undefined); return { exitCode: 0 }; } });
        assert.equal(result.status, "success", result.reason); assert.equal(mode, id, "exact configured mode, no Pi custody claim");
      }
    } finally { for (const key of keys) restore(key, previous[key]); }
  });
});

test("OPA generic deployment refuses native auto-draft before allocation or adapter effects", async () => {
  await withOpaEnv(async (root, gitState) => {
    writeFileSync(join(root, "teams", "requirements.yaml"), ["name: requirements", "description: fixture", "objective: Draft", "agents: []",
      "default_mode: auto-draft", "deploy_modes:", "  - id: auto-draft", "    label: Native draft"].join("\n"));
    const effects: string[] = [];
    const adapter: RuntimeAdapter = { ...createStubAdapter({ exitCode: 0 }),
      describeTools: () => { effects.push("tools"); return { runtime: "opencode", markdown: "stub" }; },
      installHooks: () => { effects.push("hooks"); }, spawn: () => { effects.push("spawn"); return { exitCode: 0 }; },
      resume: () => { effects.push("resume"); return { exitCode: 0 }; } };
    for (const selection of [{ mode: "auto-draft" }, {}, { mode: "auto-draft", force: true, background: true }, { mode: "auto-draft", dryRun: true }]) {
      const result = await deployWithOpencode({ team: "requirements", ticket: "PAP-198", ...selection }, adapter);
      assert.equal(result.status, "failed"); assert.equal(result.deploymentId, undefined); assert.match(result.reason!, /^Draft not started:/);
    }
    assert.deepEqual(effects, []); assert.deepEqual(gitState.readCommands(), []);
    assert.equal(existsSync(join(root, "deployments")), false);
    assert.equal(existsSync(join(root, "registry.db")), false);
  });
});

test("opa rogue-one rejects the unqualified configured-retention route before hooks or spawn", async () => {
  await withOpaEnv(async (root, gitState) => {
    writeRogueOneTeamConfig(root);
    let installedPlan: SpawnOpts["executionPlan"];
    let spawned: SpawnOpts | undefined;
    const adapter: RuntimeAdapter = {
      ...createStubAdapter({ exitCode: 0 }),
      installHooks(_dir, config) { installedPlan = config.executionPlan; },
      spawn(opts) { spawned = opts; return { sessionId: "rogue-session", exitCode: 0 }; },
    };
    const warnings: string[] = [];
    const result = await deployWithOpencode({ team: "rogue-one", mode: "implement", repo: "pa-platform", objective: "Direct work" }, adapter, { stderr: (line) => warnings.push(line) });
    assert.equal(result.status, "failed");
    assert.match(result.reason ?? "", /Only foreground PPA CLI is supported/);
    assert.equal(installedPlan, undefined); assert.equal(spawned, undefined);
    assert.equal(gitState.readCommands().some((args) => args[0] === "status"), false);
    assert.equal(warnings.length, 0);
  });
});

test("opa dry-run --ticket propagates to deployment-context block", async () => {
  await withOpaEnv(async (root) => {
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stdout: string[] = [];
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--dry-run", "--ticket", "DG-211"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });
    assert.equal(code, 0);
    const deployId = stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
    assert.ok(deployId);
    const primer = readFileSync(join(root, "deployments", deployId, "primer.md"), "utf-8");
    assert.match(primer, /ticket_id: DG-211/);
    assert.ok(primer.includes("ticket_id: DG-211"), "primer should contain ticket_id in deployment-context block");
  });
});

test("opa dry-run deployment-context block includes canonical pa_env_vars subsection", async () => {
  await withOpaEnv(async (root) => {
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stdout: string[] = [];
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--dry-run", "--ticket", "DG-211", "--repo", "pa-platform", "--provider", "openai", "--model", "gpt-5", "--team-model", "o3"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });
    assert.equal(code, 0);
    const deployId = stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
    assert.ok(deployId);
    const primer = readFileSync(join(root, "deployments", deployId, "primer.md"), "utf-8");
    assert.match(primer, /pa_env_vars:/);
    assert.match(primer, /PA_DEPLOYMENT_ID: d-[a-f0-9]{6}/);
    assert.match(primer, /PA_DEPLOYMENT_DIR: .+deployments\/d-[a-f0-9]{6}/);
    assert.match(primer, /PA_ACTIVITY_LOG: .+activity\.jsonl/);
    assert.match(primer, /PA_TEAM: daily/);
    assert.match(primer, /PA_MODE: plan/);
    assert.match(primer, /PA_TICKET_ID: DG-211/);
    assert.match(primer, new RegExp(`PA_REPO: ${escapeRegExp(join(root, "repo"))}`));
    assert.match(primer, /PA_PROVIDER: openai/);
    assert.match(primer, /PA_MODEL: openai\/gpt-5/);
    assert.match(primer, /PA_TEAM_MODEL: o3/);
    assert.match(primer, /PA_AGENT_MODEL:/);
  });
});

test("opa dry-run reads PA_TICKET_ID env var when --ticket not passed", async () => {
  await withOpaEnv(async (root) => {
    const prev = process.env["PA_TICKET_ID"];
    process.env["PA_TICKET_ID"] = "DG-211";
    try {
      const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
      const stdout: string[] = [];
      const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--dry-run"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });
      assert.equal(code, 0);
      const deployId = stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
      assert.ok(deployId);
      const primer = readFileSync(join(root, "deployments", deployId, "primer.md"), "utf-8");
      assert.match(primer, /ticket_id: DG-211/);
    } finally {
      restore("PA_TICKET_ID", prev);
    }
  });
});

test("opa dry-run --ticket overrides stale PA_TICKET_ID env var", async () => {
  await withOpaEnv(async (root) => {
    const prev = process.env["PA_TICKET_ID"];
    process.env["PA_TICKET_ID"] = "OLD-999";
    try {
      const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
      const stdout: string[] = [];
      const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--dry-run", "--ticket", "DG-211"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });
      assert.equal(code, 0);
      const deployId = stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
      assert.ok(deployId);
      const primer = readFileSync(join(root, "deployments", deployId, "primer.md"), "utf-8");
      assert.match(primer, /ticket_id: DG-211/);
      assert.ok(!primer.includes("ticket_id: OLD-999"), "ticket from env var should not appear when --ticket flag is used");
    } finally {
      restore("PA_TICKET_ID", prev);
    }
  });
});

test("shared OpenCode resolution preserves mappings and falls back incompatible providers", () => {
  const configured = resolveOpencodeRuntimeConfig(Object.freeze({ provider: "openai", model: "gpt-5.5", source: "mode" }));
  assert.deepEqual(configured, { provider: "openai", model: "openai/gpt-5.5", source: "mode" });
  assert.ok(Object.isFrozen(configured));
  const fallback = resolveOpencodeRuntimeConfig(Object.freeze({ provider: "anthropic", model: "claude-sonnet-4-6", source: "mode" }));
  assert.equal(fallback.provider, "ollama-cloud");
  assert.equal(fallback.model, "ollama-cloud/deepseek-v4-pro");
  assert.match(fallback.warning ?? "", /anthropic\/claude-sonnet-4-6/);

  const configuredMismatch = resolveOpencodeRuntimeConfig(Object.freeze({ provider: "openai", model: "deepseek/deepseek-v4-pro", source: "mode" }));
  assert.equal(configuredMismatch.source, "fallback");
  assert.equal(configuredMismatch.model, "ollama-cloud/deepseek-v4-pro");
  const modelOnlyOverrideMismatch = resolveOpencodeRuntimeConfig(Object.freeze({ provider: "openai", model: "anthropic/claude-sonnet-4-6", source: "cli" }));
  assert.equal(modelOnlyOverrideMismatch.source, "fallback");
});

test("resolveOpencodeModel supports minimax and openai providers", () => {
  assert.equal(resolveOpencodeModel("minimax", undefined), "minimax-coding-plan/MiniMax-M2.7");
  assert.equal(resolveOpencodeModel("openai", undefined), "openai/gpt-5.5");
  assert.equal(resolveOpencodeModel("openai", "openai/gpt-5.5-fast"), "openai/gpt-5.5-fast");
  assert.equal(resolveOpencodeModel("minimax", "MiniMax-M2.7-highspeed"), "minimax-coding-plan/MiniMax-M2.7-highspeed");
  assert.equal(resolveOpencodeModel("minimax", "minimax-coding-plan/MiniMax-M2.7-highspeed"), "minimax-coding-plan/MiniMax-M2.7-highspeed");
  assert.throws(() => resolveOpencodeModel("openai", "deepseek/deepseek-v4-pro"), /namespace is incompatible/);
});

test("resolveOpencodeModel supports opencode-go provider and deepseek-v4-pro default", () => {
  assert.equal(resolveOpencodeModel("opencode-go", undefined), "opencode-go/deepseek-v4-pro");
  assert.equal(resolveOpencodeModel("opencode-go", "custom-model"), "opencode-go/custom-model");
  assert.equal(resolveOpencodeModel("opencode-go", "opencode-go/custom-model"), "opencode-go/custom-model");
});

test("resolveOpencodeModel supports deepseek provider and deepseek-v4-pro default", () => {
  assert.equal(resolveOpencodeModel("deepseek", undefined), "deepseek/deepseek-v4-pro");
  assert.equal(resolveOpencodeModel("deepseek", "deepseek-chat"), "deepseek/deepseek-chat");
  assert.equal(resolveOpencodeModel("deepseek", "deepseek/deepseek-reasoner"), "deepseek/deepseek-reasoner");
  assert.equal(resolveOpencodeModel("deepseek", "deepseek-reasoner"), "deepseek/deepseek-reasoner");
});

test("resolveOpencodeModel supports ollama-cloud provider defaults and overrides", async () => {
  const previous = process.env["OPA_OLLAMA_CLOUD_MODEL"];
  try {
    delete process.env["OPA_OLLAMA_CLOUD_MODEL"];
    assert.equal(resolveOpencodeModel("ollama-cloud", undefined), "ollama-cloud/deepseek-v4-pro");
    assert.equal(resolveOpencodeModel("ollama-cloud", "deepseek-v3.2"), "ollama-cloud/deepseek-v3.2");
    assert.equal(resolveOpencodeModel("ollama-cloud", "ollama-cloud/deepseek-v3.2"), "ollama-cloud/deepseek-v3.2");

    process.env["OPA_OLLAMA_CLOUD_MODEL"] = "ollama-cloud/qwen3-coder-next";
    const { resolveOpencodeModel: resolveWithOverride } = await import(`../adapter.js?ollama-cloud-env=${Date.now()}`);
    assert.equal(resolveWithOverride("ollama-cloud", undefined), "ollama-cloud/qwen3-coder-next");
  } finally {
    restore("OPA_OLLAMA_CLOUD_MODEL", previous);
  }
});

test("normalizeProvider accepts valid providers and rejects unsupported ones", () => {
  assert.equal(normalizeProvider("deepseek"), "deepseek");
  assert.equal(normalizeProvider("ollama-cloud"), "ollama-cloud");
  assert.equal(normalizeProvider("minimax"), "minimax");
  assert.equal(normalizeProvider("openai"), "openai");
  assert.equal(normalizeProvider("opencode-go"), "opencode-go");
  assert.throws(() => normalizeProvider("anthropic"), /Supported providers: minimax, openai, deepseek, ollama-cloud, opencode-go/);
  assert.throws(() => normalizeProvider("claude"), /Supported providers: minimax, openai, deepseek, ollama-cloud, opencode-go/);
  assert.throws(() => normalizeProvider("unknown"), /Supported providers: minimax, openai, deepseek, ollama-cloud, opencode-go/);
});

test("buildPrimerLoadPrompt returns a short wrapper prompt referencing the primer path", () => {
  const prompt = buildPrimerLoadPrompt("/tmp/d-abc123/primer.md");
  assert.ok(prompt.length < 500, `wrapper prompt must be under 500 bytes, got ${prompt.length}`);
  assert.match(prompt, /Read the deployment primer at '\/tmp\/d-abc123\/primer\.md'/);
  assert.match(prompt, /using the Read tool/);
  assert.match(prompt, /follow ALL instructions/);
});

test("buildPrimerLoadPrompt embeds an arbitrary primer path verbatim", () => {
  const path = "/home/sinh/Documents/ai-usage/deployments/d-f133b2/primer.md";
  const prompt = buildPrimerLoadPrompt(path);
  assert.ok(prompt.includes(path));
  assert.ok(prompt.length < 500);
});

test("opa tool guidance keeps pa-core serve as server owner", () => {
  const guidance = new OpencodeAdapter().describeTools().markdown;
  assert.match(guidance, /Use `pa-core serve` for Agent API server lifecycle/);
  assert.match(guidance, /`opa` is the default deployment adapter, not the server owner/);
  assert.match(guidance, /Supported providers for `opa deploy`: `ollama-cloud` \(default\), `minimax`, `openai`, `deepseek`, and `opencode-go`/);
  assert.doesNotMatch(guidance, /opa serve/);
});

test("opa provider-only override retains compatibility and does not spawn during dry-run", async () => {
  await withOpaEnv(async (root) => {
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--dry-run", "--provider", "openai"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) } });
    assert.equal(code, 0);
    assert.deepEqual(stderr, []);
    const deployId = stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
    assert.ok(deployId);
    assert.ok(existsSync(join(root, "deployments", deployId, "primer.md")));
    assert.match(readFileSync(join(root, "deployments", deployId, "primer.md"), "utf-8"), /Runtime: opencode/);
    assert.equal(queryDeploymentStatuses().length, 0);
  });
});

test("opa dry-run applies builder implement YAML provider and model", async () => {
  await withOpaEnv(async (root) => {
    writeBuilderTeamConfig(root);
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stdout: string[] = [];

    const code = await runCoreCommand(["deploy", "builder", "--mode", "implement", "--dry-run"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });

    assert.equal(code, 0);
    assert.match(readDryRunBody(root, stdout), /using openai\/gpt-5\.3-codex-spark/);
    assert.equal(queryDeploymentStatuses().length, 0);
  });
});

test("opa dry-run defaults builder to implement mode YAML model", async () => {
  await withOpaEnv(async (root) => {
    writeBuilderTeamConfig(root);
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stdout: string[] = [];

    const code = await runCoreCommand(["deploy", "builder", "--dry-run"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });

    assert.equal(code, 0);
    assert.match(readDryRunBody(root, stdout), /using openai\/gpt-5\.3-codex-spark/);
    const deployId = stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
    assert.ok(deployId);
    assert.match(readFileSync(join(root, "deployments", deployId, "primer.md"), "utf-8"), /status updates are prohibited/);
  });
});

test("opa dry-run CLI provider and team model override builder YAML defaults", async () => {
  await withOpaEnv(async (root) => {
    writeBuilderTeamConfig(root);
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stdout: string[] = [];

    const code = await runCoreCommand(["deploy", "builder", "--mode", "implement", "--provider", "minimax", "--team-model", "MiniMax-M2.7", "--dry-run"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });

    assert.equal(code, 0);
    const dryRunBody = readDryRunBody(root, stdout);
    assert.match(dryRunBody, /using minimax-coding-plan\/MiniMax-M2\.7/);
    assert.doesNotMatch(dryRunBody, /openai\/gpt-5\.3-codex-spark/);
  });
});

test("opa default hooks route agent API deploy requests through opencode adapter", async () => {
  await withOpaEnv(async () => {
    const { app } = createAgentApiApp({ hooks: createOpencodeHooks(createStubAdapter({ exitCode: 0 })) });
    const response = await app.request("/api/deploy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ team: "daily", mode: "plan", background: true, provider: "openai", timeout: 120 }),
    });

    assert.equal(response.status, 202);
    const body = await response.json() as { team: string; mode: string | null; status: string; deployment_id?: string };
    assert.equal(body.team, "daily");
    assert.equal(body.mode, "plan");
    assert.equal(body.status, "pending");
    assert.match(body.deployment_id ?? "", /^d-[a-f0-9]{6}$/);
    assert.equal(queryDeploymentStatuses()[0]?.runtime, "opencode");
  });
});

test("REST-selected OpenCode defaults dirty builders to rejection before spawn without ownership", async () => {
  await withOpaEnv(async (root) => {
    writeBuilderTeamConfig(root);
    writeFileSync(join(root, "repo", "dirty-rest.txt"), "dirty\n");
    let spawns = 0;
    const base = createStubAdapter({ exitCode: 0 });
    const adapter: RuntimeAdapter = { ...base, spawn(opts) { spawns += 1; return base.spawn(opts); } };
    const { app } = createAgentApiApp({ hooks: createOpencodeHooks(adapter) });
    const response = await app.request("/api/deploy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ team: "builder", mode: "implement", ticket: "PAP-174", runtime: "opencode", provider: "openai" }),
    });
    assert.equal(response.status, 202);
    const body = await response.json() as { status: string; reason?: string };
    assert.equal(body.status, "failed");
    assert.match(body.reason ?? "", /state=dirty-background/);
    assert.ok((body.reason ?? "").length <= 2_000);
    assert.equal(spawns, 0);
    assert.equal(inspectRepositoryMutationLease(join(root, "repo")).state, "absent");
  });
});

test("REST-selected OpenCode rejects malformed controls before hooks, spawn, sessions, or lease lifecycle", async () => {
  await withOpaEnv(async (root) => {
    writeBuilderTeamConfig(root);
    const repo = join(root, "repo");
    const leasePath = repositoryMutationLeasePath(repo);
    const sentinel = "malformed lease evidence must remain byte-identical\n";
    let deployHookCalls = 0;
    let spawns = 0;
    const base = createStubAdapter({ exitCode: 0 });
    const adapter: RuntimeAdapter = { ...base, spawn(opts) { spawns += 1; return base.spawn(opts); } };
    const actualHooks = createOpencodeHooks(adapter);
    const opencodeHooks = {
      ...actualHooks,
      deploy: (...args: Parameters<NonNullable<typeof actualHooks.deploy>>) => {
        deployHookCalls += 1;
        return actualHooks.deploy!(...args);
      },
    };
    const api = createAgentApiApp({ hooks: opencodeHooks });

    for (const force of [false, true]) {
      if (force) writeFileSync(leasePath, sentinel, { mode: 0o600 });
      for (const flag of ["listModes", "validate"] as const) {
        for (const value of ["true", 1, null, [], {}] as const) {
          const response = await api.app.request("/api/deploy", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ team: "builder", mode: "implement", ticket: "PAP-174", runtime: "opencode", force, [flag]: value }),
          });
          assert.equal(response.status, 400);
          const body = await response.json() as { error: string; code: string };
          assert.deepEqual(body, { error: `${flag} must be a boolean`, code: "BAD_REQUEST" });
          assert.ok(body.error.length <= 2_000);
          if (force) assert.equal(readFileSync(leasePath, "utf8"), sentinel);
          else assert.equal(existsSync(leasePath), false);
        }
      }
    }

    assert.equal(deployHookCalls, 0);
    assert.equal(spawns, 0);
    assert.deepEqual(await (await api.app.request("/api/sessions")).json(), []);
    assert.equal(readdirSync(join(repo, ".git")).some((name) => name.includes("pa-repository-mutation.lease.json.quarantine.")), false);
    api.cleanup();
  });
});

test("opa deploy selects OpenCode when both runtime hooks are registered", async () => {
  await withOpaEnv(async (root) => {
    writeBuilderTeamConfig(root);
    let opencodeCalls = 0;
    let piCalls = 0;
    const hooks = composeRuntimeHooks(
      { deploy: () => { opencodeCalls++; return { status: "pending", deploymentId: "d-open01" }; } },
      { deploy: () => { piCalls++; return { status: "pending", deploymentId: "d-pi0001" }; } }, "opencode",
    );

    const code = await runCoreCommand(["deploy", "builder"], { hooks, io: { stdout: () => {}, stderr: () => {} }, binaryName: "opa" });
    assert.equal(code, 0);
    assert.equal(opencodeCalls, 1);
    assert.equal(piCalls, 0);
  });
});

test("opa exposes an explicit default hook boundary for core-owned serve", () => {
  const hooks = createDefaultOpencodeHooks();
  assert.equal(typeof hooks.deploy, "function");
  assert.equal(hooks.serve, undefined);
});

test("opa planner daily modes resolve dynamic template variables", async () => {
  await withOpaEnv(async (root) => {
    writeFileSync(join(root, "teams", "planner.yaml"), `name: planner\ndescription: Planner\nobjective: Plan\nagents:\n  - name: team-manager\n    role: manage\ndeploy_modes:\n  - id: end\n    label: End\n    objective: teams/daily/modes/end.md\n`);
    mkdirSync(join(root, "teams", "daily", "modes"), { recursive: true });
    writeFileSync(join(root, "teams", "daily", "modes", "end.md"), "Write {{GATHER_REPORT}} and {{READY_MARKER}} under {{OUTPUT_DIR}}");
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stdout: string[] = [];
    const code = await runCoreCommand(["deploy", "planner", "--mode", "end", "--dry-run"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });
    assert.equal(code, 0);
    const deployId = stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
    assert.ok(deployId);
    const primer = readFileSync(join(root, "deployments", deployId, "primer.md"), "utf-8");
    assert.doesNotMatch(primer, /{{[A-Z_]+}}/);
    assert.match(primer, /agent-teams\/planner\/inbox\/\d{4}-\d{2}-\d{2}-end-gather\.md/);
  });
});

test("opa deploy includes repo memory docs in generated primer", async () => {
  await withOpaEnv(async (root) => {
    writeFileSync(join(root, "repo", "CLAUDE.md"), "# Repo Memory\nAlways follow repo-specific memory.\n");
    mkdirSync(join(root, "repo", ".claude"), { recursive: true });
    writeFileSync(join(root, "repo", ".claude", "CLAUDE.md"), "# Nested Memory\nUse nested Claude memory too.\n");
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stdout: string[] = [];
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--dry-run", "--repo", "pa-platform"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });
    assert.equal(code, 0);
    const deployId = stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
    assert.ok(deployId);
    const primer = readFileSync(join(root, "deployments", deployId, "primer.md"), "utf-8");
    assert.match(primer, /## Memory Docs/);
    // opencode loads CLAUDE.md/AGENTS.md natively — pointer mode lists paths without re-injecting full bodies.
    assert.match(primer, /<memory-doc path=.*CLAUDE\.md">/);
    assert.match(primer, /loaded natively by opencode/);
    assert.doesNotMatch(primer, /Always follow repo-specific memory/);
    assert.doesNotMatch(primer, /Use nested Claude memory too/);
  });
});

test("opa deploy evaluate-deployment generates evaluator primer section with read-only constraints", async () => {
  await withOpaEnv(async (root) => {
    appendRegistryEvent({ deployment_id: "d-target", team: "builder", event: "started", timestamp: "2026-05-10T09:00:00Z", ticket_id: "PAP-058", objective: "Build feature" });
    appendRegistryEvent({ deployment_id: "d-target", team: "builder", event: "completed", timestamp: "2026-05-10T09:05:00Z", status: "success" });
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stdout: string[] = [];
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--dry-run", "--evaluate-deployment", "d-target"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });
    assert.equal(code, 0);
    const deployId = stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
    assert.ok(deployId);
    const primer = readFileSync(join(root, "deployments", deployId, "primer.md"), "utf-8");
    assert.match(primer, /## Independent Evaluator Pass/);
    assert.match(primer, /Target deployment: d-target/);
    assert.match(primer, /Evaluator deployment: d-[a-f0-9]{6}/);
    assert.match(primer, /Read-only constraints: do not mutate tickets, docs, statuses, branches, or doc refs\./);
    assert.match(primer, /Evidence sources \(read-only\): objective, primer, activity, ticket state, doc refs, artifacts, session log, registry self-rating, registry status\./);
  });
});

test("opa evaluate uses evaluator team primer and output path", async () => {
  await withOpaEnv(async (root) => {
    writeFileSync(join(root, "teams", "evaluator.yaml"), [
      "name: evaluator",
      "description: Evaluator",
      "default_mode: deployment-review",
      "objective: Evaluate deployments",
      "agents:",
      "  - name: reviewer",
      "    role: Review deployments",
      "deploy_modes:",
      "  - id: deployment-review",
      "    label: Deployment Review",
      "    provider: openai",
      "    model: gpt-5.5",
    ].join("\n"));
    appendRegistryEvent({ deployment_id: "d-target", team: "builder", event: "started", timestamp: "2026-05-10T09:00:00Z", ticket_id: "PAP-058", objective: "Build feature" });
    appendRegistryEvent({ deployment_id: "d-target", team: "builder", event: "completed", timestamp: "2026-05-10T09:05:00Z", status: "success" });
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stdout: string[] = [];
    const code = await runCoreCommand(["evaluate", "--evaluate-deployment", "d-target", "--dry-run"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });
    assert.equal(code, 0);
    const deployId = stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
    assert.ok(deployId);
    const primer = readFileSync(join(root, "deployments", deployId, "primer.md"), "utf-8");
    assert.match(primer, /Team: evaluator/);
    assert.match(primer, /Mode: deployment-review/);
    assert.match(primer, /Output destination: agent-teams\/evaluator\/artifacts\/\d{4}-\d{2}-\d{2}-d-target-evaluator-report\.md/);
  });
});

test("opa deploy preserves absolute repo path in deployment context", async () => {
  await withOpaEnv(async (root) => {
    const repo = join(root, "repo");
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stdout: string[] = [];
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--dry-run", "--repo", repo], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });
    assert.equal(code, 0);
    const deployId = stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
    assert.ok(deployId);
    const primer = readFileSync(join(root, "deployments", deployId, "primer.md"), "utf-8");
    assert.match(primer, /<deployment-context>/);
    assert.match(primer, new RegExp(`repo_root: ${escapeRegExp(repo)}`));
    assert.doesNotMatch(primer, new RegExp(`${escapeRegExp(process.cwd())}.+${escapeRegExp(repo)}`));
  });
});

test("OPA foreground builders hold exact-root ownership through success, nonzero, timeout, signal, and launch failure", async () => {
  await withOpaEnv(async (root) => {
    writeBuilderTeamConfig(root);
    const repo = join(root, "repo");
    const leasePath = repositoryMutationLeasePath(repo);
    for (const exitCode of [0, 17, 124, 143]) {
      let spawns = 0;
      const base = createStubAdapter({ exitCode, ...(exitCode === 0 ? {} : { errorMessage: `terminal ${exitCode}` }) });
      const adapter: RuntimeAdapter = { ...base, spawn(opts) {
        spawns += 1;
        const inspection = inspectRepositoryMutationLease(repo);
        assert.equal(inspection.state, "live");
        assert.equal(inspection.lease?.deploymentId, opts.deployId);
        assert.equal(inspection.lease?.runtime, "opencode");
        assert.equal(opts.repositoryLease?.ownershipToken, inspection.lease?.ownershipToken);
        assert.equal(statSync(leasePath).mode & 0o777, 0o600);
        assert.ok(statSync(leasePath).size <= 64 * 1024);
        assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: repo, ownershipToken: "not-the-owner" }).status, "token-mismatch");
        return base.spawn(opts);
      } };
      const result = await deployWithOpencode({ team: "builder", mode: "implement", ticket: "PAP-174" }, adapter);
      assert.equal(spawns, 1);
      assert.equal(result.status, exitCode === 0 ? "success" : "failed");
      assert.equal(inspectRepositoryMutationLease(repo).state, "absent");
    }

    const base = createStubAdapter({ exitCode: 0 });
    const launchAdapter: RuntimeAdapter = { ...base, spawn() { throw new Error("launch failed"); } };
    const launchFailure = await deployWithOpencode({ team: "builder", mode: "implement", ticket: "PAP-174" }, launchAdapter);
    assert.equal(launchFailure.status, "failed");
    assert.match(launchFailure.reason ?? "", /launch failed/);
    assert.equal(inspectRepositoryMutationLease(repo).state, "absent");
  });
});

test("OPA dirty background rejects pre-spawn while nonAnalyst requirements consult bypasses status and lease admission", async () => {
  await withOpaEnv(async (root, gitState) => {
    writeBuilderTeamConfig(root);
    writeRequirementsTeamConfig(root);
    const repo = join(root, "repo");
    const leasePath = repositoryMutationLeasePath(repo);
    writeFileSync(join(repo, "dirty.txt"), "dirty\n");
    let builderSpawns = 0;
    const builderBase = createStubAdapter({ exitCode: 0 });
    const builderAdapter: RuntimeAdapter = { ...builderBase, spawn(opts) { builderSpawns += 1; return builderBase.spawn(opts); } };
    const rejected = await deployWithOpencode({ team: "builder", mode: "implement", ticket: "PAP-174", background: true }, builderAdapter);
    assert.equal(rejected.status, "failed");
    assert.match(rejected.reason ?? "", /state=dirty-background/);
    assert.ok((rejected.reason ?? "").length <= 2_000);
    assert.equal(builderSpawns, 0);
    assert.equal(existsSync(leasePath), false);

    writeFileSync(leasePath, "live evidence must remain byte-identical\n", { mode: 0o600 });
    const before = readFileSync(leasePath, "utf8");
    const commandOffset = gitState.readCommands().length;
    let requirementsSpawns = 0;
    const requirementsBase = createStubAdapter({ exitCode: 0 });
    const requirementsAdapter: RuntimeAdapter = { ...requirementsBase, spawn(opts) {
      requirementsSpawns += 1;
      assert.equal(opts.executionPlan?.repositoryAdmission.access, "read-only");
      assert.equal(opts.repositoryLease, undefined);
      return requirementsBase.spawn(opts);
    } };
    const launched = await deployWithOpencode({ team: "requirements", mode: "consult" }, requirementsAdapter);
    assert.equal(launched.status, "success", launched.reason);
    assert.equal(requirementsSpawns, 1);
    assert.equal(readFileSync(leasePath, "utf8"), before);
    assert.equal(gitState.readCommands().slice(commandOffset).some((args) => args[0] === "status"), false);
    assert.deepEqual(gitState.readOperations(), []);
  });
});

test("OPA re-reads clean-to-dirty state after planning before background or foreground spawn", async () => {
  await withOpaEnv(async (root) => {
    writeBuilderTeamConfig(root);
    const repo = join(root, "repo");
    const leasePath = repositoryMutationLeasePath(repo);
    let backgroundSpawns = 0;
    const backgroundBase = createStubAdapter({ exitCode: 0 });
    const backgroundAdapter: RuntimeAdapter = {
      ...backgroundBase,
      describeTools() {
        writeFileSync(join(repo, "arrived-after-plan.txt"), "dirty\n");
        return backgroundBase.describeTools();
      },
      spawn(opts) { backgroundSpawns += 1; return backgroundBase.spawn(opts); },
    };
    const background = await deployWithOpencode({ team: "builder", mode: "implement", ticket: "PAP-174", background: true }, backgroundAdapter);
    assert.equal(background.status, "failed");
    assert.match(background.reason ?? "", /state=dirty-background/);
    assert.equal(backgroundSpawns, 0);
    assert.equal(existsSync(leasePath), false);

    rmSync(join(repo, "arrived-after-plan.txt"));
    let foregroundSpawns = 0;
    const foregroundBase = createStubAdapter({ exitCode: 0 });
    const foregroundAdapter: RuntimeAdapter = {
      ...foregroundBase,
      describeTools() {
        writeFileSync(join(repo, "arrived-after-plan.txt"), "dirty\n");
        return foregroundBase.describeTools();
      },
      spawn(opts) {
        foregroundSpawns += 1;
        const snapshot = opts.executionPlan?.repositoryAdmission.gitSnapshot;
        const leaseSnapshot = inspectRepositoryMutationLease(repo).lease?.preLaunchGitSnapshot;
        const primer = readFileSync(opts.primerPath, "utf8");
        assert.equal(snapshot?.dirty, true);
        assert.equal(snapshot?.untrackedCount, 1);
        assert.deepEqual(snapshot, leaseSnapshot);
        assert.match(snapshot?.statusSummary ?? "", /arrived-after-plan\.txt/);
        assert.match(primer, /Mandatory Dirty Repository Intent Contract/);
        assert.match(primer, /Immediately before acting on approval, re-read the branch, HEAD, and full Git status/);
        assert.match(primer, /arrived-after-plan\.txt/);
        return foregroundBase.spawn(opts);
      },
    };
    const foreground = await deployWithOpencode({ team: "builder", mode: "implement", ticket: "PAP-174" }, foregroundAdapter);
    assert.equal(foreground.status, "success", foreground.reason);
    assert.equal(foregroundSpawns, 1);
    assert.equal(existsSync(leasePath), false);
  });
});

test("OPA dirty-to-changed branch, HEAD, and status drift stays consistent across plan, primer, and lease", async () => {
  await withOpaEnv(async (root) => {
    writeBuilderTeamConfig(root);
    const repo = join(root, "repo");
    writeFileSync(join(repo, "dirty-before-plan.txt"), "initial dirty\n");
    const initialHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    let finalHead = "";
    const base = createStubAdapter({ exitCode: 0 });
    const adapter: RuntimeAdapter = {
      ...base,
      describeTools() {
        execFileSync("git", ["checkout", "-b", "feature/post-plan-drift"], { cwd: repo, stdio: "ignore" });
        execFileSync("git", ["commit", "--allow-empty", "-m", "post-plan head drift"], { cwd: repo, stdio: "ignore" });
        writeFileSync(join(repo, "changed-after-plan.txt"), "changed dirty state\n");
        finalHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
        return base.describeTools();
      },
      spawn(opts) {
        const snapshot = opts.executionPlan?.repositoryAdmission.gitSnapshot;
        const leaseSnapshot = inspectRepositoryMutationLease(repo).lease?.preLaunchGitSnapshot;
        const primer = readFileSync(opts.primerPath, "utf8");
        assert.notEqual(finalHead, initialHead);
        assert.equal(snapshot?.branch, "feature/post-plan-drift");
        assert.equal(snapshot?.head, finalHead);
        assert.equal(snapshot?.untrackedCount, 2);
        assert.deepEqual(snapshot, leaseSnapshot);
        assert.match(snapshot?.statusSummary ?? "", /dirty-before-plan\.txt/);
        assert.match(snapshot?.statusSummary ?? "", /changed-after-plan\.txt/);
        assert.match(primer, new RegExp(`- HEAD: ${finalHead}`));
        assert.match(primer, /- Branch: feature\/post-plan-drift/);
        assert.match(primer, /changed-after-plan\.txt/);
        return base.spawn(opts);
      },
    };
    const result = await deployWithOpencode({ team: "builder", mode: "implement", ticket: "PAP-174" }, adapter);
    assert.equal(result.status, "success", result.reason);
    assert.equal(inspectRepositoryMutationLease(repo).state, "absent");
  });
});

test("OPA background launcher requires authenticated supervisor handoff and releases failed handoffs", async () => {
  await withOpaEnv(async (root) => {
    writeBuilderTeamConfig(root);
    const repo = join(root, "repo");
    let handedOffToken = "";
    const acceptedBase = createStubAdapter({ exitCode: 0 });
    const acceptedAdapter: RuntimeAdapter = { ...acceptedBase, spawn(opts) {
      handedOffToken = opts.repositoryLease?.ownershipToken ?? "";
      return { exitCode: 0, metadata: { pid: process.pid, repositoryLeaseTransferred: true } };
    } };
    const accepted = await deployWithOpencode({ team: "builder", mode: "implement", ticket: "PAP-174", background: true }, acceptedAdapter);
    assert.equal(accepted.status, "pending", accepted.reason);
    assert.equal(inspectRepositoryMutationLease(repo).lease?.ownershipToken, handedOffToken);
    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: repo, ownershipToken: handedOffToken }).status, "released");

    const rejectedBase = createStubAdapter({ exitCode: 0 });
    const rejectedAdapter: RuntimeAdapter = { ...rejectedBase, spawn() { return { exitCode: 0, metadata: { pid: process.pid } }; } };
    const rejected = await deployWithOpencode({ team: "builder", mode: "implement", ticket: "PAP-174", background: true }, rejectedAdapter);
    assert.equal(rejected.status, "failed");
    assert.match(rejected.reason ?? "", /did not authenticate repository ownership transfer/);
    assert.equal(inspectRepositoryMutationLease(repo).state, "absent");
  });
});

test("OpenCode key/path plans stay canonical and daily modes remain explicitly non-locking", async () => {
  await withOpaEnv(async (root, gitState) => {
    const repo = join(root, "repo");
    writeFileSync(join(repo, "CLAUDE.md"), "# Canonical memory\n");
    execFileSync("git", ["add", "CLAUDE.md"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "memory fixture"], { cwd: repo });
    const operationBaseline = gitState.readOperations().length;
    const observations: Array<{ opts: SpawnOpts; runtimeCwd: string; runtimePaRepo?: string; registryRepo?: string; primer: string }> = [];
    for (const requestedRepo of ["pa-platform", repo]) {
      let captured: SpawnOpts | undefined;
      let runtimeCwd = "";
      let runtimePaRepo: string | undefined;
      const adapter = new class extends OpencodeAdapter {
        override spawn(opts: SpawnOpts): Promise<SpawnResult> {
          captured = opts;
          return super.spawn(opts);
        }
      }({
        cwd: join(root, "adapter-local-cwd-must-not-win"),
        env: {},
        runBackgroundCommand: (_args, options) => {
          runtimeCwd = options.cwd;
          runtimePaRepo = options.env["PA_REPO"];
          return { pid: 4242 };
        },
      });
      const result = await deployWithOpencode({ team: "daily", mode: "plan", repo: requestedRepo, background: true }, adapter);
      assert.equal(result.status, "pending");
      assert.ok(captured?.executionPlan);
      const started = getDeploymentEvents(result.deploymentId!).find((event) => event.event === "started");
      observations.push({ opts: captured, runtimeCwd, runtimePaRepo, registryRepo: started?.repo, primer: readFileSync(captured.primerPath, "utf8") });
    }

    for (const { opts, runtimeCwd, runtimePaRepo, registryRepo, primer } of observations) {
      const plan = opts.executionPlan!;
      assert.equal(Object.isFrozen(plan), true);
      assert.equal(plan.repoKey, "pa-platform");
      assert.equal(plan.repoRoot, repo);
      assert.equal(plan.repositoryCwd, repo);
      assert.equal(plan.memoryDocumentRoot, repo);
      assert.equal(plan.environment.PA_REPO, repo);
      assert.equal(plan.userObjectiveOverride, undefined);
      assertNonLockingRepositoryAdmission(plan, primer);
      assert.equal(opts.env?.["PA_REPO"], repo);
      assert.equal(runtimeCwd, repo);
      assert.equal(runtimePaRepo, repo);
      assert.equal(registryRepo, repo);
      assert.equal(primer.match(/^## Additional Instructions$/gm)?.length, 1);
      assert.match(primer, /No user objective override was provided/);
      assert.match(primer, /^repo_key: pa-platform$/m);
      assert.match(primer, new RegExp(`^repo_root: ${escapeRegExp(repo)}$`, "m"));
      assert.match(primer, new RegExp(`^cwd: ${escapeRegExp(repo)}$`, "m"));
      assert.match(primer, new RegExp(`^  PA_REPO: ${escapeRegExp(repo)}$`, "m"));
      assert.match(primer, new RegExp(`<memory-doc path="${escapeRegExp(join(repo, "CLAUDE.md"))}">`));
    }
    assert.deepEqual(gitState.readOperations().slice(operationBaseline), []);
  });
});

test("PAP-162 OpenCode rejects invalid and ambiguous repository inputs before adapter spawn", async () => {
  await withOpaEnv(async (root) => {
    let spawns = 0;
    const base = createStubAdapter({ exitCode: 0 });
    const adapter: RuntimeAdapter = { ...base, spawn(opts) { spawns += 1; return base.spawn(opts); } };
    const invalid = await deployWithOpencode({ team: "daily", mode: "plan", repo: join(root, "missing") }, adapter);
    assert.equal(invalid.status, "failed");
    assert.match(invalid.reason ?? "", /registered project paths only/);
    assert.ok((invalid.reason ?? "").length <= 2000);

    const repo = join(root, "repo");
    const second = join(root, "registered-worktree");
    const ambiguous = join(root, "ambiguous-worktree");
    execFileSync("git", ["worktree", "add", "-b", "feature/registered-worktree", second], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["worktree", "add", "-b", "feature/ambiguous-worktree", ambiguous], { cwd: repo, stdio: "ignore" });
    writeFileSync(join(root, "config", "repos.yaml"), `repos:\n  first:\n    path: ${repo}\n  second:\n    path: ${second}\n`);
    const rejected = await deployWithOpencode({ team: "daily", mode: "plan", repo: ambiguous }, adapter);
    assert.equal(rejected.status, "failed");
    assert.match(rejected.reason ?? "", /linked Git working tree/);
    assert.ok((rejected.reason ?? "").length <= 2000);
    assert.equal(spawns, 0);

    writeFileSync(join(root, "config", "repos.yaml"), `repos:\n  pa-platform:\n    path: ${repo}\n`);
    const plans: SpawnOpts[] = [];
    const sameRootAdapter: RuntimeAdapter = {
      ...base,
      spawn(opts) {
        spawns += 1;
        plans.push(opts);
        return { exitCode: 0, metadata: { pid: process.pid } };
      },
    };
    const first = await deployWithOpencode({ team: "daily", mode: "plan", repo, background: true }, sameRootAdapter);
    const secondRun = await deployWithOpencode({ team: "daily", mode: "plan", repo, background: true }, sameRootAdapter);
    assert.equal(first.status, "pending", first.reason);
    assert.equal(secondRun.status, "pending", secondRun.reason);
    assert.equal(spawns, 2);
    assert.equal(plans.length, 2);
    for (const opts of plans) assertNonLockingRepositoryAdmission(opts.executionPlan!);
  });
});

test("opa deploy supports pa deploy compatibility flags", async () => {
  await withOpaEnv(async (root) => {
    const objectiveFile = join(root, "objective.md");
    writeFileSync(objectiveFile, "Ship multi-line\nobjective");
    const adapter = new OpencodeAdapter({ runBackgroundCommand: () => ({ pid: 4242, sessionId: "sess-openai" }) });

    const modesOut: string[] = [];
    assert.equal(await runCoreCommand(["deploy", "daily", "--list-modes"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => modesOut.push(line), stderr: () => {} } }), 0);
    assert.match(modesOut.join("\n"), /plan/);

    const validateOut: string[] = [];
    assert.equal(await runCoreCommand(["deploy", "daily", "--validate"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => validateOut.push(line), stderr: () => {} } }), 0);
    assert.match(validateOut.join("\n"), /Valid team config: daily/);

    const deployOut: string[] = [];
    assert.equal(await runCoreCommand(["deploy", "daily", "--mode", "plan", "--objective-file", objectiveFile, "--provider", "openai", "--team-model", "gpt-5.5-fast", "--background"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => deployOut.push(line), stderr: () => {} } }), 0);
    const deployment = queryDeploymentStatuses()[0]!;
    assert.equal(deployment.provider, "openai");
    assert.equal(deployment.models?.["team"], "openai/gpt-5.5-fast");
    assert.match(readFileSync(join(root, "deployments", deployment.deploy_id, "primer.md"), "utf-8"), /Ship multi-line\nobjective/);
  });
});

test("opa dry-run objective-file preserves markdown table, fenced code markers, and angle-bracket text", async () => {
  await withOpaEnv(async (root) => {
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const objectiveFile = join(root, "objective.md");
    const allowedObjective = [
      "# Objective",
      "",
      "| Item | Status |",
      "|---|---|",
      "| AC1 | pending |",
      "",
      "```md",
      "preserve backticks",
      "```",
      "",
      "Comparison checks: 2 < 3 and 5 > 4.",
      "",
    ].join("\n");
    writeFileSync(objectiveFile, allowedObjective);

    const allowedStdout: string[] = [];
    const allowedStderr: string[] = [];
    assert.equal(await runCoreCommand(["deploy", "daily", "--mode", "plan", "--objective-file", objectiveFile, "--dry-run"], {
      hooks: createOpencodeHooks(adapter),
      io: { stdout: (line) => allowedStdout.push(line), stderr: (line) => allowedStderr.push(line) },
    }), 0);
    assert.deepEqual(allowedStderr, []);
    const deployId = allowedStdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
    assert.ok(deployId);
    const primer = readFileSync(join(root, "deployments", deployId, "primer.md"), "utf-8");
    assert.match(primer, /\| Item \| Status \|/);
    assert.match(primer, /\|---\|---\|/);
    assert.match(primer, /```md/);
    assert.match(primer, /preserve backticks/);
    assert.match(primer, /Comparison checks: 2 < 3 and 5 > 4\./);

    // Check both the marker and payload without confusing ordinary deployment
    // IDs/timestamps (for example .123Z) with leaked sensitive input.
    writeFileSync(join(root, "config", "sensitive-patterns.yaml"), ["contents:", "  - 'FAKE_DRY_RUN_PRIVATE_[A-Z_]+'", ""].join("\n"));
    writeFileSync(objectiveFile, "contains FAKE_DRY_RUN_PRIVATE_UNIQUE_PRIVATE_PAYLOAD only");
    const blockedStdout: string[] = [];
    const blockedStderr: string[] = [];
    assert.equal(await runCoreCommand(["deploy", "daily", "--mode", "plan", "--objective-file", objectiveFile, "--dry-run"], {
      hooks: createOpencodeHooks(adapter),
      io: { stdout: (line) => blockedStdout.push(line), stderr: (line) => blockedStderr.push(line) },
    }), 1);
    assert.deepEqual(blockedStdout, []);
    assert.match(blockedStderr.join("\n"), /Blocked sensitive content input/);
    assert.doesNotMatch(blockedStderr.join("\n"), /FAKE_DRY_RUN_PRIVATE|UNIQUE_PRIVATE_PAYLOAD/);

    for (const file of [join(root, "deployments", deployId, "primer.md")]) {
      assert.doesNotMatch(readFileSync(file, "utf-8"), /FAKE_DRY_RUN_PRIVATE|UNIQUE_PRIVATE_PAYLOAD/);
    }
  });
});

test("opa foreground deploy passes the short wrapper prompt instead of the full primer body", async () => {
  await withOpaEnv(async (root) => {
    const bin = join(root, "bin");
    const argsPath = join(root, "opencode-args.json");
    mkdirSync(bin, { recursive: true });
    const opencode = join(bin, "opencode");
    writeFileSync(opencode, `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(process.env.OPA_ARGS_PATH, JSON.stringify(process.argv.slice(2)));
fs.appendFileSync(process.env.PA_ACTIVITY_LOG, JSON.stringify({ ts: "2026-07-06T00:00:00.000Z", deploy_id: process.env.PA_DEPLOYMENT_ID, agent: "ses_fg", event: "message.updated", data: { message: { role: "assistant" }, text: "fg ok" } }) + "\\n");
`, "utf-8");
    chmodSync(opencode, 0o755);
    const previousPath = process.env["PATH"];
    const previousArgsPath = process.env["OPA_ARGS_PATH"];
    process.env["PATH"] = `${bin}:${previousPath ?? ""}`;
    process.env["OPA_ARGS_PATH"] = argsPath;
    const stdout: string[] = [];
    try {
      const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--provider", "minimax"], { hooks: createOpencodeHooks(new OpencodeAdapter()), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });
      assert.equal(code, 0);
      const deployId = queryDeploymentStatuses()[0]!.deploy_id;
      const args = JSON.parse(readFileSync(argsPath, "utf-8")) as string[];
      const promptIdx = args.indexOf("--prompt");
      assert.ok(promptIdx >= 0, "expected --prompt flag in args");
      const promptValue = args[promptIdx + 1];
      const primerPath = join(root, "deployments", deployId, "primer.md");
      const expectedWrapper = buildPrimerLoadPrompt(primerPath);
      assert.equal(promptValue, expectedWrapper);
      assert.match(promptValue, new RegExp(escapeRegExp(primerPath)));
      const fullPrimer = readFileSync(primerPath, "utf-8");
      assert.ok(!args.includes(fullPrimer), "full primer body must not appear as an argument");
      for (const arg of args) {
        assert.ok(!arg.includes(fullPrimer), "no argument may contain the full primer body");
      }
    } finally {
      if (previousPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = previousPath;
      if (previousArgsPath === undefined) delete process.env["OPA_ARGS_PATH"];
      else process.env["OPA_ARGS_PATH"] = previousArgsPath;
    }
  });
});

test("opa streaming deploy passes the short wrapper prompt positionally instead of the full primer body", async () => {
  await withOpaEnv(async (root) => {
    let capturedArgs: string[] = [];
    const adapter = new OpencodeAdapter({
      runCommand: (args) => {
        capturedArgs = args;
        return { status: 0, stdout: "", stderr: "" };
      },
      runBackgroundCommand: () => { throw new Error("background should not run"); },
    });
    const primerPath = join(root, "deployments", "d-stream", "primer.md");
    mkdirSync(dirname(primerPath), { recursive: true });
    writeFileSync(primerPath, "# Full primer body\n\nA very long primer that would exceed ARG_MAX.\n");
    const result = await adapter.spawn({ primerPath, deployId: "d-stream", mode: "dry-run", model: "openai/gpt-5.5", timeoutMs: 1000, env: {} });
    assert.equal(result.exitCode, 0);
    const expectedWrapper = buildPrimerLoadPrompt(primerPath);
    const lastArg = capturedArgs.at(-1);
    assert.ok(lastArg, "expected at least one positional argument");
    assert.equal(lastArg, expectedWrapper);
    assert.match(lastArg, new RegExp(escapeRegExp(primerPath)));
    const fullPrimer = readFileSync(primerPath, "utf-8");
    assert.ok(!capturedArgs.includes(fullPrimer), "full primer body must not appear in args");
    for (const arg of capturedArgs) {
      assert.ok(!arg.includes(fullPrimer), "no argument may contain the full primer body");
    }
    assert.ok(!capturedArgs.includes("--prompt"), "streaming path must not pass --prompt");
    assert.ok(capturedArgs.includes("run"));
    assert.ok(capturedArgs.includes("json"));
  });
});

test("opa background deploy passes the short wrapper prompt positionally instead of the full primer body", async () => {
  await withOpaEnv(async (root) => {
    let capturedArgs: string[] = [];
    const adapter = new OpencodeAdapter({
      runCommand: () => { throw new Error("foreground should not run"); },
      runBackgroundCommand: (args) => {
        capturedArgs = args;
        return { pid: 4242, sessionId: "sess-bg" };
      },
    });
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--background", "--provider", "deepseek"], { hooks: createOpencodeHooks(adapter), io: { stdout: () => {}, stderr: () => {} } });
    assert.equal(code, 0);
    const deployId = queryDeploymentStatuses()[0]!.deploy_id;
    const primerPath = join(root, "deployments", deployId, "primer.md");
    const expectedWrapper = buildPrimerLoadPrompt(primerPath);
    const lastArg = capturedArgs.at(-1);
    assert.ok(lastArg, "expected at least one positional argument");
    assert.equal(lastArg, expectedWrapper);
    assert.match(lastArg, new RegExp(escapeRegExp(primerPath)));
    const fullPrimer = readFileSync(primerPath, "utf-8");
    assert.ok(!capturedArgs.includes(fullPrimer), "full primer body must not appear in args");
    for (const arg of capturedArgs) {
      assert.ok(!arg.includes(fullPrimer), "no argument may contain the full primer body");
    }
  });
});

test("opa default deploy opens opencode TUI with prompt", async () => {
  await withOpaEnv(async (root) => {
    const bin = join(root, "bin");
    const argsPath = join(root, "opencode-args.json");
    mkdirSync(bin, { recursive: true });
    const opencode = join(bin, "opencode");
    writeFileSync(opencode, `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(process.env.OPA_ARGS_PATH, JSON.stringify(process.argv.slice(2)));
fs.appendFileSync(process.env.PA_ACTIVITY_LOG, JSON.stringify({ ts: "2026-04-26T00:00:00.000Z", deploy_id: process.env.PA_DEPLOYMENT_ID, agent: "ses_tui", event: "message.updated", data: { message: { role: "assistant" }, text: "default visible text" } }) + "\\n");
fs.appendFileSync(process.env.PA_ACTIVITY_LOG, JSON.stringify({ ts: "2026-04-26T00:00:01.000Z", deploy_id: process.env.PA_DEPLOYMENT_ID, agent: "ses_tui", event: "message.part.updated", data: { part: { type: "thinking", thinking: "default reasoning" } } }) + "\\n");
`, "utf-8");
    chmodSync(opencode, 0o755);
    const previousPath = process.env["PATH"];
    const previousArgsPath = process.env["OPA_ARGS_PATH"];
    process.env["PATH"] = `${bin}:${previousPath ?? ""}`;
    process.env["OPA_ARGS_PATH"] = argsPath;
    const stdout: string[] = [];
    try {
      const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--provider", "minimax", "--ticket", "PAP-002"], { hooks: createOpencodeHooks(new OpencodeAdapter()), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });
      assert.equal(code, 0);
      assert.match(stdout.join("\n"), /Deployment completed: d-[a-f0-9]{6}/);
      const args = JSON.parse(readFileSync(argsPath, "utf-8")) as string[];
      assert.equal(args[0], "-m");
      assert.ok(!args.includes("run"));
      assert.ok(!args.includes("--dangerously-skip-permissions"));
      assert.ok(!args.includes("--format"));
      assert.ok(args.includes("--prompt"));
      const deployments = queryDeploymentStatuses();
      assert.equal(deployments.length, 1);
      assert.equal(deployments[0]?.runtime, "opencode");
      assert.equal(deployments[0]?.provider, "minimax");
      const deployId = deployments[0]!.deploy_id;
      assert.equal(existsSync(join(root, "deployments", deployId, "session-id-opencode.txt")), false);
      assert.equal(existsSync(join(root, "deployments", deployId, "opencode-output.jsonl")), false);
      const activity = readActivityEvents(join(root, "deployments", deployId, "activity.jsonl"));
      assert.ok(activity.some((event) => event.kind === "text" && /default visible text/.test(event.body)));
      assert.ok(activity.some((event) => event.kind === "thinking" && /default reasoning/.test(event.body)));
    } finally {
      if (previousPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = previousPath;
      if (previousArgsPath === undefined) delete process.env["OPA_ARGS_PATH"];
      else process.env["OPA_ARGS_PATH"] = previousArgsPath;
    }
  });
});

test("opa deploy rejects removed TUI flags", async () => {
  await withOpaEnv(async () => {
    for (const removedFlag of ["--direct", "--interactive"]) {
      const stderr: string[] = [];
      const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", removedFlag], { hooks: createOpencodeHooks(new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } })), io: { stdout: () => {}, stderr: (line) => stderr.push(line) } });
      assert.equal(code, 1);
      assert.match(stderr.join("\n"), new RegExp(`${removedFlag} was removed`));
      assert.match(stderr.join("\n"), /Foreground TUI is now the default/);
    }
  });
});

test("opa deploy rejects mutually exclusive background and dry-run flags", async () => {
  await withOpaEnv(async () => {
    const stderr: string[] = [];
    const code = await runCoreCommand(["deploy", "daily", "--background", "--dry-run"], { hooks: createOpencodeHooks(new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } })), io: { stdout: () => {}, stderr: (line) => stderr.push(line) } });
    assert.equal(code, 1);
    assert.match(stderr.join("\n"), /mutually exclusive/);
  });
});

test("opa deploy hard-fails when require_ticket mode is selected and no ticket id is resolvable (AC1)", async () => {
  await withOpaEnv(async (root) => {
    writeBuilderTeamConfig(root);
    delete process.env["PA_TICKET_ID"];
    const stderr: string[] = [];
    const code = await runCoreCommand(["deploy", "builder", "--mode", "implement", "--dry-run"], { hooks: createOpencodeHooks(new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } })), io: { stdout: () => {}, stderr: (line) => stderr.push(line) } });
    assert.equal(code, 1);
    assert.match(stderr.join("\n"), /Hard block: no resolvable ticket id/);
    assert.match(stderr.join("\n"), /Provide --ticket <id> or set PA_TICKET_ID/);
    assert.equal(queryDeploymentStatuses().length, 0);
  });
});

test("opa deploy proceeds when require_ticket is false and no ticket id is resolvable (AC2)", async () => {
  await withOpaEnv(async (root) => {
    writeFileSync(join(root, "teams", "flex.yaml"), [
      "name: flex",
      "description: Flex",
      "default_mode: optional",
      "objective: Flex",
      "agents:",
      "  - name: flex-agent",
      "    role: flex",
      "deploy_modes:",
      "  - id: optional",
      "    label: Optional",
      "    mode_type: work",
      "    provider: openai",
      "    model: gpt-5.5",
      "    require_ticket: false",
    ].join("\n"));
    delete process.env["PA_TICKET_ID"];
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stdout: string[] = [];
    const code = await runCoreCommand(["deploy", "flex", "--mode", "optional", "--dry-run"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });
    assert.equal(code, 0);
    const deployId = stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
    assert.ok(deployId);
    assert.ok(existsSync(join(root, "deployments", deployId, "primer.md")));
  });
});

test("opa deploy builder --mode implement hard-fails without --ticket (AC3)", async () => {
  await withOpaEnv(async (root) => {
    writeBuilderTeamConfig(root);
    delete process.env["PA_TICKET_ID"];
    const stderr: string[] = [];
    const code = await runCoreCommand(["deploy", "builder", "--mode", "implement", "--dry-run"], { hooks: createOpencodeHooks(new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } })), io: { stdout: () => {}, stderr: (line) => stderr.push(line) } });
    assert.equal(code, 1);
    assert.match(stderr.join("\n"), /Hard block: no resolvable ticket id/);
    assert.equal(queryDeploymentStatuses().length, 0);
  });
});

test("opa deploy builder --mode orchestrator hard-fails without --ticket (AC4)", async () => {
  await withOpaEnv(async (root) => {
    writeBuilderTeamConfig(root);
    delete process.env["PA_TICKET_ID"];
    const stderr: string[] = [];
    const code = await runCoreCommand(["deploy", "builder", "--mode", "orchestrator", "--dry-run"], { hooks: createOpencodeHooks(new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } })), io: { stdout: () => {}, stderr: (line) => stderr.push(line) } });
    assert.equal(code, 1);
    assert.match(stderr.join("\n"), /Hard block: no resolvable ticket id/);
    assert.equal(queryDeploymentStatuses().length, 0);
  });
});

test("opa deploy requirements --mode analyze succeeds without --ticket (AC5)", async () => {
  await withOpaEnv(async (root) => {
    writeRequirementsTeamConfig(root);
    delete process.env["PA_TICKET_ID"];
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stdout: string[] = [];
    const code = await runCoreCommand(["deploy", "requirements", "--mode", "analyze", "--dry-run"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });
    assert.equal(code, 0);
    const deployId = stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
    assert.ok(deployId);
    assert.ok(existsSync(join(root, "deployments", deployId, "primer.md")));
  });
});

test("opa deploy proceeds when require_ticket is true and a valid --ticket is provided (AC6)", async () => {
  await withOpaEnv(async (root) => {
    writeBuilderTeamConfig(root);
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stdout: string[] = [];
    const code = await runCoreCommand(["deploy", "builder", "--mode", "implement", "--dry-run", "--ticket", "PAP-200"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });
    assert.equal(code, 0);
    const deployId = stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
    assert.ok(deployId);
    const primer = readFileSync(join(root, "deployments", deployId, "primer.md"), "utf-8");
    assert.match(primer, /ticket_id: PAP-200/);
  });
});

test("opa deploy treats absent require_ticket field as ticket-optional (FR6 conservative fallback)", async () => {
  await withOpaEnv(async (root) => {
    writeFileSync(join(root, "teams", "bare.yaml"), [
      "name: bare",
      "description: Bare",
      "default_mode: plain",
      "objective: Bare",
      "agents:",
      "  - name: bare-agent",
      "    role: bare",
      "deploy_modes:",
      "  - id: plain",
      "    label: Plain",
      "    mode_type: work",
      "    provider: openai",
      "    model: gpt-5.5",
    ].join("\n"));
    delete process.env["PA_TICKET_ID"];
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stdout: string[] = [];
    const code = await runCoreCommand(["deploy", "bare", "--mode", "plain", "--dry-run"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });
    assert.equal(code, 0);
    const deployId = stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
    assert.ok(deployId);
    assert.ok(existsSync(join(root, "deployments", deployId, "primer.md")));
  });
});

test("opa deploy treats unresolved mode as ticket-optional (FR6 no-mode fallback)", async () => {
  await withOpaEnv(async (root) => {
    writeFileSync(join(root, "teams", "nomode.yaml"), [
      "name: nomode",
      "description: NoMode",
      "objective: NoMode",
      "agents:",
      "  - name: nomode-agent",
      "    role: nomode",
    ].join("\n"));
    delete process.env["PA_TICKET_ID"];
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stdout: string[] = [];
    const code = await runCoreCommand(["deploy", "nomode", "--dry-run"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });
    assert.equal(code, 0);
    const deployId = stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
    assert.ok(deployId);
    assert.ok(existsSync(join(root, "deployments", deployId, "primer.md")));
  });
});

test("opa background deploy records running registry state and pid", async () => {
  await withOpaEnv(async (root) => {
    let seenArgs: string[] = [];
    const adapter = new OpencodeAdapter({
      runCommand: () => { throw new Error("foreground should not run"); },
      runBackgroundCommand: (args) => {
        seenArgs = args;
        return { pid: 4242, sessionId: "sess-bg" };
      },
    });
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--background", "--provider", "minimax"], { hooks: createOpencodeHooks(adapter), io: { stdout: () => {}, stderr: () => {} } });
    assert.equal(code, 0);
    assert.ok(seenArgs.includes("--format"));
    assert.ok(seenArgs.includes("json"));
    assert.ok(!seenArgs.includes("--print-logs"));
    const deployment = queryDeploymentStatuses()[0]!;
    assert.equal(deployment.status, "running");
    assert.equal(deployment.pid, 4242);
    assert.equal(deployment.effective_timeout_seconds, 3600);
    assert.equal(readFileSync(join(root, "deployments", deployment.deploy_id, "session-id-opencode.txt"), "utf-8"), "sess-bg");
  });
});

test("opa background deploy uses noninteractive opencode args for permission-safe execution", async () => {
  await withOpaEnv(async () => {
    let seenArgs: string[] = [];
    const adapter = new OpencodeAdapter({
      runCommand: () => { throw new Error("foreground should not run"); },
      runBackgroundCommand: (args) => {
        seenArgs = args;
        return { pid: 5151 };
      },
    });
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--background", "--provider", "deepseek"], { hooks: createOpencodeHooks(adapter), io: { stdout: () => {}, stderr: () => {} } });
    assert.equal(code, 0);
    assert.deepEqual(seenArgs.slice(0, 4), ["run", "-m", "deepseek/deepseek-v4-pro", "--dangerously-skip-permissions"]);
    assert.ok(seenArgs.includes("--format"));
    assert.ok(seenArgs.includes("json"));
    assert.ok(!seenArgs.includes("--prompt"));
  });
});

test("opa status activity surfaces unresolved permission.asked evidence from fake background activity", async () => {
  await withOpaEnv(async (root) => {
    const adapter = new OpencodeAdapter({
      runCommand: () => { throw new Error("foreground should not run"); },
      runBackgroundCommand: () => ({ pid: 4242 }),
    });
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--background", "--provider", "openai"], { hooks: createOpencodeHooks(adapter), io: { stdout: () => {}, stderr: () => {} } });
    assert.equal(code, 0);
    const deployment = queryDeploymentStatuses()[0]!;
    const activityPath = join(root, "deployments", deployment.deploy_id, "activity.jsonl");
    writeFileSync(activityPath, [
      JSON.stringify({ ts: 1714000000000, deploy_id: deployment.deploy_id, agent: "opencode", event: "permission.asked", data: { permission: "external_directory", message: "Allow read?" } }),
      JSON.stringify({ ts: 1714000001000, deploy_id: deployment.deploy_id, agent: "opencode", event: "session.idle", data: { status: "idle" } }),
    ].join("\n") + "\n", "utf-8");

    const activityOut: string[] = [];
    assert.equal(await runCoreCommand(["status", deployment.deploy_id, "--activity"], { io: { stdout: (line) => activityOut.push(line), stderr: () => {} } }), 0);
    const rendered = activityOut.join("\n");
    assert.match(rendered, /permission\.asked/);
    assert.match(rendered, /external_directory/);
    assert.doesNotMatch(rendered, /permission\.replied/);
  });
});

test("OpenCode foreground spawn and resume ignore legacy timeoutMs even with PID supervision", async () => {
  const root = mkdtempSync(join(tmpdir(), "opa-unlimited-")), bin = join(root, "bin"), primer = join(root, "primer.md");
  mkdirSync(bin); writeFileSync(primer, "fixture");
  const executable = join(bin, "opencode"); writeFileSync(executable, "#!/bin/sh\nsleep 0.05\nexit 0\n"); chmodSync(executable, 0o755);
  const adapter = new OpencodeAdapter({ cwd: root, env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, PA_AI_USAGE_HOME: root } });
  let pidCount = 0;
  const previousRegistry = process.env.PA_REGISTRY_DB, previousHome = process.env.PA_AI_USAGE_HOME;
  closeDb(); process.env.PA_REGISTRY_DB = join(root, "registry.db"); process.env.PA_AI_USAGE_HOME = root;
  mkdirSync(join(root, "deployments", "d-334abc"), { recursive: true });
  writeFileSync(join(root, "deployments", "d-334abc", "session-id-opencode.txt"), "existing-session", { mode: 0o600 });
  appendRegistryEvent({ deployment_id: "d-334abc", team: "daily", mode: "plan", runtime: "opencode", event: "started", timestamp: "2026-11-24T00:00:00Z" });
  closeDb();
  try {
    const opts = { primerPath: primer, deployId: "d-unlimited", mode: "foreground" as const, timeoutMs: 1, onPid: (pid: number) => { assert.ok(pid > 0); pidCount++; } };
    assert.equal((await adapter.spawn(opts)).exitCode, 0);
    assert.equal((await adapter.resume({ ...opts, sessionId: "existing-session", resumedFromDeploymentId: "d-334abc" })).exitCode, 0);
    assert.equal(pidCount, 2);
  } finally { closeDb(); restore("PA_REGISTRY_DB", previousRegistry); restore("PA_AI_USAGE_HOME", previousHome); rmSync(root, { recursive: true, force: true }); }
});

test("OpenCode launch and resume routes never forward deployment deadlines", async () => {
  await withOpaEnv(async () => {
    const captured: SpawnOpts[] = [], adapter = createStubAdapter({ exitCode: 0 }), spawn = adapter.spawn.bind(adapter), resume = adapter.resume.bind(adapter);
    adapter.spawn = opts => { captured.push(opts); return spawn(opts); };
    adapter.resume = opts => { assert.ok(opts.resumedFromDeploymentId); captured.push(opts); return resume(opts); };
    for (const background of [false, true]) {
      const base = { team: "daily", mode: "plan", provider: "openai", timeout: 60, background };
      const initial = await deployWithOpencode(base, adapter);
      assert.equal(initial.status, background ? "pending" : "success", initial.reason);
      const continued = await deployWithOpencode({ ...base, resume: initial.deploymentId }, adapter);
      assert.equal(continued.status, background ? "pending" : "success", continued.reason);
      const evaluator = await deployWithOpencode({ ...base, evaluateDeployment: "d-abcdef" }, adapter);
      assert.equal(evaluator.status, background ? "pending" : "success", evaluator.reason);
    }
    assert.equal(captured.length, 6);
    assert.ok(captured.every(opts => !Object.hasOwn(opts, "timeoutMs")));
  });
});

test("opa foreground deploy records flag effective timeout metadata", async () => {
  await withOpaEnv(async () => {
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--provider", "minimax", "--timeout", "1200"], { hooks: createOpencodeHooks(createStubAdapter({ exitCode: 0 })), io: { stdout: () => {}, stderr: () => {} } });
    assert.equal(code, 0);
    const deployment = queryDeploymentStatuses()[0]!;
    assert.equal(deployment.status, "success");
    assert.equal(deployment.effective_timeout_seconds, 1200);
    const statusOut: string[] = [];
    assert.equal(await runCoreCommand(["status", deployment.deploy_id], { io: { stdout: (line) => statusOut.push(line), stderr: () => {} } }), 0);
    assert.match(statusOut.join("\n"), /Timeout metadata: 1200s \(not a deployment runtime limit\)/);
  });
});

test("opa deploy timeout flag takes precedence over PA_MAX_RUNTIME", async () => {
  await withOpaEnv(async () => {
    process.env["PA_MAX_RUNTIME"] = "2400";
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--provider", "minimax", "--timeout", "1200"], { hooks: createOpencodeHooks(createStubAdapter({ exitCode: 0 })), io: { stdout: () => {}, stderr: () => {} } });
    assert.equal(code, 0);
    const deployment = queryDeploymentStatuses()[0]!;
    assert.equal(deployment.status, "success");
    assert.equal(deployment.effective_timeout_seconds, 1200);
  });
});

test("opa deploy rejects invalid PA_MAX_RUNTIME before spawning opencode", async () => {
  await withOpaEnv(async () => {
    for (const value of ["abc", "", "0", "-1", "60.000000000000000001", "9007199254740992"]) {
      process.env["PA_MAX_RUNTIME"] = value;
      let spawned = false;
      const stderr: string[] = [];
      const adapter = new OpencodeAdapter({
        runCommand: () => { spawned = true; return { exitCode: 0 }; },
        runBackgroundCommand: () => { spawned = true; return { pid: 4242 }; },
      });

      const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--provider", "minimax"], { hooks: createOpencodeHooks(adapter), io: { stdout: () => {}, stderr: (line) => stderr.push(line) } });
      assert.equal(code, 1);
      assert.equal(spawned, false);
      assert.match(stderr.join("\n"), /Deployment not started: invalid planning budget.*Source: Inherited PA_MAX_RUNTIME/s);
      assert.equal(queryDeploymentStatuses().length, 0);
    }
  });
});

test("OPA selects configured mode budget and keeps foreground/background child environments isolated", async () => {
  await withOpaEnv(async (root, gitState) => {
    writeFileSync(join(root, "teams", "planning.yaml"), "name: planning\ntimeout: 10800\ndefault_mode: plan\ndeploy_modes:\n  - { id: plan, timeout: 86400 }\n");
    process.env.PA_MAX_RUNTIME = "7200";
    const fixture = join(gitState.binDir, "opencode");
    writeFileSync(fixture, '#!/bin/sh\nif [ "$PA_MAX_RUNTIME" = 1 ]; then sleep 1.1; fi\nprintf "%s\\n" "$PA_MAX_RUNTIME" >> "$PWD/seen-budget"\n', { mode: 0o755 });
    const seen = join(root, "repo", "seen-budget");
    const adapter = new OpencodeAdapter({
      runBackgroundCommand: (_args, { env }) => { writeFileSync(seen, `${env.PA_MAX_RUNTIME}\n`, { flag: "a" }); return { pid: 4242 }; },
    });
    for (const [patch, seconds] of [[{}, 86400], [{ timeout: 1 }, 1], [{ background: true, timeout: Number.MAX_SAFE_INTEGER }, Number.MAX_SAFE_INTEGER]] as const) {
      const result = await deployWithOpencode({ team: "planning", provider: "minimax", ...patch }, adapter);
      assert.notEqual(result.status, "failed", result.reason);
      const row = queryDeploymentStatuses().find(deployment => deployment.deploy_id === result.deploymentId)!;
      assert.equal(row.effective_timeout_seconds, seconds);
      const primer = readFileSync(join(root, "deployments", row.deploy_id, "primer.md"), "utf8");
      assert.match(primer, new RegExp(`^timeout_seconds: ${seconds}$`, "m"));
      assert.match(primer, new RegExp(`^  PA_MAX_RUNTIME: ${seconds}$`, "m"));
    }
    assert.equal(readFileSync(seen, "utf8"), "86400\n1\n9007199254740991\n");
    assert.equal(process.env.PA_MAX_RUNTIME, "7200");
  });
});

test("opa background deploy records PA_MAX_RUNTIME effective timeout metadata", async () => {
  await withOpaEnv(async () => {
    process.env["PA_MAX_RUNTIME"] = "2400";
    const adapter = new OpencodeAdapter({
      runCommand: () => { throw new Error("foreground should not run"); },
      runBackgroundCommand: () => ({ pid: 4242 }),
    });
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--background", "--provider", "openai"], { hooks: createOpencodeHooks(adapter), io: { stdout: () => {}, stderr: () => {} } });
    assert.equal(code, 0);
    const deployment = queryDeploymentStatuses()[0]!;
    assert.equal(deployment.status, "running");
    assert.equal(deployment.provider, "openai");
    assert.equal(deployment.effective_timeout_seconds, 2400);
  });
});

test("opencode JSONL maps to useful live activity events", () => {
  const event = opencodeJsonToActivityEvent({
    type: "tool_use",
    timestamp: 1777213840082,
    sessionID: "ses_235d0458fffehW7IAqiVTw5ZJn",
    part: { type: "tool", tool: "task", state: { status: "completed", input: { description: "Gather today's session logs" }, output: "done" } },
  }, "d-live");

  assert.equal(event.deployId, "d-live");
  assert.equal(event.timestamp, "2026-04-26T14:30:40.082Z");
  assert.equal(event.source, "ses_235d");
  assert.equal(event.kind, "tool_result");
  assert.equal(event.partType, "tool");
  assert.match(event.body, /task completed Gather today's session logs/);
});

test("opencode JSONL masks and truncates stream activity bodies", () => {
  const longSecretText = `Bearer abc123 ${"x".repeat(700)}`;
  const event = opencodeJsonToActivityEvent({
    type: "reasoning",
    timestamp: 1777213840082,
    part: { type: "reasoning", thinking: longSecretText },
  }, "d-live");

  assert.equal(event.kind, "thinking");
  assert.match(event.body, /\[REDACTED\]/);
  assert.equal(event.body.includes("abc123"), false);
  assert.ok(event.body.length <= 500);
});

test("opencode JSONL maps step and tool result stream events", () => {
  const stepStart = opencodeJsonToActivityEvent({ type: "step_start", message: "step 1" }, "d-live");
  const stepFinish = opencodeJsonToActivityEvent({ type: "step_finish", message: "done" }, "d-live");
  const failedTool = opencodeJsonToActivityEvent({ type: "tool_use", part: { type: "tool", tool: "bash", state: { status: "failed", input: { command: "exit 1" } } } }, "d-live");

  assert.equal(stepStart.kind, "text");
  assert.equal(stepStart.body, "step 1");
  assert.equal(stepFinish.kind, "text");
  assert.equal(stepFinish.body, "done");
  assert.equal(failedTool.kind, "error");
  assert.match(failedTool.body, /bash failed exit 1/);
});

test("opencode activity writer appends split JSONL chunks", () => {
  const root = mkdtempSync(join(tmpdir(), "opa-activity-"));
  try {
    const activityPath = join(root, "activity.jsonl");
    const writer = createOpencodeActivityWriter("d-live", activityPath);
    const line = JSON.stringify({ type: "text", timestamp: 1777213628268, sessionID: "ses_235d0458fffehW7IAqiVTw5ZJn", part: { type: "text", text: "hello" } });
    writer.write(line.slice(0, 20));
    writer.write(line.slice(20) + "\n");
    writer.flush();

    const rows = readFileSync(activityPath, "utf-8").trim().split("\n").map((row) => JSON.parse(row) as Record<string, unknown>);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.["kind"], "text");
    assert.equal(rows[0]?.["partType"], "text");
    assert.equal(rows[0]?.["source"], "ses_235d");
    assert.equal(rows[0]?.["body"], "hello");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("opa foreground success preserves live activity and performs no Git state operation", async () => {
  await withOpaEnv(async (root, gitState) => {
    const adapter = createStubAdapter({ exitCode: 0, preSeedPluginLines: 5 });
    const stdout: string[] = [];
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--provider", "minimax"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });
    assert.equal(code, 0);
    const deployId = queryDeploymentStatuses()[0]?.deploy_id;
    assert.ok(deployId);
    const activityPath = join(root, "deployments", deployId, "activity.jsonl");
    const raw = readFileSync(activityPath, "utf-8");
    const lines = raw.trim().split("\n");
    assert.ok(lines.length >= 6, `expected ≥ 6 lines, got ${lines.length}`);
    for (let i = 0; i < 5; i++) {
      assert.equal(lines[i], JSON.stringify({ ts: 1714000000000 + i, deploy_id: deployId, agent: "opencode", event: i === 0 ? "session_started" : "tool_call", data: { idx: i } }));
    }
    // CQ-2: a best-effort session registration failure event may be appended
    // after the terminal event (the test harness has no /api/sessions route).
    // Find the terminal event by content rather than assuming it is last.
    const terminalLine = lines.find((l) => {
      try {
        const row = JSON.parse(l) as Record<string, unknown>;
        return row["kind"] === "text" && /opencode exited with code 0/.test(String(row["body"]));
      } catch {
        return false;
      }
    });
    assert.ok(terminalLine, "expected a terminal 'opencode exited with code 0' event");
    const terminal = JSON.parse(terminalLine!) as Record<string, unknown>;
    assert.equal(terminal["kind"], "text");
    assert.match(String(terminal["body"]), /opencode exited with code 0/);
    assert.deepEqual(gitState.readOperations(), []);
  });
});

test("opa deploy emits error event on non-zero exit", async () => {
  await withOpaEnv(async (root) => {
    const adapter = createStubAdapter({ exitCode: 1, errorMessage: "boom: model auth failed" });
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--provider", "minimax"], { hooks: createOpencodeHooks(adapter), io: { stdout: () => {}, stderr: () => {} } });
    assert.notEqual(code, 0);
    const deployId = queryDeploymentStatuses()[0]?.deploy_id;
    assert.ok(deployId);
    const activityPath = join(root, "deployments", deployId, "activity.jsonl");
    const lines = readFileSync(activityPath, "utf-8").trim().split("\n");
    const terminal = JSON.parse(lines.at(-1)!) as Record<string, unknown>;
    assert.equal(terminal["kind"], "error");
    assert.match(String(terminal["body"]), /opencode exited with code 1/);
    assert.match(String(terminal["body"]), /boom: model auth failed/);
  });
});

test("opa installs runtime hooks inside the registered checkout without process isolation", async () => {
  await withOpaEnv(async (root) => {
    const repo = join(root, "repo");
    const adapter = new OpencodeAdapter({ env: { HOME: repo } });
    const deploymentDir = join(root, "deployments", "d-hooks");
    adapter.installHooks(deploymentDir, { deploymentId: "d-hooks", deploymentDir, activityLogPath: join(deploymentDir, "activity.jsonl") });
    assert.equal(existsSync(join(repo, ".config", "opencode", "plugins", "pa-safety-activity.js")), true);
  });
});

test("opa deploy registry summary includes exit code on failure", async () => {
  await withOpaEnv(async () => {
    const adapter = createStubAdapter({ exitCode: 1, errorMessage: "boom: model auth failed" });
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--provider", "minimax"], { hooks: createOpencodeHooks(adapter), io: { stdout: () => {}, stderr: () => {} } });
    assert.notEqual(code, 0);
    const deployment = queryDeploymentStatuses()[0]!;
    assert.equal(deployment.status, "failed");
    assert.match(deployment.summary ?? "", /exit 1/);
    assert.match(deployment.summary ?? "", /boom: model auth failed/);
  });
});

test("opa background supervisor transfers repository ownership and releases it after terminal finalization", async () => {
  await withOpaEnv(async (root, gitState) => {
    const deploymentId = "d-334004";
    const deployDir = join(root, "deployments", deploymentId);
    const repo = join(root, "repo");
    const bin = join(root, "runtime-bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "opencode"), "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(join(bin, "opencode"), 0o755);
    appendRegistryEvent({ deployment_id: deploymentId, team: "builder", event: "started", timestamp: new Date().toISOString(), runtime: "opencode" });
    const snapshot = { branch: "develop", head: "a".repeat(40), stagedCount: 0, unstagedCount: 0, untrackedCount: 0, dirty: false, statusSummary: "" } as const;
    const acquired = acquireRepositoryMutationLease({ canonicalRepoKey: "pa-platform", canonicalRepoRoot: repo, deploymentId, deploymentDirectory: deployDir, runtime: "opencode", mode: "implement", gitSnapshot: snapshot });
    assert.equal(acquired.status, "acquired");
    if (acquired.status !== "acquired") return;
    const configPath = join(deployDir, "background.json");
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      args: [], cwd: repo, env: { PATH: `${bin}:${process.env["PATH"] ?? ""}` },
      logFile: join(deployDir, "opencode.log"), deploymentId, team: "builder",
      sessionFileName: "session-id-opencode.txt", ownershipToken: "test-token",
      ownershipPath: join(deployDir, "background-ownership.json"),
      repositoryLease: { canonicalRepoRoot: repo, ownershipToken: acquired.lease.ownershipToken },
    }));
    await runBackgroundEntry(configPath);
    assert.equal(queryDeploymentStatuses()[0]?.status, "success");
    assert.equal(inspectRepositoryMutationLease(repo).state, "absent");
    assert.deepEqual(gitState.readOperations(), []);
  });
});

test("opa foreground failure preserves runtime diagnostics and performs no Git state operation", async () => {
  await withOpaEnv(async (root, gitState) => {
    writeBuilderTeamConfig(root);
    const adapter = createStubAdapter({ exitCode: 1, errorMessage: "runtime failed" });
    adapter.spawn = (opts) => {
      writeFileSync(join(opts.executionPlan!.repoRoot, "preserve.txt"), "dirty\n");
      return { exitCode: 1, errorMessage: "runtime failed" };
    };
    const stderr: string[] = [];
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "implement", "--ticket", "PAP-200"], { hooks: createOpencodeHooks(adapter), io: { stdout: () => {}, stderr: (line) => stderr.push(line) } }), 1);
    assert.match(stderr.join("\n"), /runtime failed/i);
    assert.equal(existsSync(join(root, "repo", "preserve.txt")), true);
    assert.deepEqual(gitState.readOperations(), []);
  });
});

test("opa foreground deploy keeps existing completed marker authoritative", async () => {
  await withOpaEnv(async () => {
    const adapter = createStubAdapter({ exitCode: 0 });
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--provider", "minimax"], { hooks: createOpencodeHooks(adapter), io: { stdout: () => {}, stderr: () => {} } });
    assert.equal(code, 0);
    const deploymentId = queryDeploymentStatuses()[0]?.deploy_id;
    assert.ok(deploymentId);
    const terminalEvents = getDeploymentEvents(deploymentId).filter((event) => event.event === "completed" || event.event === "crashed");
    assert.equal(terminalEvents.length, 1);
    assert.equal(terminalEvents[0]?.event, "completed");
    assert.equal(terminalEvents[0]?.fallback, false);
  });
});

test("opa foreground deploy keeps existing crashed marker authoritative", async () => {
  await withOpaEnv(async () => {
    const adapter: RuntimeAdapter = {
      name: "opencode",
      defaultModel: "stub/model",
      sessionFileName: "session-id-opencode.txt",
      installHooks() {},
      spawn() {
        throw new Error("spawn exploded");
      },
      resume() {
        throw new Error("spawn exploded");
      },
      extractActivity() {
        return [];
      },
      describeTools() {
        return { runtime: "opencode", markdown: "stub" };
      },
    };
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--provider", "minimax"], { hooks: createOpencodeHooks(adapter), io: { stdout: () => {}, stderr: () => {} } });
    assert.equal(code, 1);
    const deploymentId = queryDeploymentStatuses()[0]?.deploy_id;
    assert.ok(deploymentId);
    const terminalEvents = getDeploymentEvents(deploymentId).filter((event) => event.event === "completed" || event.event === "crashed");
    assert.equal(terminalEvents.length, 1);
    assert.equal(terminalEvents[0]?.event, "crashed");
  });
});

test("opa foreground captures real opencode stderr on non-zero exit", async () => {
  await withOpaEnv(async (root) => {
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const opencode = join(bin, "opencode");
    writeFileSync(opencode, `#!/bin/sh
echo "model auth failed: token expired" >&2
echo "context: refresh failed" >&2
exit 7
`, "utf-8");
    chmodSync(opencode, 0o755);
    const previousPath = process.env["PATH"];
    process.env["PATH"] = `${bin}:${previousPath ?? ""}`;
    const previousStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--provider", "openai"], { hooks: createOpencodeHooks(new OpencodeAdapter()), io: { stdout: () => {}, stderr: () => {} } });
      assert.notEqual(code, 0);
      const deployment = queryDeploymentStatuses()[0]!;
      assert.equal(deployment.status, "failed");
      assert.match(deployment.summary ?? "", /exit 7/);
      assert.match(deployment.summary ?? "", /model auth failed: token expired/);
      const activity = readFileSync(join(root, "deployments", deployment.deploy_id, "activity.jsonl"), "utf-8").trim().split("\n");
      const errorLine = activity.map((row) => JSON.parse(row) as Record<string, unknown>).find((row) => row["kind"] === "error");
      assert.ok(errorLine, "expected an error-kind activity event");
      assert.match(String(errorLine["body"]), /model auth failed: token expired/);
      assert.equal(existsSync(join(root, "deployments", deployment.deploy_id, "session-id-opencode.txt")), false);
    } finally {
      process.stderr.write = previousStderrWrite;
      if (previousPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = previousPath;
    }
  });
});

test("opa deploy --resume fails fast when no session id was recorded", async () => {
  await withOpaEnv(async (root) => {
    // Pretend a previous foreground deploy ran but never produced a session file.
    const priorId = "d-334005";
    appendRegistryEvent({ deployment_id: priorId, team: "daily", mode: "plan", runtime: "opencode", event: "started", timestamp: "2026-11-24T00:00:00Z" });
    const history = getDeploymentEvents(priorId);
    const priorDir = join(root, "deployments", priorId);
    mkdirSync(priorDir, { recursive: true });
    writeFileSync(join(priorDir, "primer.md"), "stub primer");
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stderr: string[] = [];
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--resume", priorId], { hooks: createOpencodeHooks(adapter), io: { stdout: () => {}, stderr: (line) => stderr.push(line) } });
    assert.notEqual(code, 0);
    assert.match(stderr.join("\n"), /no opencode session id recorded/);
    assert.deepEqual(getDeploymentEvents(priorId), history);
    assert.equal(queryDeploymentStatuses().length, 1);
  });
});

test("opa deploy --resume rejects unsupported historical session files without registering", async () => {
  await withOpaEnv(async (root) => {
    const priorId = "d-334006";
    appendRegistryEvent({ deployment_id: priorId, team: "daily", mode: "plan", runtime: "unsupported-synthetic", event: "started", timestamp: "2026-11-24T00:00:00Z" });
    const history = getDeploymentEvents(priorId);
    const priorDir = join(root, "deployments", priorId);
    mkdirSync(priorDir, { recursive: true });
    const sessionPath = join(priorDir, "session-id-unsupported-synthetic.txt");
    const original = Buffer.from("opaque-session-token\n");
    writeFileSync(sessionPath, original);
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stderr: string[] = [];
    const code = await runCoreCommand(["deploy", "daily", "--mode", "plan", "--resume", priorId], { hooks: createOpencodeHooks(adapter), io: { stdout: () => {}, stderr: (line) => stderr.push(line) } });
    assert.notEqual(code, 0);
    assert.match(stderr.join("\n"), /unsupported runtime/);
    assert.doesNotMatch(stderr.join("\n"), /\buse ['`]?\S+ deploy --resume/);
    assert.deepEqual(readFileSync(sessionPath), original);
    assert.deepEqual(getDeploymentEvents(priorId), history, "runtime rejection preserves the qualifying native record");
    assert.equal(queryDeploymentStatuses().length, 1);
  });
});

test("retained adapter rejects invalid selection and opaque recorded runtime before effects", async () => {
  const supplied: unknown = JSON.parse(process.env["PA_RETIRED_RUNTIME_CASES"] ?? "[]");
  assert.ok(Array.isArray(supplied) && supplied.every((value) => typeof value === "string" && value !== "pi" && value !== "opencode"));
  for (const runtime of ["unsupported-synthetic", ...supplied]) await withOpaEnv(async (root) => {
    let effects = 0;
    const adapter = createStubAdapter({ exitCode: 0 });
    adapter.installHooks = () => { effects++; };
    adapter.spawn = adapter.resume = () => { effects++; return { exitCode: 0 }; };
    adapter.describeTools = () => { effects++; return { runtime: "opencode", markdown: "unused" }; };
    for (const [request, selected] of [[{ team: "daily", runtime }, adapter], [{ team: "daily" }, { ...adapter, name: runtime }]] as const) {
      const result = await deployWithOpencode(request as never, selected as RuntimeAdapter);
      assert.equal(result.status, "failed"); assert.equal(result.deploymentId, undefined);
      assert.match(result.reason ?? "", /unsupported runtime/);
    }
    const id = "d-abcdef"; const dir = join(root, "deployments", id);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, adapter.sessionFileName); writeFileSync(path, "opaque-session\n");
    appendRegistryEvent({ deployment_id: id, team: "daily", event: "started", timestamp: "2020-01-01T00:00:00Z", runtime });
    const before = getDeploymentEvents(id);
    const result = await deployWithOpencode({ team: "daily", resume: id }, adapter);
    assert.equal(result.status, "failed"); assert.equal(result.deploymentId, undefined);
    assert.match(result.reason ?? "", /unsupported runtime/);
    assert.doesNotMatch(result.reason ?? "", /\buse ['`]?\S+ deploy --resume/);
    assert.equal(effects, 0); assert.deepEqual(getDeploymentEvents(id), before);
    closeDb();
    const registryBefore = readFileSync(join(root, "registry.db"));
    assert.equal((await deployWithOpencode({ team: "daily", resume: id }, adapter)).status, "failed");
    assert.deepEqual(readFileSync(join(root, "registry.db")), registryBefore, "cold resume inspection never migrates historical records");
    assert.equal(readFileSync(path, "utf8"), "opaque-session\n");
    assert.deepEqual(readdirSync(join(root, "deployments")), [id]);
  });
});

test("opencode installHooks installs repo-managed activity plugin", () => {
  const root = mkdtempSync(join(tmpdir(), "opa-plugin-"));
  try {
    const env = { HOME: root } as NodeJS.ProcessEnv;
    const adapter = new OpencodeAdapter({ env, runCommand: () => { throw new Error("should not spawn"); } });
    const activityLogPath = join(root, "deployments", "d-plugin", "activity.jsonl");

    adapter.installHooks(join(root, "deployments", "d-plugin"), { deploymentId: "d-plugin", deploymentDir: join(root, "deployments", "d-plugin"), activityLogPath, env: { PA_DEPLOYMENT_ID: "d-plugin", PA_ACTIVITY_LOG: activityLogPath } });

    const pluginPath = resolvePaSafetyActivityPluginPath(env);
    assert.equal(readFileSync(pluginPath, "utf-8"), PA_SAFETY_ACTIVITY_PLUGIN_SOURCE);
    assert.match(readFileSync(pluginPath, "utf-8"), /PA_DEPLOYMENT_ID/);
    assert.match(readFileSync(pluginPath, "utf-8"), /PA_ACTIVITY_LOG/);
    assert.match(readFileSync(pluginPath, "utf-8"), /message\.part\.updated/);
    for (const eventName of [
      "message.part.updated",
      "message.updated",
      "message.part.removed",
      "message.removed",
      "tool.execute.before",
      "tool.execute.after",
      "session.created",
      "session.updated",
      "session.status",
      "session.idle",
      "session.compacted",
      "session.diff",
      "session.deleted",
      "session.error",
      "permission.asked",
      "permission.replied",
      "todo.updated",
      "command.executed",
      "file.edited",
      "file.watcher.updated",
      "lsp.client.diagnostics",
      "lsp.updated",
      "installation.updated",
      "server.connected",
      "tui.prompt.append",
      "tui.command.execute",
      "tui.toast.show",
    ]) {
      assert.match(readFileSync(pluginPath, "utf-8"), new RegExp(eventName.replaceAll(".", "\\.")), eventName);
    }
    assert.match(readFileSync(pluginPath, "utf-8"), /dedupeKey/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("opencode installHooks refreshes stale activity plugin content", () => {
  const root = mkdtempSync(join(tmpdir(), "opa-plugin-stale-"));
  try {
    const env = { XDG_CONFIG_HOME: join(root, "xdg") } as NodeJS.ProcessEnv;
    const pluginPath = resolvePaSafetyActivityPluginPath(env);
    mkdirSync(dirname(pluginPath), { recursive: true });
    writeFileSync(pluginPath, "// stale plugin\n", "utf-8");

    const adapter = new OpencodeAdapter({ env, runCommand: () => { throw new Error("should not spawn"); } });
    const activityLogPath = join(root, "deployments", "d-refresh", "activity.jsonl");
    adapter.installHooks(join(root, "deployments", "d-refresh"), { deploymentId: "d-refresh", deploymentDir: join(root, "deployments", "d-refresh"), activityLogPath, env: { PA_DEPLOYMENT_ID: "d-refresh", PA_ACTIVITY_LOG: activityLogPath } });

    assert.equal(readFileSync(pluginPath, "utf-8"), PA_SAFETY_ACTIVITY_PLUGIN_SOURCE);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pa safety activity plugin does not enforce guards outside PA deployments", async () => {
  const root = mkdtempSync(join(tmpdir(), "opa-plugin-non-pa-"));
  const originalActivityLog = process.env.PA_ACTIVITY_LOG;
  const originalDeploymentDir = process.env.PA_DEPLOYMENT_DIR;
  try {
    delete process.env.PA_ACTIVITY_LOG;
    delete process.env.PA_DEPLOYMENT_DIR;
    const pluginPath = join(root, "pa-safety-activity.mjs");
    writeFileSync(pluginPath, PA_SAFETY_ACTIVITY_PLUGIN_SOURCE, "utf-8");
    const module = await import(pathToFileURL(pluginPath).href);
    const plugin = await module.PaSafetyActivityPlugin();

    await plugin["tool.execute.before"]({ tool: "bash" }, { args: { command: "rm .env" } });
    await plugin["tool.execute.before"]({ tool: "read" }, { args: { filePath: ".env" } });
  } finally {
    restore("PA_ACTIVITY_LOG", originalActivityLog);
    restore("PA_DEPLOYMENT_DIR", originalDeploymentDir);
    rmSync(root, { recursive: true, force: true });
  }
});

test("pa safety activity plugin applies shared declared-context policy and opa guidance", async () => {
  const root = mkdtempSync(join(tmpdir(), "opa-plugin-policy-"));
  const previous = {
    activityLog: process.env.PA_ACTIVITY_LOG,
    deploymentDir: process.env.PA_DEPLOYMENT_DIR,
    deploymentId: process.env.PA_DEPLOYMENT_ID,
    home: process.env.HOME,
  };
  try {
    process.env.HOME = root;
    process.env.PA_DEPLOYMENT_ID = "d-policy";
    process.env.PA_DEPLOYMENT_DIR = join(root, "deployments", "d-policy");
    process.env.PA_ACTIVITY_LOG = join(process.env.PA_DEPLOYMENT_DIR, "activity.jsonl");
    const pluginPath = join(root, "pa-safety-policy.mjs");
    writeFileSync(pluginPath, PA_SAFETY_ACTIVITY_PLUGIN_SOURCE, "utf-8");
    const module = await import(`${pathToFileURL(pluginPath).href}?policy=${Date.now()}`);
    const plugin = await module.PaSafetyActivityPlugin();
    const before = plugin["tool.execute.before"];
    const redirect = String.fromCharCode(62);
    const sshDirectory = join(root, "." + "ssh");
    const keyName = ["id", "_rsa"].join("");
    const keyPath = join(sshDirectory, keyName);
    const aliasPath = join(root, "key-alias");
    mkdirSync(sshDirectory);
    writeFileSync(keyPath, "test fixture\n");
    symlinkSync(keyPath, aliasPath);

    await before({ tool: "question" }, { args: { question: "Discuss " + "creden" + "tials.json as prose" } });
    await before({ tool: "bash" }, { args: { command: `opa ticket list --json ${redirect} /tmp/pap218-tickets.json` } });
    await before({ tool: "bash" }, { args: { command: "opa ticket list --json | python -c 'import json,sys; print(len(json.load(sys.stdin)))'" } });
    await before({ tool: "bash" }, { args: { command: "for c in HEAD develop; do git cat-file -e $c && git merge-base HEAD $c && git log -1 $c; done" } });
    await before({ tool: "bash" }, { args: { command: `printf ok 2${redirect}&1; exec 3${redirect}&-` } });
    await before({ tool: "question" }, { args: { question: "Discuss " + ["cred", "entials"].join("") + " as ordinary prose" } });
    await before({ tool: "question" }, { args: { question: "Explain env cat " + ["cred", "entials"].join("") + " as prose" } });
    await before({ tool: "bash" }, { args: { command: "command printf '%s\\n' " + ["cred", "entials"].join("") } });
    await before({ tool: "bash" }, { args: { command: "LABEL=" + ["cred", "entials"].join("") + " sudo printf '%s\\n' ordinary" } });
    await before({ tool: "bash" }, { args: { command: "cat README.md || command printf '%s\\n' " + ["cred", "entials"].join("") } });
    await before({ tool: "bash" }, { args: { command: "cat README.md & sudo printf '%s\\n' " + ["cred", "entials"].join("") } });
    await before({ tool: "bash" }, { args: { command: "cat README.md\ncommand printf '%s\\n' " + ["cred", "entials"].join("") } });
    await before({ tool: "bash" }, { args: { command: "cat README.md || env LABEL=ok printf '%s\\n' " + ["cred", "entials"].join("") } });
    await before({ tool: "bash" }, { args: { command: "cat README.md & nohup printf '%s\\n' " + ["cred", "entials"].join("") } });
    await before({ tool: "bash" }, { args: { command: "cat README.md\nnice -n 5 printf '%s\\n' " + ["cred", "entials"].join("") } });
    await before({ tool: "bash" }, { args: { command: "time -p printf '%s\\n' " + ["cred", "entials"].join("") } });
    await before({ tool: "bash" }, { args: { command: "/usr/bin/time printf '%s\\n' " + ["cred", "entials"].join("") } });
    await before({ tool: "bash" }, { args: { command: "env -S 'sh -c \"printf %s " + ["cred", "entials"].join("") + "\"'" } });
    await before({ tool: "bash" }, { args: { command: "curl -o/tmp/pap218-opa-attached.json https://example.test/report.json" } });
    await before({ tool: "bash" }, { args: { command: "curl -so /tmp/pap218-opa-cluster.json https://example.test/report.json" } });
    await before({ tool: "bash" }, { args: { command: "printf ok | tee /tmp/pap218-opa-tee.log" } });

    for (const command of [
      "/bin/" + "r" + "m /tmp/pap218-qualified-delete",
      "/usr/bin/sudo ./git cle" + "an -fd",
      "/bin/bash -lc '/usr/bin/git pu" + "sh origin main --for" + "ce'",
      `printf unsafe 2${redirect}1`,
      `printf unsafe 1${redirect}2`,
      "cat " + ["cred", "entials"].join(""),
      "curl -o/var/log/report.json https://example.test/report.json",
      "curl -so /var/log/report.json https://example.test/report.json",
      "curl -so",
      "curl -O https://example.test/report.json",
      "curl -OJ https://example.test/report.json",
      "curl --remote-name https://example.test/report.json",
      "curl --remote-header-name https://example.test/report.json",
      "printf unsafe | tee ./report.json",
    ]) await assert.rejects(before({ tool: "bash" }, { args: { command } }), /BLOCKED/);

    for (const command of [
      "command cat " + ["cred", "entials"].join(""),
      "sudo tac " + ["cred", "entials"].join(""),
      "false || command cat " + ["cred", "entials"].join(""),
      "true & sudo tac " + ["cred", "entials"].join(""),
      "printf done\ncommand cat " + ["cred", "entials"].join(""),
    ]) await assert.rejects(before({ tool: "bash" }, { args: { command } }), /Protected path access/);
    for (const prefix of ["env", "nohup", "nice", "time"]) {
      for (const boundary of ["false || ", "true & ", "printf done\n"]) {
        const command = `${boundary}${prefix} cat -n ${["cred", "entials"].join("")}`;
        await assert.rejects(before({ tool: "bash" }, { args: { command } }), /Protected path access/, command);
      }
    }
    for (const command of [
      "/usr/bin/time cat " + ["cred", "entials"].join(""),
      "command /run/current-system/sw/bin/time tac " + ["cred", "entials"].join(""),
      "false || /usr/bin/time -p command cat " + ["cred", "entials"].join(""),
      "env -S 'env -S \"cat " + ["cred", "entials"].join("") + "\"'",
      "env --split-string='env --split-string=\"tac " + ["cred", "entials"].join("") + "\"'",
      "env -S 'sh -c \"cat " + ["cred", "entials"].join("") + "\"'",
      "env --split-string='bash -c \"tac " + ["cred", "entials"].join("") + "\"'",
    ]) await assert.rejects(before({ tool: "bash" }, { args: { command } }), /Protected path access/, command);

    const protectedPath = "." + "env";
    for (const filePath of [
      protectedPath,
      `${root}/.${"s" + "sh"}/nested/../${keyName}`,
      `${root}/.${"s" + "sh"}//${keyName}`,
      aliasPath,
    ]) await assert.rejects(before({ tool: "read" }, { args: { filePath } }), /Protected path access/);
    await assert.rejects(before({ tool: "bash" }, { args: { command: `printf unsafe ${redirect} .\/report.json` } }), /verified system-temp target/);
    await assert.rejects(
      before({ tool: "bash" }, { args: { command: "r" + "m -rf /tmp/pap218-cleanup" } }),
      /opa trash move '\/tmp\/pap218-cleanup'.*--reason '[^']+'.*--yes/,
    );
  } finally {
    restore("PA_ACTIVITY_LOG", previous.activityLog);
    restore("PA_DEPLOYMENT_DIR", previous.deploymentDir);
    restore("PA_DEPLOYMENT_ID", previous.deploymentId);
    restore("HOME", previous.home);
    rmSync(root, { recursive: true, force: true });
  }
});

test("pa safety activity plugin masks bash activity without mutating execution args", async () => {
  const root = mkdtempSync(join(tmpdir(), "opa-plugin-mask-"));
  const originalActivityLog = process.env.PA_ACTIVITY_LOG;
  const originalDeploymentDir = process.env.PA_DEPLOYMENT_DIR;
  const originalDeploymentId = process.env.PA_DEPLOYMENT_ID;
  const originalHome = process.env.HOME;
  try {
    const hooksDir = join(root, ".claude", "hooks");
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(join(hooksDir, "sensitive-patterns.conf"), "API_KEY|sk-[A-Za-z0-9]+\n", "utf-8");
    process.env.HOME = root;
    process.env.PA_DEPLOYMENT_ID = "d-mask";
    process.env.PA_DEPLOYMENT_DIR = join(root, "deployments", "d-mask");
    process.env.PA_ACTIVITY_LOG = join(process.env.PA_DEPLOYMENT_DIR, "activity.jsonl");

    const pluginPath = join(root, "pa-safety-activity.mjs");
    writeFileSync(pluginPath, PA_SAFETY_ACTIVITY_PLUGIN_SOURCE, "utf-8");
    const module = await import(pathToFileURL(pluginPath).href);
    const plugin = await module.PaSafetyActivityPlugin();
    const args = { command: "printf sk-secret123" };

    await plugin["tool.execute.before"]({ tool: "bash", sessionID: "ses-mask" }, { args });

    assert.equal(args.command, "printf sk-secret123");
    const activity = readFileSync(process.env.PA_ACTIVITY_LOG, "utf-8").trim().split("\n").map((line) => JSON.parse(line) as { event?: string; data?: { args?: { command?: string }; summary?: string } });
    const before = activity.find((row) => row.event === "tool.execute.before");
    assert.equal(before?.data?.args?.command, "printf ***API_KEY_MASKED***");
    assert.equal(before?.data?.summary, "printf ***API_KEY_MASKED***");
  } finally {
    restore("PA_ACTIVITY_LOG", originalActivityLog);
    restore("PA_DEPLOYMENT_DIR", originalDeploymentDir);
    restore("PA_DEPLOYMENT_ID", originalDeploymentId);
    restore("HOME", originalHome);
    rmSync(root, { recursive: true, force: true });
  }
});

test("createOpencodeSessionIdParser handles chunks split mid-line", () => {
  const line = JSON.stringify({ type: "session", sessionID: "ses_chunkstraddle_real_token" });
  const parser = createOpencodeSessionIdParser();
  parser.write(line.slice(0, 18));
  parser.write(line.slice(18) + "\n");
  assert.equal(parser.flush(), "ses_chunkstraddle_real_token");
});

test("createOpencodeSessionIdParser ignores partial sessionID matches across chunks", () => {
  // Old per-chunk regex would match the partial 'sessionID":"ses_par' and capture
  // 'ses_par' as the session id. The line-buffered parser waits for newline before
  // inspecting, so the full token wins.
  const parser = createOpencodeSessionIdParser();
  parser.write('{"sessionID":"ses_par');
  parser.write('tial_complete"}\n');
  assert.equal(parser.flush(), "ses_partial_complete");
});

test("opa builder --list-modes exposes data-analysis mode", async () => {
  await withOpaEnv(async (root) => {
    writeBuilderTeamConfig(root);
    const adapter = new OpencodeAdapter({ runCommand: () => { throw new Error("should not spawn"); } });
    const stdout: string[] = [];
    const code = await runCoreCommand(["deploy", "builder", "--list-modes"], { hooks: createOpencodeHooks(adapter), io: { stdout: (line) => stdout.push(line), stderr: () => {} } });
    assert.equal(code, 0);
    assert.match(stdout.join("\n"), /data-analysis/);
  });
});

test("builder data-analysis primer requires framing and IPOV checklist fields", (t) => {
  if (!existsSync(DATA_ANALYSIS_PRIMER_PATH)) return t.skip("external pa-platform-config fixture not available");
  const primer = readFileSync(DATA_ANALYSIS_PRIMER_PATH, "utf-8");
  // Framing field labels (Startup Framing Protocol)
  assert.match(primer, /Startup Framing Protocol/);
  assert.match(primer, /\*\*Objective\*\*/);
  assert.match(primer, /\*\*Pipeline stage\*\*/);
  assert.match(primer, /\*\*Input candidates\*\*/);
  assert.match(primer, /\*\*Output expectation\*\*/);
  assert.match(primer, /\*\*Write or documentation expectations\*\*/);
  // IPOV checklist field labels (Required IPOV Checklist)
  assert.match(primer, /Required IPOV Checklist/);
  assert.match(primer, /- \[ \] \*\*Stage\*\*/);
  assert.match(primer, /- \[ \] \*\*Input path or schema\*\*/);
  assert.match(primer, /- \[ \] \*\*Processing command or transformation\*\*/);
  assert.match(primer, /- \[ \] \*\*Output path or schema\*\*/);
  assert.match(primer, /- \[ \] \*\*Metadata or provenance\*\*/);
  assert.match(primer, /- \[ \] \*\*Validation result\*\*/);
  // Documented-write rule guards the no-extra-prompt behavior
  assert.match(primer, /Documented-Write Rule/);
});

test("sanitizeSessionTitle replaces colons with hyphens", () => {
  assert.equal(sanitizeSessionTitle("Fix: login bug"), "Fix- login bug");
  assert.equal(sanitizeSessionTitle("a:b:c"), "a-b-c");
});

test("sanitizeSessionTitle strips unsafe CLI characters", () => {
  assert.equal(sanitizeSessionTitle('hello `world` $HOME "quote"'), "hello world HOME quote");
  assert.equal(sanitizeSessionTitle("cmd | grep &; echo"), "cmd grep echo");
  assert.equal(sanitizeSessionTitle("<script>alert(1)</script>"), "scriptalert1script");
});

test("sanitizeSessionTitle strips ASCII control characters", () => {
  assert.equal(sanitizeSessionTitle("hello\x00world"), "helloworld");
  assert.equal(sanitizeSessionTitle("test\x1Fvalue"), "testvalue");
  assert.equal(sanitizeSessionTitle("line\x0Bbreak"), "linebreak");
  assert.equal(sanitizeSessionTitle("keep\u0020space"), "keep space");
});

test("sanitizeSessionTitle truncates title to 60 chars", () => {
  const longTitle = "a".repeat(100);
  const result = sanitizeSessionTitle(longTitle);
  assert.ok(result.length <= 60);
  assert.equal(result.length, 60);
});

test("sanitizeSessionTitle handles empty and whitespace-only titles", () => {
  assert.equal(sanitizeSessionTitle(""), "");
  assert.equal(sanitizeSessionTitle("   "), "");
  assert.equal(sanitizeSessionTitle("\n\t\r"), "");
});

test("deriveSessionName returns undefined when ticket title is missing", () => {
  assert.equal(deriveSessionName({ ticketId: "PAP-022", ticketTitle: undefined, mode: "analyze", deploymentId: "d-abc123" }), undefined);
  assert.equal(deriveSessionName({ ticketId: "PAP-022", ticketTitle: "", mode: "analyze", deploymentId: "d-abc123" }), undefined);
});

test("deriveSessionName produces correct format when ticket found", () => {
  const result = deriveSessionName({ ticketId: "PAP-022", ticketTitle: "Fix login bug", mode: "analyze", deploymentId: "d-5f6085" });
  assert.equal(result, "PAP-022: Fix login bug (analyze, d-5f6085)");
});

test("deriveSessionName falls back to default mode label when mode is undefined", () => {
  const result = deriveSessionName({ ticketId: "PAP-022", ticketTitle: "Fix login bug", mode: undefined, deploymentId: "d-5f6085" });
  assert.equal(result, "PAP-022: Fix login bug (default, d-5f6085)");
});

test("deriveSessionName truncates total session name to 128 chars", () => {
  const longTitle = "A very long ticket title that has many words and should be truncated appropriately".repeat(3);
  const result = deriveSessionName({ ticketId: "PAP-022", ticketTitle: longTitle, mode: "analyze", deploymentId: "d-5f6085" });
  assert.ok(result, "expected a non-null result");
  assert.ok(result!.length <= 128);
});

test("deriveSessionName replaces colons in title with hyphens", () => {
  const result = deriveSessionName({ ticketId: "PAP-022", ticketTitle: "Fix: login: bug", mode: "analyze", deploymentId: "d-abc123" });
  assert.equal(result, "PAP-022: Fix- login- bug (analyze, d-abc123)");
});

function restore(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
