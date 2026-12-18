import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEPLOYMENT_TASK_SNAPSHOT_VERSION,
  MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES,
  appendRegistryEvent,
  closeDb,
  createDeploymentTaskSnapshot,
  deploymentTaskSnapshotPath,
  runCoreCommand,
  writeDeploymentTaskSnapshot,
  type DeploymentStatus,
  type RuntimeName,
} from "../index.js";
import { formatRegistryShow } from "../cli/formatters.js";

const UPDATED_AT = "2026-08-29T12:34:56.000Z";

function capture() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { stdout, stderr, io: { stdout: (line: string) => stdout.push(line), stderr: (line: string) => stderr.push(line) } };
}

async function withStatusEnv(run: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "pap-157-status-"));
  const previousRegistry = process.env["PA_REGISTRY_DB"];
  const previousHome = process.env["PA_AI_USAGE_HOME"];
  process.env["PA_REGISTRY_DB"] = join(root, "registry.db");
  process.env["PA_AI_USAGE_HOME"] = root;
  try {
    await run(root);
  } finally {
    closeDb();
    if (previousRegistry === undefined) delete process.env["PA_REGISTRY_DB"];
    else process.env["PA_REGISTRY_DB"] = previousRegistry;
    if (previousHome === undefined) delete process.env["PA_AI_USAGE_HOME"];
    else process.env["PA_AI_USAGE_HOME"] = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
}

function startDeployment(deploymentId: string, runtime: RuntimeName = "pi", mode?: string): void {
  appendRegistryEvent({
    deployment_id: deploymentId,
    team: "builder",
    event: "started",
    timestamp: "2026-08-29T12:00:00.000Z",
    runtime,
    binary: { pi: "ppa", opencode: "opa" }[runtime],
    ...(mode === undefined ? {} : { mode }),
  });
}

function deploymentDir(root: string, deploymentId: string): string {
  const path = join(root, "deployments", deploymentId);
  mkdirSync(path, { recursive: true });
  return path;
}

test("default Pi detail renders ordered safe task evidence for running and completed deployments", async () => {
  await withStatusEnv(async (root) => {
    const deploymentId = "d-pap157-valid";
    startDeployment(deploymentId, "pi", "implement");
    const path = deploymentTaskSnapshotPath(deploymentDir(root, deploymentId));
    writeDeploymentTaskSnapshot(path, createDeploymentTaskSnapshot({
      deploymentId,
      updatedAt: UPDATED_AT,
      nextId: 9,
      tasks: [
        { id: 8, text: "Discover", status: "completed", order: 1, dependencies: [] },
        { id: 2, text: "Implement\n\u001b[31mnow\u001b[0m", status: "in_progress", order: 2, dependencies: [8] },
        { id: 7, text: "Verify", status: "pending", order: 3, dependencies: [8, 2] },
        { id: 5, text: "Cancelled", status: "cancelled", order: 4, dependencies: [8] },
      ],
    }));

    const running = capture();
    assert.equal(await runCoreCommand(["status", deploymentId], { io: running.io }), 0);
    const runningOutput = running.stdout.join("\n");
    assert.match(runningOutput, /Deployment: d-pap157-valid/);
    assert.deepEqual(runningOutput.split("\n").filter((line) => line.startsWith("  Team:")), ["  Team:     builder/implement"]);
    assert.match(runningOutput, /Status:\s+running/);
    assert.match(runningOutput, /Session tasks: 1\/4 completed/);
    assert.match(runningOutput, new RegExp(`Freshness: ${UPDATED_AT.replaceAll(".", "\\.")}`));
    assert.match(runningOutput, /✓ #8 Discover/);
    assert.match(runningOutput, /▶ #2 Implement now ← #8/);
    assert.match(runningOutput, /○ #7 Verify ← #8,#2/);
    assert.match(runningOutput, /− #5 Cancelled ← #8/);
    assert.ok(runningOutput.indexOf("#8 Discover") < runningOutput.indexOf("#2 Implement"));
    assert.ok(runningOutput.indexOf("#2 Implement") < runningOutput.indexOf("#7 Verify"));
    assert.equal((runningOutput.match(/▶/gu) ?? []).length, 1);
    assert.ok(runningOutput.indexOf("Session tasks:") > runningOutput.indexOf("  Events:"));
    assert.doesNotMatch(runningOutput, /\u001b|\u009b/);
    const taskRows = runningOutput.split("\n").filter((line) => /[○▶✓−] #\d+/.test(line));
    assert.ok(taskRows.every((line) => !/[\p{Cc}\p{Cf}]/u.test(line)));

    appendRegistryEvent({
      deployment_id: deploymentId,
      team: "builder",
      event: "completed",
      timestamp: "2026-08-29T12:40:00.000Z",
      status: "success",
      summary: "done",
      exit_code: 0,
    });
    const completed = capture();
    assert.equal(await runCoreCommand(["status", deploymentId], { io: completed.io }), 0);
    assert.match(completed.stdout.join("\n"), /Status:\s+success[\s\S]*Session tasks: 1\/4 completed/);
  });
});

test("default Pi detail renders zero tasks without treating evidence as unavailable", async () => {
  await withStatusEnv(async (root) => {
    const deploymentId = "d-pap157-empty";
    startDeployment(deploymentId);
    writeDeploymentTaskSnapshot(
      deploymentTaskSnapshotPath(deploymentDir(root, deploymentId)),
      createDeploymentTaskSnapshot({ deploymentId, updatedAt: UPDATED_AT, tasks: [], nextId: 1 }),
    );
    const captured = capture();
    assert.equal(await runCoreCommand(["status", deploymentId], { io: captured.io }), 0);
    const output = captured.stdout.join("\n");
    assert.match(output, /Session tasks: 0\/0 completed/);
    assert.match(output, /No session tasks/);
    assert.doesNotMatch(output, /Tasks unavailable/);
    assert.deepEqual(output.split("\n").filter((line) => line.startsWith("  Team:")), ["  Team:     builder"]);
  });
});

test("shared detail formatter changes only the Team value when recorded mode exists", () => {
  const deployment: DeploymentStatus = {
    deploy_id: "d-pap157-format",
    team: "builder",
    status: "running",
    started_at: "2026-08-29T12:00:00.000Z",
    agents: [],
    runtime: "opencode",
  };
  const teamOnly = formatRegistryShow(deployment, 1);
  const withMode = formatRegistryShow({ ...deployment, mode: "implement" }, 1);
  const teamOnlyLine = "  Team:     builder";
  const expectedTeamLine = `${teamOnlyLine}/implement`;
  assert.equal(withMode, teamOnly.replace(teamOnlyLine, expectedTeamLine));
  assert.equal(Buffer.byteLength(withMode) - Buffer.byteLength(teamOnly), 1 + Buffer.byteLength("implement"));
  assert.deepEqual(teamOnly.split("\n").filter((line) => line.startsWith("  Team:")), [teamOnlyLine]);
  assert.deepEqual(withMode.split("\n").filter((line) => line.startsWith("  Team:")), [expectedTeamLine]);
  assert.equal(formatRegistryShow({ ...deployment, mode: "" }, 1), teamOnly);
  assert.doesNotMatch(withMode, /\u001b|\u009b/);
});

test("status detail surfaces distinct registered and worktree roots with the selected slot", () => {
  const output = formatRegistryShow({
    deploy_id: "d-pap195-format",
    team: "builder",
    mode: "implement",
    status: "running",
    started_at: "2026-09-13T12:00:00.000Z",
    agents: [],
    runtime: "pi",
    repo: "/worktrees/PAP-195",
    repo_root: "/repos/pa-platform",
    worktree_root: "/worktrees/PAP-195",
    repository_slot: "implement",
  }, 1);
  assert.match(output, /^  Repo Root: \/repos\/pa-platform$/m);
  assert.match(output, /^  Worktree:  \/worktrees\/PAP-195$/m);
  assert.match(output, /^  Repo Slot: implement$/m);
});

test("shared default detail appends recorded mode to exactly one Team line across runtimes", async () => {
  await withStatusEnv(async () => {
    const expectedTeamLine = "  Team:     builder/implement";
    for (const runtime of ["pi", "opencode"] as const) {
      const deploymentId = `d-pap157-team-${runtime}`;
      startDeployment(deploymentId, runtime, "implement");
      const captured = capture();
      assert.equal(await runCoreCommand(["status", deploymentId], { io: captured.io }), 0, runtime);
      const output = captured.stdout.join("\n");
      assert.deepEqual(output.split("\n").filter((line) => line.startsWith("  Team:")), [expectedTeamLine], runtime);
      assert.doesNotMatch(output, /\u001b|\u009b/, runtime);
    }
  });
});

test("default Pi detail handles every unavailable evidence class non-fatally with bounded reasons", async () => {
  await withStatusEnv(async (root) => {
    const scenarios: Array<{ name: string; expected: RegExp; prepare?: (path: string, deploymentId: string) => void }> = [
      { name: "missing", expected: /Tasks unavailable: snapshot file is missing/ },
      { name: "malformed", expected: /Tasks unavailable: snapshot is malformed/, prepare: (path) => writeFileSync(path, "{broken") },
      {
        name: "mismatched",
        expected: /Tasks unavailable: snapshot deployment ID does not match/,
        prepare: (path) => writeDeploymentTaskSnapshot(path, createDeploymentTaskSnapshot({ deploymentId: "d-other", updatedAt: UPDATED_AT, tasks: [], nextId: 1 })),
      },
      {
        name: "unsupported",
        expected: /Tasks unavailable: snapshot schema version is unsupported/,
        prepare: (path, deploymentId) => writeFileSync(path, JSON.stringify({ schemaVersion: DEPLOYMENT_TASK_SNAPSHOT_VERSION + 1, deploymentId, updatedAt: UPDATED_AT, tasks: [], nextId: 1 })),
      },
      {
        name: "oversized",
        expected: new RegExp(`Tasks unavailable: snapshot exceeds ${MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES} byte read limit`),
        prepare: (path) => writeFileSync(path, "x".repeat(MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES + 1)),
      },
      { name: "unreadable", expected: /Tasks unavailable: snapshot could not be read/, prepare: (path) => mkdirSync(path) },
    ];

    for (const scenario of scenarios) {
      const deploymentId = `d-pap157-${scenario.name}`;
      startDeployment(deploymentId);
      const path = deploymentTaskSnapshotPath(deploymentDir(root, deploymentId));
      scenario.prepare?.(path, deploymentId);
      const captured = capture();
      assert.equal(await runCoreCommand(["status", deploymentId], { io: captured.io }), 0, scenario.name);
      const output = captured.stdout.join("\n");
      assert.match(output, new RegExp(`Deployment: ${deploymentId}`), scenario.name);
      assert.match(output, scenario.expected, scenario.name);
      const section = output.slice(output.indexOf("Session tasks:"));
      assert.ok(Buffer.byteLength(section) <= 50 * 1024, scenario.name);
      assert.ok(section.split("\n").length <= 2_000, scenario.name);
      assert.equal(captured.stderr.length, 0, scenario.name);
    }
  });
});

test("CPA detail renders task evidence, but list/activity/wait/report/artifacts paths do not", async () => {
  await withStatusEnv(async (root) => {
    const nonPiId = "d-pap157-claude";
    startDeployment(nonPiId, "claudecode");
    writeDeploymentTaskSnapshot(
      deploymentTaskSnapshotPath(deploymentDir(root, nonPiId)),
      createDeploymentTaskSnapshot({
        deploymentId: nonPiId,
        updatedAt: UPDATED_AT,
        nextId: 2,
        tasks: [{ id: 1, text: "NON-PI-TASK-SENTINEL", status: "pending", order: 1, dependencies: [] }],
      }),
    );
    for (const binaryName of ["ppa", "cpa"]) {
      const nonPi = capture();
      assert.equal(await runCoreCommand(["status", nonPiId], { io: nonPi.io, binaryName }), 0);
      assert.match(nonPi.stdout.join("\n"), /Session tasks: 0\/1 completed[\s\S]*NON-PI-TASK-SENTINEL/);
    }
    const noTasksId = "d-pap157-claude-missing";
    startDeployment(noTasksId, "claudecode");
    const missing = capture();
    assert.equal(await runCoreCommand(["status", noTasksId], { io: missing.io, binaryName: "cpa" }), 0);
    assert.match(missing.stdout.join("\n"), /snapshot file is missing/);

    const piId = "d-pap157-alternate";
    startDeployment(piId, "pi", "implement");
    const dir = deploymentDir(root, piId);
    writeDeploymentTaskSnapshot(
      deploymentTaskSnapshotPath(dir),
      createDeploymentTaskSnapshot({
        deploymentId: piId,
        updatedAt: UPDATED_AT,
        nextId: 2,
        tasks: [{ id: 1, text: "PI-TASK-SENTINEL", status: "completed", order: 1, dependencies: [] }],
      }),
    );
    writeFileSync(join(dir, "artifact.txt"), "artifact");
    writeFileSync(join(dir, "activity.jsonl"), `${JSON.stringify({ deployId: piId, timestamp: UPDATED_AT, kind: "text", source: "pi", body: "activity sentinel" })}\n`);
    const reportDir = join(root, "agent-teams", "builder", "artifacts");
    mkdirSync(reportDir, { recursive: true });
    writeFileSync(join(reportDir, `${piId}-report.md`), `Report for ${piId}`);
    appendRegistryEvent({ deployment_id: piId, team: "builder", event: "completed", timestamp: "2026-08-29T12:40:00.000Z", status: "success", summary: "alternate done", exit_code: 0 });

    const detail = capture();
    assert.equal(await runCoreCommand(["status", piId], { io: detail.io }), 0);
    const detailOutput = detail.stdout.join("\n");
    assert.deepEqual(detailOutput.split("\n").filter((line) => line.startsWith("  Team:")), ["  Team:     builder/implement"]);
    assert.match(detailOutput, /Events:\s+2[\s\S]*Session tasks: 1\/1 completed[\s\S]*PI-TASK-SENTINEL/);

    for (const args of [
      ["status", "--recent", "2"],
      ["status", piId, "--activity"],
      ["status", piId, "--wait"],
      ["status", piId, "--report"],
      ["status", piId, "--artifacts"],
    ]) {
      const captured = capture();
      assert.equal(await runCoreCommand(args, { io: captured.io }), 0, args.join(" "));
      const output = captured.stdout.join("\n");
      assert.doesNotMatch(output, /Session tasks|PI-TASK-SENTINEL/, args.join(" "));
      assert.doesNotMatch(output, /^  Team:|builder\/implement/m, args.join(" "));
    }
  });
});

test("default detail advances verified tasks and freezes external Pi publication", async () => {
  await withStatusEnv(async root => {
    for (const runtime of ["pi", "codex"] as const) {
      const deploymentId = "d-clock-" + runtime;
      startDeployment(deploymentId, runtime);
      const path = deploymentTaskSnapshotPath(deploymentDir(root, deploymentId));
      writeDeploymentTaskSnapshot(path, createDeploymentTaskSnapshot({
        deploymentId, updatedAt: "2026-08-29T12:20:00.000Z", nextId: 2,
        tasks: [{ id: 1, text: "Check", status: "in_progress", order: 1, dependencies: [],
          startedAt: "2026-08-29T12:14:00.000Z", estimateSeconds: 480 }],
      }));
      const result = capture();
      assert.equal(await runCoreCommand(["status", deploymentId], { io: result.io, now: new Date("2026-08-29T12:25:00Z") }), 0);
      assert.deepEqual(result.stderr, []);
      assert.match(result.stdout.join("\n"), runtime === "pi" ? /Last saved 2026-08-29 12:20 UTC · age 5m · session branch unverified · timer stopped at save[\s\S]*saved 6m · estimate 8m/ : /running 11m · estimate 8m/);
    }
  });
});
