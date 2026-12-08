import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { appendRegistryEvent, closeDb, getDeploymentEvents, queryDeploymentStatus, readActivityEvents, runCoreCommand } from "@pa-platform/pa-core";
import { normalizePiEvent, PiAdapter, readPiBackgroundConfig, writePiSupervisorOwnership } from "../adapter.js";
import registerPiPaExtension from "../pi-extension/index.js";
import { writePiTerminalStatus } from "../terminal-status.js";

interface Pap156Fixture {
  id: string;
  repository: { kind: string; directoryPrefix: string; initialFiles: Record<string, string> };
  managedTools: string[];
  expected: {
    callerReturnWithinMs: number;
    supervisorFinalizationWithinMs: number;
    foregroundSettlementWithinMs: number;
    identifiedUses: number;
    matchingResults: number;
    unidentifiedDeltaActions: number;
    callIds: string[];
  };
  lifecycle: { ownershipFile: string; events: Array<Record<string, unknown>> };
  streamEvents: Array<Record<string, unknown>>;
  syntheticSensitiveValue: string;
  failureCases: Array<{ category: string; diagnostic: string }>;
}

interface Pap156ExecutionUpdateFixture {
  id: string;
  syntheticSensitiveValue: string;
  expected: { starts: number; updates: number; ends: number; canonicalUses: number; canonicalResults: number; callIds: string[] };
  streamEvents: Array<Record<string, unknown>>;
}

class CharacterizationChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly pid = 78_001;
  unref(): void {}
}

class CharacterizationPty {
  readonly pid = 78_002;
  readonly writes: string[] = [];
  readonly signals: string[] = [];
  private onDataHandler?: (data: string) => void;
  private onExitHandler?: (event: { exitCode: number; signal: number }) => void;
  write(data: string): void { this.writes.push(data); }
  resize(): void {}
  kill(signal?: string): void { this.signals.push(signal ?? ""); }
  onData(handler: (data: string) => void): void { this.onDataHandler = handler; }
  onExit(handler: (event: { exitCode: number; signal: number }) => void): void { this.onExitHandler = handler; }
  emitData(data: string): void { this.onDataHandler?.(data); }
  emitExit(exitCode: number): void { this.onExitHandler?.({ exitCode, signal: 0 }); }
}

class CharacterizationInput extends EventEmitter {
  readonly isTTY = true;
  isRaw = false;
  setRawMode(raw: boolean): this { this.isRaw = raw; return this; }
}

function loadFixture(): Pap156Fixture {
  const path = fileURLToPath(new URL("fixtures/pap-156-lifecycle.json", import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")) as Pap156Fixture;
}

function loadExecutionUpdateFixture(): Pap156ExecutionUpdateFixture {
  const path = fileURLToPath(new URL("fixtures/pap-156-execution-updates.json", import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")) as Pap156ExecutionUpdateFixture;
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

const INSTALLED_CANDIDATE_ENV = "PPA_STORE_OUTPUT";
const INSTALLED_CANDIDATE_SKIP_REASON = `${INSTALLED_CANDIDATE_ENV} is not set; installed dual-host coverage runs in scripts/nix-store-output-smoke.sh`;

type InstalledCandidateDisposition =
  | { kind: "candidate"; packageOutput: string }
  | { kind: "skip"; reason: string };

function installedCandidateDisposition(env: NodeJS.ProcessEnv): InstalledCandidateDisposition {
  const packageOutput = env[INSTALLED_CANDIDATE_ENV]?.trim();
  return packageOutput
    ? { kind: "candidate", packageOutput }
    : { kind: "skip", reason: INSTALLED_CANDIDATE_SKIP_REASON };
}

function commandPath(command: string): string {
  if (isAbsolute(command)) return command;
  const result = spawnSync("which", ["-a", command], { encoding: "utf8" });
  const candidates = result.stdout.trim().split("\n").filter(Boolean);
  const candidate = candidates.find((path) => !path.includes("/node_modules/")) ?? candidates[0];
  if (result.status !== 0 || !candidate) throw new Error(`Could not resolve required installed host: ${command}`);
  return candidate;
}

function wrappedNode(command: string): string {
  let current = realpathSync(commandPath(command));
  for (let depth = 0; depth < 4; depth += 1) {
    const text = readFileSync(current, "utf8");
    const targets = [...text.matchAll(/"([^"\n]+\/bin\/(?:node|\.pi-wrapped))"/g)].map((match) => match[1]!);
    const target = targets.at(-1);
    if (!target) break;
    if (target.endsWith("/bin/node")) return target;
    current = target;
  }
  throw new Error(`Could not resolve ${command} Node host from ${current}`);
}

function nativeLoad(node: string, registryDb: string, addonPath: string): { status: number | null; diagnostic: string } {
  const core = pathToFileURL(fileURLToPath(new URL("../../../pa-core/dist/index.js", import.meta.url))).href;
  const script = `const core = await import(${JSON.stringify(core)}); core.verifyRegistryNativeAddon(${JSON.stringify(addonPath)}); core.queryDeploymentStatuses(); core.closeDb();`;
  const result = spawnSync(node, ["--input-type=module", "--eval", script], {
    encoding: "utf8",
    env: { ...process.env, PA_REGISTRY_DB: registryDb, PA_SQLITE_NATIVE_BINDING: addonPath },
    timeout: 10_000,
  });
  const raw = `${result.stderr || result.error?.message || result.stdout || "native load failed"}`;
  const diagnostic = `native-load: ${raw}`.slice(0, 2000);
  return { status: result.status, diagnostic };
}

function toolCallId(event: { metadata?: Record<string, unknown> }): string | undefined {
  const value = event.metadata?.["toolCallId"];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

test("PAP-156 fixture is sanitized, bounded, complete, and uses only a clean temporary repository", () => {
  const fixturePath = fileURLToPath(new URL("fixtures/pap-156-lifecycle.json", import.meta.url));
  const fixtureText = readFileSync(fixturePath, "utf8");
  const fixture = loadFixture();
  assert.ok(Buffer.byteLength(fixtureText) <= 50 * 1024);
  assert.ok(fixtureText.split("\n").length <= 2000);
  assert.doesNotMatch(fixtureText, /Bearer\s+\S+|api[_-]?key|sk-[A-Za-z0-9]/i);
  assert.equal(fixture.repository.kind, "temporary-fixture-only");
  assert.deepEqual(fixture.managedTools, ["read", "bash", "question", "todo", "pa_ticket", "pa_bulletin", "pa_registry", "pa_status"]);
  assert.deepEqual(fixture.failureCases.map((item) => item.category), ["malformed-tool", "timeout", "process", "native-load", "launcher"]);
  const lifecycleEvent = (type: string): Record<string, unknown> => fixture.lifecycle.events.find((event) => event["type"] === type)!;
  const ready = lifecycleEvent("supervisor_ready");
  const launcherReturn = lifecycleEvent("launcher_return");
  const callerDeadline = lifecycleEvent("caller_deadline");
  const childExit = lifecycleEvent("child_exit");
  const overlap = lifecycleEvent("status_wait_poll");
  const terminal = lifecycleEvent("terminal");
  assert.equal(ready["state"], "active");
  assert.ok(Number(ready["atMs"]) <= Number(launcherReturn["atMs"]));
  assert.ok(Number(launcherReturn["atMs"]) <= fixture.expected.callerReturnWithinMs);
  assert.ok(Number(callerDeadline["atMs"]) > Number(launcherReturn["atMs"]));
  assert.ok(Number(overlap["atMs"]) >= Number(childExit["atMs"]));
  assert.equal(overlap["supervisorState"], "finalizing");
  assert.ok(Number(terminal["atMs"]) - Number(childExit["atMs"]) <= fixture.expected.supervisorFinalizationWithinMs);

  const repository = mkdtempSync(join(tmpdir(), fixture.repository.directoryPrefix));
  try {
    execFileSync("git", ["init", "-q", repository]);
    execFileSync("git", ["-C", repository, "config", "user.email", "fixture@example.invalid"]);
    execFileSync("git", ["-C", repository, "config", "user.name", "PAP-156 Fixture"]);
    for (const [path, content] of Object.entries(fixture.repository.initialFiles)) writeFileSync(join(repository, path), content);
    execFileSync("git", ["-C", repository, "add", "."]);
    execFileSync("git", ["-C", repository, "commit", "-qm", "fixture baseline"]);
    const before = execFileSync("git", ["-C", repository, "status", "--porcelain=v1"], { encoding: "utf8" });
    fixture.streamEvents.map((event) => normalizePiEvent(event, fixture.id));
    const after = execFileSync("git", ["-C", repository, "status", "--porcelain=v1"], { encoding: "utf8" });
    assert.equal(before, "");
    assert.equal(after, before);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("background launch transfers ownership without retaining caller listeners or an in-process monitor", async () => {
  const fixture = loadFixture();
  const root = mkdtempSync(join(tmpdir(), "pap-156-background-"));
  const primer = join(root, "primer.md");
  writeFileSync(primer, "sanitized background objective");
  const child = new CharacterizationChild();
  const adapter = new PiAdapter({
    cwd: root,
    versionProbe: () => "0.84.4",
    supervision: {
      launchBackgroundRunner: ((_runnerPath, configPath) => {
        const config = readPiBackgroundConfig(configPath);
        writePiSupervisorOwnership(join(root, fixture.lifecycle.ownershipFile), {
          schemaVersion: 1,
          deploymentId: config.deploymentId,
          ownershipToken: config.ownershipToken,
          state: "active",
          ready: true,
          supervisorPid: child.pid,
          childPid: 78_002,
          updatedAt: new Date().toISOString(),
          finalizationDeadlineMs: 5000,
        });
        return child as never;
      }),
    },
  });

  // Synchronize the independently bounded host preflight before measuring the
  // non-blocking supervisor handoff. Full-suite scheduler load must not consume
  // the launch-return budget, while the real preflight still executes and fails
  // visibly rather than being stubbed or hidden.
  await adapter.preflight();
  const startedAt = performance.now();
  const result = await adapter.spawn({ primerPath: primer, deployId: fixture.id, mode: "background" });
  const elapsed = performance.now() - startedAt;
  try {
    assert.deepEqual(
      {
        returnedWithinDeadline: elapsed <= fixture.expected.callerReturnWithinMs,
        pending: result.metadata?.["pending"],
        supervisorReady: typeof result.metadata?.["supervisorPid"] === "number",
        launcherOwnsMonitor: result.metadata?.["monitor"] !== undefined,
        launcherStdoutListeners: child.stdout.listenerCount("data"),
        launcherStderrListeners: child.stderr.listenerCount("data"),
        launcherCloseListeners: child.listenerCount("close"),
      },
      {
        returnedWithinDeadline: true,
        pending: true,
        supervisorReady: true,
        launcherOwnsMonitor: false,
        launcherStdoutListeners: 0,
        launcherStderrListeners: 0,
        launcherCloseListeners: 0,
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("eight fixture calls project to eight identified uses and matching results while raw deltas remain retained", async () => {
  const fixture = loadFixture();
  const root = mkdtempSync(join(tmpdir(), "pap-156-activity-"));
  const deployDir = join(root, "deployments", fixture.id);
  const primer = join(deployDir, "primer.md");
  const previousHome = process.env["PA_AI_USAGE_HOME"];
  process.env["PA_AI_USAGE_HOME"] = root;
  mkdirSync(deployDir, { recursive: true });
  writeFileSync(primer, "sanitized activity objective");
  const child = new CharacterizationChild();
  try {
    const adapter = new PiAdapter({ cwd: deployDir, versionProbe: () => "0.84.4", supervision: { spawnProcess: (() => child as never) as typeof spawn } });
    const resultPromise = adapter.spawn({ primerPath: primer, deployId: fixture.id, mode: "dry-run" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    child.stdout.emit("data", Buffer.from(`${fixture.streamEvents.map((event) => JSON.stringify(event)).join("\n")}\n`));
    child.emit("close", 0);
    assert.equal((await resultPromise).exitCode, 0);

    const raw = readFileSync(join(deployDir, "pi-output.jsonl"), "utf8");
    assert.match(raw, /toolcall_delta/);
    assert.match(raw, /pap156-call-read/);
    assert.doesNotMatch(raw, new RegExp(fixture.syntheticSensitiveValue));

    const activity = readActivityEvents(join(deployDir, "activity.jsonl"));
    const uses = activity.filter((event) => event.kind === "tool_use");
    const results = activity.filter((event) => event.kind === "tool_result");
    const unidentifiedDeltas = uses.filter((event) => event.partType === "toolcall_delta" && !toolCallId(event));
    const useIds = uses.map(toolCallId).filter((id): id is string => id !== undefined);
    const resultIds = results.map(toolCallId).filter((id): id is string => id !== undefined).sort();

    assert.deepEqual(
      {
        totalUses: uses.length,
        identifiedUses: useIds.length,
        matchingResults: resultIds.length,
        unidentifiedDeltaActions: unidentifiedDeltas.length,
        useIds,
        resultIds,
      },
      {
        totalUses: fixture.expected.identifiedUses,
        identifiedUses: fixture.expected.identifiedUses,
        matchingResults: fixture.expected.matchingResults,
        unidentifiedDeltaActions: fixture.expected.unidentifiedDeltaActions,
        useIds: fixture.expected.callIds,
        resultIds: [...fixture.expected.callIds].sort(),
      },
    );
  } finally {
    closeDb();
    restoreEnv("PA_AI_USAGE_HOME", previousHome);
    rmSync(root, { recursive: true, force: true });
  }
});

test("execution updates remain raw evidence without duplicating canonical tool uses", async () => {
  const fixture = loadExecutionUpdateFixture();
  const root = mkdtempSync(join(tmpdir(), "pap-156-execution-updates-"));
  const deployDir = join(root, "deployments", fixture.id);
  const primer = join(deployDir, "primer.md");
  const previousHome = process.env["PA_AI_USAGE_HOME"];
  process.env["PA_AI_USAGE_HOME"] = root;
  mkdirSync(deployDir, { recursive: true });
  writeFileSync(primer, "sanitized execution-update objective");
  const child = new CharacterizationChild();
  try {
    const adapter = new PiAdapter({
      cwd: deployDir,
      versionProbe: () => "0.84.4",
      secretValues: [fixture.syntheticSensitiveValue],
      supervision: { spawnProcess: (() => child as never) as typeof spawn },
    });
    const resultPromise = adapter.spawn({ primerPath: primer, deployId: fixture.id, mode: "dry-run" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    child.stdout.emit("data", Buffer.from(`${fixture.streamEvents.map((event) => JSON.stringify(event)).join("\n")}\n`));
    child.emit("close", 0);
    assert.equal((await resultPromise).exitCode, 0);

    const rawText = readFileSync(join(deployDir, "pi-output.jsonl"), "utf8");
    const rawEvents = rawText.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const rawCount = (type: string): number => rawEvents.filter((event) => event["type"] === type).length;
    const rawUpdates = rawEvents.filter((event) => event["type"] === "tool_execution_update");
    assert.deepEqual(
      { starts: rawCount("tool_execution_start"), updates: rawUpdates.length, ends: rawCount("tool_execution_end") },
      { starts: fixture.expected.starts, updates: fixture.expected.updates, ends: fixture.expected.ends },
    );
    assert.ok(rawUpdates.every((event) => JSON.stringify(event).length <= 500));
    assert.match(rawText, /tool_execution_update/);
    assert.match(rawText, new RegExp(fixture.syntheticSensitiveValue));

    const activity = readActivityEvents(join(deployDir, "activity.jsonl"));
    const uses = activity.filter((event) => event.kind === "tool_use");
    const results = activity.filter((event) => event.kind === "tool_result");
    const useIds = uses.map(toolCallId).filter((id): id is string => id !== undefined);
    const resultIds = results.map(toolCallId).filter((id): id is string => id !== undefined);
    const expectedIds = [...fixture.expected.callIds].sort();
    assert.deepEqual(
      {
        totalUses: uses.length,
        totalResults: results.length,
        uniqueUseIds: [...new Set(useIds)].sort(),
        uniqueResultIds: [...new Set(resultIds)].sort(),
        unidentifiedArgumentDeltas: uses.filter((event) => event.partType === "toolcall_delta" || toolCallId(event) === undefined).length,
        canonicalExecutionUpdates: activity.filter((event) => event.partType === "tool_execution_update").length,
      },
      {
        totalUses: fixture.expected.canonicalUses,
        totalResults: fixture.expected.canonicalResults,
        uniqueUseIds: expectedIds,
        uniqueResultIds: expectedIds,
        unidentifiedArgumentDeltas: 0,
        canonicalExecutionUpdates: 0,
      },
    );
    assert.ok(activity.every((event) => event.body.length <= 500));
    assert.doesNotMatch(JSON.stringify(activity), new RegExp(fixture.syntheticSensitiveValue));
  } finally {
    closeDb();
    restoreEnv("PA_AI_USAGE_HOME", previousHome);
    rmSync(root, { recursive: true, force: true });
  }
});

test("foreground turn markers retain one live PTY across three turns and unattended completion", async () => {
  const fixture = loadFixture();
  const root = mkdtempSync(join(tmpdir(), "pap-156-foreground-turns-"));
  const primer = join(root, "primer.md");
  writeFileSync(primer, "sanitized foreground objective");
  const pty = new CharacterizationPty();
  const input = new CharacterizationInput();
  const output = { write() { return true; } };
  let clock = 0;
  let settled = false;
  const adapter = new PiAdapter({ cwd: root, versionProbe: () => "0.84.4", supervision: {
    spawnPty: () => pty as never,
    input: input as never,
    output: output as never,
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    processExists: () => true,
  } });

  try {
    const sessionId = adapter.allocateSessionId();
    const resultPromise = adapter.spawn({ primerPath: primer, deployId: fixture.id, mode: "foreground", sessionId });
    resultPromise.then(() => { settled = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (let turn = 1; turn <= 3; turn += 1) {
      writePiTerminalStatus(root, { type: "agent_end", stopReason: "stop", timestamp: `2026-08-30T00:00:0${turn}.000Z` });
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      input.emit("data", Buffer.from(`follow-up-${turn}\n`));
      assert.equal(settled, false, `turn ${turn} terminalized the foreground deployment`);
      assert.deepEqual(pty.signals, []);
      assert.equal(pty.writes.at(-1), `follow-up-${turn}\n`);
      assert.equal(input.isRaw, true);
    }
    assert.deepEqual(pty.writes, ["follow-up-1\n", "follow-up-2\n", "follow-up-3\n"]);
    pty.emitExit(0);
    const result = await resultPromise;
    assert.equal(result.exitCode, 0);
    assert.equal(result.sessionId, sessionId);
    assert.ok(clock <= fixture.expected.foregroundSettlementWithinMs);
    assert.equal(input.isRaw, false);
  } finally {
    pty.emitExit(0);
    rmSync(root, { recursive: true, force: true });
  }
});

test("live foreground Pi PID protects running status, wait, health, and sweep from turn markers", async () => {
  const root = mkdtempSync(join(tmpdir(), "pap-159-live-pid-"));
  const previousRegistry = process.env["PA_REGISTRY_DB"];
  const previousHome = process.env["PA_AI_USAGE_HOME"];
  process.env["PA_REGISTRY_DB"] = join(root, "registry.db");
  process.env["PA_AI_USAGE_HOME"] = root;
  const deploymentId = "d-pap159-live-pid";
  const deployDir = join(root, "deployments", deploymentId);
  mkdirSync(deployDir, { recursive: true });
  try {
    appendRegistryEvent({
      deployment_id: deploymentId,
      team: "builder",
      event: "started",
      timestamp: "2026-08-30T00:00:00.000Z",
      runtime: "pi",
      binary: "ppa",
      pid: process.pid,
      effective_timeout_seconds: 120,
    });
    writePiTerminalStatus(deployDir, { type: "agent_end", stopReason: "stop", timestamp: "2026-08-30T00:00:01.000Z" });

    const statusOutput: string[] = [];
    assert.equal(await runCoreCommand(["status", deploymentId], { io: { stdout: (line) => statusOutput.push(line), stderr: () => {} } }), 0);
    assert.match(statusOutput.join("\n"), /running/);
    assert.equal(await runCoreCommand(["health", "deployments", "--json"], { io: { stdout: () => {}, stderr: () => {} } }), 0);
    assert.equal(await runCoreCommand(["registry", "sweep", "--fix"], { io: { stdout: () => {}, stderr: () => {} } }), 0);
    assert.equal(queryDeploymentStatus(deploymentId)?.status, "running");
    assert.equal(getDeploymentEvents(deploymentId).filter((event) => event.event === "completed" || event.event === "crashed").length, 0);

    let sleeps = 0;
    const waitOutput: string[] = [];
    const waitCode = await runCoreCommand(["status", deploymentId, "--wait"], {
      io: { stdout: (line) => waitOutput.push(line), stderr: () => {} },
      processAlive: (pid) => pid === process.pid,
      clock: () => sleeps * 250,
      sleep: async () => {
        sleeps += 1;
        appendRegistryEvent({ deployment_id: deploymentId, team: "builder", event: "completed", timestamp: "2026-08-30T00:00:02.000Z", status: "success", summary: "authoritative foreground exit", exit_code: 0 });
      },
    });
    assert.equal(waitCode, 0);
    assert.equal(sleeps, 1);
    assert.match(waitOutput.join("\n"), /success - authoritative foreground exit/);
    assert.equal(getDeploymentEvents(deploymentId).filter((event) => event.event === "completed" || event.event === "crashed").length, 1);
  } finally {
    closeDb();
    restoreEnv("PA_REGISTRY_DB", previousRegistry);
    restoreEnv("PA_AI_USAGE_HOME", previousHome);
    rmSync(root, { recursive: true, force: true });
  }
});

test("failure fixtures preserve causal categories and original content within existing bounds", () => {
  const fixture = loadFixture();
  for (const failure of fixture.failureCases) {
    const activity = normalizePiEvent({ type: "error", content: failure.diagnostic }, fixture.id, [fixture.syntheticSensitiveValue]);
    const terminal = failure.diagnostic.slice(0, 2000);
    assert.match(activity.body, new RegExp(`^${failure.category}`));
    assert.match(terminal, new RegExp(`^${failure.category}`));
    assert.ok(activity.body.length <= 500);
    assert.ok(terminal.length <= 2000);
    assert.match(activity.body, new RegExp(fixture.syntheticSensitiveValue));
    assert.match(terminal, new RegExp(fixture.syntheticSensitiveValue));
  }
});

test("frozen managed Pi fixture retains its legacy loadout alongside separately qualified templates", () => {
  const fixture = loadFixture();
  const registered: string[] = [];
  // This frozen characterization fixture is the legacy loadout, not the
  // caller's deployment mode. Optional mode-specific tools have dedicated tests.
  const originalEnvironment = process.env;
  process.env = { ...originalEnvironment, PA_TEAM: "fixture", PA_MODE: "fixture" };
  try { registerPiPaExtension({ registerTool: (tool) => registered.push(tool.name) }); }
  finally { process.env = originalEnvironment; }
  // Preserve historical fixture bytes; PAP-270 has its own full registered-tool
  // and public-entrypoint fixtures rather than fabricating historical events.
  // The SDK replaces built-ins by name; security overrides do not add tools.
  // Still reject duplicate custom registrations rather than hiding them in a Set.
  assert.equal(new Set(registered).size, registered.length);
  for (const name of ["read", "bash"]) {
    assert.equal(registered.filter((tool) => tool === name).length, 1, `secured ${name} override`);
  }
  assert.deepEqual([...new Set(["read", "bash", ...registered])].sort(), [...fixture.managedTools, "pa_template", "pa_workflow", "pa_decision"].sort());
});

test("installed native characterization only skips without an explicit candidate output", () => {
  assert.deepEqual(installedCandidateDisposition({}), { kind: "skip", reason: INSTALLED_CANDIDATE_SKIP_REASON });
  assert.deepEqual(
    installedCandidateDisposition({ [INSTALLED_CANDIDATE_ENV]: "/nix/store/pap156-candidate" }),
    { kind: "candidate", packageOutput: "/nix/store/pap156-candidate" },
  );
  assert.equal(installedCandidateDisposition({ [INSTALLED_CANDIDATE_ENV]: "/definitely/missing-candidate" }).kind, "candidate");
});

const installedCandidate = installedCandidateDisposition(process.env);

test("native registry preflight loads under both the installed PPA Node 22 host and Pi host", {
  skip: installedCandidate.kind === "skip" ? installedCandidate.reason : false,
}, () => {
  assert.equal(installedCandidate.kind, "candidate");
  const fixture = loadFixture();
  const root = mkdtempSync(join(tmpdir(), "pap-156-native-load-"));
  try {
    const packageOutput = installedCandidate.packageOutput;
    assert.equal(isAbsolute(packageOutput), true, `${INSTALLED_CANDIDATE_ENV} must be an absolute package output path`);
    const ppaNode = join(packageOutput, "libexec", "pa-platform-node");
    const piNode = wrappedNode(process.env["PAP156_REAL_PI"]?.trim() || "pi");
    const ppaAddon = join(packageOutput, "share", "pa-platform", "native-addons", "node-22", "better_sqlite3.node");
    const piAddon = join(packageOutput, "share", "pa-platform", "native-addons", "pi-node-24", "better_sqlite3.node");
    assert.equal(existsSync(ppaNode), true, `missing candidate Node 22 host: ${ppaNode}`);
    assert.equal(existsSync(ppaAddon), true, `missing packaged Node 22 addon: ${ppaAddon}`);
    assert.equal(existsSync(piAddon), true, `missing packaged Pi-host addon: ${piAddon}`);
    const ppaLoad = nativeLoad(ppaNode, join(root, "ppa-registry.db"), ppaAddon);
    const piLoad = nativeLoad(piNode, join(root, "pi-registry.db"), piAddon);
    for (const outcome of [ppaLoad, piLoad]) {
      assert.match(outcome.diagnostic, /^native-load:/);
      assert.ok(outcome.diagnostic.length <= 2000);
      assert.doesNotMatch(outcome.diagnostic, new RegExp(fixture.syntheticSensitiveValue));
    }
    assert.equal(ppaLoad.status, 0, ppaLoad.diagnostic);
    assert.equal(piLoad.status, 0, piLoad.diagnostic);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
