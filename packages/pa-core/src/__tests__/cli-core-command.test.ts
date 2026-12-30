import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { getDeploymentDir } from "../paths.js";
import { PA_PI_EXECUTION_MODE_ENV, PI_FOREGROUND_COMPLETION_FILE, appendEvaluatorResult, appendRegistryEvent, closeDb, compactActivityTail, getDeploymentEvents, getDeploymentsByTicketId, getDeployPaths, getPlatformHomeDir, getServePidFilePath, queryDeploymentStatus, queryEvaluatorResultsByTargetDeployment, readPiForegroundCompletion, repositoryMutationLeasePath, runCoreCommand, TicketStore } from "../index.js";

const CONFIG_ROOT = process.env["PA_PHASE5_CONFIG_ROOT"];
// Synthetic adversarial inputs stay byte-identical without looking like stored credentials.
const sensitiveInlineObjective = ["api_key", "abcdefghijklmnop"].join("=");

function withCliEnv(fn: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "pa-core-cli-"));
  const config = join(root, "config");
  const teams = join(root, "teams");
  const repo = join(root, "repo");
  mkdirSync(config, { recursive: true });
  mkdirSync(teams, { recursive: true });
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-b", "develop"], { cwd: repo, stdio: "ignore" });
  writeFileSync(join(config, "repos.yaml"), `repos:\n  pa-platform:\n    path: ${repo}\n    description: Test repo\n    prefix: PAP\n`);
  writeFileSync(join(teams, "builder.yaml"), `name: builder\ndescription: Builder\nobjective: Build\nmodel: sonnet\nagents: []\ndeploy_modes:\n  - id: plan\n    label: Plan\n`);

  const previousConfig = process.env["PA_PLATFORM_CONFIG"];
  const previousTeams = process.env["PA_PLATFORM_TEAMS"];
  const previousRegistry = process.env["PA_REGISTRY_DB"];
  const previousAiUsage = process.env["PA_AI_USAGE_HOME"];
  const previousData = process.env["PA_PLATFORM_DATA"];
  const previousMaxRuntime = process.env["PA_MAX_RUNTIME"];
  const previousStatusWaitTimeout = process.env["PA_STATUS_WAIT_TIMEOUT"];
  const previousTeam = process.env["PA_TEAM"];
  const previousMode = process.env["PA_MODE"];
  const previousDeploymentId = process.env["PA_DEPLOYMENT_ID"];
  const previousDeploymentDir = process.env["PA_DEPLOYMENT_DIR"];
  const previousPiExecutionMode = process.env[PA_PI_EXECUTION_MODE_ENV];
  process.env["PA_PLATFORM_CONFIG"] = config;
  process.env["PA_PLATFORM_TEAMS"] = teams;
  process.env["PA_REGISTRY_DB"] = join(root, "registry.db");
  process.env["PA_AI_USAGE_HOME"] = root;
  process.env["PA_PLATFORM_DATA"] = join(root, "data");
  delete process.env["PA_MAX_RUNTIME"];
  delete process.env["PA_STATUS_WAIT_TIMEOUT"];
  delete process.env["PA_TEAM"];
  delete process.env["PA_MODE"];
  delete process.env["PA_DEPLOYMENT_ID"];
  delete process.env["PA_DEPLOYMENT_DIR"];
  delete process.env[PA_PI_EXECUTION_MODE_ENV];
  return fn(root).finally(() => {
    closeDb();
    if (previousConfig === undefined) delete process.env["PA_PLATFORM_CONFIG"];
    else process.env["PA_PLATFORM_CONFIG"] = previousConfig;
    if (previousTeams === undefined) delete process.env["PA_PLATFORM_TEAMS"];
    else process.env["PA_PLATFORM_TEAMS"] = previousTeams;
    if (previousRegistry === undefined) delete process.env["PA_REGISTRY_DB"];
    else process.env["PA_REGISTRY_DB"] = previousRegistry;
    if (previousAiUsage === undefined) delete process.env["PA_AI_USAGE_HOME"];
    else process.env["PA_AI_USAGE_HOME"] = previousAiUsage;
    if (previousData === undefined) delete process.env["PA_PLATFORM_DATA"];
    else process.env["PA_PLATFORM_DATA"] = previousData;
    if (previousMaxRuntime === undefined) delete process.env["PA_MAX_RUNTIME"];
    else process.env["PA_MAX_RUNTIME"] = previousMaxRuntime;
    if (previousStatusWaitTimeout === undefined) delete process.env["PA_STATUS_WAIT_TIMEOUT"];
    else process.env["PA_STATUS_WAIT_TIMEOUT"] = previousStatusWaitTimeout;
    if (previousTeam === undefined) delete process.env["PA_TEAM"];
    else process.env["PA_TEAM"] = previousTeam;
    if (previousMode === undefined) delete process.env["PA_MODE"];
    else process.env["PA_MODE"] = previousMode;
    if (previousDeploymentId === undefined) delete process.env["PA_DEPLOYMENT_ID"];
    else process.env["PA_DEPLOYMENT_ID"] = previousDeploymentId;
    if (previousDeploymentDir === undefined) delete process.env["PA_DEPLOYMENT_DIR"];
    else process.env["PA_DEPLOYMENT_DIR"] = previousDeploymentDir;
    if (previousPiExecutionMode === undefined) delete process.env[PA_PI_EXECUTION_MODE_ENV];
    else process.env[PA_PI_EXECUTION_MODE_ENV] = previousPiExecutionMode;
    rmSync(root, { recursive: true, force: true });
  });
}

function capture() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { stdout, stderr, io: { stdout: (line: string) => stdout.push(line), stderr: (line: string) => stderr.push(line) } };
}

function listPackageGuidanceFiles(dir: string): string[] {
  const entries = readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return listPackageGuidanceFiles(path);
    return /\.(md|yaml)$/.test(path) ? [path] : [];
  });
  return entries;
}

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return listFiles(path);
    return [path];
  });
}

function assertDeploymentsDoNotContain(root: string, value: string): void {
  for (const file of listFiles(join(root, "deployments"))) {
    assert.doesNotMatch(readFileSync(file, "utf-8"), new RegExp(value));
  }
}

function assertSanitizedBlockedError(stderr: string[], blockedPattern: RegExp, hiddenPattern: RegExp): void {
  const output = stderr.join("\n");
  assert.match(output, blockedPattern);
  assert.doesNotMatch(output, hiddenPattern);
}

test("runCoreCommand exposes repos list", async () => {
  await withCliEnv(async () => {
    const captured = capture();
    assert.equal(await runCoreCommand(["repos", "list"], { io: captured.io }), 0);
    assert.match(captured.stdout.join("\n"), /pa-platform/);
    assert.match(captured.stdout.join("\n"), /Test repo/);
    assert.deepEqual(captured.stderr, []);

    const json = capture();
    assert.equal(await runCoreCommand(["repos", "list", "--json"], { io: json.io }), 0);
    assert.equal(JSON.parse(json.stdout.join("\n"))[0].name, "pa-platform");
  });
});

test("runCoreCommand exposes semantic rebuild and query", async () => {
  await withCliEnv(async () => {
    const rebuild = capture();
    assert.equal(await runCoreCommand(["semantic", "rebuild"], { io: rebuild.io }), 0);
    assert.match(rebuild.stdout.join("\n"), /Semantic index rebuilt/);

    const query = capture();
    assert.equal(await runCoreCommand(["semantic", "query", "semantic", "briefing", "PAP-058", "--top-k=3"], { io: query.io }), 0);
    assert.match(query.stdout.join("\n"), /Query:/);
    assert.match(query.stdout.join("\n"), /Reflections:/);
    assert.match(query.stdout.join("\n"), /System:/);

    const briefing = capture();
    assert.equal(await runCoreCommand(["semantic", "briefing", "get", "up", "to", "date"], { io: briefing.io }), 0);
    assert.match(briefing.stdout.join("\n"), /Related context bundle:/);
    assert.match(briefing.stdout.join("\n"), /Evidence map:/);
    assert.match(briefing.stdout.join("\n"), /Confirmation gate:/);
    assert.match(briefing.stdout.join("\n"), /Write guard: blocked before confirmation/);
  });
});

test("runCoreCommand help uses invoking binary fallback", async () => {
  const captured = capture();
  const previousArgv = process.argv[1];
  process.argv[1] = "/nix/store/bin/ppa";
  try {
    assert.equal(await runCoreCommand(["help"], { io: captured.io }), 0);
  } finally {
    process.argv[1] = previousArgv;
  }
  assert.match(captured.stdout.join("\n"), /Usage: ppa /);
});

test("packaged team and skill guidance avoids removed deploy mode flags", (t) => {
  if (!CONFIG_ROOT) return t.skip("external pa-platform-config fixture not available");
  const teamsDir = join(CONFIG_ROOT, "teams");
  const skillsDir = join(CONFIG_ROOT, "skills");
  if (!existsSync(teamsDir) || !existsSync(skillsDir)) return t.skip("external pa-platform-config fixture not available");
  const files = [...listPackageGuidanceFiles(teamsDir), ...listPackageGuidanceFiles(skillsDir)];
  const offenders = files.flatMap((file) => {
    const matches = readFileSync(file, "utf-8").split("\n").flatMap((line, index) => /--(?:interactive|direct)\b/.test(line) ? [`${file.slice(CONFIG_ROOT.length + 1)}:${index + 1}: ${line.trim()}`] : []);
    return matches;
  });
  assert.deepEqual(offenders, []);
});

test("packaged PA CLI guidance describes runtime adapters and core-owned serve", (t) => {
  if (!CONFIG_ROOT) return t.skip("external pa-platform-config fixture not available");
  if (!existsSync(join(CONFIG_ROOT, "skills", "global", "pa-cli", "SKILL.md"))) return t.skip("external pa-platform-config fixture not available");
  const guidance = readFileSync(join(CONFIG_ROOT, "skills", "global", "pa-cli", "SKILL.md"), "utf-8");
  assert.match(guidance, /# PA Platform CLI Reference/);
  assert.match(guidance, /Use `ppa` for Pi sessions, `opa` for[\s\S]*OpenCode sessions\b/);
  assert.match(guidance, /Use `pa-core serve` for Agent API server lifecycle/);
  assert.match(guidance, /\| `pa-core serve` \| Start, stop, restart, and inspect the core-owned Agent API server/);
  assert.match(guidance, /rather than restored as required direct `daily`, `requirements`, `idea`, or `report` CLI commands/);
  assert.doesNotMatch(guidance, /\| `(?:pa|opa) (?:daily|requirements|idea|report)\b/);
  assert.doesNotMatch(guidance, /`opa serve`|`pa serve`/);
});

test("runCoreCommand exposes status list and detail", async () => {
  await withCliEnv(async (root) => {
    appendRegistryEvent({ deployment_id: "d-cli-1", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", agents: ["team-manager"], runtime: "opencode", provider: "minimax", models: { team: "minimax-coding-plan/MiniMax-M2.7" } });
    appendRegistryEvent({ deployment_id: "d-cli-1", team: "builder", event: "completed", timestamp: "2026-04-26T00:01:00.000Z", status: "success", summary: "done" });
    const list = capture();
    assert.equal(await runCoreCommand(["status", "--recent", "1"], { io: list.io }), 0);
    assert.match(list.stdout.join("\n"), /d-cli-1/);
    assert.match(list.stdout.join("\n"), /success/);

    const detail = capture();
    assert.equal(await runCoreCommand(["status", "d-cli-1"], { io: detail.io }), 0);
    assert.match(detail.stdout.join("\n"), /Deployment: d-cli-1/);
    assert.match(detail.stdout.join("\n"), /Provider:\s+minimax/);
    assert.match(detail.stdout.join("\n"), /Model:\s+minimax-coding-plan\/MiniMax-M2\.7/);
    assert.match(detail.stdout.join("\n"), /Events:\s+2/);

    const wait = capture();
    assert.equal(await runCoreCommand(["status", "d-cli-1", "--wait"], { io: wait.io }), 0);
    assert.match(wait.stdout.join("\n"), /success - done/);

    const deployDir = join(root, "deployments", "d-cli-1");
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(join(deployDir, "artifact.txt"), "artifact");
    writeFileSync(join(deployDir, "activity.jsonl"), JSON.stringify({ deployId: "d-cli-1", timestamp: "2026-04-26T00:00:01.000Z", kind: "text", source: "opencode", body: "hello", partType: "text" }) + "\n");
    const reportDir = join(root, "agent-teams", "builder", "done");
    mkdirSync(reportDir, { recursive: true });
    writeFileSync(join(reportDir, "report.md"), "Report for d-cli-1");
    const artifactsReportDir = join(root, "agent-teams", "evaluator", "artifacts");
    mkdirSync(artifactsReportDir, { recursive: true });
    writeFileSync(join(artifactsReportDir, "2026-04-26-d-cli-artifact-evaluator-report.md"), "Artifact report for d-cli-artifact");

    const artifacts = capture();
    assert.equal(await runCoreCommand(["status", "d-cli-1", "--artifacts"], { io: artifacts.io }), 0);
    assert.match(artifacts.stdout.join("\n"), /artifact\.txt/);

    const activity = capture();
    const previousTz = process.env["TZ"];
    try {
      process.env["TZ"] = "Asia/Bangkok";
      assert.equal(await runCoreCommand(["status", "d-cli-1", "--activity"], { io: activity.io }), 0);
    } finally {
      if (previousTz === undefined) delete process.env["TZ"];
      else process.env["TZ"] = previousTz;
    }
    assert.match(activity.stdout.join("\n"), /2026-04-26 07:00:01 \+07:00/);
    assert.match(activity.stdout.join("\n"), /text\/text/);
    assert.match(activity.stdout.join("\n"), /hello/);

    const report = capture();
    assert.equal(await runCoreCommand(["status", "d-cli-1", "--report"], { io: report.io }), 0);
    assert.match(report.stdout.join("\n"), /Report for d-cli-1/);

    appendRegistryEvent({ deployment_id: "d-cli-artifact", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z" });
    const artifactReport = capture();
    assert.equal(await runCoreCommand(["status", "d-cli-artifact", "--report"], { io: artifactReport.io }), 0);
    assert.match(artifactReport.stdout.join("\n"), /Artifact report for d-cli-artifact/);
  });
});

test("status --activity filters noise events from output", async () => {
  await withCliEnv(async (root) => {
    appendRegistryEvent({ deployment_id: "d-act-filter", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z" });
    const deployDir = join(root, "deployments", "d-act-filter");
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(join(deployDir, "activity.jsonl"), [
      JSON.stringify({ deployId: "d-act-filter", timestamp: "2026-04-26T00:00:00.000Z", kind: "text", source: "opencode", body: "session.status: idle" }),
      JSON.stringify({ deployId: "d-act-filter", timestamp: "2026-04-26T00:00:01.000Z", kind: "text", source: "opencode", body: "session.diff: diff=[]" }),
      JSON.stringify({ deployId: "d-act-filter", timestamp: "2026-04-26T00:00:02.000Z", kind: "text", source: "opencode", body: "file.watcher.updated: /some/path" }),
      JSON.stringify({ deployId: "d-act-filter", timestamp: "2026-04-26T00:00:03.000Z", kind: "text", source: "opencode", body: "session.updated: stuff" }),
      JSON.stringify({ deployId: "d-act-filter", timestamp: "2026-04-26T00:00:04.000Z", kind: "text", source: "opencode", body: "visible text event" }),
    ].join("\n") + "\n");

    const activity = capture();
    assert.equal(await runCoreCommand(["status", "d-act-filter", "--activity"], { io: activity.io }), 0);
    const output = activity.stdout.join("\n");
    assert.match(output, /1\/5 events/);
    assert.match(output, /visible text event/);
    assert.doesNotMatch(output, /session\.status/);
    assert.doesNotMatch(output, /session\.diff/);
    assert.doesNotMatch(output, /file\.watcher\.updated/);
    assert.doesNotMatch(output, /session\.updated/);
  });
});

test("status --activity formats reasoning events with indented content", async () => {
  await withCliEnv(async (root) => {
    appendRegistryEvent({ deployment_id: "d-act-reasoning", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z" });
    const deployDir = join(root, "deployments", "d-act-reasoning");
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(join(deployDir, "activity.jsonl"), [
      JSON.stringify({ deployId: "d-act-reasoning", timestamp: "2026-04-26T00:00:00.000Z", kind: "thinking", source: "opencode", body: "part=reasoning Let me analyze the problem and find a solution." }),
    ].join("\n") + "\n");

    const activity = capture();
    assert.equal(await runCoreCommand(["status", "d-act-reasoning", "--activity"], { io: activity.io }), 0);
    const output = activity.stdout.join("\n");
    assert.match(output, /reasoning/);
    assert.match(output, /    Let me analyze the problem and find a solution\./);
    assert.doesNotMatch(output, /part=reasoning/);
  });
});

test("status --activity strips part=thinking role=assistant prefix for kind=thinking events", async () => {
  await withCliEnv(async (root) => {
    appendRegistryEvent({ deployment_id: "d-act-thinking", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z" });
    const deployDir = join(root, "deployments", "d-act-thinking");
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(join(deployDir, "activity.jsonl"), [
      // Realistic opencode plugin schema: kind="thinking" with body produced by summarizeMessageData:
      // "part=thinking role=assistant <thinking content>"
      JSON.stringify({ deployId: "d-act-thinking", timestamp: "2026-04-26T00:00:00.000Z", kind: "thinking", source: "opencode", body: "part=thinking role=assistant I should consider the edge cases first." }),
    ].join("\n") + "\n");

    const activity = capture();
    assert.equal(await runCoreCommand(["status", "d-act-thinking", "--activity"], { io: activity.io }), 0);
    const output = activity.stdout.join("\n");
    assert.match(output, /reasoning/);
    assert.match(output, /    I should consider the edge cases first\./);
    assert.doesNotMatch(output, /part=thinking/);
    assert.doesNotMatch(output, /role=assistant/);
  });
});

test("status --report combined with --activity is a parse error", async () => {
  await withCliEnv(async () => {
    appendRegistryEvent({ deployment_id: "d-report-conflict", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z" });
    const captured = capture();
    const code = await runCoreCommand(["status", "d-report-conflict", "--report", "--activity"], { io: captured.io });
    assert.equal(code, 1);
    assert.match(captured.stderr.join("\n"), /--report is standalone and not combinable with --activity/);
  });
});

test("status --artifacts combined with --wait is a parse error", async () => {
  await withCliEnv(async () => {
    appendRegistryEvent({ deployment_id: "d-artifacts-conflict", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z" });
    const captured = capture();
    const code = await runCoreCommand(["status", "d-artifacts-conflict", "--artifacts", "--wait"], { io: captured.io });
    assert.equal(code, 1);
    assert.match(captured.stderr.join("\n"), /--artifacts is standalone and not combinable with --wait/);
  });
});

test("status --report combined with --artifacts is a parse error", async () => {
  await withCliEnv(async () => {
    appendRegistryEvent({ deployment_id: "d-both-standalone", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z" });
    const captured = capture();
    const code = await runCoreCommand(["status", "d-both-standalone", "--report", "--artifacts"], { io: captured.io });
    assert.equal(code, 1);
    assert.match(captured.stderr.join("\n"), /--report is standalone and not combinable with --artifacts/);
  });
});

test("status --activity formats tool actions with concise tool name and target", async () => {
  await withCliEnv(async (root) => {
    appendRegistryEvent({ deployment_id: "d-act-tools", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z" });
    const deployDir = join(root, "deployments", "d-act-tools");
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(join(deployDir, "activity.jsonl"), [
      JSON.stringify({ deployId: "d-act-tools", timestamp: "2026-04-26T00:00:00.000Z", kind: "tool_use", source: "opencode", body: "tool=bash", metadata: { tool: "bash", args: { command: "git status" } } }),
      JSON.stringify({ deployId: "d-act-tools", timestamp: "2026-04-26T00:00:01.000Z", kind: "tool_result", source: "opencode", body: "tool=bash", metadata: { tool: "bash", args: { command: "git status" } } }),
    ].join("\n") + "\n");

    const activity = capture();
    assert.equal(await runCoreCommand(["status", "d-act-tools", "--activity"], { io: activity.io }), 0);
    const output = activity.stdout.join("\n");
    assert.match(output, /tool\s+bash: git status/);
    assert.match(output, /result\s+bash: git status/);
    assert.doesNotMatch(output, /"command"/);
    assert.doesNotMatch(output, /"args"/);
  });
});

test("status --activity redacts secrets in tool-action target from metadata.args.command", async () => {
  await withCliEnv(async (root) => {
    appendRegistryEvent({ deployment_id: "d-act-secret", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z" });
    const deployDir = join(root, "deployments", "d-act-secret");
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(join(deployDir, "activity.jsonl"), [
      JSON.stringify({ deployId: "d-act-secret", timestamp: "2026-04-26T00:00:00.000Z", kind: "tool_use", source: "opencode", body: "tool=bash", metadata: { tool: "bash", args: { command: `curl -H 'Authorization: ${["Bearer", "sk-leaked-token-12345"].join(" ")}' https://api.example.com` } } }),
      JSON.stringify({ deployId: "d-act-secret", timestamp: "2026-04-26T00:00:01.000Z", kind: "tool_result", source: "opencode", body: "tool=bash", metadata: { tool: "bash", summary: "export TOKEN=sk-leaked-token-12345 && npm publish" } }),
    ].join("\n") + "\n");

    const activity = capture();
    assert.equal(await runCoreCommand(["status", "d-act-secret", "--activity"], { io: activity.io }), 0);
    const output = activity.stdout.join("\n");
    assert.match(output, /tool\s+bash: curl -H 'Authorization: \[REDACTED\]/);
    assert.match(output, /result\s+bash: export \[REDACTED\]/);
    assert.doesNotMatch(output, /sk-leaked-token-12345/);
  });
});

test("status --activity groups events by agent/session source", async () => {
  await withCliEnv(async (root) => {
    appendRegistryEvent({ deployment_id: "d-act-group", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z" });
    const deployDir = join(root, "deployments", "d-act-group");
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(join(deployDir, "activity.jsonl"), [
      JSON.stringify({ deployId: "d-act-group", timestamp: "2026-04-26T00:00:00.000Z", kind: "text", source: "ses_abc", body: "event from session abc" }),
      JSON.stringify({ deployId: "d-act-group", timestamp: "2026-04-26T00:00:01.000Z", kind: "text", source: "ses_def", body: "event from session def" }),
    ].join("\n") + "\n");

    const activity = capture();
    assert.equal(await runCoreCommand(["status", "d-act-group", "--activity"], { io: activity.io }), 0);
    const output = activity.stdout.join("\n");
    assert.match(output, /--- ses_abc \(1\) ---/);
    assert.match(output, /--- ses_def \(1\) ---/);
    assert.match(output, /event from session abc/);
    assert.match(output, /event from session def/);
  });
});

test("status --activity --verbose shows all events including noise", async () => {
  await withCliEnv(async (root) => {
    appendRegistryEvent({ deployment_id: "d-act-verbose", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z" });
    const deployDir = join(root, "deployments", "d-act-verbose");
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(join(deployDir, "activity.jsonl"), [
      JSON.stringify({ deployId: "d-act-verbose", timestamp: "2026-04-26T00:00:00.000Z", kind: "text", source: "opencode", body: "session.status: idle" }),
      JSON.stringify({ deployId: "d-act-verbose", timestamp: "2026-04-26T00:00:01.000Z", kind: "text", source: "opencode", body: "session.diff: diff=[]" }),
      JSON.stringify({ deployId: "d-act-verbose", timestamp: "2026-04-26T00:00:02.000Z", kind: "text", source: "opencode", body: "visible text event" }),
    ].join("\n") + "\n");

    const activity = capture();
    assert.equal(await runCoreCommand(["status", "d-act-verbose", "--activity", "--verbose"], { io: activity.io }), 0);
    const output = activity.stdout.join("\n");
    assert.match(output, /3 events \[verbose\]/);
    assert.match(output, /session\.status/);
    assert.match(output, /session\.diff/);
    assert.match(output, /visible text event/);
  });
});

test("status --wait --activity shows activity tail during poll", async () => {
  await withCliEnv(async (root) => {
    appendRegistryEvent({ deployment_id: "d-wait-act", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", effective_timeout_seconds: 120 });
    const deployDir = join(root, "deployments", "d-wait-act");
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(join(deployDir, "activity.jsonl"), [
      JSON.stringify({ deployId: "d-wait-act", timestamp: "2026-04-26T00:00:00.000Z", kind: "text", source: "opencode", body: "event one" }),
      JSON.stringify({ deployId: "d-wait-act", timestamp: "2026-04-26T00:00:01.000Z", kind: "text", source: "opencode", body: "event two" }),
      JSON.stringify({ deployId: "d-wait-act", timestamp: "2026-04-26T00:00:02.000Z", kind: "text", source: "opencode", body: "event three" }),
    ].join("\n") + "\n");

    const captured = capture();
    let sleeps = 0;
    let nowMs = 0;
    const code = await runCoreCommand(["status", "d-wait-act", "--wait", "--activity"], {
      io: captured.io,
      clock: () => nowMs,
      sleep: async (ms) => {
        sleeps += 1;
        nowMs += ms;
        appendRegistryEvent({ deployment_id: "d-wait-act", team: "builder", event: "completed", timestamp: "2026-04-26T00:00:10.000Z", status: "success", summary: "done" });
      },
    });

    assert.equal(code, 0);
    assert.equal(sleeps, 1);
    const output = captured.stdout.join("\n");
    assert.match(output, /Waiting for deployment: d-wait-act/);
    assert.match(output, /--- activity tail/);
    assert.match(output, /event three/);
    assert.match(output, /success - done/);
  });
});

test("status --wait --activity tail is incremental across polls", async () => {
  await withCliEnv(async (root) => {
    appendRegistryEvent({ deployment_id: "d-wait-incr", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", effective_timeout_seconds: 120 });
    const deployDir = join(root, "deployments", "d-wait-incr");
    mkdirSync(deployDir, { recursive: true });
    const activityFile = join(deployDir, "activity.jsonl");
    writeFileSync(activityFile, [
      JSON.stringify({ deployId: "d-wait-incr", timestamp: "2026-04-26T00:00:00.000Z", kind: "text", source: "opencode", body: "event one" }),
      JSON.stringify({ deployId: "d-wait-incr", timestamp: "2026-04-26T00:00:01.000Z", kind: "text", source: "opencode", body: "event two" }),
    ].join("\n") + "\n");

    const captured = capture();
    let sleeps = 0;
    let nowMs = 0;
    const code = await runCoreCommand(["status", "d-wait-incr", "--wait", "--activity"], {
      io: captured.io,
      clock: () => nowMs,
      sleep: async (ms) => {
        sleeps += 1;
        nowMs += ms;
        if (sleeps === 1) {
          // unchanged activity: no new events appended
          return;
        }
        if (sleeps === 2) {
          // append a new event then mark completed on the third sleep
          writeFileSync(activityFile, [
            JSON.stringify({ deployId: "d-wait-incr", timestamp: "2026-04-26T00:00:00.000Z", kind: "text", source: "opencode", body: "event one" }),
            JSON.stringify({ deployId: "d-wait-incr", timestamp: "2026-04-26T00:00:01.000Z", kind: "text", source: "opencode", body: "event two" }),
            JSON.stringify({ deployId: "d-wait-incr", timestamp: "2026-04-26T00:00:20.000Z", kind: "text", source: "opencode", body: "event three" }),
          ].join("\n") + "\n");
          return;
        }
        appendRegistryEvent({ deployment_id: "d-wait-incr", team: "builder", event: "completed", timestamp: "2026-04-26T00:00:30.000Z", status: "success", summary: "done" });
      },
    });

    assert.equal(code, 0);
    assert.equal(sleeps, 3);
    const output = captured.stdout.join("\n");
    // first poll prints initial tail (last 10 of visible = 2 events)
    // second poll: unchanged activity prints nothing (incremental)
    // third poll: only the new event three is emitted
    const tailHeaders = output.match(/--- activity tail/g) ?? [];
    assert.equal(tailHeaders.length, 2, "should print tail only when there is something new to show");
    // event two must appear exactly once (initial tail, not reprinted on unchanged poll)
    const eventTwoOccurrences = output.match(/event two/g) ?? [];
    assert.equal(eventTwoOccurrences.length, 1, "unchanged activity must not reprint previous events");
    // event three should be emitted once (on the third poll after it was appended)
    const eventThreeOccurrences = output.match(/event three/g) ?? [];
    assert.equal(eventThreeOccurrences.length, 1, "new event should be emitted once");
    assert.match(output, /success - done/);
  });
});

test("status --wait --activity flushes final activity batch on terminal status", async () => {
  await withCliEnv(async (root) => {
    appendRegistryEvent({ deployment_id: "d-wait-final", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", effective_timeout_seconds: 120 });
    const deployDir = join(root, "deployments", "d-wait-final");
    mkdirSync(deployDir, { recursive: true });
    const activityFile = join(deployDir, "activity.jsonl");
    writeFileSync(activityFile, [
      JSON.stringify({ deployId: "d-wait-final", timestamp: "2026-04-26T00:00:00.000Z", kind: "text", source: "opencode", body: "event one" }),
    ].join("\n") + "\n");

    const captured = capture();
    let sleeps = 0;
    let nowMs = 0;
    const code = await runCoreCommand(["status", "d-wait-final", "--wait", "--activity"], {
      io: captured.io,
      clock: () => nowMs,
      sleep: async (ms) => {
        sleeps += 1;
        nowMs += ms;
        if (sleeps === 1) {
          // append a late event then mark completed on the second sleep
          writeFileSync(activityFile, [
            JSON.stringify({ deployId: "d-wait-final", timestamp: "2026-04-26T00:00:00.000Z", kind: "text", source: "opencode", body: "event one" }),
            JSON.stringify({ deployId: "d-wait-final", timestamp: "2026-04-26T00:00:20.000Z", kind: "text", source: "opencode", body: "event two (final)" }),
          ].join("\n") + "\n");
          return;
        }
        appendRegistryEvent({ deployment_id: "d-wait-final", team: "builder", event: "completed", timestamp: "2026-04-26T00:00:30.000Z", status: "success", summary: "done" });
      },
    });

    assert.equal(code, 0);
    assert.equal(sleeps, 2);
    const output = captured.stdout.join("\n");
    // The late event "event two (final)" must appear in the final flush
    assert.match(output, /event two \(final\)/, "final activity batch must be flushed on terminal status");
    assert.match(output, /success - done/);
  });
});

test("status --wait --activity emits zero ANSI codes in non-TTY mode (AC2, NFR3)", async () => {
  await withCliEnv(async (root) => {
    appendRegistryEvent({ deployment_id: "d-noansi", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", effective_timeout_seconds: 120 });
    const deployDir = join(root, "deployments", "d-noansi");
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(join(deployDir, "activity.jsonl"), [
      JSON.stringify({ deployId: "d-noansi", timestamp: "2026-04-26T00:00:00.000Z", kind: "text", source: "opencode", body: "event one" }),
      JSON.stringify({ deployId: "d-noansi", timestamp: "2026-04-26T00:00:01.000Z", kind: "text", source: "opencode", body: "event two" }),
    ].join("\n") + "\n");

    const originalIsTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const writes: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    try {
      Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
      process.stdout.write = ((chunk: unknown) => { writes.push(String(chunk)); return true; }) as typeof process.stdout.write;

      const captured = capture();
      let nowMs = 0;
      const code = await runCoreCommand(["status", "d-noansi", "--wait", "--activity"], {
        io: captured.io,
        clock: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
          appendRegistryEvent({ deployment_id: "d-noansi", team: "builder", event: "completed", timestamp: "2026-04-26T00:00:10.000Z", status: "success", summary: "done" });
        },
      });

      assert.equal(code, 0);
      const allOutput = [...writes, ...captured.stdout].join("\n");
      assert.doesNotMatch(allOutput, /\x1b/, "non-TTY output must contain zero ANSI escape codes");
      assert.match(captured.stdout.join("\n"), /event one/);
      assert.match(captured.stdout.join("\n"), /event two/);
    } finally {
      process.stdout.write = originalWrite;
      if (originalIsTtyDescriptor) Object.defineProperty(process.stdout, "isTTY", originalIsTtyDescriptor);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
    }
  });
});

test("status --wait --activity uses ANSI cursor control in TTY mode (AC1, FR1)", async () => {
  await withCliEnv(async (root) => {
    appendRegistryEvent({ deployment_id: "d-tty-act", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", effective_timeout_seconds: 120 });
    const deployDir = join(root, "deployments", "d-tty-act");
    mkdirSync(deployDir, { recursive: true });
    const activityFile = join(deployDir, "activity.jsonl");
    writeFileSync(activityFile, [
      JSON.stringify({ deployId: "d-tty-act", timestamp: "2026-04-26T00:00:00.000Z", kind: "text", source: "opencode", body: "event one" }),
      JSON.stringify({ deployId: "d-tty-act", timestamp: "2026-04-26T00:00:01.000Z", kind: "text", source: "opencode", body: "event two" }),
    ].join("\n") + "\n");

    const originalIsTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const writes: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    try {
      Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
      process.stdout.write = ((chunk: unknown) => { writes.push(String(chunk)); return true; }) as typeof process.stdout.write;

      const captured = capture();
      let sleeps = 0;
      let nowMs = 0;
      const code = await runCoreCommand(["status", "d-tty-act", "--wait", "--activity"], {
        io: captured.io,
        clock: () => nowMs,
        sleep: async (ms) => {
          sleeps += 1;
          nowMs += ms;
          if (sleeps === 1) {
            writeFileSync(activityFile, [
              JSON.stringify({ deployId: "d-tty-act", timestamp: "2026-04-26T00:00:00.000Z", kind: "text", source: "opencode", body: "event one" }),
              JSON.stringify({ deployId: "d-tty-act", timestamp: "2026-04-26T00:00:01.000Z", kind: "text", source: "opencode", body: "event two" }),
              JSON.stringify({ deployId: "d-tty-act", timestamp: "2026-04-26T00:00:20.000Z", kind: "text", source: "opencode", body: "event three" }),
            ].join("\n") + "\n");
            return;
          }
          appendRegistryEvent({ deployment_id: "d-tty-act", team: "builder", event: "completed", timestamp: "2026-04-26T00:00:30.000Z", status: "success", summary: "done" });
        },
      });

      assert.equal(code, 0);
      assert.equal(sleeps, 2);
      const ansiOutput = writes.join("");
      assert.match(ansiOutput, /\x1b\[\d+A/, "TTY mode must emit cursor-up ANSI code");
      assert.match(ansiOutput, /\x1b\[K/, "TTY mode must emit line-clear ANSI code");
      assert.match(ansiOutput, /\x1b\[J/, "TTY mode must emit screen-clear-from-cursor ANSI code");
      const ioOutput = captured.stdout.join("\n");
      assert.match(ioOutput, /--- activity tail/);
      assert.match(ioOutput, /event three/, "new events must appear in TTY output");
    } finally {
      process.stdout.write = originalWrite;
      if (originalIsTtyDescriptor) Object.defineProperty(process.stdout, "isTTY", originalIsTtyDescriptor);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
    }
  });
});

test("status --activity standalone shows full grouped activity unchanged (AC3, FR10)", async () => {
  await withCliEnv(async (root) => {
    appendRegistryEvent({ deployment_id: "d-act-regression", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z" });
    const deployDir = join(root, "deployments", "d-act-regression");
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(join(deployDir, "activity.jsonl"), [
      JSON.stringify({ deployId: "d-act-regression", timestamp: "2026-04-26T00:00:00.000Z", kind: "text", source: "ses_alpha", body: "alpha event one" }),
      JSON.stringify({ deployId: "d-act-regression", timestamp: "2026-04-26T00:00:01.000Z", kind: "text", source: "ses_alpha", body: "alpha event two" }),
      JSON.stringify({ deployId: "d-act-regression", timestamp: "2026-04-26T00:00:02.000Z", kind: "text", source: "ses_beta", body: "beta event one" }),
    ].join("\n") + "\n");

    const activity = capture();
    assert.equal(await runCoreCommand(["status", "d-act-regression", "--activity"], { io: activity.io }), 0);
    const output = activity.stdout.join("\n");
    assert.match(output, /Activity timeline - d-act-regression \(3\/3 events\)/);
    assert.match(output, /--- ses_alpha \(2\) ---/);
    assert.match(output, /alpha event one/);
    assert.match(output, /alpha event two/);
    assert.match(output, /--- ses_beta \(1\) ---/);
    assert.match(output, /beta event one/);
    assert.doesNotMatch(output, /\[verbose\]/, "standalone --activity must not show verbose label without --verbose");
  });
});

test("status --activity keeps non-empty session.diff events visible", async () => {
  await withCliEnv(async (root) => {
    appendRegistryEvent({ deployment_id: "d-act-diff", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z" });
    const deployDir = join(root, "deployments", "d-act-diff");
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(join(deployDir, "activity.jsonl"), [
      JSON.stringify({ deployId: "d-act-diff", timestamp: "2026-04-26T00:00:00.000Z", kind: "text", source: "opencode", body: "session.diff: diff=[file.ts]" }),
      JSON.stringify({ deployId: "d-act-diff", timestamp: "2026-04-26T00:00:01.000Z", kind: "text", source: "opencode", body: "session.diff: diff=[]" }),
    ].join("\n") + "\n");

    const activity = capture();
    assert.equal(await runCoreCommand(["status", "d-act-diff", "--activity"], { io: activity.io }), 0);
    const output = activity.stdout.join("\n");
    assert.match(output, /diff=\[file\.ts\]/, "non-empty diff must remain visible");
    assert.doesNotMatch(output, /diff=\[\]\s*\n/, "empty diff must be filtered out");
  });
});

test("status --verbose without --activity is a parse error", async () => {
  await withCliEnv(async () => {
    appendRegistryEvent({ deployment_id: "d-verbose-err", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z" });
    const captured = capture();
    const code = await runCoreCommand(["status", "d-verbose-err", "--verbose"], { io: captured.io });
    assert.equal(code, 1);
    assert.match(captured.stderr.join("\n"), /--verbose requires --activity/);
  });
});

test("compactActivityTail suppresses message.part.updated events with empty content (FR6, AC4)", () => {
  const events = [
    { deployId: "d-test", timestamp: "2026-04-26T00:00:00.000Z", kind: "text" as const, source: "agent", body: "message.part.updated: part=text role=assistant " },
    { deployId: "d-test", timestamp: "2026-04-26T00:00:01.000Z", kind: "text" as const, source: "agent", body: "message.part.updated: part=text role=assistant actual content" },
  ];
  const compacted = compactActivityTail(events);
  assert.equal(compacted.length, 1);
  assert.match(compacted[0].body, /agent: actual content/);
});

test("compactActivityTail collapses consecutive same-source same-type text events (FR4, AC5)", () => {
  const events = [
    { deployId: "d-test", timestamp: "2026-04-26T00:00:00.000Z", kind: "text" as const, source: "agent", body: "message.part.updated: part=text role=assistant checking" },
    { deployId: "d-test", timestamp: "2026-04-26T00:00:01.000Z", kind: "text" as const, source: "agent", body: "message.part.updated: part=text role=assistant  the" },
    { deployId: "d-test", timestamp: "2026-04-26T00:00:02.000Z", kind: "text" as const, source: "agent", body: "message.part.updated: part=text role=assistant  file" },
  ];
  const compacted = compactActivityTail(events);
  assert.equal(compacted.length, 1);
  assert.match(compacted[0].body, /agent: checking the file/);
});

test("compactActivityTail collapses consecutive tool_use events (FR5)", () => {
  const events = [
    { deployId: "d-test", timestamp: "2026-04-26T00:00:00.000Z", kind: "text" as const, source: "agent", body: "message.part.updated: part=tool_use role=assistant chunk 1" },
    { deployId: "d-test", timestamp: "2026-04-26T00:00:01.000Z", kind: "text" as const, source: "agent", body: "message.part.updated: part=tool_use role=assistant chunk 2" },
  ];
  const compacted = compactActivityTail(events);
  assert.equal(compacted.length, 1);
  assert.match(compacted[0].body, /agent: tool chunks received/);
});

test("compactActivityTail starts new group on type change text to tool (FR8)", () => {
  const events = [
    { deployId: "d-test", timestamp: "2026-04-26T00:00:00.000Z", kind: "text" as const, source: "agent", body: "message.part.updated: part=text role=assistant some text" },
    { deployId: "d-test", timestamp: "2026-04-26T00:00:01.000Z", kind: "text" as const, source: "agent", body: "message.part.updated: part=tool_use role=assistant tool call" },
    { deployId: "d-test", timestamp: "2026-04-26T00:00:02.000Z", kind: "text" as const, source: "agent", body: "message.part.updated: part=text role=assistant more text" },
  ];
  const compacted = compactActivityTail(events);
  assert.equal(compacted.length, 3);
  assert.match(compacted[0].body, /agent: some text/);
  assert.match(compacted[1].body, /agent: tool chunks received/);
  assert.match(compacted[2].body, /agent: more text/);
});

test("compactActivityTail starts new group on source change", () => {
  const events = [
    { deployId: "d-test", timestamp: "2026-04-26T00:00:00.000Z", kind: "text" as const, source: "agent-a", body: "message.part.updated: part=text role=assistant text from a" },
    { deployId: "d-test", timestamp: "2026-04-26T00:00:01.000Z", kind: "text" as const, source: "agent-b", body: "message.part.updated: part=text role=assistant text from b" },
  ];
  const compacted = compactActivityTail(events);
  assert.equal(compacted.length, 2);
  assert.match(compacted[0].body, /agent-a: text from a/);
  assert.match(compacted[1].body, /agent-b: text from b/);
});

test("compactActivityTail passes non-message.part.updated events through unchanged", () => {
  const events = [
    { deployId: "d-test", timestamp: "2026-04-26T00:00:00.000Z", kind: "text" as const, source: "opencode", body: "normal event one" },
    { deployId: "d-test", timestamp: "2026-04-26T00:00:01.000Z", kind: "text" as const, source: "agent", body: "message.part.updated: part=text role=assistant text" },
    { deployId: "d-test", timestamp: "2026-04-26T00:00:02.000Z", kind: "text" as const, source: "opencode", body: "normal event two" },
  ];
  const compacted = compactActivityTail(events);
  assert.equal(compacted.length, 3);
  assert.equal(compacted[0].body, "normal event one");
  assert.match(compacted[1].body, /agent: text/);
  assert.equal(compacted[2].body, "normal event two");
});

test("compactActivityTail truncates long text preview at 60 characters (FR7)", () => {
  const longText = "a".repeat(100);
  const events = [
    { deployId: "d-test", timestamp: "2026-04-26T00:00:00.000Z", kind: "text" as const, source: "agent", body: `message.part.updated: part=text role=assistant ${longText}` },
  ];
  const compacted = compactActivityTail(events);
  assert.equal(compacted.length, 1);
  const body = compacted[0].body;
  assert.ok(!body.includes("a".repeat(61)), "body should not contain more than 60 chars");
  assert.ok(body.endsWith("..."), "body should end with ellipsis");
  assert.equal(body.length, "agent: ".length + 60 + 3);
});

test("runCoreCommand exposes registry list, show, and complete", async () => {
  await withCliEnv(async () => {
    appendRegistryEvent({ deployment_id: "d-reg-1", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z" });

    const list = capture();
    assert.equal(await runCoreCommand(["registry", "list", "--team", "builder", "--limit", "1"], { io: list.io }), 0);
    assert.match(list.stdout.join("\n"), /d-reg-1/);

    const listJson = capture();
    assert.equal(await runCoreCommand(["registry", "list", "--team", "builder", "--json"], { io: listJson.io }), 0);
    assert.equal(JSON.parse(listJson.stdout.join("\n"))[0].deploy_id, "d-reg-1");

    const complete = capture();
    assert.equal(await runCoreCommand(["registry", "complete", "d-reg-1", "--status", "success", "--summary", "done"], { io: complete.io }), 0);
    assert.match(complete.stdout.join("\n"), /Completed d-reg-1/);

    const show = capture();
    assert.equal(await runCoreCommand(["registry", "show", "d-reg-1"], { io: show.io }), 0);
    assert.match(show.stdout.join("\n"), /Status:\s+success/);
    assert.match(show.stdout.join("\n"), /Summary:\s+done/);

    const showJson = capture();
    assert.equal(await runCoreCommand(["registry", "show", "d-reg-1", "--json"], { io: showJson.io }), 0);
    assert.equal(JSON.parse(showJson.stdout.join("\n")).status, "success");
  });
});

test("registry complete stages only live foreground Pi payloads and keeps other runtimes immediate", async () => {
  await withCliEnv(async () => {
    const foregroundId = "d-pi-foreground";
    const foregroundDir = getDeployPaths(foregroundId).deployDir;
    mkdirSync(foregroundDir, { recursive: true });
    appendRegistryEvent({ deployment_id: foregroundId, team: "builder", event: "started", timestamp: "2026-08-30T00:00:00.000Z", runtime: "pi", binary: "ppa" });
    process.env[PA_PI_EXECUTION_MODE_ENV] = "foreground";
    process.env["PA_DEPLOYMENT_ID"] = foregroundId;
    process.env["PA_DEPLOYMENT_DIR"] = foregroundDir;

    const staged = capture();
    assert.equal(await runCoreCommand([
      "registry", "complete", foregroundId, "--status", "success", "--summary", "foreground done", "--log-file", "/tmp/pi.md", "--rating-overall", "4", "--rating-quality", "5",
    ], { binaryName: "ppa", io: staged.io }), 0);
    assert.match(staged.stdout.join("\n"), /Staged .*publishes when foreground Pi exits/);
    assert.equal(queryDeploymentStatus(foregroundId)?.status, "running");
    assert.equal(getDeploymentEvents(foregroundId).filter((event) => event.event === "completed" || event.event === "crashed").length, 0);
    assert.equal(statSync(join(foregroundDir, PI_FOREGROUND_COMPLETION_FILE)).mode & 0o777, 0o600);
    const payload = readPiForegroundCompletion(foregroundDir);
    assert.ok(payload);
    assert.deepEqual(payload, {
      type: "registry_complete",
      deploymentId: foregroundId,
      status: "success",
      timestamp: payload.timestamp,
      summary: "foreground done",
      logFile: "/tmp/pi.md",
      rating: { source: "agent", overall: 4, quality: 5 },
    });

    const oversized = capture();
    assert.equal(await runCoreCommand(["registry", "complete", foregroundId, "--status", "success", "--summary", "x".repeat(2_001)], { binaryName: "ppa", io: oversized.io }), 1);
    assert.match(oversized.stderr.join("\n"), /Could not stage.*summary is invalid/);
    assert.equal(queryDeploymentStatus(foregroundId)?.status, "running");

    const backgroundId = "d-pi-background";
    appendRegistryEvent({ deployment_id: backgroundId, team: "builder", event: "started", timestamp: "2026-08-30T00:01:00.000Z", runtime: "pi", binary: "ppa" });
    process.env[PA_PI_EXECUTION_MODE_ENV] = "background";
    process.env["PA_DEPLOYMENT_ID"] = backgroundId;
    const background = capture();
    assert.equal(await runCoreCommand(["registry", "complete", backgroundId, "--status", "success", "--summary", "background done"], { binaryName: "ppa", io: background.io }), 0);
    assert.match(background.stdout.join("\n"), /Completed .*status success/);
    assert.equal(queryDeploymentStatus(backgroundId)?.status, "success");

    for (const [runtime, binary] of [["opencode", "opa"], ["opaque-historical", "historical-client"]] as const) {
      const id = `d-${runtime}-foreground`;
      appendRegistryEvent({ deployment_id: id, team: "builder", event: "started", timestamp: "2026-08-30T00:02:00.000Z", runtime, binary });
      process.env[PA_PI_EXECUTION_MODE_ENV] = "foreground";
      process.env["PA_DEPLOYMENT_ID"] = id;
      process.env["PA_DEPLOYMENT_DIR"] = getDeployPaths(id).deployDir;
      const immediate = capture();
      assert.equal(await runCoreCommand(["registry", "complete", id, "--status", "success", "--summary", `${runtime} done`], { binaryName: binary, io: immediate.io }), 0);
      assert.match(immediate.stdout.join("\n"), /Completed .*status success/);
      assert.equal(queryDeploymentStatus(id)?.status, "success");
    }
  });
});

test("runCoreCommand exposes registry update, search, analytics, clean, and sweep", async () => {
  await withCliEnv(async () => {
    appendRegistryEvent({ deployment_id: "d-reg-extra", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", pid: 999999, summary: "build registry parity" });
    appendRegistryEvent({ deployment_id: "d-reg-extra", team: "builder", event: "completed", timestamp: "2026-04-26T00:01:00.000Z", status: "success", summary: "done", rating: { source: "agent", overall: 3.5, productivity: 4, quality: 3 } });
    appendRegistryEvent({ deployment_id: "d-reg-eval", team: "builder", event: "started", timestamp: "2026-04-26T00:02:00.000Z" });
    appendEvaluatorResult({
      target_deployment_id: "d-reg-extra",
      evaluator_deployment_id: "d-reg-eval",
      summary: "independent evaluation",
      evidence_refs: ["deployments/d-reg-extra/primer.md"],
      rating: { source: "system", overall: 4, metrics: { human_agency: 5, quality: 4 } },
    });

    const update = capture();
    assert.equal(await runCoreCommand(["registry", "update", "d-reg-extra", "--summary", "updated", "--rating-overall", "4"], { io: update.io }), 0);
    assert.match(update.stdout.join("\n"), /Updated: d-reg-extra/);

    const search = capture();
    assert.equal(await runCoreCommand(["registry", "search", "registry", "--limit", "5"], { io: search.io }), 0);
    assert.match(search.stdout.join("\n"), /d-reg-extra/);

    const analyticsTeams = capture();
    assert.equal(await runCoreCommand(["registry", "analytics", "--view", "teams"], { io: analyticsTeams.io }), 0);
    assert.match(analyticsTeams.stdout.join("\n"), /Team Activity/);

    const analyticsRatings = capture();
    assert.equal(await runCoreCommand(["registry", "analytics", "--view", "ratings"], { io: analyticsRatings.io }), 0);
    assert.match(analyticsRatings.stdout.join("\n"), /SelfSrc/);
    assert.match(analyticsRatings.stdout.join("\n"), /EvalSrc/);
    assert.match(analyticsRatings.stdout.join("\n"), /HumanAgency/);
    assert.match(analyticsRatings.stdout.join("\n"), /d-reg-extra/);
    assert.match(analyticsRatings.stdout.join("\n"), /agent/);
    assert.match(analyticsRatings.stdout.join("\n"), /system/);
    assert.match(analyticsRatings.stdout.join("\n"), /5/);

    const sweep = capture();
    assert.equal(await runCoreCommand(["registry", "sweep"], { io: sweep.io }), 0);
    assert.match(sweep.stdout.join("\n"), /orphaned deployment/);

    const clean = capture();
    assert.equal(await runCoreCommand(["registry", "clean", "--threshold", "1"], { io: clean.io }), 0);
    assert.match(clean.stdout.join("\n"), /orphaned deployment|No orphaned/);
  });
});

test("registry ticket association CLI verifies projection and current-ticket consumers", async () => {
  await withCliEnv(async (root) => {
    const otherRepo = join(root, "other-repo");
    mkdirSync(otherRepo, { recursive: true });
    writeFileSync(join(root, "config", "repos.yaml"), `repos:\n  pa-platform:\n    path: ${join(root, "repo")}\n    description: Test repo\n    prefix: PAP\n  other:\n    path: ${otherRepo}\n    description: Other repo\n    prefix: OTH\n`);
    const ticketsDir = join(root, "tickets");
    mkdirSync(ticketsDir, { recursive: true });
    for (const id of ["PAP-001", "PAP-002"]) writeFileSync(join(ticketsDir, `${id}.json`), JSON.stringify({ id, project: "pa-platform", title: id }));
    writeFileSync(join(ticketsDir, "OTH-001.json"), JSON.stringify({ id: "OTH-001", project: "other", title: "OTH-001" }));
    writeFileSync(join(ticketsDir, "PAP-900.json"), JSON.stringify({ _alias: true, movedTo: "../outside" }));
    writeFileSync(join(root, "outside.json"), "{outside-malformed-json");

    const deployId = "d-cli-associate";
    const primerDir = join(root, "deployments", deployId);
    const primerPath = join(primerDir, "primer.md");
    mkdirSync(primerDir, { recursive: true });
    writeFileSync(primerPath, "immutable primer bytes\n");
    appendRegistryEvent({ deployment_id: deployId, team: "requirements", mode: "analyze", event: "started", timestamp: "2026-09-24T00:00:00Z", repo_root: join(root, "repo"), primer: `deployments/${deployId}/primer.md` });
    const immutableStart = getDeploymentEvents(deployId)[0];
    const immutablePrimer = readFileSync(primerPath);

    const mixed = capture();
    assert.equal(await runCoreCommand(["registry", "update", deployId, "--ticket", "PAP-001", "--expected-ticket", "none", "--actor", "operator", "--reason", "attach", "--summary", "mixed"], { binaryName: "ppa", io: mixed.io }), 1);
    assert.match(mixed.stderr.join("\n"), /cannot be mixed/);
    assert.equal(getDeploymentEvents(deployId).length, 1);
    assert.equal(queryDeploymentStatus(deployId)?.ticket_id, undefined);

    const incomplete = capture();
    assert.equal(await runCoreCommand(["registry", "update", deployId, "--ticket", "PAP-001", "--expected-ticket", "none"], { binaryName: "opa", io: incomplete.io }), 1);
    assert.match(incomplete.stderr.join("\n"), /requires --ticket, --expected-ticket, --actor, and --reason/);
    assert.equal(getDeploymentEvents(deployId).length, 1);

    const attach = capture();
    assert.equal(await runCoreCommand(["registry", "update", deployId, "--ticket", "PAP-001", "--expected-ticket", "none", "--actor", "  cli-operator  ", "--reason", "  ticket established  "], { binaryName: "ppa", io: attach.io }), 0);
    const attachOutput = attach.stdout.join("\n");
    assert.match(attachOutput, /Ticket association verified: d-cli-associate/);
    assert.match(attachOutput, /Previous ticket: none/);
    assert.match(attachOutput, /Requested ticket: PAP-001/);
    assert.match(attachOutput, /Current ticket: PAP-001/);
    assert.match(attachOutput, /Actor: cli-operator/);
    assert.match(attachOutput, /Reason: ticket established/);
    assert.match(attachOutput, /Write occurred: yes/);
    assert.equal(queryDeploymentStatus(deployId)?.ticket_id, "PAP-001");
    assert.deepEqual(getDeploymentEvents(deployId)[0], immutableStart);
    assert.deepEqual(readFileSync(primerPath), immutablePrimer);
    const attachedEvent = getDeploymentEvents(deployId)[1];
    assert.deepEqual({ event: attachedEvent?.event, previous: attachedEvent?.previous_ticket_id, ticket: attachedEvent?.ticket_id, actor: attachedEvent?.actor, reason: attachedEvent?.reason }, {
      event: "ticket-associated", previous: null, ticket: "PAP-001", actor: "cli-operator", reason: "ticket established",
    });

    const attachedShow = capture();
    assert.equal(await runCoreCommand(["registry", "show", deployId], { io: attachedShow.io }), 0);
    assert.match(attachedShow.stdout.join("\n"), /Launch Ticket: none/);
    assert.match(attachedShow.stdout.join("\n"), /Current Ticket: PAP-001/);

    const stale = capture();
    assert.equal(await runCoreCommand(["registry", "update", deployId, "--ticket", "PAP-002", "--expected-ticket", "none", "--actor", "operator", "--reason", "stale"], { binaryName: "opa", io: stale.io }), 1);
    assert.match(stale.stderr.join("\n"), /stale|expected ticket does not equal/i);
    assert.equal(getDeploymentEvents(deployId).length, 2);
    assert.equal(queryDeploymentStatus(deployId)?.ticket_id, "PAP-001");

    const replace = capture();
    assert.equal(await runCoreCommand(["registry", "update", deployId, "--ticket", "PAP-002", "--expected-ticket", "PAP-001", "--actor", "operator", "--reason", "correct ticket"], { binaryName: "pa-core", io: replace.io }), 0);
    assert.match(replace.stdout.join("\n"), /Previous ticket: PAP-001/);
    assert.match(replace.stdout.join("\n"), /Requested ticket: PAP-002/);
    assert.match(replace.stdout.join("\n"), /Current ticket: PAP-002/);
    assert.equal(getDeploymentEvents(deployId).filter((event) => event.event === "ticket-associated").length, 2);
    assert.equal(queryDeploymentStatus(deployId)?.ticket_id, "PAP-002");
    assert.deepEqual(getDeploymentEvents(deployId)[0], immutableStart);
    assert.deepEqual(readFileSync(primerPath), immutablePrimer);

    const oldTicketList = capture();
    assert.equal(await runCoreCommand(["registry", "list", "--ticket", "PAP-001"], { io: oldTicketList.io }), 0);
    assert.doesNotMatch(oldTicketList.stdout.join("\n"), /d-cli-associate/);
    const currentTicketList = capture();
    assert.equal(await runCoreCommand(["registry", "list", "--ticket", "PAP-002"], { io: currentTicketList.io }), 0);
    assert.match(currentTicketList.stdout.join("\n"), /CURRENT TICKET/);
    assert.match(currentTicketList.stdout.join("\n"), /d-cli-associate[\s\S]*PAP-002/);
    assert.deepEqual(getDeploymentsByTicketId("PAP-001").map((deployment) => deployment.deploy_id), []);
    assert.deepEqual(getDeploymentsByTicketId("PAP-002").map((deployment) => deployment.deploy_id), [deployId]);

    const replacedShow = capture();
    assert.equal(await runCoreCommand(["registry", "show", deployId, "--json"], { io: replacedShow.io }), 0);
    const shown = JSON.parse(replacedShow.stdout.join("\n")) as { ticket_id: string; launch_ticket_id: null; current_ticket_id: string };
    assert.deepEqual({ ticket: shown.ticket_id, launch: shown.launch_ticket_id, current: shown.current_ticket_id }, { ticket: "PAP-002", launch: null, current: "PAP-002" });

    for (const args of [
      ["--ticket", "PAP-002", "--expected-ticket", "PAP-002", "--actor", "a".repeat(129), "--reason", "too long actor"],
      ["--ticket", "PAP-002", "--expected-ticket", "PAP-002", "--actor", "operator", "--reason", "r".repeat(1_001)],
      ["--ticket", "PAP-999", "--expected-ticket", "PAP-002", "--actor", "operator", "--reason", "unknown ticket"],
      ["--ticket", "OTH-001", "--expected-ticket", "PAP-002", "--actor", "operator", "--reason", "cross-project ticket"],
    ]) {
      const rejected = capture();
      assert.equal(await runCoreCommand(["registry", "update", deployId, ...args], { io: rejected.io }), 1);
      assert.equal(getDeploymentEvents(deployId).length, 3);
      assert.equal(queryDeploymentStatus(deployId)?.ticket_id, "PAP-002");
    }

    for (const args of [
      ["--ticket", "../outside", "--expected-ticket", "PAP-002", "--actor", "operator", "--reason", "traversal"],
      ["--ticket", "/absolute/outside", "--expected-ticket", "PAP-002", "--actor", "operator", "--reason", "absolute"],
      ["--ticket", "PAP/001", "--expected-ticket", "PAP-002", "--actor", "operator", "--reason", "separator"],
      ["--ticket", "%2e%2e%2foutside", "--expected-ticket", "PAP-002", "--actor", "operator", "--reason", "encoded traversal"],
      ["--ticket", "PAP-001", "--expected-ticket", "../outside", "--actor", "operator", "--reason", "unsafe expectation"],
    ]) {
      const rejected = capture();
      assert.equal(await runCoreCommand(["registry", "update", deployId, ...args], { io: rejected.io }), 1);
      assert.match(rejected.stderr.join("\n"), /ticket ID is not canonical/);
      assert.doesNotMatch(rejected.stderr.join("\n"), /outside-malformed-json|Unexpected token/);
      assert.equal(getDeploymentEvents(deployId).length, 3);
      assert.equal(queryDeploymentStatus(deployId)?.ticket_id, "PAP-002");
    }
    const aliasEscape = capture();
    assert.equal(await runCoreCommand(["registry", "update", deployId, "--ticket", "PAP-900", "--expected-ticket", "PAP-002", "--actor", "operator", "--reason", "alias escape"], { io: aliasEscape.io }), 1);
    assert.match(aliasEscape.stderr.join("\n"), /requested ticket does not exist/);
    assert.equal(getDeploymentEvents(deployId).length, 3);
    assert.equal(queryDeploymentStatus(deployId)?.ticket_id, "PAP-002");

    appendRegistryEvent({ deployment_id: "d-cli-protected", team: "builder", mode: "implement", event: "started", timestamp: "2026-09-24T00:03:00Z", repo_root: join(root, "repo"), ticket_id: "PAP-001" });
    const protectedReplacement = capture();
    assert.equal(await runCoreCommand(["registry", "update", "d-cli-protected", "--ticket", "PAP-002", "--expected-ticket", "PAP-001", "--actor", "operator", "--reason", "replace protected"], { io: protectedReplacement.io }), 1);
    assert.match(protectedReplacement.stderr.join("\n"), /protected builder ticket replacement rejected/);
    assert.equal(getDeploymentEvents("d-cli-protected").length, 1);
    assert.equal(queryDeploymentStatus("d-cli-protected")?.ticket_id, "PAP-001");

    appendRegistryEvent({ deployment_id: "d-cli-terminal", team: "requirements", event: "started", timestamp: "2026-09-24T00:04:00Z", repo_root: join(root, "repo") });
    appendRegistryEvent({ deployment_id: "d-cli-terminal", team: "requirements", event: "completed", timestamp: "2026-09-24T00:05:00Z", status: "success" });
    const terminal = capture();
    assert.equal(await runCoreCommand(["registry", "update", "d-cli-terminal", "--ticket", "PAP-001", "--expected-ticket", "none", "--actor", "operator", "--reason", "late"], { io: terminal.io }), 1);
    assert.match(terminal.stderr.join("\n"), /only a running deployment/);
    assert.equal(getDeploymentEvents("d-cli-terminal").length, 2);
    assert.equal(queryDeploymentStatus("d-cli-terminal")?.ticket_id, undefined);
  });
});

test("runCoreCommand inspects malformed ownership but cannot quarantine uncertain evidence", async () => {
  await withCliEnv(async (root) => {
    const leasePath = repositoryMutationLeasePath(join(root, "repo"));
    const evidence = "{ malformed ownership evidence\n";
    writeFileSync(leasePath, evidence);
    const inspect = capture();
    assert.equal(await runCoreCommand(["repository", "inspect", "--repo", "pa-platform"], { binaryName: "ppa", io: inspect.io }), 0);
    const diagnostic = inspect.stdout.join("\n");
    assert.match(diagnostic, /state=malformed/);
    assert.doesNotMatch(diagnostic, /\bmv\b/);
    const identity = diagnostic.match(/v1-[a-f0-9]{64}/)?.[0];
    assert.ok(identity);

    const quarantine = capture();
    assert.equal(await runCoreCommand(["repository", "quarantine", "--repo", "pa-platform", "--expected-evidence", identity], { binaryName: "ppa", io: quarantine.io }), 1);
    assert.match(quarantine.stderr.join("\n"), /legacy or uncertain ownership requires matching terminal proof, not quarantine/);
    assert.ok(quarantine.stderr.join("\n").length <= 2000);
    assert.deepEqual(quarantine.stdout, []);
    assert.equal(readFileSync(leasePath, "utf-8"), evidence);
    assert.equal(readdirSync(join(root, "repo", ".git")).filter((name) => name.includes(".quarantine.")).length, 0);
  });
});

test("runCoreCommand routes deploy through adapter hook", async () => {
  await withCliEnv(async (root) => {
    const help = capture();
    assert.equal(await runCoreCommand(["deploy", "--help"], { io: help.io }), 0);
    assert.match(help.stdout.join("\n"), /--background/);
    assert.match(help.stdout.join("\n"), /--dry-run/);
    assert.match(help.stdout.join("\n"), /--force/);
    assert.doesNotMatch(help.stdout.join("\n"), /--interactive|--direct/);
    const ppaHelp = capture();
    assert.equal(await runCoreCommand(["deploy", "--help"], { binaryName: "ppa", io: ppaHelp.io }), 0);
    const ppaText = ppaHelp.stdout.join("\n");
    assert.match(ppaText, /Treehouse builder workflow/);
    assert.match(ppaText, /operator-prepared launch omits --repo from the exact leased CWD/);
    assert.match(ppaText, /one live builder per repository\/ticket and at most four live ticket builders/);
    assert.match(ppaText, /direct background builder\/implement.*registered key or exact canonical root/);
    assert.match(ppaText, /protected parent worktree remains the only runtime root/);
    assert.match(ppaText, /runtime CWD, PA_REPO, and PA_WORKTREE_ROOT remain the protected worktree/);
    assert.match(ppaText, /there is no canonical-root execution mode/);
    assert.match(ppaText, /standalone implement must start from the free matching leased checkout with --repo omitted/i);
    assert.match(ppaText, /fresh interactive Sinh approval.*durable ticket comment.*conditional non-force return/);
    assert.doesNotMatch(ppaText, /ppa worktree|worktree (?:create|list|show|remove|return|prune|destroy)/);
    assert.match(ppaText, /does not merge, rebase, delete branches, force-return, prune, destroy, clean up Treehouse, or provide a filesystem sandbox/);

    const missing = capture();
    assert.equal(await runCoreCommand(["deploy", "builder"], { io: missing.io }), 1);
    assert.match(missing.stderr.join("\n"), /adapter hook/);

    const captured = capture();
    const seen: unknown[] = [];
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective", "Ship", "--evaluate-deployment", "d-abc123", "--repo", "pa-platform", "--ticket", "PAP-001", "--timeout", "120", "--force"], {
      io: captured.io,
      hooks: { deploy: (request) => { seen.push(request); return { status: "pending", deploymentId: "d-hook" }; } },
    }), 0);
    assert.deepEqual(seen, [{ team: "builder", mode: "plan", objective: "Ship", evaluateDeployment: "d-abc123", repo: join(root, "repo"), ticket: "PAP-001", timeout: 120, force: true }]);
    assert.match(captured.stdout.join("\n"), /d-hook/);
  });
});

test("unsupported adapter identity rejects even help and force before hooks", async () => {
  for (const binaryName of ["unsupported-synthetic", "unknown-adapter"]) {
    const help = capture();
    assert.equal(await runCoreCommand(["deploy", "--help"], { binaryName, io: help.io }), 1);
    assert.equal(help.stdout.length, 0);
    assert.match(help.stderr.join("\n"), /unsupported deployment adapter/);
    let hookCalls = 0;
    const rejected = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--force"], {
      binaryName,
      io: rejected.io,
      hooks: { deploy: () => { hookCalls += 1; return { status: "pending", deploymentId: "d-unsupported" }; } },
    }), 1);
    assert.match(rejected.stderr.join("\n"), /Deployment not started: only PPA/is);
    assert.equal(hookCalls, 0);
  }
});

test("deploy list-modes, validate, and dry-run remain non-owning when force is present", async () => {
  await withCliEnv(async (root) => {
    const gitDir = join(root, "repo", ".git");
    const before = readdirSync(gitDir).sort();
    let hookCalls = 0;

    const listModes = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--list-modes", "--force"], {
      io: listModes.io,
      hooks: { deploy: () => { hookCalls += 1; return { status: "pending", deploymentId: "d-list" }; } },
    }), 0);

    const validate = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--validate", "--force"], {
      io: validate.io,
      hooks: { deploy: () => { hookCalls += 1; return { status: "pending", deploymentId: "d-validate" }; } },
    }), 0);

    const dryRun = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--dry-run", "--force", "--repo", "pa-platform"], {
      io: dryRun.io,
      hooks: { deploy: (request) => {
        hookCalls += 1;
        assert.equal(request.dryRun, true);
        assert.equal(request.force, true);
        return { status: "pending", deploymentId: "d-dry" };
      } },
    }), 0);

    assert.equal(hookCalls, 1, "list-modes and validate must not reach the deploy hook");
    assert.deepEqual(readdirSync(gitDir).sort(), before);
    assert.equal(readdirSync(gitDir).some((name) => name.includes("pa-repository-mutation")), false);
  });
});

test("runCoreCommand routes evaluate to dedicated evaluator deployment", async () => {
  await withCliEnv(async (root) => {
    const help = capture();
    assert.equal(await runCoreCommand(["evaluate", "--help"], { io: help.io }), 0);
    assert.match(help.stdout.join("\n"), /evaluate --evaluate-deployment <deploy-id>/);
    assert.match(help.stdout.join("\n"), /deployment-review/);

    const missing = capture();
    assert.equal(await runCoreCommand(["evaluate"], { io: missing.io }), 0);
    assert.match(missing.stdout.join("\n"), /Usage: evaluate/);

    const invalid = capture();
    assert.equal(await runCoreCommand(["evaluate", "--evaluate-deployment", "bad"], { io: invalid.io }), 1);
    assert.match(invalid.stderr.join("\n"), /Invalid evaluate deployment id/);

    const captured = capture();
    const seen: unknown[] = [];
    assert.equal(await runCoreCommand(["evaluate", "--evaluate-deployment", "d-abc123", "--ticket", "PAP-058", "--background", "--timeout", "120"], {
      io: captured.io,
      hooks: { deploy: (request) => { seen.push(request); return { status: "pending", deploymentId: "d-eval01" }; } },
    }), 0);
    assert.deepEqual(seen, [{ team: "evaluator", mode: "deployment-review", evaluateDeployment: "d-abc123", ticket: "PAP-058", background: true, timeout: 120 }]);
    assert.match(captured.stdout.join("\n"), /Evaluation pending: d-eval01/);

    const positional = capture();
    const positionalSeen: unknown[] = [];
    assert.equal(await runCoreCommand(["evaluate", "d-def456", "--dry-run"], {
      io: positional.io,
      hooks: { deploy: (request) => { positionalSeen.push(request); return { status: "pending", deploymentId: "d-eval02" }; } },
    }), 0);
    assert.deepEqual(positionalSeen, [{ team: "evaluator", mode: "deployment-review", evaluateDeployment: "d-def456", dryRun: true }]);

    mkdirSync(join(root, "deployments", "d-target"), { recursive: true });
    writeFileSync(join(root, "deployments", "d-target", "primer.md"), "# Primer");
    writeFileSync(join(root, "deployments", "d-target", "activity.jsonl"), "{}\n");
    appendRegistryEvent({ deployment_id: "d-target", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", objective: "Ship", primer: "deployments/d-target/primer.md" });
    appendRegistryEvent({ deployment_id: "d-target", team: "builder", event: "completed", timestamp: "2026-04-26T00:01:00.000Z", status: "success", rating: { source: "agent", overall: 4 } });
    appendRegistryEvent({ deployment_id: "d-eval00", team: "evaluator", event: "started", timestamp: "2026-04-26T00:02:00.000Z" });
    const record = capture();
    assert.equal(await runCoreCommand(["evaluate", "--record", "--evaluate-deployment", "d-target", "--evaluator-deployment", "d-eval00", "--report-path", "agent-teams/evaluator/artifacts/report.md", "--overall", "4", "--human-agency", "5"], { io: record.io }), 0);
    assert.match(record.stdout.join("\n"), /Recorded evaluator result: d-eval00 -> d-target/);
    const results = queryEvaluatorResultsByTargetDeployment("d-target");
    assert.equal(results.length, 1);
    assert.equal(results[0]?.report_path, "agent-teams/evaluator/artifacts/report.md");
    assert.equal(results[0]?.rating.overall, 4);
    assert.equal(results[0]?.rating.metrics.human_agency, 5);

    // evaluation.auto_launch_enabled config write removed: EvaluationConfig was
    // removed from PlatformConfig and loadConfig no longer reads this field.
    const disabledConfig = capture();
    const disabledConfigSeen: unknown[] = [];
    assert.equal(await runCoreCommand(["evaluate", "--evaluate-deployment", "d-abc123"], {
      io: disabledConfig.io,
      hooks: { deploy: (request) => { disabledConfigSeen.push(request); return { status: "pending", deploymentId: "d-eval03" }; } },
    }), 0);
    assert.deepEqual(disabledConfigSeen, [{ team: "evaluator", mode: "deployment-review", evaluateDeployment: "d-abc123" }]);
    assert.match(disabledConfig.stdout.join("\n"), /Evaluation pending: d-eval03/);
  });
});

test("deploy --validate fails when team config references missing skills paths", async () => {
  await withCliEnv(async () => {
    const teamsDir = process.env["PA_PLATFORM_TEAMS"]!;
    writeFileSync(join(teamsDir, "builder.yaml"), [
      "name: builder",
      "description: Builder",
      "objective: Build",
      "agents:",
      "  - name: implementer",
      "    role: Writes code",
      "    instruction: skills/missing-agent-instruction.md",
      "deploy_modes:",
      "  - id: implement",
      "    label: Implement",
      "    objective: skills/missing-mode-objective.md",
    ].join("\n"));

    const captured = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--validate"], { io: captured.io }), 1);
    const stderr = captured.stderr.join("\n");
    assert.match(stderr, /Team config validation failed/);
    assert.match(stderr, /skills\/missing-agent-instruction\.md \(agent implementer instruction; instruction\)/);
    assert.match(stderr, /skills\/missing-mode-objective\.md \(mode implement objective; objective\)/);
    assert.match(stderr, /attempted:/);
    assert.match(stderr, /team config:/);
  });
});

test("deploy objective-file uses guarded local text-file reader", async () => {
  await withCliEnv(async (root) => {
    const objectiveFile = join(root, "objective.md");
    const markdownObjective = [
      "| Phase | Status |",
      "|---|---|",
      "| 1 | `done` |",
      "",
      "```md",
      "2 < 3 and 5 > 4",
      "```",
    ].join("\n");
    writeFileSync(objectiveFile, markdownObjective);

    const seen: unknown[] = [];
    const allowed = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective-file", objectiveFile, "--dry-run", "--repo", "pa-platform"], {
      io: allowed.io,
      hooks: { deploy: (request) => { seen.push(request); return { status: "pending", deploymentId: "d-objective-file" }; } },
    }), 0);
    assert.deepEqual(seen, [{ team: "builder", mode: "plan", objective: markdownObjective, dryRun: true, repo: join(root, "repo") }]);

    writeFileSync(join(process.env["PA_PLATFORM_CONFIG"]!, "sensitive-patterns.yaml"), ["contents:", "  - 'FAKE_PRIVATE_OBJECTIVE_[0-9]+'", ""].join("\n"));
    writeFileSync(objectiveFile, "contains FAKE_PRIVATE_OBJECTIVE_123 only");

    const blocked = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective-file", objectiveFile, "--dry-run"], {
      io: blocked.io,
      hooks: { deploy: (request) => { seen.push(request); return { status: "pending", deploymentId: "d-blocked" }; } },
    }), 1);
    assert.match(blocked.stderr.join("\n"), /Blocked sensitive content input/);
    assert.doesNotMatch(blocked.stderr.join("\n"), /FAKE_PRIVATE_OBJECTIVE|123/);
    assert.equal(seen.length, 1);
  });
});

test("deploy objective-file blocks local filename, path, and content matches without leaking inputs", async () => {
  await withCliEnv(async (root) => {
    writeFileSync(join(process.env["PA_PLATFORM_CONFIG"]!, "sensitive-patterns.yaml"), [
      "filenames:",
      "  - '^fake-private-objective\\.md$'",
      "paths:",
      "  - 'fake-private-objectives'",
      "contents:",
      "  - 'FAKE_PRIVATE_OBJECTIVE_[0-9]+'",
      "",
    ].join("\n"));

    const cases = [
      { file: join(root, "fake-private-objective.md"), content: "LOCAL_FILENAME_CONTENT", error: /Blocked sensitive filename input/, hidden: /fake-private-objective|LOCAL_FILENAME_CONTENT/ },
      { file: join(root, "fake-private-objectives", "objective.md"), content: "LOCAL_PATH_CONTENT", error: /Blocked sensitive path input/, hidden: /fake-private-objectives|LOCAL_PATH_CONTENT/ },
      { file: join(root, "objective.md"), content: "contains FAKE_PRIVATE_OBJECTIVE_123 only", error: /Blocked sensitive content input/, hidden: /FAKE_PRIVATE_OBJECTIVE|123/ },
    ];

    for (const scenario of cases) {
      mkdirSync(dirname(scenario.file), { recursive: true });
      writeFileSync(scenario.file, scenario.content);
      const captured = capture();
      let called = false;

      assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective-file", scenario.file, "--dry-run"], {
        io: captured.io,
        hooks: { deploy: () => { called = true; return { status: "pending" as const, deploymentId: "d-blocked" }; } },
      }), 1);
      assert.equal(called, false);
      assertSanitizedBlockedError(captured.stderr, scenario.error, scenario.hidden);
      assertDeploymentsDoNotContain(root, scenario.content);
    }
  });
});

test("deploy inline objective blocks sensitive content before deployment execution", async () => {
  await withCliEnv(async () => {
    writeFileSync(join(process.env["PA_PLATFORM_CONFIG"]!, "sensitive-patterns.yaml"), ["contents:", "  - 'FAKE_INLINE_PRIVATE_[0-9]+'", ""].join("\n"));
    const hooks = { deploy: () => { throw new Error("should not deploy sensitive inline objective"); } };

    for (const scenario of [
      { objective: sensitiveInlineObjective, hidden: /api_key|abcdefghijklmnop/ },
      { objective: "contains FAKE_INLINE_PRIVATE_123 only", hidden: /FAKE_INLINE_PRIVATE|123/ },
    ]) {
      const captured = capture();
      assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective", scenario.objective, "--dry-run"], { io: captured.io, hooks }), 1);
      assertSanitizedBlockedError(captured.stderr, /Blocked sensitive content input/, scenario.hidden);
    }
  });
});

test("deploy objective-file built-in defaults block common sensitive filenames without local config", async () => {
  await withCliEnv(async (root) => {
    const sensitiveFiles = [
      join(root, ".env"),
      join(root, ".npmrc"),
      join(root, ".pypirc"),
      join(root, ".netrc"),
      join(root, ".ssh", "id_ed25519"),
      join(root, "credentials.json"),
      join(root, "credentials-fake.json"),
      join(root, "secret.json"),
      join(root, "secrets.yaml"),
      join(root, "secrets.yml"),
      join(root, "service-token.json"),
      join(root, "service-api-key.json"),
      join(root, "service-api_key.json"),
    ];

    for (const file of sensitiveFiles) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "SAFE_FAKE_FIXTURE_CONTENT");
      const captured = capture();
      let called = false;

      assert.equal(await runCoreCommand(["deploy", "builder", "--objective-file", file, "--dry-run"], {
        io: captured.io,
        hooks: { deploy: () => { called = true; return { status: "pending" as const, deploymentId: "d-sensitive-default" }; } },
      }), 1, file);
      assert.equal(called, false, file);
      assert.match(captured.stderr.join("\n"), /Blocked sensitive (filename|path) input/, file);
      assert.doesNotMatch(captured.stderr.join("\n"), /SAFE_FAKE_FIXTURE_CONTENT/, file);
    }
  });
});

test("deploy inline objective uses sensitive content guard after objective validation", async () => {
  await withCliEnv(async (root) => {
    const seen: unknown[] = [];
    const hooks = { deploy: (request: unknown) => { seen.push(request); return { status: "pending" as const, deploymentId: "d-inline-objective" }; } };

    const markdownInlineObjective = "| phase | status | `ok` | 2 < 3 | 5 > 4 |";
    const allowedMarkdown = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective", markdownInlineObjective, "--dry-run", "--repo", "pa-platform"], { io: allowedMarkdown.io, hooks }), 0);
    assert.deepEqual(seen.pop(), { team: "builder", mode: "plan", objective: markdownInlineObjective, dryRun: true, repo: join(root, "repo") });

    const allowed = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective", "Ship a normal inline objective.", "--dry-run", "--repo", "pa-platform"], { io: allowed.io, hooks }), 0);
    assert.deepEqual(seen.pop(), { team: "builder", mode: "plan", objective: "Ship a normal inline objective.", dryRun: true, repo: join(root, "repo") });

    const blockedBuiltIn = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective", sensitiveInlineObjective, "--dry-run"], { io: blockedBuiltIn.io, hooks }), 1);
    assert.match(blockedBuiltIn.stderr.join("\n"), /Blocked sensitive content input/);
    assert.doesNotMatch(blockedBuiltIn.stderr.join("\n"), /abcdefghijklmnop|api_key/);
    assert.equal(seen.length, 0);

    writeFileSync(join(process.env["PA_PLATFORM_CONFIG"]!, "sensitive-patterns.yaml"), ["contents:", "  - 'FAKE_INLINE_OBJECTIVE_[0-9]+'", ""].join("\n"));

    const blockedLocal = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective", "contains FAKE_INLINE_OBJECTIVE_123 only", "--dry-run"], { io: blockedLocal.io, hooks }), 1);
    assert.match(blockedLocal.stderr.join("\n"), /Blocked sensitive content input/);
    assert.doesNotMatch(blockedLocal.stderr.join("\n"), /FAKE_INLINE_OBJECTIVE|123/);
    assert.equal(seen.length, 0);

    const sanitized = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective", "Ship it; with $special & chars\\today", "--dry-run", "--repo", "pa-platform"], { io: sanitized.io, hooks }), 0);
    assert.match(sanitized.stderr.join("\n"), /sanitized objective: removed \d+ invalid character\(s\)/);
    assert.deepEqual(seen.pop(), { team: "builder", mode: "plan", objective: "Ship it with special  charstoday", dryRun: true, repo: join(root, "repo"), sanitizedCharsRemoved: 4 });

    const tooLong = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--objective", `${"a".repeat(10001)}${sensitiveInlineObjective}`], { io: tooLong.io, hooks }), 1);
    assert.match(tooLong.stderr.join("\n"), /objective exceeds max length of 10000 characters/);
    assert.doesNotMatch(tooLong.stderr.join("\n"), /Blocked sensitive content input/);
  });
});

test("deploy sanitizes invalid characters from objective and shows stderr warning", async () => {
  await withCliEnv(async (root) => {
    const seen: unknown[] = [];
    const hooks = { deploy: (request: unknown) => { seen.push(request); return { status: "pending" as const, deploymentId: "d-sanitize" }; } };

    const withSemicolon = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective", "Build feature; deploy now", "--dry-run", "--repo", "pa-platform"], { io: withSemicolon.io, hooks }), 0);
    assert.match(withSemicolon.stderr.join("\n"), /sanitized objective: removed 1 invalid character\(s\)/);
    assert.deepEqual(seen.pop(), { team: "builder", mode: "plan", objective: "Build feature deploy now", dryRun: true, repo: join(root, "repo"), sanitizedCharsRemoved: 1 });

    const withDollar = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective", "Cost: $100 budget", "--dry-run", "--repo", "pa-platform"], { io: withDollar.io, hooks }), 0);
    assert.match(withDollar.stderr.join("\n"), /sanitized objective: removed 1 invalid character\(s\)/);
    assert.deepEqual(seen.pop(), { team: "builder", mode: "plan", objective: "Cost: 100 budget", dryRun: true, repo: join(root, "repo"), sanitizedCharsRemoved: 1 });

    const withBackslash = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective", "Path: \\usr\\local", "--dry-run", "--repo", "pa-platform"], { io: withBackslash.io, hooks }), 0);
    assert.match(withBackslash.stderr.join("\n"), /sanitized objective: removed 2 invalid character\(s\)/);
    assert.deepEqual(seen.pop(), { team: "builder", mode: "plan", objective: "Path: usrlocal", dryRun: true, repo: join(root, "repo"), sanitizedCharsRemoved: 2 });

    const withAmpersand = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective", "Build & test & deploy", "--dry-run", "--repo", "pa-platform"], { io: withAmpersand.io, hooks }), 0);
    assert.match(withAmpersand.stderr.join("\n"), /sanitized objective: removed 2 invalid character\(s\)/);
    assert.deepEqual(seen.pop(), { team: "builder", mode: "plan", objective: "Build  test  deploy", dryRun: true, repo: join(root, "repo"), sanitizedCharsRemoved: 2 });

    const withControlChar = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective", "Hello\x00World\x1f!", "--dry-run", "--repo", "pa-platform"], { io: withControlChar.io, hooks }), 0);
    assert.match(withControlChar.stderr.join("\n"), /sanitized objective: removed 2 invalid character\(s\)/);
    assert.deepEqual(seen.pop(), { team: "builder", mode: "plan", objective: "HelloWorld!", dryRun: true, repo: join(root, "repo"), sanitizedCharsRemoved: 2 });

    const withDel = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective", "Delete\x7fme", "--dry-run", "--repo", "pa-platform"], { io: withDel.io, hooks }), 0);
    assert.match(withDel.stderr.join("\n"), /sanitized objective: removed 1 invalid character\(s\)/);
    assert.deepEqual(seen.pop(), { team: "builder", mode: "plan", objective: "Deleteme", dryRun: true, repo: join(root, "repo"), sanitizedCharsRemoved: 1 });

    const cleanInput = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective", "Clean input no special chars", "--dry-run", "--repo", "pa-platform"], { io: cleanInput.io, hooks }), 0);
    assert.equal(cleanInput.stderr.length, 0);
    assert.deepEqual(seen.pop(), { team: "builder", mode: "plan", objective: "Clean input no special chars", dryRun: true, repo: join(root, "repo") });

    const preservesTabNewlineCr = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective", "Line1\tindented\nLine2\r\nLine3", "--dry-run", "--repo", "pa-platform"], { io: preservesTabNewlineCr.io, hooks }), 0);
    assert.equal(preservesTabNewlineCr.stderr.length, 0);
    assert.deepEqual(seen.pop(), { team: "builder", mode: "plan", objective: "Line1\tindented\nLine2\r\nLine3", dryRun: true, repo: join(root, "repo") });

    const mixedInvalidAndSensitive = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--objective", `${sensitiveInlineObjective};`, "--dry-run"], { io: mixedInvalidAndSensitive.io, hooks }), 1);
    assert.match(mixedInvalidAndSensitive.stderr.join("\n"), /sanitized objective: removed 1 invalid character\(s\)/);
    assert.match(mixedInvalidAndSensitive.stderr.join("\n"), /Blocked sensitive content input/);
    assert.doesNotMatch(mixedInvalidAndSensitive.stderr.join("\n"), /abcdefghijklmnop|api_key/);
    assert.equal(seen.length, 0);
  });
});

test("runCoreCommand leaves fallback planning selection to the adapter", async () => {
  await withCliEnv(async (root) => {
    const seen: unknown[] = [];
    const hooks = { deploy: (request: unknown) => { seen.push(request); return { status: "pending" as const, deploymentId: "d-timeout" }; } };

    const defaultTimeout = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--repo", "pa-platform"], { io: defaultTimeout.io, hooks }), 0);
    assert.deepEqual(seen.pop(), { team: "builder", mode: "plan", repo: join(root, "repo") });

    process.env["PA_MAX_RUNTIME"] = "2400";
    const envTimeout = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--repo", "pa-platform"], { io: envTimeout.io, hooks }), 0);
    assert.deepEqual(seen.pop(), { team: "builder", mode: "plan", repo: join(root, "repo") });

    const flagTimeout = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--timeout", "120", "--repo", "pa-platform"], { io: flagTimeout.io, hooks }), 0);
    assert.deepEqual(seen.pop(), { team: "builder", mode: "plan", repo: join(root, "repo"), timeout: 120 });
  });
});

test("runCoreCommand rejects invalid explicit planning budgets before deployment hook", async () => {
  await withCliEnv(async () => {
    for (const value of ["abc", "0", "60.000000000000000001", "9007199254740992"]) {
      let called = false;
      const captured = capture();
      assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "plan", "--timeout", value], {
        io: captured.io,
        hooks: { deploy: () => { called = true; return { status: "pending" as const, deploymentId: "d-invalid" }; } },
      }), 1);
      assert.equal(called, false);
      assert.equal(captured.stdout.length, 0);
      const message = captured.stderr.join("\n");
      assert.match(message, /^Deployment not started: invalid planning budget/);
      assert.ok(message.length <= 2000);
      for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(message.split(`${label}:`).length, 2);
      if (value !== "0") assert.ok(!message.includes(value));
    }
  });
});

test("runCoreCommand status wait outlives deployment timeout metadata and polls until terminal status", async () => {
  await withCliEnv(async () => {
    appendRegistryEvent({ deployment_id: "d-wait-poll", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", effective_timeout_seconds: 120 });
    const captured = capture();
    let sleeps = 0;
    let nowMs = 0;
    const code = await runCoreCommand(["status", "d-wait-poll", "--wait"], {
      io: captured.io,
      clock: () => nowMs,
      sleep: async (ms) => {
        sleeps += 1;
        nowMs += Math.max(ms, 121_000);
        if (sleeps === 2) appendRegistryEvent({ deployment_id: "d-wait-poll", team: "builder", event: "completed", timestamp: "2026-04-26T00:04:02.000Z", status: "partial", summary: "usable with warnings" });
      },
    });

    assert.equal(code, 0);
    assert.equal(sleeps, 2);
    assert.match(captured.stdout.join("\n"), /Waiting for deployment: d-wait-poll/);
    assert.match(captured.stdout.join("\n"), /Wait timeout: none/);
    assert.match(captured.stdout.join("\n"), /Poll interval: 10s/);
    assert.match(captured.stdout.join("\n"), /Override env: PA_STATUS_WAIT_TIMEOUT/);
    assert.match(captured.stdout.join("\n"), /partial - usable with warnings/);
  });
});

test("runCoreCommand status wait requires deployment id", async () => {
  await withCliEnv(async () => {
    const captured = capture();

    assert.equal(await runCoreCommand(["status", "--wait"], { io: captured.io }), 1);
    assert.match(captured.stderr.join("\n"), /status --wait requires deploy-id/);
    assert.deepEqual(captured.stdout, []);
  });
});

test("runCoreCommand status wait supports override timeout without mutating stored timeout", async () => {
  await withCliEnv(async () => {
    appendRegistryEvent({ deployment_id: "d-wait-override", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", effective_timeout_seconds: 1800 });
    process.env["PA_STATUS_WAIT_TIMEOUT"] = "60";
    const captured = capture();
    let nowMs = 0;
    const code = await runCoreCommand(["status", "d-wait-override", "--wait"], {
      io: captured.io,
      clock: () => nowMs,
      sleep: async (ms) => { nowMs += ms; },
    });

    assert.equal(code, 1);
    assert.match(captured.stdout.join("\n"), /Wait timeout: 60s/);
    assert.match(captured.stderr.join("\n"), /Timed out waiting for deployment d-wait-override after 60s/);

    const detail = capture();
    assert.equal(await runCoreCommand(["status", "d-wait-override"], { io: detail.io }), 0);
    assert.match(detail.stdout.join("\n"), /Timeout metadata: 1800s \(not a deployment runtime limit\)/);
    assert.equal(queryDeploymentStatus("d-wait-override")?.status, "running", "wait-only timeout must not stop the deployment");
  });
});

test("runCoreCommand status wait rejects invalid override timeout", async () => {
  await withCliEnv(async () => {
    appendRegistryEvent({ deployment_id: "d-wait-invalid", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", effective_timeout_seconds: 1800 });
    for (const value of ["abc", "59", "7201", "120.5"]) {
      process.env["PA_STATUS_WAIT_TIMEOUT"] = value;
      const captured = capture();

      assert.equal(await runCoreCommand(["status", "d-wait-invalid", "--wait"], { io: captured.io }), 1);
      assert.match(captured.stderr.join("\n"), /PA_STATUS_WAIT_TIMEOUT must be between 60 and 7200 seconds/);
      assert.deepEqual(captured.stdout, []);
    }
  });
});

test("runCoreCommand status wait returns final-state exit codes", async () => {
  await withCliEnv(async () => {
    appendRegistryEvent({ deployment_id: "d-wait-success", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", effective_timeout_seconds: 120 });
    appendRegistryEvent({ deployment_id: "d-wait-success", team: "builder", event: "completed", timestamp: "2026-04-26T00:00:10.000Z", status: "success", summary: "done" });
    appendRegistryEvent({ deployment_id: "d-wait-partial", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", effective_timeout_seconds: 120 });
    appendRegistryEvent({ deployment_id: "d-wait-partial", team: "builder", event: "completed", timestamp: "2026-04-26T00:00:10.000Z", status: "partial", summary: "usable with warnings" });
    appendRegistryEvent({ deployment_id: "d-wait-failed", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", effective_timeout_seconds: 120 });
    appendRegistryEvent({ deployment_id: "d-wait-failed", team: "builder", event: "completed", timestamp: "2026-04-26T00:00:10.000Z", status: "failed", summary: "verification failed" });
    appendRegistryEvent({ deployment_id: "d-wait-crashed", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", effective_timeout_seconds: 120 });
    appendRegistryEvent({ deployment_id: "d-wait-crashed", team: "builder", event: "crashed", timestamp: "2026-04-26T00:00:10.000Z", error: "runtime exited" });

    const success = capture();
    assert.equal(await runCoreCommand(["status", "d-wait-success", "--wait"], { io: success.io }), 0);
    assert.match(success.stdout.join("\n"), /success - done/);

    const partial = capture();
    assert.equal(await runCoreCommand(["status", "d-wait-partial", "--wait"], { io: partial.io }), 0);
    assert.match(partial.stdout.join("\n"), /partial - usable with warnings/);

    const failed = capture();
    assert.equal(await runCoreCommand(["status", "d-wait-failed", "--wait"], { io: failed.io }), 1);
    assert.match(failed.stdout.join("\n"), /failed - verification failed/);

    const crashed = capture();
    assert.equal(await runCoreCommand(["status", "d-wait-crashed", "--wait"], { io: crashed.io }), 1);
    assert.match(crashed.stdout.join("\n"), /crashed - crashed/);
  });
});

test("runCoreCommand status wait reports not found without polling", async () => {
  await withCliEnv(async () => {
    const captured = capture();
    let slept = false;

    assert.equal(await runCoreCommand(["status", "d-missing", "--wait"], {
      io: captured.io,
      sleep: async () => { slept = true; },
    }), 1);
    assert.equal(slept, false);
    assert.match(captured.stderr.join("\n"), /Deployment not found: d-missing/);
    assert.deepEqual(captured.stdout, []);
  });
});

test("status wait unblocks parent when child reaches permission-wait failed terminal status", async () => {
  await withCliEnv(async () => {
    appendRegistryEvent({ deployment_id: "d-child-perm-wait", team: "requirements", event: "started", timestamp: "2026-04-26T00:00:00.000Z", effective_timeout_seconds: 120 });
    const captured = capture();
    let nowMs = 0;
    const code = await runCoreCommand(["status", "d-child-perm-wait", "--wait"], {
      io: captured.io,
      clock: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
        appendRegistryEvent({
          deployment_id: "d-child-perm-wait",
          team: "requirements",
          event: "completed",
          timestamp: "2026-04-26T00:00:10.000Z",
          status: "failed",
          summary: "background permission wait exceeded 120s threshold",
          exit_code: 124,
        });
      },
    });

    assert.equal(code, 1);
    assert.match(captured.stdout.join("\n"), /Waiting for deployment: d-child-perm-wait/);
    assert.match(captured.stdout.join("\n"), /failed - background permission wait exceeded 120s threshold/);
  });
});

test("status wait writes crashed terminal event when deployment pid is stale", async () => {
  await withCliEnv(async () => {
    appendRegistryEvent({ deployment_id: "d-stale-pid", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", effective_timeout_seconds: 120, pid: 999999 });
    const captured = capture();

    const code = await runCoreCommand(["status", "d-stale-pid", "--wait"], { io: captured.io });

    assert.equal(code, 1);
    assert.match(captured.stdout.join("\n"), /crashed - crashed/);

    const events = getDeploymentEvents("d-stale-pid");
    const crashed = events.filter((event) => event.event === "crashed");
    assert.equal(crashed.length, 1);
    assert.match(crashed[0]?.error ?? "", /status wait detected stale pid 999999/);
  });
});

test("status wait leaves the outcome to a PA process that is still finishing", async () => {
  await withCliEnv(async () => {
    const launcher = 4242, runtime = 999999;
    async function wait(id: string, alive: () => boolean, onSleep: (elapsed: number) => void = () => {}, running = () => false) {
      appendRegistryEvent({ deployment_id: id, team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", runtime: "claudecode", pid: runtime });
      mkdirSync(getDeploymentDir(id), { recursive: true });
      writeFileSync(join(getDeploymentDir(id), "task-owner.json"), JSON.stringify({ deployment: id, runtime: "claudecode", generation: "g", path: "/x", pid: launcher }));
      const captured = capture();
      let elapsed = 0;
      const code = await runCoreCommand(["status", id, "--wait"], { io: captured.io, clock: () => elapsed, processAlive: pid => pid === launcher ? alive() : running(),
        sleep: async ms => { elapsed += ms; onSleep(elapsed); } });
      return { code, elapsed, text: captured.stdout.join("\n"), errors: captured.stderr.join("\n"), ends: getDeploymentEvents(id).filter(event => event.event !== "started").map(event => event.event) };
    }
    // The last look at the task list takes its full second, and then PA records the outcome.
    let recorded = false;
    const finished = await wait("d-finishing", () => !recorded, elapsed => {
      if (elapsed < 1000 || recorded) return;
      recorded = true;
      appendRegistryEvent({ deployment_id: "d-finishing", team: "builder", event: "completed", timestamp: "2026-04-26T00:00:10.000Z", status: "success", summary: "staged result" });
    });
    assert.deepEqual([finished.code, finished.ends], [0, ["completed"]]);
    assert.match(finished.text, /success - staged result/);
    // A PA process that never records does not hold the wait for good, and a dead one not at all.
    const hanging = await wait("d-hanging", () => true);
    assert.deepEqual([hanging.code, hanging.elapsed, hanging.ends], [1, 30_000, ["crashed"]]);
    const dead = await wait("d-dead", () => false);
    assert.deepEqual([dead.code, dead.elapsed, dead.ends], [1, 0, ["crashed"]]);
    // The runtime ends shortly before the caller's own limit. That limit still holds, and records nothing.
    process.env["PA_STATUS_WAIT_TIMEOUT"] = "60";
    let ended = false;
    const late = await wait("d-late", () => true, elapsed => { ended = elapsed >= 55_000; }, () => !ended);
    assert.deepEqual([late.code, late.elapsed, late.ends], [1, 60_000, []]);
    assert.match(late.errors, /Timed out waiting for deployment d-late after 60s/);
  });
});

test("runCoreCommand owns serve status and stale PID cleanup without adapter hook", async () => {
  await withCliEnv(async () => {
    const stopped = capture();
    assert.equal(await runCoreCommand(["serve", "status"], { io: stopped.io }), 0);
    assert.match(stopped.stdout.join("\n"), /Status: stopped \(no PID file\)/);

    const pidFile = getServePidFilePath();
    mkdirSync(dirname(pidFile), { recursive: true });
    writeFileSync(pidFile, "999999:9848", "utf-8");

    const stale = capture();
    assert.equal(await runCoreCommand(["serve-status"], { io: stale.io }), 0);
    assert.match(stale.stdout.join("\n"), /Status: stopped \(stale PID 999999\)/);
    assert.equal(existsSync(pidFile), false);
  });
});

test("runCoreCommand serve uses old host and port defaults in PID semantics", async () => {
  await withCliEnv(async () => {
    const pidFile = getServePidFilePath();
    mkdirSync(dirname(pidFile), { recursive: true });
    writeFileSync(pidFile, "not-a-pid", "utf-8");

    const stopped = capture();
    assert.equal(await runCoreCommand(["stop"], { io: stopped.io }), 0);
    assert.match(stopped.stdout.join("\n"), /No PID file found/);

    writeFileSync(pidFile, "999999", "utf-8");
    const stale = capture();
    assert.equal(await runCoreCommand(["serve", "status"], { io: stale.io }), 0);
    assert.match(stale.stdout.join("\n"), /stale PID 999999/);
  });
});

test("runCoreCommand serve reports unknown port conflict without PID file", async () => {
  await withCliEnv(async () => {
    const server = createServer();
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address();
    assert.equal(typeof address, "object");
    assert.notEqual(address, null);
    const port = address.port;
    try {
      const captured = capture();
      assert.equal(await runCoreCommand(["serve", "--port", String(port), "--host", "127.0.0.1"], { io: captured.io }), 1);
      assert.match(captured.stderr.join("\n"), new RegExp(`Port ${port} in use by unknown process`));
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});

test("runCoreCommand exposes schedule and remove-timer dry-runs", async () => {
  await withCliEnv(async () => {
    const schedule = capture();
    assert.equal(await runCoreCommand(["schedule", "builder:daily", "--repeat", "weekly", "--time", "10:30", "--command", "pa-core", "--dry-run"], { io: schedule.io }), 0);
    assert.match(schedule.stdout.join("\n"), /Would schedule: pa-builder-daily/);

    const positional = capture();
    assert.equal(await runCoreCommand(["schedule", "builder", "daily", "09:00", "--dry-run"], { io: positional.io }), 0);
    assert.match(positional.stdout.join("\n"), /Would schedule: pa-builder/);

    const remove = capture();
    assert.equal(await runCoreCommand(["remove-timer", "builder-daily", "--dry-run"], { io: remove.io }), 0);
    assert.match(remove.stdout.join("\n"), /Would remove timer: pa-builder-daily/);

    const missingYes = capture();
    assert.equal(await runCoreCommand(["remove-timer", "builder-daily"], { io: missingYes.io }), 1);
    assert.match(missingYes.stderr.join("\n"), /--yes/);
  });
});

test("runCoreCommand scopes board by CWD, aliases, all-project, and assignee", async () => {
  await withCliEnv(async (root) => {
    const repo = join(root, "repo");
    const personalRepo = join(root, "personal-assistant");
    mkdirSync(personalRepo, { recursive: true });
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    writeFileSync(join(root, "config", "repos.yaml"), `repos:\n  pa-platform:\n    path: ${repo}\n    description: Test repo\n    prefix: PAP\n  personal:\n    path: ${personalRepo}\n    description: Personal repo\n    prefix: PA\n`);
    const store = new TicketStore();
    const coreTicket = store.create({
      project: "pa-platform",
      title: "Build core CLI",
      summary: "Summary",
      description: "",
      status: "implementing",
      priority: "high",
      type: "task",
      assignee: "builder/team-manager",
      estimate: "S",
      from: "",
      to: "",
      tags: [],
      blockedBy: [],
      doc_refs: [],
      comments: [],
    }, "test");
    store.create({
      project: "pa-platform",
      title: "Builder scoped task",
      summary: "Summary",
      description: "",
      status: "pending-implementation",
      priority: "medium",
      type: "task",
      assignee: "builder/team-manager",
      estimate: "S",
      from: "",
      to: "",
      tags: [],
      blockedBy: [],
      doc_refs: [],
      comments: [],
    }, "test");
    store.create({
      project: "personal",
      title: "Personal assistant ticket",
      summary: "Summary",
      description: "",
      status: "idea",
      priority: "low",
      type: "task",
      assignee: "sinh",
      estimate: "S",
      from: "",
      to: "",
      tags: [],
      blockedBy: [],
      doc_refs: [],
      comments: [],
    }, "test");
    writeFileSync(join(root, "tickets", "PAP-2.json"), JSON.stringify({ ...coreTicket, id: "PAP-2", title: "Natural order two", priority: "low" }));
    writeFileSync(join(root, "tickets", "PAP-10.json"), JSON.stringify({ ...coreTicket, id: "PAP-10", title: "Natural order ten", priority: "critical" }));

    const previousCwd = process.cwd();
    try {
      process.chdir(repo);

      const cwdBoard = capture();
      assert.equal(await runCoreCommand(["board"], { io: cwdBoard.io }), 0);
      assert.match(cwdBoard.stdout.join("\n"), /Board: pa-platform/);
      const cwdBoardOutput = cwdBoard.stdout.join("\n");
      assert.match(cwdBoardOutput, /Build core CLI/);
      assert.doesNotMatch(cwdBoardOutput, /Personal assistant ticket/);
      assert.ok(cwdBoardOutput.indexOf("Natural order two") < cwdBoardOutput.indexOf("Natural order ten"), "board command uses natural ticket-ID order instead of priority");

      const teamDetail = capture();
      assert.equal(await runCoreCommand(["teams", "builder"], { io: teamDetail.io }), 0);
      const teamDetailOutput = teamDetail.stdout.join("\n");
      assert.ok(teamDetailOutput.indexOf("Natural order two") < teamDetailOutput.indexOf("Natural order ten"), "team detail uses the shared board order");

      const allBoard = capture();
      assert.equal(await runCoreCommand(["board", "--all"], { io: allBoard.io }), 0);
      assert.match(allBoard.stdout.join("\n"), /Board: all/);
      assert.match(allBoard.stdout.join("\n"), /Build core CLI/);
      assert.match(allBoard.stdout.join("\n"), /Personal assistant ticket/);

      const allWithProject = capture();
      assert.equal(await runCoreCommand(["board", "--all", "--project", "PAP"], { io: allWithProject.io }), 0);
      assert.match(allWithProject.stdout.join("\n"), /Board: all/);
      assert.match(allWithProject.stdout.join("\n"), /Personal assistant ticket/);

      const prefixBoard = capture();
      assert.equal(await runCoreCommand(["board", "--project", "PAP"], { io: prefixBoard.io }), 0);
      assert.match(prefixBoard.stdout.join("\n"), /Board: pa-platform/);
      assert.match(prefixBoard.stdout.join("\n"), /Build core CLI/);
      assert.doesNotMatch(prefixBoard.stdout.join("\n"), /Personal assistant ticket/);

      const canonicalBoard = capture();
      assert.equal(await runCoreCommand(["board", "--project", "pa-platform"], { io: canonicalBoard.io }), 0);
      assert.equal(prefixBoard.stdout.join("\n"), canonicalBoard.stdout.join("\n"));

      const basenameBoard = capture();
      assert.equal(await runCoreCommand(["board", "--project", "personal-assistant"], { io: basenameBoard.io }), 0);
      assert.match(basenameBoard.stdout.join("\n"), /Board: personal/);
      assert.match(basenameBoard.stdout.join("\n"), /Personal assistant ticket/);

      const assigneeBoard = capture();
      assert.equal(await runCoreCommand(["board", "--project", "pa-platform", "--assignee", "builder"], { io: assigneeBoard.io }), 0);
      assert.match(assigneeBoard.stdout.join("\n"), /Builder scoped task/);
      assert.doesNotMatch(assigneeBoard.stdout.join("\n"), /Personal assistant ticket/);

      process.chdir(root);
      const outsideBoard = capture();
      assert.equal(await runCoreCommand(["board"], { io: outsideBoard.io }), 1);
      assert.match(outsideBoard.stderr.join("\n"), /Not in a registered repo\. Use --all or --project name/);
      assert.match(outsideBoard.stderr.join("\n"), /Available projects: pa-platform, personal/);

      const unknownBoard = capture();
      assert.equal(await runCoreCommand(["board", "--project", "unknown"], { io: unknownBoard.io }), 1);
      assert.match(unknownBoard.stderr.join("\n"), /Unknown project "unknown"/);
      assert.match(unknownBoard.stderr.join("\n"), /Valid project keys: pa-platform, personal/);
    } finally {
      process.chdir(previousCwd);
    }
  });
});

test("runCoreCommand honors NO_COLOR and tty settings for board colors", async () => {
  await withCliEnv(async () => {
    const store = new TicketStore();
    store.create({
      project: "pa-platform",
      title: "Colorized board entry",
      summary: "Summary",
      description: "",
      status: "implementing",
      priority: "high",
      type: "task",
      assignee: "builder/team-manager",
      estimate: "S",
      from: "",
      to: "",
      tags: [],
      blockedBy: [],
      doc_refs: [],
      comments: [],
    }, "test");

    const originalNoColor = process.env["NO_COLOR"];
    const originalIsTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    try {
      Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
      delete process.env["NO_COLOR"];

      const withColor = capture();
      assert.equal(await runCoreCommand(["board", "--project", "pa-platform"], { io: withColor.io }), 0);
      assert.equal(/\[[0-9;]*m/.test(withColor.stdout.join("\n")), true);

      process.env["NO_COLOR"] = "1";
      const withoutColorFromNoColor = capture();
      assert.equal(await runCoreCommand(["board", "--project", "pa-platform"], { io: withoutColorFromNoColor.io }), 0);
      assert.equal(/\[[0-9;]*m/.test(withoutColorFromNoColor.stdout.join("\n")), false);

      Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
      const withoutColorFromTty = capture();
      assert.equal(await runCoreCommand(["board", "--project", "pa-platform"], { io: withoutColorFromTty.io }), 0);
      assert.equal(/\[[0-9;]*m/.test(withoutColorFromTty.stdout.join("\n")), false);
    } finally {
      if (originalNoColor === undefined) delete process.env["NO_COLOR"];
      else process.env["NO_COLOR"] = originalNoColor;
      if (originalIsTtyDescriptor) {
        Object.defineProperty(process.stdout, "isTTY", originalIsTtyDescriptor);
      } else {
        delete (process.stdout as { isTTY?: boolean }).isTTY;
      }
    }
  });
});

test("runCoreCommand exposes teams views", async () => {
  await withCliEnv(async () => {
    new TicketStore().create({
      project: "pa-platform",
      title: "Build core CLI",
      summary: "Summary",
      description: "",
      status: "implementing",
      priority: "high",
      type: "task",
      assignee: "builder/team-manager",
      estimate: "S",
      from: "",
      to: "",
      tags: [],
      blockedBy: [],
      doc_refs: [],
      comments: [],
    }, "test");

    const teams = capture();
    assert.equal(await runCoreCommand(["teams"], { io: teams.io }), 0);
    assert.match(teams.stdout.join("\n"), /builder/);
    assert.match(teams.stdout.join("\n"), /sonnet/);

    const teamsJson = capture();
    assert.equal(await runCoreCommand(["teams", "--json"], { io: teamsJson.io }), 0);
    assert.equal(JSON.parse(teamsJson.stdout.join("\n"))[0].name, "builder");

    const teamDetail = capture();
    assert.equal(await runCoreCommand(["teams", "builder"], { io: teamDetail.io }), 0);
    assert.match(teamDetail.stdout.join("\n"), /Build core CLI/);
  });
});

test("runCoreCommand exposes ticket and bulletin commands", async () => {
  await withCliEnv(async () => {
    const createTicket = capture();
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "CLI ticket", "--type", "task", "--priority", "high", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Summary", "--doc-ref", "implementation:agent-teams/builder/artifacts/create.md"], { io: createTicket.io }), 0);
    assert.match(createTicket.stdout.join("\n"), /Created PAP-001/);

    const listTicket = capture();
    assert.equal(await runCoreCommand(["ticket", "list", "--project", "pa-platform"], { io: listTicket.io }), 0);
    assert.match(listTicket.stdout.join("\n"), /CLI ticket/);

    const listTicketJson = capture();
    assert.equal(await runCoreCommand(["ticket", "list", "--project", "pa-platform", "--json"], { io: listTicketJson.io }), 0);
    assert.equal(JSON.parse(listTicketJson.stdout.join("\n"))[0].id, "PAP-001");

    const updateTicket = capture();
    assert.equal(await runCoreCommand(["ticket", "update", "PAP-001", "--status", "implementing", "--doc-ref", "implementation:agent-teams/builder/artifacts/example.md"], { io: updateTicket.io }), 0);
    assert.match(updateTicket.stdout.join("\n"), /implementing/);

    const commentTicket = capture();
    assert.equal(await runCoreCommand(["ticket", "comment", "PAP-001", "--author", "builder/team-manager", "--content", "Working"], { io: commentTicket.io }), 0);
    assert.match(commentTicket.stdout.join("\n"), /Commented PAP-001/);

    const commentFile = join(process.env["PA_AI_USAGE_HOME"]!, "comment.md");
    writeFileSync(commentFile, "File comment");
    const commentTicketFile = capture();
    assert.equal(await runCoreCommand(["ticket", "comment", "PAP-001", "--author", "builder/team-manager", "--content-file", commentFile], { io: commentTicketFile.io }), 0);
    assert.match(commentTicketFile.stdout.join("\n"), /Commented PAP-001/);

    const attachTicket = capture();
    assert.equal(await runCoreCommand(["ticket", "attach", "PAP-001", "--file", "agent-teams/builder/artifacts/example.md"], { io: attachTicket.io }), 0);
    assert.match(attachTicket.stdout.join("\n"), /Attached to PAP-001/);

    const subCreate = capture();
    assert.equal(await runCoreCommand(["ticket", "subticket", "create", "PAP-001", "--title", "Subtask"], { io: subCreate.io }), 0);
    assert.match(subCreate.stdout.join("\n"), /PAP-001-ST-1/);

    const subComplete = capture();
    assert.equal(await runCoreCommand(["ticket", "subticket", "complete", "PAP-001", "PAP-001-ST-1"], { io: subComplete.io }), 0);
    assert.match(subComplete.stdout.join("\n"), /Completed/);

    const moveTicket = capture();
    assert.equal(await runCoreCommand(["ticket", "move", "PAP-001", "--project", "pa-platform"], { io: moveTicket.io }), 0);
    assert.match(moveTicket.stdout.join("\n"), /Moved: PAP-001 -> PAP-002/);

    const createBulletin = capture();
    assert.equal(await runCoreCommand(["bulletin", "create", "--title", "Pause", "--block", "all", "--message", "Stop"], { io: createBulletin.io }), 0);
    assert.match(createBulletin.stdout.join("\n"), /Created B-001/);

    const listBulletins = capture();
    assert.equal(await runCoreCommand(["bulletin", "list"], { io: listBulletins.io }), 0);
    assert.match(listBulletins.stdout.join("\n"), /Pause/);

    const listBulletinsJson = capture();
    assert.equal(await runCoreCommand(["bulletin", "list", "--json"], { io: listBulletinsJson.io }), 0);
    assert.equal(JSON.parse(listBulletinsJson.stdout.join("\n"))[0].id, "B-001");

    const resolveBulletin = capture();
    assert.equal(await runCoreCommand(["bulletin", "resolve", "B-001"], { io: resolveBulletin.io }), 0);
    assert.match(resolveBulletin.stdout.join("\n"), /Resolved B-001/);
  });
});

test("ticket list defaults to active tickets and --all composes every explicit filter without duplicate IDs", async () => {
  await withCliEnv(async (root) => {
    const ticketsDir = join(root, "tickets");
    mkdirSync(ticketsDir, { recursive: true });
    const fixtures = [
      { id: "PAP-001", project: "pa-platform", title: "Needle active", summary: "Alpha", status: "implementing", priority: "high", type: "feature", assignee: "builder/team-manager", tags: ["target", "green"] },
      { id: "PAP-002", project: "pa-platform", title: "Archived target", summary: "Beta", status: "done", priority: "low", type: "bug", assignee: "sinh", tags: ["archived", "target", "red"] },
      { id: "PAP-003", project: "pa-platform", title: "Backlog target", summary: "Gamma", status: "pending-implementation", priority: "medium", type: "task", assignee: "builder/reviewer", tags: ["backlog", "target"] },
      { id: "PAP-004", project: "pa-platform", title: "Terminal target", summary: "Delta", status: "done", priority: "critical", type: "work-report", assignee: "requirements/analyst", tags: ["target"] },
      { id: "OTH-001", project: "other", title: "Other active", summary: "Epsilon", status: "idea", priority: "high", type: "question", assignee: "builder/analyst", tags: ["blue"] },
    ] as const;
    fixtures.forEach((fixture, index) => writeFileSync(join(ticketsDir, `${fixture.id}.json`), JSON.stringify({
      ...fixture,
      createdAt: `2026-09-22T00:00:0${index}.000Z`,
      updatedAt: `2026-09-22T00:00:0${index}.000Z`,
    })));
    writeFileSync(join(ticketsDir, "legacy-alias.json"), JSON.stringify({ _alias: true, movedTo: "PAP-001" }));

    const listJson = async (...args: string[]): Promise<Array<{ id: string }>> => {
      const captured = capture();
      assert.equal(await runCoreCommand(["ticket", "list", ...args, "--json"], { io: captured.io }), 0);
      assert.deepEqual(captured.stderr, []);
      const tickets = JSON.parse(captured.stdout.join("\n")) as Array<{ id: string }>;
      assert.equal(new Set(tickets.map((ticket) => ticket.id)).size, tickets.length, `duplicate IDs for ${args.join(" ") || "defaults"}`);
      return tickets;
    };
    const ids = (tickets: Array<{ id: string }>): string[] => tickets.map((ticket) => ticket.id).sort();

    assert.deepEqual(ids(await listJson()), ["OTH-001", "PAP-001"]);
    assert.deepEqual(ids(await listJson("--status", "done")), ["PAP-004"], "explicit status replaces only the active-status default");
    assert.deepEqual(ids(await listJson("--all")), ["OTH-001", "PAP-001", "PAP-002", "PAP-003", "PAP-004"]);

    const composedCases: Array<{ args: string[]; expected: string[] }> = [
      { args: ["--project", "other"], expected: ["OTH-001"] },
      { args: ["--status", "done"], expected: ["PAP-002", "PAP-004"] },
      { args: ["--assignee", "builder"], expected: ["OTH-001", "PAP-001", "PAP-003"] },
      { args: ["--priority", "low"], expected: ["PAP-002"] },
      { args: ["--type", "question"], expected: ["OTH-001"] },
      { args: ["--tags", "red"], expected: ["PAP-002"] },
      { args: ["--exclude-tags", "target"], expected: ["OTH-001"] },
      { args: ["--search", "Needle"], expected: ["PAP-001"] },
      { args: ["--archived", "--tags", "target"], expected: ["PAP-002"] },
    ];
    for (const scenario of composedCases) {
      assert.deepEqual(ids(await listJson("--all", ...scenario.args)), scenario.expected, scenario.args.join(" "));
    }
  });
});

test("ticket help flags win before validation for every subcommand", async () => {
  await withCliEnv(async () => {
    const cases: Array<{ command: string[]; usage: RegExp }> = [
      { command: ["list"], usage: /Usage: ticket list/ },
      { command: ["show"], usage: /Usage: ticket show/ },
      { command: ["create"], usage: /Usage: ticket create/ },
      { command: ["update"], usage: /Usage: ticket update/ },
      { command: ["comment"], usage: /Usage: ticket comment/ },
      { command: ["attach"], usage: /Usage: ticket attach/ },
      { command: ["move"], usage: /Usage: ticket move/ },
      { command: ["delete"], usage: /Usage: ticket delete/ },
      { command: ["archive"], usage: /Usage: ticket archive/ },
      { command: ["unarchive"], usage: /Usage: ticket unarchive/ },
      { command: ["check-refs"], usage: /Usage: ticket check-refs/ },
      { command: ["subticket"], usage: /Usage: ticket subticket <subcommand>/ },
      { command: ["subticket", "create"], usage: /Usage: ticket subticket create/ },
      { command: ["subticket", "list"], usage: /Usage: ticket subticket list/ },
      { command: ["subticket", "update"], usage: /Usage: ticket subticket update/ },
      { command: ["subticket", "complete"], usage: /Usage: ticket subticket complete/ },
    ];

    for (const flag of ["--help", "-h"]) {
      for (const scenario of cases) {
        const captured = capture();
        assert.equal(await runCoreCommand(["ticket", ...scenario.command, flag], { io: captured.io }), 0, `${scenario.command.join(" ")} ${flag}`);
        assert.match(captured.stdout.join("\n"), scenario.usage);
        assert.deepEqual(captured.stderr, []);
      }
    }

    const helpAfterIncompleteFlag = capture();
    assert.equal(await runCoreCommand(["ticket", "comment", "PAP-404", "--author", "--help"], { io: helpAfterIncompleteFlag.io }), 0);
    assert.match(helpAfterIncompleteFlag.stdout.join("\n"), /Usage: ticket comment/);
    assert.deepEqual(helpAfterIncompleteFlag.stderr, []);
  });
});

test("concurrent ticket comments remain serialized while show and list remain read-only", async () => {
  await withCliEnv(async () => {
    const store = new TicketStore();
    const ticket = store.create({ project: "pa-platform", title: "Serialization target", summary: "Summary", description: "", status: "implementing", priority: "high", type: "task", assignee: "builder/team-manager", estimate: "S", from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }, "test");
    const beforeReads = store.get(ticket.id);
    const auditBeforeReads = store.readAudit();

    const show = capture();
    const list = capture();
    assert.deepEqual(await Promise.all([
      runCoreCommand(["ticket", "show", ticket.id], { io: show.io }),
      runCoreCommand(["ticket", "list", "--all", "--search", ticket.id], { io: list.io }),
    ]), [0, 0]);
    assert.deepEqual(store.get(ticket.id), beforeReads);
    assert.deepEqual(store.readAudit(), auditBeforeReads);

    const first = capture();
    const second = capture();
    assert.deepEqual(await Promise.all([
      runCoreCommand(["ticket", "comment", ticket.id, "--author", "first", "--content", "First serialized comment"], { io: first.io }),
      runCoreCommand(["ticket", "comment", ticket.id, "--author", "second", "--content", "Second serialized comment"], { io: second.io }),
    ]), [0, 0]);
    const afterComments = store.get(ticket.id)!;
    assert.deepEqual(afterComments.comments.map((comment) => comment.content), ["First serialized comment", "Second serialized comment"]);
    assert.equal(store.readAudit().filter((entry) => entry.action === "commented").length, 2);
  });
});

test("runCoreCommand infers ticket project from CWD", async () => {
  await withCliEnv(async (root) => {
    const repo = join(root, "repo");
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });

    const previousCwd = process.cwd();
    try {
      process.chdir(repo);

      const inferred = capture();
      assert.equal(await runCoreCommand(["ticket", "create", "--title", "CWD ticket", "--type", "task", "--priority", "high", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "CWD inferred"], { io: inferred.io }), 0);
      assert.match(inferred.stdout.join("\n"), /Created PAP-001/);
      const inferredTicket = new TicketStore().get("PAP-001");
      assert.equal(inferredTicket?.project, "pa-platform");

      process.chdir(root);
      const explicit = capture();
      assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Explicit ticket", "--type", "task", "--priority", "high", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Explicit override"], { io: explicit.io }), 0);
      assert.match(explicit.stdout.join("\n"), /Created PAP-002/);
      const explicitTicket = new TicketStore().get("PAP-002");
      assert.equal(explicitTicket?.project, "pa-platform");
    } finally {
      process.chdir(previousCwd);
    }
  });
});

test("runCoreCommand errors on ticket create outside registered repo without project", async () => {
  await withCliEnv(async () => {
    const missingProject = capture();
    assert.equal(await runCoreCommand(["ticket", "create", "--title", "No project", "--type", "task", "--priority", "high", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Missing project"], { io: missingProject.io }), 1);
    assert.match(missingProject.stderr.join("\n"), /Not in a registered repo\. Use --project name, or run this inside a registered repo where --project is optional\./);
    assert.match(missingProject.stderr.join("\n"), /Available projects: pa-platform/);
  });
});

test("ticket comment content-file uses guarded local text-file reader", async () => {
  await withCliEnv(async () => {
    const createTicket = capture();
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Guarded comment", "--type", "task", "--priority", "high", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Summary"], { io: createTicket.io }), 0);

    const commentFile = join(process.env["PA_AI_USAGE_HOME"]!, "comment.md");
    writeFileSync(commentFile, "Normal file comment");
    const allowed = capture();
    assert.equal(await runCoreCommand(["ticket", "comment", "PAP-001", "--author", "builder/team-manager", "--content-file", commentFile], { io: allowed.io }), 0);

    const blockedFile = join(process.env["PA_AI_USAGE_HOME"]!, ".env");
    const blocked = capture();
    assert.equal(await runCoreCommand(["ticket", "comment", "PAP-001", "--author", "builder/team-manager", "--content-file", blockedFile], { io: blocked.io }), 1);
    assert.match(blocked.stderr.join("\n"), /Blocked sensitive filename input/);
    assert.doesNotMatch(blocked.stderr.join("\n"), /ENOENT|\.env/);

    const ticket = new TicketStore().get("PAP-001");
    assert.equal(ticket?.comments.length, 1);
    assert.equal(ticket?.comments[0]?.content, "Normal file comment");
  });
});

test("ticket comment content-file blocks local filename, path, and content matches without adding comments", async () => {
  await withCliEnv(async (root) => {
    writeFileSync(join(process.env["PA_PLATFORM_CONFIG"]!, "sensitive-patterns.yaml"), [
      "filenames:",
      "  - '^fake-private-comment\\.md$'",
      "paths:",
      "  - 'fake-private-comments'",
      "contents:",
      "  - 'FAKE_PRIVATE_COMMENT_[0-9]+'",
      "",
    ].join("\n"));
    const createTicket = capture();
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Guarded comment matrix", "--type", "task", "--priority", "high", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Summary"], { io: createTicket.io }), 0);

    const safeFile = join(root, "comment.md");
    writeFileSync(safeFile, "Allowed comment content");
    assert.equal(await runCoreCommand(["ticket", "comment", "PAP-001", "--author", "builder/team-manager", "--content-file", safeFile], { io: capture().io }), 0);

    const cases = [
      { file: join(root, "fake-private-comment.md"), content: "COMMENT_FILENAME_CONTENT", error: /Blocked sensitive filename input/, hidden: /fake-private-comment|COMMENT_FILENAME_CONTENT/ },
      { file: join(root, "fake-private-comments", "comment.md"), content: "COMMENT_PATH_CONTENT", error: /Blocked sensitive path input/, hidden: /fake-private-comments|COMMENT_PATH_CONTENT/ },
      { file: join(root, "comment-sensitive.md"), content: "contains FAKE_PRIVATE_COMMENT_123 only", error: /Blocked sensitive content input/, hidden: /FAKE_PRIVATE_COMMENT|123/ },
    ];

    for (const scenario of cases) {
      mkdirSync(dirname(scenario.file), { recursive: true });
      writeFileSync(scenario.file, scenario.content);
      const captured = capture();

      assert.equal(await runCoreCommand(["ticket", "comment", "PAP-001", "--author", "builder/team-manager", "--content-file", scenario.file], { io: captured.io }), 1);
      assertSanitizedBlockedError(captured.stderr, scenario.error, scenario.hidden);
    }

    const ticket = new TicketStore().get("PAP-001");
    assert.equal(ticket?.comments.length, 1);
    assert.equal(ticket?.comments[0]?.content, "Allowed comment content");
  });
});

test("deploy force is ownership-scoped and cannot override sensitive guards", async () => {
  await withCliEnv(async (root) => {
    const deployHelp = capture();
    assert.equal(await runCoreCommand(["deploy", "--help"], { io: deployHelp.io }), 0);
    assert.match(deployHelp.stdout.join("\n"), /--force.*stale or malformed builder ownership evidence/i);
    assert.match(deployHelp.stdout.join("\n"), /never overrides a live owner or other guards/i);
    assert.doesNotMatch(deployHelp.stdout.join("\n"), /--bypass|--allow/i);

    const sensitiveFile = join(root, ".env");
    writeFileSync(sensitiveFile, "SAFE_FAKE_FIXTURE_CONTENT");
    const deployForce = capture();
    assert.equal(await runCoreCommand(["deploy", "builder", "--objective-file", sensitiveFile, "--dry-run", "--force"], { io: deployForce.io }), 1);
    assert.match(deployForce.stderr.join("\n"), /Blocked sensitive filename input/);
    assert.doesNotMatch(deployForce.stderr.join("\n"), /SAFE_FAKE_FIXTURE_CONTENT/);

    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "No bypass", "--type", "task", "--priority", "high", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Summary"], { io: capture().io }), 0);
    const commentForce = capture();
    assert.equal(await runCoreCommand(["ticket", "comment", "PAP-001", "--author", "builder/team-manager", "--content-file", sensitiveFile, "--force"], { io: commentForce.io }), 1);
    assert.match(commentForce.stderr.join("\n"), /Unknown option: --force|Unsupported/);
    assert.equal(new TicketStore().get("PAP-001")?.comments.length, 0);
  });
});

test("ticket create sanitizes invalid characters from title and summary with stderr warning", async () => {
  await withCliEnv(async () => {
    const withSemicolon = capture();
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Fix; bug", "--type", "task", "--priority", "high", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Summary; ok"], { io: withSemicolon.io }), 0);
    assert.match(withSemicolon.stderr.join("\n"), /sanitized title: removed 1 invalid character\(s\)/);
    assert.match(withSemicolon.stderr.join("\n"), /sanitized summary: removed 1 invalid character\(s\)/);
    assert.match(withSemicolon.stdout.join("\n"), /Created PAP-001/);
    const ticket = new TicketStore().get("PAP-001");
    assert.equal(ticket?.title, "Fix bug");
    assert.equal(ticket?.summary, "Summary ok");

    const withDollar = capture();
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Cost: $100", "--type", "task", "--priority", "high", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Budget $50"], { io: withDollar.io }), 0);
    assert.match(withDollar.stderr.join("\n"), /sanitized title: removed 1 invalid character\(s\)/);
    assert.match(withDollar.stderr.join("\n"), /sanitized summary: removed 1 invalid character\(s\)/);
    const ticket2 = new TicketStore().get("PAP-002");
    assert.equal(ticket2?.title, "Cost: 100");
    assert.equal(ticket2?.summary, "Budget 50");

    const cleanInput = capture();
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Clean title", "--type", "task", "--priority", "high", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Clean summary"], { io: cleanInput.io }), 0);
    assert.equal(cleanInput.stderr.length, 0);
    assert.match(cleanInput.stdout.join("\n"), /Created PAP-003/);
    const ticket3 = new TicketStore().get("PAP-003");
    assert.equal(ticket3?.title, "Clean title");
    assert.equal(ticket3?.summary, "Clean summary");

    const preservesTabNewlineCr = capture();
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Line1\tindented\nLine2\r\nLine3", "--type", "task", "--priority", "high", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Tab\tnewline\ncr\r\n"], { io: preservesTabNewlineCr.io }), 0);
    assert.equal(preservesTabNewlineCr.stderr.length, 0);
    const ticket4 = new TicketStore().get("PAP-004");
    assert.equal(ticket4?.title, "Line1\tindented\nLine2\r\nLine3");
    assert.equal(ticket4?.summary, "Tab\tnewline\ncr\r\n");
  });
});

test("ticket create sanitizes invalid characters from description with stderr warning", async () => {
  await withCliEnv(async () => {
    const withSemicolon = capture();
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Fix bug", "--type", "task", "--priority", "high", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Summary", "--description", "Desc; with ; semicolons"], { io: withSemicolon.io }), 0);
    assert.match(withSemicolon.stderr.join("\n"), /sanitized description: removed 2 invalid character\(s\)/);
    const ticket = new TicketStore().get("PAP-001");
    assert.equal(ticket?.description, "Desc with  semicolons");

    const withDollar = capture();
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Fix bug 2", "--type", "task", "--priority", "high", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Summary", "--description", "Cost: $100"], { io: withDollar.io }), 0);
    assert.match(withDollar.stderr.join("\n"), /sanitized description: removed 1 invalid character\(s\)/);
    const ticket2 = new TicketStore().get("PAP-002");
    assert.equal(ticket2?.description, "Cost: 100");

    const cleanDesc = capture();
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Fix bug 3", "--type", "task", "--priority", "high", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Summary", "--description", "Clean desc"], { io: cleanDesc.io }), 0);
    assert.equal(cleanDesc.stderr.length, 0);
    const ticket3 = new TicketStore().get("PAP-003");
    assert.equal(ticket3?.description, "Clean desc");
  });
});

test("ticket comment sanitizes invalid characters from content and content-file with stderr warning", async () => {
  await withCliEnv(async (root) => {
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Comment sanitize", "--type", "task", "--priority", "high", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Summary"], { io: capture().io }), 0);

    const withSemicolon = capture();
    assert.equal(await runCoreCommand(["ticket", "comment", "PAP-001", "--author", "builder/team-manager", "--content", "Working; done"], { io: withSemicolon.io }), 0);
    assert.match(withSemicolon.stderr.join("\n"), /sanitized comment content: removed 1 invalid character\(s\)/);
    assert.match(withSemicolon.stdout.join("\n"), /Commented PAP-001/);
    let ticket = new TicketStore().get("PAP-001");
    assert.equal(ticket?.comments[0]?.content, "Working done");

    const cleanContent = capture();
    assert.equal(await runCoreCommand(["ticket", "comment", "PAP-001", "--author", "builder/team-manager", "--content", "Clean comment"], { io: cleanContent.io }), 0);
    assert.equal(cleanContent.stderr.length, 0);
    ticket = new TicketStore().get("PAP-001");
    assert.equal(ticket?.comments[1]?.content, "Clean comment");

    const commentFile = join(root, "comment-sanitize.md");
    writeFileSync(commentFile, "File; content & special");
    const withFile = capture();
    assert.equal(await runCoreCommand(["ticket", "comment", "PAP-001", "--author", "builder/team-manager", "--content-file", commentFile], { io: withFile.io }), 0);
    assert.match(withFile.stderr.join("\n"), /sanitized comment content: removed 2 invalid character\(s\)/);
    ticket = new TicketStore().get("PAP-001");
    assert.equal(ticket?.comments[2]?.content, "File content  special");

    const preservesTabNewlineCr = capture();
    assert.equal(await runCoreCommand(["ticket", "comment", "PAP-001", "--author", "builder/team-manager", "--content", "Tab\tnewline\ncr\r\n"], { io: preservesTabNewlineCr.io }), 0);
    assert.equal(preservesTabNewlineCr.stderr.length, 0);
    ticket = new TicketStore().get("PAP-001");
    assert.equal(ticket?.comments[3]?.content, "Tab\tnewline\ncr\r\n");
  });
});

test("ticket subticket create and update sanitize title and summary with stderr warning", async () => {
  await withCliEnv(async () => {
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Sub sanitize parent", "--type", "task", "--priority", "high", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Summary"], { io: capture().io }), 0);

    const subCreate = capture();
    assert.equal(await runCoreCommand(["ticket", "subticket", "create", "PAP-001", "--title", "Fix; bug", "--summary", "Desc; here"], { io: subCreate.io }), 0);
    assert.match(subCreate.stderr.join("\n"), /sanitized sub-ticket title: removed 1 invalid character\(s\)/);
    assert.match(subCreate.stderr.join("\n"), /sanitized sub-ticket summary: removed 1 invalid character\(s\)/);
    assert.match(subCreate.stdout.join("\n"), /PAP-001-ST-1/);

    const subUpdate = capture();
    assert.equal(await runCoreCommand(["ticket", "subticket", "update", "PAP-001", "PAP-001-ST-1", "--title", "New; title", "--summary", "New; summary"], { io: subUpdate.io }), 0);
    assert.match(subUpdate.stderr.join("\n"), /sanitized sub-ticket title: removed 1 invalid character\(s\)/);
    assert.match(subUpdate.stderr.join("\n"), /sanitized sub-ticket summary: removed 1 invalid character\(s\)/);
    assert.match(subUpdate.stdout.join("\n"), /Updated/);

    const cleanSubCreate = capture();
    assert.equal(await runCoreCommand(["ticket", "subticket", "create", "PAP-001", "--title", "Clean subtask", "--summary", "Clean summary"], { io: cleanSubCreate.io }), 0);
    assert.equal(cleanSubCreate.stderr.length, 0);
    assert.match(cleanSubCreate.stdout.join("\n"), /PAP-001-ST-2/);
  });
});

test("ticket update --title/--summary/--description happy path writes all three fields with exit 0", async () => {
  await withCliEnv(async () => {
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Update target", "--type", "task", "--priority", "medium", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Original summary", "--description", "Original description"], { io: capture().io }), 0);

    const updateAll = capture();
    assert.equal(await runCoreCommand(["ticket", "update", "PAP-001", "--title", "New Title", "--summary", "Updated summary", "--description", "Updated description"], { io: updateAll.io }), 0);
    assert.equal(updateAll.stderr.length, 0);
    assert.match(updateAll.stdout.join("\n"), /Updated PAP-001/);

    const ticket = new TicketStore().get("PAP-001");
    assert.equal(ticket?.title, "New Title");
    assert.equal(ticket?.summary, "Updated summary");
    assert.equal(ticket?.description, "Updated description");
  });
});

test("ticket update --title strips invalid characters and writes warning to stderr", async () => {
  await withCliEnv(async () => {
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Sanitize target", "--type", "task", "--priority", "medium", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Summary"], { io: capture().io }), 0);

    const stripped = capture();
    assert.equal(await runCoreCommand(["ticket", "update", "PAP-001", "--title", "New; bad"], { io: stripped.io }), 0);
    assert.match(stripped.stderr.join("\n"), /sanitized ticket title: removed 1 invalid character\(s\)/);
    assert.match(stripped.stdout.join("\n"), /Updated PAP-001/);

    const ticket = new TicketStore().get("PAP-001");
    assert.equal(ticket?.title, "New bad");
  });
});

test("ticket update --title with clean input produces zero stderr output", async () => {
  await withCliEnv(async () => {
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Clean target", "--type", "task", "--priority", "medium", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Summary"], { io: capture().io }), 0);

    const clean = capture();
    assert.equal(await runCoreCommand(["ticket", "update", "PAP-001", "--title", "Clean"], { io: clean.io }), 0);
    assert.equal(clean.stderr.length, 0);
    assert.match(clean.stdout.join("\n"), /Updated PAP-001/);

    const ticket = new TicketStore().get("PAP-001");
    assert.equal(ticket?.title, "Clean");
  });
});

test("ticket update --status without new flags continues to work without regression", async () => {
  await withCliEnv(async () => {
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "No-regression target", "--type", "task", "--priority", "medium", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Summary"], { io: capture().io }), 0);

    const statusOnly = capture();
    assert.equal(await runCoreCommand(["ticket", "update", "PAP-001", "--status", "implementing"], { io: statusOnly.io }), 0);
    assert.equal(statusOnly.stderr.length, 0);
    assert.match(statusOnly.stdout.join("\n"), /Updated PAP-001/);
    assert.match(statusOnly.stdout.join("\n"), /implementing/);

    const ticket = new TicketStore().get("PAP-001");
    assert.equal(ticket?.status, "implementing");
  });
});

test("authenticated builder implement can update status and administrative fields together", async () => {
  await withCliEnv(async () => {
    const previousTeam = process.env["PA_TEAM"];
    const previousMode = process.env["PA_MODE"];
    const previousDeploymentId = process.env["PA_DEPLOYMENT_ID"];
    process.env["PA_TEAM"] = "builder";
    process.env["PA_MODE"] = "implement";
    process.env["PA_DEPLOYMENT_ID"] = "d-builder-guard";
    appendRegistryEvent({ deployment_id: "d-builder-guard", team: "builder", mode: "implement", event: "started", timestamp: "2026-04-26T00:00:00Z" });
    try {
      assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Guard target", "--type", "task", "--priority", "medium", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Original summary"], { io: capture().io }), 0);
      const auditBefore = new TicketStore().readAudit().length;
      const accepted = capture();

      assert.equal(await runCoreCommand(["ticket", "update", "PAP-001", "--status", "review-uat", "--summary", "Administrative update"], { io: accepted.io }), 0);
      assert.equal(accepted.stderr.length, 0);
      assert.equal(new TicketStore().get("PAP-001")?.status, "review-uat");
      assert.equal(new TicketStore().get("PAP-001")?.summary, "Administrative update");
      assert.equal(new TicketStore().readAudit().length, auditBefore + 1);
    } finally {
      if (previousTeam === undefined) delete process.env["PA_TEAM"];
      else process.env["PA_TEAM"] = previousTeam;
      if (previousMode === undefined) delete process.env["PA_MODE"];
      else process.env["PA_MODE"] = previousMode;
      if (previousDeploymentId === undefined) delete process.env["PA_DEPLOYMENT_ID"];
      else process.env["PA_DEPLOYMENT_ID"] = previousDeploymentId;
    }
  });
});

test("authenticated builder implement can administer every valid status and non-status fields", async () => {
  await withCliEnv(async () => {
    const previousTeam = process.env["PA_TEAM"];
    const previousMode = process.env["PA_MODE"];
    const previousDeploymentId = process.env["PA_DEPLOYMENT_ID"];
    process.env["PA_TEAM"] = "builder";
    process.env["PA_MODE"] = "implement";
    process.env["PA_DEPLOYMENT_ID"] = "d-builder-statuses";
    appendRegistryEvent({ deployment_id: "d-builder-statuses", team: "builder", mode: "implement", event: "started", timestamp: "2026-04-26T00:00:00Z" });
    try {
      assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "All statuses", "--type", "task", "--priority", "medium", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Original"], { io: capture().io }), 0);
      for (const status of ["idea", "requirement-review", "pending-approval", "pending-implementation", "implementing", "review-uat", "done", "rejected", "cancelled"]) {
        const accepted = capture();
        assert.equal(await runCoreCommand(["ticket", "update", "PAP-001", "--status", status], { io: accepted.io }), 0);
        assert.equal(accepted.stderr.length, 0);
        assert.equal(new TicketStore().get("PAP-001")?.status, status);
      }

      const allowed = capture();
      assert.equal(await runCoreCommand(["ticket", "update", "PAP-001", "--summary", "Updated"], { io: allowed.io }), 0);
      assert.equal(new TicketStore().get("PAP-001")?.summary, "Updated");
    } finally {
      if (previousTeam === undefined) delete process.env["PA_TEAM"];
      else process.env["PA_TEAM"] = previousTeam;
      if (previousMode === undefined) delete process.env["PA_MODE"];
      else process.env["PA_MODE"] = previousMode;
      if (previousDeploymentId === undefined) delete process.env["PA_DEPLOYMENT_ID"];
      else process.env["PA_DEPLOYMENT_ID"] = previousDeploymentId;
    }
  });
});

test("ticket update --title sanitizes to empty keeps existing title and warns on stderr", async () => {
  await withCliEnv(async () => {
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Empty guard title", "--type", "task", "--priority", "medium", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Summary"], { io: capture().io }), 0);

    const allStripped = capture();
    assert.equal(await runCoreCommand(["ticket", "update", "PAP-001", "--title", ";;;"], { io: allStripped.io }), 0);
    assert.match(allStripped.stderr.join("\n"), /title update skipped: sanitization removed all 3 character\(s\); keeping existing title/);
    assert.match(allStripped.stdout.join("\n"), /Updated PAP-001/);

    const ticket = new TicketStore().get("PAP-001");
    assert.equal(ticket?.title, "Empty guard title");
  });
});

test("ticket update --summary sanitizes to empty keeps existing summary and warns on stderr", async () => {
  await withCliEnv(async () => {
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Empty guard summary", "--type", "task", "--priority", "medium", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Keep me"], { io: capture().io }), 0);

    const allStripped = capture();
    assert.equal(await runCoreCommand(["ticket", "update", "PAP-001", "--summary", "$$$"], { io: allStripped.io }), 0);
    assert.match(allStripped.stderr.join("\n"), /summary update skipped: sanitization removed all 3 character\(s\); keeping existing summary/);
    assert.match(allStripped.stdout.join("\n"), /Updated PAP-001/);

    const ticket = new TicketStore().get("PAP-001");
    assert.equal(ticket?.summary, "Keep me");
  });
});

test("ticket update --description sanitizes to empty keeps existing description and warns on stderr", async () => {
  await withCliEnv(async () => {
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Empty guard desc", "--type", "task", "--priority", "medium", "--estimate", "S", "--assignee", "builder/team-manager", "--summary", "Summary", "--description", "Original desc"], { io: capture().io }), 0);

    const allStripped = capture();
    assert.equal(await runCoreCommand(["ticket", "update", "PAP-001", "--description", "&&&"], { io: allStripped.io }), 0);
    assert.match(allStripped.stderr.join("\n"), /description update skipped: sanitization removed all 3 character\(s\); keeping existing description/);
    assert.match(allStripped.stdout.join("\n"), /Updated PAP-001/);

    const ticket = new TicketStore().get("PAP-001");
    assert.equal(ticket?.description, "Original desc");
  });
});

test("ticket update --help shows usage and returns exit 0 without touching store", async () => {
  await withCliEnv(async () => {
    const help = capture();
    assert.equal(await runCoreCommand(["ticket", "update", "--help"], { io: help.io }), 0);
    assert.match(help.stdout.join("\n"), /Usage: ticket update <id> \[options\]/);
    assert.match(help.stdout.join("\n"), /--title <text>/);
    assert.match(help.stdout.join("\n"), /--remove-linked-branch <selector> Remove by bare repo or exact repo:branch selector/);
    assert.match(help.stdout.join("\n"), /Examples:/);
    assert.equal(help.stderr.length, 0);
  });
});

test("ticket --linked-branch stores planned intent, promotes the same entry, and projects evidence", async () => {
  await withCliEnv(async (root) => {
    const repo = join(root, "repo");
    writeFileSync(join(repo, "README.md"), "# CLI branch test\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["-c", "user.name=Test User", "-c", "user.email=test@example.com", "commit", "-m", "initial"], { cwd: repo, stdio: "ignore" });
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Branch lifecycle", "--type", "feature", "--priority", "high", "--estimate", "M", "--assignee", "builder/team-manager", "--summary", "Summary"], { io: capture().io }), 0);

    const planned = capture();
    assert.equal(await runCoreCommand(["ticket", "update", "PAP-001", "--linked-branch", "pa-platform|feature/PAP-001-cli"], { io: planned.io }), 0);
    assert.equal(new TicketStore().get("PAP-001")?.linkedBranches[0]?.state, "planned");
    assert.equal(execFileSync("git", ["branch", "--list", "feature/PAP-001-cli"], { cwd: repo, encoding: "utf-8" }).trim(), "");

    execFileSync("git", ["branch", "feature/PAP-001-cli", "develop"], { cwd: repo, stdio: "ignore" });
    const promoted = capture();
    assert.equal(await runCoreCommand(["ticket", "update", "PAP-001", "--linked-branch", "pa-platform|feature/PAP-001-cli"], { io: promoted.io }), 0);
    const materialized = new TicketStore().get("PAP-001")?.linkedBranches[0];
    assert.equal(materialized?.state, "materialized");
    assert.match(materialized?.baseSha ?? "", /^[0-9a-f]{40}$/);
    assert.match(materialized?.headSha ?? "", /^[0-9a-f]{40}$/);

    const show = capture();
    assert.equal(await runCoreCommand(["ticket", "show", "PAP-001"], { io: show.io }), 0);
    assert.match(show.stdout.join("\n"), /Linked branches: pa-platform\|feature\/PAP-001-cli \[materialized\] base=[0-9a-f]{40} head=[0-9a-f]{40}/);

    const callerSha = capture();
    assert.equal(await runCoreCommand(["ticket", "update", "PAP-001", "--linked-branch", `pa-platform|feature/PAP-001-cli|${"a".repeat(40)}`], { io: callerSha.io }), 1);
    assert.match(callerSha.stderr.join("\n"), /Expected exactly: repo\|branch/);
  });
});

test("ticket update verifies bare linked-branch removal and idempotent absence before success", async () => {
  await withCliEnv(async () => {
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Branch removal", "--type", "feature", "--priority", "high", "--estimate", "M", "--assignee", "builder/team-manager", "--summary", "Summary"], { io: capture().io }), 0);
    assert.equal(await runCoreCommand(["ticket", "update", "PAP-001", "--linked-branch", "pa-platform|feature/PAP-001-remove"], { io: capture().io }), 0);

    const removed = capture();
    assert.equal(await runCoreCommand(["ticket", "update", "PAP-001", "--remove-linked-branch", "pa-platform"], { io: removed.io }), 0);
    assert.match(removed.stdout.join("\n"), /Updated PAP-001/);
    assert.deepEqual(removed.stderr, []);
    assert.deepEqual(new TicketStore().get("PAP-001")?.linkedBranches, []);
    const removalAudits = new TicketStore().readAudit().filter((entry) => entry.action === "branch_link_removed");
    assert.equal(removalAudits.length, 1);

    const absent = capture();
    assert.equal(await runCoreCommand(["ticket", "update", "PAP-001", "--remove-linked-branch", "pa-platform"], { io: absent.io }), 0);
    assert.match(absent.stdout.join("\n"), /Updated PAP-001/);
    assert.deepEqual(new TicketStore().get("PAP-001")?.linkedBranches, []);
    assert.equal(new TicketStore().readAudit().filter((entry) => entry.action === "branch_link_removed").length, removalAudits.length);
  });
});

test("ticket update returns nonzero without success or linked audits when disk readback mismatches", async () => {
  await withCliEnv(async () => {
    assert.equal(await runCoreCommand(["ticket", "create", "--project", "pa-platform", "--title", "Branch rollback", "--type", "feature", "--priority", "high", "--estimate", "M", "--assignee", "builder/team-manager", "--summary", "Summary"], { io: capture().io }), 0);
    assert.equal(await runCoreCommand(["ticket", "update", "PAP-001", "--linked-branch", "pa-platform|feature/PAP-001-rollback"], { io: capture().io }), 0);
    const store = new TicketStore();
    const before = store.get("PAP-001")!;
    const auditBefore = store.readAudit();
    const originalGet = TicketStore.prototype.get;
    let getCalls = 0;
    TicketStore.prototype.get = function(id: string) {
      getCalls += 1;
      return getCalls === 2 ? before : originalGet.call(this, id);
    };

    const mismatch = capture();
    try {
      assert.notEqual(await runCoreCommand(["ticket", "update", "PAP-001", "--remove-linked-branch", "pa-platform"], { io: mismatch.io }), 0);
    } finally {
      TicketStore.prototype.get = originalGet;
    }

    assert.deepEqual(mismatch.stdout, []);
    const diagnostic = mismatch.stderr.join("\n");
    assert.ok(diagnostic.length <= 2000);
    for (const field of ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"]) assert.match(diagnostic, new RegExp(field));
    assert.deepEqual(new TicketStore().get("PAP-001"), before);
    assert.deepEqual(new TicketStore().readAudit(), auditBefore);
  });
});

test("bulletin create sanitizes invalid characters from title and message with stderr warning", async () => {
  await withCliEnv(async () => {
    const withSemicolon = capture();
    assert.equal(await runCoreCommand(["bulletin", "create", "--title", "Stop; deploys", "--block", "all", "--message", "Wait; now"], { io: withSemicolon.io }), 0);
    assert.match(withSemicolon.stderr.join("\n"), /sanitized title: removed 1 invalid character\(s\)/);
    assert.match(withSemicolon.stderr.join("\n"), /sanitized message: removed 1 invalid character\(s\)/);
    assert.match(withSemicolon.stdout.join("\n"), /Created B-001/);

    const withDollar = capture();
    assert.equal(await runCoreCommand(["bulletin", "create", "--title", "$Block", "--block", "all", "--message", "$Msg"], { io: withDollar.io }), 0);
    assert.match(withDollar.stderr.join("\n"), /sanitized title: removed 1 invalid character\(s\)/);
    assert.match(withDollar.stderr.join("\n"), /sanitized message: removed 1 invalid character\(s\)/);
    assert.match(withDollar.stdout.join("\n"), /Created B-002/);

    const withBackslash = capture();
    assert.equal(await runCoreCommand(["bulletin", "create", "--title", "Block\\now", "--block", "all", "--message", "Msg\\here"], { io: withBackslash.io }), 0);
    assert.match(withBackslash.stderr.join("\n"), /sanitized title: removed 1 invalid character\(s\)/);
    assert.match(withBackslash.stderr.join("\n"), /sanitized message: removed 1 invalid character\(s\)/);
    assert.match(withBackslash.stdout.join("\n"), /Created B-003/);

    const withAmpersand = capture();
    assert.equal(await runCoreCommand(["bulletin", "create", "--title", "Block&stop", "--block", "all", "--message", "Msg&end"], { io: withAmpersand.io }), 0);
    assert.match(withAmpersand.stderr.join("\n"), /sanitized title: removed 1 invalid character\(s\)/);
    assert.match(withAmpersand.stderr.join("\n"), /sanitized message: removed 1 invalid character\(s\)/);
    assert.match(withAmpersand.stdout.join("\n"), /Created B-004/);

    const withControlChar = capture();
    assert.equal(await runCoreCommand(["bulletin", "create", "--title", "Block\u0001\u0002", "--block", "all", "--message", "Msg\u0001\u0002"], { io: withControlChar.io }), 0);
    assert.match(withControlChar.stderr.join("\n"), /sanitized title: removed 2 invalid character\(s\)/);
    assert.match(withControlChar.stderr.join("\n"), /sanitized message: removed 2 invalid character\(s\)/);
    assert.match(withControlChar.stdout.join("\n"), /Created B-005/);

    const withDel = capture();
    assert.equal(await runCoreCommand(["bulletin", "create", "--title", "Block\u007f", "--block", "all", "--message", "Msg\u007f"], { io: withDel.io }), 0);
    assert.match(withDel.stderr.join("\n"), /sanitized title: removed 1 invalid character\(s\)/);
    assert.match(withDel.stderr.join("\n"), /sanitized message: removed 1 invalid character\(s\)/);
    assert.match(withDel.stdout.join("\n"), /Created B-006/);

    const clean = capture();
    assert.equal(await runCoreCommand(["bulletin", "create", "--title", "Clean title", "--block", "all", "--message", "Clean message"], { io: clean.io }), 0);
    assert.equal(clean.stderr.length, 0);
    assert.match(clean.stdout.join("\n"), /Created B-007/);

    const tabNewlineCr = capture();
    assert.equal(await runCoreCommand(["bulletin", "create", "--title", "Tab\tnewline\ncr\r", "--block", "all", "--message", "Tab\tnewline\ncr\r"], { io: tabNewlineCr.io }), 0);
    assert.equal(tabNewlineCr.stderr.length, 0);
    assert.match(tabNewlineCr.stdout.join("\n"), /Created B-008/);
  });
});

test("runCoreCommand exposes health, trash, and codectx commands", async () => {
  await withCliEnv(async (root) => {
    const health = capture();
    assert.equal(await runCoreCommand(["health", "tickets", "--json"], { io: health.io }), 0);
    assert.match(health.stdout.join("\n"), /"overallScore"/);

    const primerHealth = capture();
    assert.equal(await runCoreCommand(["health", "--primer-summary"], { io: primerHealth.io }), 0);
    assert.match(primerHealth.stdout.join("\n"), /PA Health:/);

    const saveHealth = capture();
    assert.equal(await runCoreCommand(["health", "--save"], { io: saveHealth.io }), 0);
    const healthHistory = capture();
    assert.equal(await runCoreCommand(["health", "--history"], { io: healthHistory.io }), 0);
    assert.match(healthHistory.stdout.join("\n"), /Count:/);

    const filePath = join(root, "old.md");
    writeFileSync(filePath, "old");
    const trash = capture();
    assert.equal(await runCoreCommand(["trash", "move", filePath, "--reason", "test", "--actor", "builder/team-manager", "--type", "other", "--yes"], { io: trash.io }), 0);
    assert.match(trash.stdout.join("\n"), /Trashed T-001/);

    const trashList = capture();
    assert.equal(await runCoreCommand(["trash", "list"], { io: trashList.io }), 0);
    assert.match(trashList.stdout.join("\n"), /old.md/);

    const trashListJson = capture();
    assert.equal(await runCoreCommand(["trash", "list", "--json"], { io: trashListJson.io }), 0);
    assert.equal(JSON.parse(trashListJson.stdout.join("\n"))[0].id, "T-001");

    const sourceDir = join(root, "source");
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(sourceDir, "index.ts"), "export function hello() { return 'hi'; }\n");
    const analyze = capture();
    assert.equal(await runCoreCommand(["codectx", "analyze", sourceDir], { io: analyze.io }), 0);
    assert.match(analyze.stdout.join("\n"), /Analyzed/);

    const summary = capture();
    assert.equal(await runCoreCommand(["codectx", "summary", sourceDir], { io: summary.io }), 0);
    assert.match(summary.stdout.join("\n"), /Functions:/);

    const query = capture();
    assert.equal(await runCoreCommand(["codectx", "query", sourceDir, "exports"], { io: query.io }), 0);
    assert.match(query.stdout.join("\n"), /hello/);

    const oldStyleQuery = capture();
    assert.equal(await runCoreCommand(["codectx", "query", "fn", "hello", sourceDir], { io: oldStyleQuery.io }), 0);
    assert.match(oldStyleQuery.stdout.join("\n"), /hello/);

    const codeStatus = capture();
    assert.equal(await runCoreCommand(["codectx", "status", sourceDir], { io: codeStatus.io }), 0);
    assert.match(codeStatus.stdout.join("\n"), /Graph exists/);

    const refresh = capture();
    assert.equal(await runCoreCommand(["codectx", "refresh", sourceDir], { io: refresh.io }), 0);
    assert.match(refresh.stdout.join("\n"), /Refreshed/);
  });
});

test("runCoreCommand exposes signal collect reprocess dry-run", async () => {
  await withCliEnv(async (root) => {
    const rawDir = join(root, "signal", "raw");
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(join(rawDir, "2026-4-26-9-0-note.md"), "---\nsentAt: 1777194000000\n---\n#task follow up\n");

    const signal = capture();
    assert.equal(await runCoreCommand(["signal", "collect", "--reprocess", "--dry-run"], { io: signal.io }), 0);
    assert.match(signal.stdout.join("\n"), /ticket-task/);
  });
});

test("runCoreCommand serve help excludes the retired binary override option", async () => {
  await withCliEnv(async () => {
    const captured = capture();
    assert.equal(await runCoreCommand(["serve", "--help"], { io: captured.io }), 0);
    assert.doesNotMatch(captured.stdout.join("\n"), /--dev/);
  });
});

test("runCoreCommand serve start --help documents the supported listener options", async () => {
  await withCliEnv(async () => {
    const captured = capture();
    assert.equal(await runCoreCommand(["serve", "start", "--help"], { io: captured.io }), 0);
    assert.doesNotMatch(captured.stdout.join("\n"), /--dev/);
  });
});

test("runCoreCommand serve restart --help documents the supported listener options", async () => {
  await withCliEnv(async () => {
    const captured = capture();
    assert.equal(await runCoreCommand(["serve", "restart", "--help"], { io: captured.io }), 0);
    assert.doesNotMatch(captured.stdout.join("\n"), /--dev/);
  });
});

test("runCoreCommand serve stop rejects --dev flag", async () => {
  await withCliEnv(async () => {
    const captured = capture();
    assert.equal(await runCoreCommand(["serve", "stop", "--dev"], { io: captured.io }), 1);
    assert.match(captured.stderr.join("\n"), /Unsupported serve option: --dev/);
  });
});

test("runCoreCommand serve status rejects --dev flag", async () => {
  await withCliEnv(async () => {
    const captured = capture();
    assert.equal(await runCoreCommand(["serve", "status", "--dev"], { io: captured.io }), 1);
    assert.match(captured.stderr.join("\n"), /Unsupported serve option: --dev/);
  });
});

test("runCoreCommand serve stop rejects --cors, --force, --background alongside --dev (parser order independent)", async () => {
  await withCliEnv(async () => {
    const captured = capture();
    assert.equal(await runCoreCommand(["serve", "stop", "--cors"], { io: captured.io }), 1);
    assert.match(captured.stderr.join("\n"), /stop only supports --host and --port options/);
  });
});
