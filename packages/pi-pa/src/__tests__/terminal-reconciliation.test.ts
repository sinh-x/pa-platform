import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendRegistryEvent, beginPiLaunchLifecycle, closeDb, getDb, getDeployPaths, getTicketsDir, inspectTerminalDeployment, inspectTerminalSettlement, queryDeploymentStatus, readProcessFingerprint } from "@pa-platform/pa-core";
import { createPiSessionLifecycle, type PiRuntime } from "../pi-extension/index.js";
import { recordPiProcessIdentity } from "../process-identity.js";
import { createTerminalReconciliationModule, parseTerminalReconciliationArgs, runTerminalReconciliationCommand, terminalReconciliationDiagnostic, terminalSettlementDiagnostic } from "../terminal-reconciliation.js";

const args = ["--repo", "fixture", "--ticket", "EX-1", "--deployment-id", "d-359001"];
test("strict grammar and bounded no-color messages; shell apply and missing inspection allocate no state", () => {
  for (const extra of [["--actor", "sinh"], ["--pid", "1"], ["--force"], ["--json", "--json"], ["--apply", "--apply"]]) assert.throws(() => parseTerminalReconciliationArgs([...args, ...extra]));
  for (const text of [terminalReconciliationDiagnostic(), terminalReconciliationDiagnostic(true), terminalSettlementDiagnostic(),
    terminalSettlementDiagnostic("native"), terminalSettlementDiagnostic("cancelled"), terminalSettlementDiagnostic("uncertain")]) {
    assert.ok(text.length <= 2000); for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(text.split(`${label}:`).length, 2);
  }
  const root = mkdtempSync(join(tmpdir(), "terminal-missing-")), env = { ...process.env }; closeDb();
  try {
    process.env.PA_REGISTRY_DB = join(root, "absent", "registry.db");
    const out: string[] = [], io = { stdout: (s: string) => { out.push(s); }, stderr: (s: string) => { out.push(s); } };
    assert.equal(runTerminalReconciliationCommand([...args, "--apply", "--json"], io), 1);
    assert.equal(JSON.parse(out.pop()!).outcome, "blocked");
    assert.equal(runTerminalReconciliationCommand([...args, "--json"], io), 1);
    assert.deepEqual(JSON.parse(out.pop()!), { schemaVersion: "pa-terminal-deployment/v1", outcome: "blocked", cause: "unknown" });
    for (const settlement of [false, true]) {
      assert.equal(runTerminalReconciliationCommand(args, { stdout: io.stdout, stderr: () => assert.fail("blocked inspection belongs on stdout") }, settlement), 1);
      const diagnostic = out.pop()!;
      assert.match(diagnostic, /requires terminal history with no recorded PID/);
      assert.match(diagnostic, /even if that process is now absent/);
    }
    assert.equal(existsSync(join(root, "absent")), false);
    const cli = spawnSync(process.execPath, ["--import=tsx", new URL("../cli.ts", import.meta.url).pathname, "pi", "reconcile-terminal", "--help"], { encoding: "utf8" });
    assert.equal(cli.status, 0, cli.stderr); assert.match(cli.stdout, /reconcile-terminal/);
    const settled = spawnSync(process.execPath, ["--import=tsx", new URL("../cli.ts", import.meta.url).pathname, "pi", "reconcile-terminal-settlement", ...args, "--apply", "--json"],
      { encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    assert.equal(settled.status, 1); assert.equal(settled.stderr, "");
    assert.deepEqual(JSON.parse(settled.stdout), { schemaVersion: "pa-terminal-settlement/v1", outcome: "blocked", cause: "unknown" });
    assert.equal(existsSync(join(root, "absent")), false);
  } finally { closeDb(); process.env = env; rmSync(root, { recursive: true, force: true }); }
});

for (const settlement of [false, true]) for (const scenario of ["approve", "decline", "rpc", "extension", "not-idle", "session-drift", "registry-drift", "wrong-pid", "forged-env", "shutdown", "concurrent"] as const) test(`native terminal ${settlement ? "settlement" : "no-start"}: ${scenario}`, async () => {
  const prior = { ...process.env }, cwd = process.cwd(), root = mkdtempSync(join(tmpdir(), "terminal-native-")); closeDb();
  const lifecycle = createPiSessionLifecycle(() => {});
  try {
    for (const key of Object.keys(process.env)) if (/^(PA_|PI_|GIT_)/.test(key) && key !== "PA_SQLITE_NATIVE_BINDING") delete process.env[key];
    const repo = join(root, "repo"), worktree = join(root, "worktree"), config = join(root, "config"); mkdirSync(repo); mkdirSync(config);
    const git = (a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
    git(["init", "-b", "develop"]); git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "inert"]);
    git(["worktree", "add", "-b", "feature/EX-1-fixture", worktree]);
    Object.assign(process.env, { PA_AI_USAGE_HOME: root, PA_PLATFORM_CONFIG: config, PA_REGISTRY_DB: join(root, "registry.db") });
    writeFileSync(join(config, "config.yaml"), `repos:\n  fixture:\n    path: ${repo}\n    prefix: EX\n`);
    mkdirSync(getTicketsDir(), { recursive: true }); const ticketPath = join(getTicketsDir(), "EX-1.json");
    writeFileSync(ticketPath, JSON.stringify({ id: "EX-1", project: "fixture", title: "inert" })); const ticketBefore = readFileSync(ticketPath);
    const identity = { team: "rogue-one", mode: "rogue-one", runtime: "pi" as const, binary: "ppa", rogue_one: true, invocation_channel: "cli" as const,
      repo, repo_root: repo, worktree_root: repo, ticket_id: "EX-1" };
    appendRegistryEvent({ ...identity, deployment_id: "d-359001", event: "started", timestamp: new Date().toISOString() });
    const target = { deploymentId: "d-359001", ticket: "EX-1", repoRoot: repo }, launch = beginPiLaunchLifecycle(target);
    if (settlement) {
      // Isolated consumer fixture for the adapter-only receipt; the real
      // selected native/PTTY producer is exercised by selected-pi-host.test.
      launch.attempting();
      const children = Array.from({ length: 2 }, () => spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore" }));
      const waiting = Promise.all(children.map(p => once(p, "exit")));
      try {
        const [supervisor, child] = children.map(p => readProcessFingerprint(p.pid!));
        const closure = launch.bindSelectedGate(supervisor!, child!);
        assert.throws(() => closure.settled(), /DEPLOYMENT_RELEASE_UNPROVEN/);
        for (const p of children) p.kill();
        await waiting; closure.settled();
      } finally { for (const p of children) if (p.exitCode === null && p.signalCode === null) p.kill(); await waiting; }
    }
    appendRegistryEvent({ deployment_id: target.deploymentId, team: "rogue-one", event: "completed", status: "failed", timestamp: new Date().toISOString() }); launch.noStart();
    const targetBefore = queryDeploymentStatus(target.deploymentId);
    appendRegistryEvent({ ...identity, repo: worktree, worktree_root: worktree, ticket_id: "EX-2", deployment_id: "d-359002", event: "started", timestamp: new Date().toISOString(), pid: process.pid });
    const deployDir = getDeployPaths("d-359002").deployDir; mkdirSync(deployDir, { recursive: true }); assert.equal(recordPiProcessIdentity("d-359002", deployDir, process.pid), true);
    process.chdir(worktree);
    const env = { ...process.env, PA_DEPLOYMENT_ID: "d-359002", PA_DEPLOYMENT_DIR: deployDir, PA_TEAM: "rogue-one", PA_MODE: "rogue-one", PA_TICKET_ID: "EX-2",
      PA_REPO: worktree, PA_WORKTREE_ROOT: worktree, PA_PI_EXECUTION_MODE: "foreground" };
    if (scenario === "forged-env") env.PA_TEAM = "builder";
    if (scenario === "wrong-pid") appendRegistryEvent({ deployment_id: "d-359002", team: "rogue-one", event: "pid", timestamp: new Date().toISOString(), pid: process.pid + 1 });
    let handler!: (e: unknown, c: unknown) => Promise<unknown>, session = "inert-session", prompts = 0; const out: string[] = [];
    createTerminalReconciliationModule({ env })({ on(_name: string, h: typeof handler) { handler = h; } } as PiRuntime, lifecycle);
    let opened!: () => void, finish!: () => void; const ready = new Promise<void>(r => { opened = r; });
    const context = { cwd: worktree, mode: "tui", isIdle: () => scenario !== "not-idle", sessionManager: { getSessionId: () => session }, ui: {
      notify: (s: string) => { out.push(s); }, select: async (_title: string, choices: string[], options?: { signal?: AbortSignal }) => {
        prompts++;
        if (scenario === "session-drift") session = "changed-session";
        if (scenario === "registry-drift") appendRegistryEvent({ deployment_id: target.deploymentId, team: "rogue-one", event: "updated", timestamp: new Date().toISOString(), summary: "drift" });
        if (scenario === "concurrent" || scenario === "shutdown") { opened(); await new Promise<void>(r => { finish = r; options!.signal!.addEventListener("abort", () => r(), { once: true }); }); }
        return scenario === "decline" ? choices[1] : choices[0];
      },
    } };
    const event = { text: `ppa pi reconcile-terminal${settlement ? "-settlement" : ""} ${[...args, "--apply", "--json"].join(" ")}`, source: scenario === "rpc" || scenario === "extension" ? scenario : "interactive" };
    const first = handler(event, context);
    if (scenario === "shutdown" || scenario === "concurrent") {
      await ready;
      if (scenario === "shutdown") await lifecycle.shutdown();
      else { await handler(event, context); assert.equal(prompts, 1); finish(); }
    }
    await first;
    const result = JSON.parse(out.pop()!);
    const success = scenario === "approve" || scenario === "concurrent";
    assert.equal(result.outcome, success ? "reconciled" : "blocked");
    const inspect = settlement ? inspectTerminalSettlement : inspectTerminalDeployment;
    assert.equal(inspect(target).outcome, success ? "reconciled" : "eligible");
    const other = settlement ? inspectTerminalDeployment : inspectTerminalSettlement;
    assert.equal(other(target).outcome, "blocked");
    assert.deepEqual(readFileSync(ticketPath), ticketBefore);
    if (scenario !== "registry-drift") assert.deepEqual(queryDeploymentStatus(target.deploymentId), targetBefore);
    if (success) { assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM deployment_process_releases").get()!.n, 1); }
  } finally { await lifecycle.shutdown(); process.chdir(cwd); closeDb(); process.env = prior; rmSync(root, { recursive: true, force: true }); }
});
