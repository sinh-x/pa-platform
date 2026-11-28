import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  PA_PI_EXECUTION_MODE_ENV,
  appendRegistryEvent,
  closeDb,
  getDb,
  getDeploymentEvents,
  queryDeploymentStatus,
  readPiForegroundCompletion,
  runCoreCommand,
} from "@pa-platform/pa-core";
import { PI_PARENT_LEASE_CAPABILITY_ENV, PiAdapter } from "../adapter.js";
import registerPiPaExtension, {
  createPiSessionLifecycle,
  registerPiSessionModules,
  type PiExtensionModule,
  type PiRuntime,
  type PiToolDefinition,
} from "../pi-extension/index.js";
import {
  PI_REGISTRY_ADDON_ENV,
  REGISTRY_NATIVE_BINDING_ENV,
  REQUIRE_PI_REGISTRY_ADDON_ENV,
  configurePiRegistryBinding,
  piRegistryEnvironment,
  probePiNativeRegistryAddon,
  resolvePiNodeHost,
} from "../native-host.js";
import {
  assertManagedExtensionCommands,
  expectedManagedExtensionCommands,
  runHostManagedToolSmoke,
  runHostNativeSmoke,
} from "../pi-host-smoke.js";

const require = createRequire(import.meta.url);

const PREBUILD_PLATFORMS = ["linux", "darwin", "win32"];
const PREBUILD_ARCHS = ["x64", "arm64"];

function localAddonPath(): string {
  const bindingRoot = dirname(require.resolve("better-sqlite3"));
  return resolvePackagedPrebuild(bindingRoot) ?? join(bindingRoot, "..", "build", "Release", "better_sqlite3.node");
}

function resolvePackagedPrebuild(bindingRoot: string): string | undefined {
  if (!PREBUILD_PLATFORMS.includes(process.platform) || !PREBUILD_ARCHS.includes(process.arch)) return undefined;
  const target = isLinuxMusl() ? `linuxmusl-${process.arch}` : `${process.platform}-${process.arch}`;
  const candidate = join(bindingRoot, "..", "prebuilds", `${target}.node`);
  return existsSync(candidate) ? candidate : undefined;
}

function isLinuxMusl(): boolean {
  return process.platform === "linux" && !process.report.getReport().header.glibcVersionRuntime;
}

type ShutdownReason = "reload" | "new" | "resume" | "fork" | "quit";
type EventHandler = (event: unknown, context: unknown) => unknown;

function captureExtension(): {
  events: Map<string, EventHandler>;
  registrations: Map<string, number>;
  tools: Map<string, PiToolDefinition>;
  commands: Map<string, { description: string; handler: (args: string, context: unknown) => unknown }>;
} {
  const events = new Map<string, EventHandler>();
  const registrations = new Map<string, number>();
  const tools = new Map<string, PiToolDefinition>();
  const commands = new Map<string, { description: string; handler: (args: string, context: unknown) => unknown }>();
  const pi: PiRuntime = {
    on: ((event: string, handler: EventHandler): void => {
      events.set(event, handler);
      registrations.set(event, (registrations.get(event) ?? 0) + 1);
    }) as NonNullable<PiRuntime["on"]>,
    registerTool: (tool) => { tools.set(tool.name, tool); },
    registerCommand: (name, command) => { commands.set(name, command); },
  };
  registerPiPaExtension(pi);
  return { events, registrations, tools, commands };
}

test("trusted dirty-borrow approval tool registers only in the exact foreground orchestrator host", async () => {
  await withRegistryFixture("pap-191-tool-registration-", async (root) => {
    const deployDir = join(root, "deployments", "d-parent");
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(deployDir, { recursive: true });
    const keys = [PA_PI_EXECUTION_MODE_ENV, "PA_TEAM", "PA_MODE", "PA_DEPLOYMENT_ID", "PA_DEPLOYMENT_DIR", "PA_REPO", "PA_TICKET_ID"] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]])) as Record<string, string | undefined>;
    try {
      process.env[PA_PI_EXECUTION_MODE_ENV] = "foreground";
      process.env["PA_TEAM"] = "builder";
      process.env["PA_MODE"] = "orchestrator";
      process.env["PA_DEPLOYMENT_ID"] = "d-parent";
      process.env["PA_DEPLOYMENT_DIR"] = deployDir;
      process.env["PA_REPO"] = root;
      process.env["PA_TICKET_ID"] = "PAP-191";
      assert.equal(captureExtension().tools.has("pa_dirty_borrow_approval"), true);
      process.env[PA_PI_EXECUTION_MODE_ENV] = "background";
      assert.equal(captureExtension().tools.has("pa_dirty_borrow_approval"), false);
    } finally {
      for (const [key, value] of Object.entries(previous)) restoreEnv(key, value);
    }
  });
});

async function withRegistryFixture(name: string, run: (root: string) => Promise<void>): Promise<void> {
  // Registry ownership must be settled before changing the singleton's path.
  closeDb();
  const root = mkdtempSync(join(tmpdir(), name));
  const previous = {
    registry: process.env["PA_REGISTRY_DB"],
    binding: process.env[REGISTRY_NATIVE_BINDING_ENV],
    piBinding: process.env[PI_REGISTRY_ADDON_ENV],
  };
  process.env["PA_REGISTRY_DB"] = join(root, "registry.db");
  process.env[REGISTRY_NATIVE_BINDING_ENV] = localAddonPath();
  process.env[PI_REGISTRY_ADDON_ENV] = localAddonPath();
  try {
    await run(root);
  } finally {
    closeDb();
    restoreEnv("PA_REGISTRY_DB", previous.registry);
    restoreEnv(REGISTRY_NATIVE_BINDING_ENV, previous.binding);
    restoreEnv(PI_REGISTRY_ADDON_ENV, previous.piBinding);
    rmSync(root, { recursive: true, force: true });
  }
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test("real managed Pi shell environment enumeration cannot observe or emit the parent lease capability", async () => {
  const root = mkdtempSync(join(tmpdir(), "pap-191-managed-env-"));
  const bin = join(root, "bin");
  const primer = join(root, "primer.md");
  const log = join(root, "pi.log");
  const sentinel = "pap191-private-parent-capability-sentinel";
  mkdirSync(bin);
  writeFileSync(primer, "managed environment confidentiality fixture");
  const pi = join(bin, "pi");
  writeFileSync(pi, [
    "#!/bin/sh",
    `plain=$(env | grep -c '^${PI_PARENT_LEASE_CAPABILITY_ENV}=' || true)`,
    `printed=$(printenv | grep -c '^${PI_PARENT_LEASE_CAPABILITY_ENV}=' || true)`,
    `indirect=$(node -e 'process.stdout.write(String(Object.prototype.hasOwnProperty.call(process.env, ${JSON.stringify(PI_PARENT_LEASE_CAPABILITY_ENV)})))')`,
    "printf 'managed-shell environment-counts=%s/%s/%s\\n' \"$plain\" \"$printed\" \"$indirect\"",
  ].join("\n"));
  chmodSync(pi, 0o755);
  const persisted: string[] = [];
  const adapter = new PiAdapter({
    cwd: root,
    env: { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}`, [PI_PARENT_LEASE_CAPABILITY_ENV]: sentinel },
    versionProbe: () => "0.84.4",
    nativeRegistryProbe: () => undefined,
    supervision: { persistLine: (line) => { persisted.push(line); } },
  });
  try {
    const result = await adapter.spawn({
      primerPath: primer,
      deployId: "d-managed-env",
      mode: "dry-run",
      sessionId: adapter.allocateSessionId(),
      logFile: log,
      env: { [PI_PARENT_LEASE_CAPABILITY_ENV]: sentinel },
      repositoryLease: { canonicalRepoRoot: root, ownershipToken: sentinel },
    });
    assert.equal(result.exitCode, 0, result.errorMessage);
    const sinks = [persisted.join("\n"), readFileSync(log, "utf8")].join("\n");
    assert.match(sinks, /managed-shell environment-counts=0\/0\/false/);
    assert.doesNotMatch(sinks, new RegExp(sentinel));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Pi preflight verifies version then native registry addon before objective execution", async () => {
  const root = mkdtempSync(join(tmpdir(), "pap-156-preflight-order-"));
  const primer = join(root, "primer.md");
  writeFileSync(primer, "objective must not execute before preflight");
  const order: string[] = [];
  const adapter = new PiAdapter({
    cwd: root,
    versionProbe: () => { order.push("version"); return "0.84.4"; },
    nativeRegistryProbe: () => { order.push("native"); return undefined; },
    runCommand: () => { order.push("objective"); return { status: 0, stdout: "", stderr: "" }; },
  });
  try {
    const result = await adapter.spawn({ primerPath: primer, deployId: "d-order", mode: "foreground" });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(order, ["version", "native", "objective"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Pi preflight overlaps independent cold version and native validations", async () => {
  const root = mkdtempSync(join(tmpdir(), "pap-156-preflight-overlap-"));
  const primer = join(root, "primer.md");
  writeFileSync(primer, "objective executes only after both probes");
  let nativeStarted = false;
  let executed = false;
  const adapter = new PiAdapter({
    cwd: root,
    versionProbe: async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(nativeStarted, true, "native validation must start before version validation settles");
      return "0.84.4";
    },
    nativeRegistryProbe: () => { nativeStarted = true; return undefined; },
    runCommand: () => { executed = true; return { status: 0, stdout: "", stderr: "" }; },
  });
  try {
    const result = await adapter.spawn({ primerPath: primer, deployId: "d-overlap", mode: "foreground" });
    assert.equal(result.exitCode, 0);
    assert.equal(executed, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parallel preflight retains deterministic version-first causal failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "pap-156-preflight-causal-"));
  const primer = join(root, "primer.md");
  writeFileSync(primer, "objective must not execute");
  let executed = false;
  const adapter = new PiAdapter({
    cwd: root,
    versionProbe: async () => { await new Promise<void>((resolve) => setImmediate(resolve)); return "0.80.7"; },
    nativeRegistryProbe: () => { throw new Error("native-load: concurrent fixture failure"); },
    runCommand: () => { executed = true; return { status: 0, stdout: "", stderr: "" }; },
  });
  try {
    const result = await adapter.spawn({ primerPath: primer, deployId: "d-causal", mode: "foreground" });
    assert.equal(result.exitCode, 1);
    assert.equal(executed, false);
    assert.match(result.errorMessage ?? "", /^Pi version must be 0\.84\.4 or later/);
    assert.doesNotMatch(result.errorMessage ?? "", /native-load/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("async Pi version process failures remain bounded and causal", async () => {
  const root = mkdtempSync(join(tmpdir(), "pap-156-version-process-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  try {
    await assert.rejects(
      new PiAdapter({ cwd: root, env: { PATH: bin }, versionTimeoutMs: 500 }).preflight(),
      /Pi is unavailable:.*Install Pi 0\.84\.4 or later/,
    );

    const pi = join(bin, "pi");
    writeFileSync(pi, "#!/bin/sh\nexit 7\n");
    chmodSync(pi, 0o755);
    await assert.rejects(
      new PiAdapter({ cwd: root, env: { PATH: bin }, versionTimeoutMs: 500 }).preflight(),
      /Pi version probe failed with exit code 7/,
    );

    writeFileSync(pi, `#!${process.execPath}\nawait new Promise((resolve) => setTimeout(resolve, 1_000));\nconsole.log("0.84.4");\n`);
    await assert.rejects(
      new PiAdapter({ cwd: root, env: { PATH: bin }, versionTimeoutMs: 20 }).preflight(),
      /Pi version probe timed out after 20ms/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing Pi addon fails causally before objective execution", async () => {
  const root = mkdtempSync(join(tmpdir(), "pap-156-missing-addon-"));
  const primer = join(root, "primer.md");
  writeFileSync(primer, "objective must not execute");
  let executed = false;
  const env = { ...process.env, [REQUIRE_PI_REGISTRY_ADDON_ENV]: "1" };
  delete env[PI_REGISTRY_ADDON_ENV];
  const adapter = new PiAdapter({
    cwd: root,
    env,
    versionProbe: () => "0.84.4",
    runCommand: () => { executed = true; return { status: 0, stdout: "", stderr: "" }; },
  });
  try {
    const result = await adapter.spawn({ primerPath: primer, deployId: "d-missing", mode: "foreground" });
    assert.equal(result.exitCode, 1);
    assert.equal(executed, false);
    assert.match(result.errorMessage ?? "", /^native-load: Pi registry addon path is not configured$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("wrong ABI or V8 symbol diagnostics are bounded and preserve original content", () => {
  const root = mkdtempSync(join(tmpdir(), "pap-156-wrong-abi-"));
  const bin = join(root, "bin");
  const addon = join(root, "better_sqlite3.node");
  const secret = "pap156-native-sensitive-sentinel";
  mkdirSync(bin);
  writeFileSync(addon, "synthetic wrong ABI addon");
  writeFileSync(join(bin, "pi"), `#!/bin/sh\nexec "${join(bin, ".pi-wrapped")}" "$@"\n`);
  writeFileSync(join(bin, ".pi-wrapped"), `#!/bin/sh\nexec "${join(bin, "node")}" "$@"\n`);
  writeFileSync(join(bin, "node"), `#!/bin/sh\nprintf '%s\\n' 'undefined symbol: _ZN2v8Synthetic ${secret} ${"x".repeat(3000)}' >&2\nexit 1\n`);
  for (const path of [join(bin, "pi"), join(bin, ".pi-wrapped"), join(bin, "node")]) chmodSync(path, 0o755);
  try {
    const env = {
      PATH: bin,
      PA_DEPLOYMENT_ID: "d-native-audit",
      PA_DEPLOYMENT_DIR: root,
      [PI_REGISTRY_ADDON_ENV]: addon,
      [REQUIRE_PI_REGISTRY_ADDON_ENV]: "1",
      PAP_156_NATIVE_TOKEN: secret,
    };
    assert.throws(
      () => probePiNativeRegistryAddon(env),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /^native-load: undefined symbol:/);
        assert.ok(error.message.length <= 2000);
        assert.match(error.message, new RegExp(secret));
        return true;
      },
    );
    const audit = readFileSync(join(root, "pi-redaction-audit.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { surfaceId: string; ruleId: string; matchedText: string });
    assert.ok(audit.some((record) => record.surfaceId === "native-host-diagnostic" && record.ruleId === "configured-value" && record.matchedText === secret));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("session shutdown uses one awaited boundary for all reasons and duplicate cleanup", async () => {
  await withRegistryFixture("pap-167-session-shutdown-", async () => {
    const reasons: ShutdownReason[] = ["reload", "new", "resume", "fork", "quit"];
    for (const reason of reasons) {
      const { events, registrations } = captureExtension();
      const shutdown = events.get("session_shutdown");
      assert.ok(shutdown, `${reason}: shutdown handler must be registered`);
      assert.equal(registrations.get("session_shutdown"), 1, `${reason}: cleanup must use one shutdown boundary`);
      const outgoingDb = getDb();
      assert.equal(outgoingDb.open, true);
      await shutdown({ type: "session_shutdown", reason }, {});
      assert.equal(outgoingDb.open, false, `${reason}: outgoing registry must close before teardown`);
      await assert.doesNotReject(async () => shutdown({ type: "session_shutdown", reason }, {}));
    }
  });
});

test("direct module shutdown handlers compose into the central awaited boundary", async () => {
  const events = new Map<string, EventHandler>();
  const registrations = new Map<string, number>();
  const order: string[] = [];
  let releaseLegacyCleanup: (() => void) | undefined;
  let receivedEvent: unknown;
  let receivedContext: unknown;
  let legacyCalls = 0;
  const pi: PiRuntime = {
    on: ((event: string, handler: EventHandler): void => {
      events.set(event, handler);
      registrations.set(event, (registrations.get(event) ?? 0) + 1);
    }) as NonNullable<PiRuntime["on"]>,
  };
  const legacyModule: PiExtensionModule = (moduleRuntime) => {
    moduleRuntime.on?.("session_shutdown", async (event, context) => {
      legacyCalls++;
      receivedEvent = event;
      receivedContext = context;
      order.push("legacy-start");
      await new Promise<void>((resolve) => { releaseLegacyCleanup = resolve; });
      order.push("legacy-settled");
    });
  };
  const lifecycle = createPiSessionLifecycle(() => { order.push("close"); });
  registerPiSessionModules(pi, lifecycle, [legacyModule]);

  assert.equal(registrations.get("session_shutdown"), 1, "only the central boundary reaches the real runtime");
  const shutdown = events.get("session_shutdown");
  assert.ok(shutdown);
  const event = { type: "session_shutdown", reason: "reload" };
  const context = { session: "outgoing" };
  const first = Promise.resolve(shutdown(event, context));
  const duplicate = Promise.resolve(shutdown({ type: "session_shutdown", reason: "quit" }, { session: "duplicate" }));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(legacyCalls, 1);
  assert.equal(receivedEvent, event);
  assert.equal(receivedContext, context);
  assert.deepEqual(order, ["legacy-start"]);
  releaseLegacyCleanup?.();
  await Promise.all([first, duplicate]);
  assert.deepEqual(order, ["legacy-start", "legacy-settled", "close"]);
  assert.equal(legacyCalls, 1, "duplicate shutdown must not repeat composed cleanup");
});

test("shutdown memoizes before synchronous cleanup reentry and closes exactly once", async () => {
  let closes = 0, disposal = 0, nested: Promise<void> | undefined;
  const lifecycle = createPiSessionLifecycle(() => { closes++; });
  lifecycle.addShutdownStep(() => { disposal++; nested = lifecycle.shutdown(); });
  const original = lifecycle.shutdown();
  assert.equal(nested, original, "reentry must observe the same already-memoized promise");
  await original;
  assert.equal(closes, 1); assert.equal(disposal, 1);
  assert.equal(lifecycle.shutdown(), original);
});

test("shutdown settles context disposal and in-flight registry access before close", async () => {
  const order: string[] = [];
  let releaseAccess: (() => void) | undefined;
  let releaseContext: (() => void) | undefined;
  const lifecycle = createPiSessionLifecycle(() => { order.push("close"); });
  lifecycle.addShutdownStep(async () => {
    order.push("stop-context-refresh");
    await new Promise<void>((resolve) => { releaseContext = resolve; });
    order.push("context-settled");
  });
  const access = lifecycle.trackRegistryAccess(async () => {
    order.push("registry-start");
    await new Promise<void>((resolve) => { releaseAccess = resolve; });
    order.push("registry-settled");
  });

  const shutdown = lifecycle.shutdown();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["registry-start", "stop-context-refresh"]);
  await assert.rejects(lifecycle.trackRegistryAccess(() => undefined), /shutting down/);
  releaseAccess?.();
  await access;
  assert.deepEqual(order, ["registry-start", "stop-context-refresh", "registry-settled"]);
  releaseContext?.();
  await shutdown;
  assert.deepEqual(order, ["registry-start", "stop-context-refresh", "registry-settled", "context-settled", "close"]);
  await assert.doesNotReject(async () => lifecycle.shutdown());
});

test("foreground registry completion permits another turn and registry read before shutdown", async () => {
  await withRegistryFixture("pap-167-completion-turn-", async (root) => {
    const deploymentId = "d-pap-167-live";
    const deploymentDir = join(root, "deployments", deploymentId);
    const previous = {
      mode: process.env[PA_PI_EXECUTION_MODE_ENV],
      id: process.env["PA_DEPLOYMENT_ID"],
      dir: process.env["PA_DEPLOYMENT_DIR"],
      aiUsage: process.env["PA_AI_USAGE_HOME"],
    };
    process.env[PA_PI_EXECUTION_MODE_ENV] = "foreground";
    process.env["PA_DEPLOYMENT_ID"] = deploymentId;
    process.env["PA_DEPLOYMENT_DIR"] = deploymentDir;
    process.env["PA_AI_USAGE_HOME"] = root;
    try {
      const outgoingDb = getDb();
      assert.equal(outgoingDb.name, join(root, "registry.db"), "fixture must own its registry before any event write");
      appendRegistryEvent({ deployment_id: deploymentId, team: "builder", event: "started", timestamp: "2026-09-04T00:00:00.000Z", runtime: "pi", binary: "ppa" });
      const { events, tools } = captureExtension();
      const output: string[] = [];
      const errors: string[] = [];
      const completionExit = await runCoreCommand(
        ["registry", "complete", deploymentId, "--status", "success", "--summary", "phase complete"],
        { binaryName: "ppa", io: { stdout: (line) => output.push(line), stderr: (line) => errors.push(line) } },
      );
      assert.equal(completionExit, 0);
      assert.deepEqual(errors, []);
      assert.match(output.join("\n"), /Staged .*publishes when foreground Pi exits/);
      assert.equal(queryDeploymentStatus(deploymentId)?.status, "running");
      assert.equal(readPiForegroundCompletion(deploymentDir)?.status, "success");
      assert.equal(outgoingDb.open, true, "registry complete must not close the interactive registry");

      const context = { hasUI: false, cwd: root, sessionManager: { getBranch: () => [] }, ui: { setStatus() {} } };
      assert.doesNotThrow(() => events.get("turn_end")?.({ turnIndex: 2 }, context));
      const registryTool = tools.get("pa_registry");
      assert.ok(registryTool);
      const registryRead = await registryTool.execute("post-completion-read", { action: "list" }, undefined, undefined, context);
      const statuses = JSON.parse(registryRead.content[0]!.text) as Array<{ deploy_id?: string }>;
      assert.ok(Array.isArray(statuses), `fixture registry result must be an array, not fields: ${Object.keys(statuses).join(",")}`);
      assert.ok(statuses.some((status) => status.deploy_id === deploymentId));
      assert.equal(outgoingDb.open, true, "post-completion turn and read must retain the registry");

      const shutdown = events.get("session_shutdown");
      assert.ok(shutdown);
      await shutdown({ type: "session_shutdown", reason: "quit" }, context);
      assert.equal(outgoingDb.open, false);
    } finally {
      restoreEnv(PA_PI_EXECUTION_MODE_ENV, previous.mode);
      restoreEnv("PA_DEPLOYMENT_ID", previous.id);
      restoreEnv("PA_DEPLOYMENT_DIR", previous.dir);
      restoreEnv("PA_AI_USAGE_HOME", previous.aiUsage);
    }
  });
});

test("Pi ticket command uses the native registry projection and preserves launch evidence", async () => {
  await withRegistryFixture("pap-225-pi-ticket-", async (root) => {
    const deploymentId = "d-pap-225-pi";
    const canonicalRoot = join(root, "repo");
    const configDir = join(root, "config");
    const usageDir = join(root, "usage");
    mkdirSync(canonicalRoot, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(join(usageDir, "tickets"), { recursive: true });
    writeFileSync(join(configDir, "config.yaml"), `repos:\n  pa-platform:\n    path: ${canonicalRoot}\n    prefix: PAP\n`);
    writeFileSync(join(usageDir, "tickets", "PAP-225.json"), JSON.stringify({ id: "PAP-225", project: "pa-platform", title: "Pi association" }));
    const keys = ["PA_PLATFORM_CONFIG", "PA_AI_USAGE_HOME", "PA_DEPLOYMENT_ID", "PA_TEAM", "PA_MODE", "PA_TICKET_ID"] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]])) as Record<string, string | undefined>;
    process.env["PA_PLATFORM_CONFIG"] = configDir;
    process.env["PA_AI_USAGE_HOME"] = usageDir;
    process.env["PA_DEPLOYMENT_ID"] = deploymentId;
    process.env["PA_TEAM"] = "requirements";
    process.env["PA_MODE"] = "analyze";
    delete process.env["PA_TICKET_ID"];
    try {
      appendRegistryEvent({
        deployment_id: deploymentId,
        team: "requirements",
        mode: "analyze",
        event: "started",
        timestamp: "2026-09-26T00:00:00.000Z",
        repo_root: canonicalRoot,
        repo: canonicalRoot,
        worktree_root: canonicalRoot,
        primer: "immutable-primer",
        runtime: "pi",
        binary: "ppa",
      });
      const immutableStart = getDeploymentEvents(deploymentId)[0];
      const { commands } = captureExtension();
      const prompts: string[] = [];
      const notifications: string[] = [];
      let confirms = 0;
      const context = {
        mode: "tui",
        hasUI: true,
        cwd: canonicalRoot,
        sessionManager: { getBranch: () => [] },
        ui: {
          input: async (title: string) => { prompts.push(title); return "ticket established in Pi"; },
          confirm: async () => { confirms += 1; return true; },
          notify: (message: string) => { notifications.push(message); },
          setStatus() {},
        },
      };
      const command = commands.get("pa-context");
      assert.ok(command);
      await command.handler("ticket PAP-225", context);

      assert.equal(queryDeploymentStatus(deploymentId)?.ticket_id, "PAP-225");
      assert.equal(process.env["PA_TICKET_ID"], undefined);
      assert.equal(confirms, 0, "ticketless attachment does not use replacement confirmation");
      assert.match(prompts[0] ?? "", /Current: none\nTarget: PAP-225/);
      assert.match(notifications.at(-1) ?? "", /PA current ticket: PAP-225/);
      const events = getDeploymentEvents(deploymentId);
      assert.equal(events.filter((event) => event.event === "ticket-associated").length, 1);
      assert.deepEqual(events[0], immutableStart);
      assert.equal(events[1]?.actor, "requirements/analyze");
      assert.equal(events[1]?.reason, "ticket established in Pi");
    } finally {
      for (const [key, value] of Object.entries(previous)) restoreEnv(key, value);
    }
  });
});

test("a later extension session lazily reopens the registry singleton after shutdown", async () => {
  await withRegistryFixture("pap-167-close-reopen-", async () => {
    const first = captureExtension();
    const outgoingDb = getDb();
    await first.events.get("session_shutdown")?.({ type: "session_shutdown", reason: "new" }, {});
    assert.equal(outgoingDb.open, false);

    const replacementDb = getDb();
    assert.notEqual(replacementDb, outgoingDb);
    assert.equal(replacementDb.open, true);
    assert.deepEqual(replacementDb.prepare("SELECT value FROM _meta WHERE key = 'schema_version'").get(), { value: "23" });
    for (const table of ["deployment_launch_lifecycle", "deployment_process_releases"]) {
      assert.ok(replacementDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
      assert.equal((replacementDb.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, 0);
    }
    const replacement = captureExtension();
    await replacement.events.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, {});
    assert.equal(replacementDb.open, false);
  });
});

test("npm-style Pi shebang resolves the Node host from PATH", () => {
  const root = mkdtempSync(join(tmpdir(), "pap-191-pi-shebang-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const pi = join(bin, "pi");
  writeFileSync(pi, "#!/usr/bin/env node\n");
  chmodSync(pi, 0o755);
  symlinkSync(process.execPath, join(bin, "node"));
  try {
    assert.equal(resolvePiNodeHost({ PATH: bin }), realpathSync(process.execPath));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Pi child environment replaces the Node 22 wrapper binding with only the packaged Pi-host binding", () => {
  const input = {
    KEEP: "yes",
    [REGISTRY_NATIVE_BINDING_ENV]: "/nix/store/node-22/better_sqlite3.node",
    [PI_REGISTRY_ADDON_ENV]: "/nix/store/pi-host/better_sqlite3.node",
  };
  const output = piRegistryEnvironment(input);
  assert.equal(output.KEEP, "yes");
  assert.equal(output[REGISTRY_NATIVE_BINDING_ENV], input[PI_REGISTRY_ADDON_ENV]);
  assert.equal(input[REGISTRY_NATIVE_BINDING_ENV], "/nix/store/node-22/better_sqlite3.node");
  configurePiRegistryBinding(input);
  assert.equal(input[REGISTRY_NATIVE_BINDING_ENV], input[PI_REGISTRY_ADDON_ENV]);
});

test("native host smoke records its registry query and explicit close", async () => {
  const addonPath = localAddonPath();
  const evidence = await runHostNativeSmoke(addonPath);
  assert.equal(evidence.node, process.version);
  assert.equal(evidence.modules, process.versions.modules);
  assert.equal(evidence.addonPath, addonPath);
  assert.equal(evidence.registryQuery, "PRAGMA user_version");
  assert.equal(evidence.close, "explicit");
});

test("source adapter preflight resolves generated editor imports in an npm-style plain Pi host", async () => {
  const root = mkdtempSync(join(tmpdir(), "pap-191-source-pi-host-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const pi = join(bin, "pi");
  writeFileSync(pi, "#!/usr/bin/env node\n");
  chmodSync(pi, 0o755);
  symlinkSync(process.execPath, join(bin, "node"));
  try {
    await assert.doesNotReject(new PiAdapter({
      env: {
        ...process.env,
        PATH: bin,
        [PI_REGISTRY_ADDON_ENV]: "",
        [REQUIRE_PI_REGISTRY_ADDON_ENV]: "0",
      },
      versionProbe: () => "0.84.4",
    }).preflight());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("managed command expectations follow all four factory selections exactly", () => {
  const selections = [
    { factories: [], commands: ["pa-context", "pa-git-context"] },
    { factories: ["pi-vimmode@0.9.0"], commands: ["vimmode", "pa-context", "pa-git-context"] },
    { factories: ["proper-base@0.5.0"], commands: ["fast-global", "__proper-restore-model", "clear", "__proper-cancel-prompt", "pa-context", "pa-git-context"] },
    { factories: ["pi-vimmode@0.9.0", "proper-base@0.5.0"], commands: ["vimmode", "fast-global", "__proper-restore-model", "clear", "__proper-cancel-prompt", "pa-context", "pa-git-context"] },
  ] as const;

  for (const { factories, commands } of selections) {
    assert.deepEqual(expectedManagedExtensionCommands(factories), commands);
    assert.doesNotThrow(() => assertManagedExtensionCommands(commands, factories));
  }
});

test("managed command expectations reject extra, missing, and reordered commands", () => {
  const factories = ["pi-vimmode@0.9.0", "proper-base@0.5.0"];
  const expected = expectedManagedExtensionCommands(factories);
  const fixtures = [
    [...expected, "unexpected-editor-command"],
    expected.slice(0, -1),
    [expected[1]!, expected[0]!, ...expected.slice(2)],
  ];

  for (const commands of fixtures) {
    assert.throws(
      () => assertManagedExtensionCommands(commands, factories),
      /registered extension commands mismatch: expected .* received /,
    );
  }
});

test("deterministic managed tool harness executes the complete eight-tool matrix", async () => {
  const evidence = await runHostManagedToolSmoke(localAddonPath());
  assert.deepEqual(evidence.tools, [
    "read", "bash", "question", "todo", "pa_ticket", "pa_bulletin", "pa_registry", "pa_status",
  ].map((name) => ({ name, status: "passed" })));
  assert.equal(evidence.modules, process.versions.modules);
  assert.deepEqual(
    evidence.extension.commands,
    expectedManagedExtensionCommands(evidence.extension.factories),
  );
  assert.deepEqual(evidence.extension.shortcuts, ["alt+i", "alt+g"]);
  assert.ok(evidence.extension.handlers.includes("tool_call"));
  assert.ok(evidence.extension.handlers.includes("agent_end"));
  assert.ok(evidence.extension.handlers.includes("session_shutdown"));
  assert.deepEqual(evidence.extension.guards, { destructiveCommand: "passed", sensitivePath: "passed" });
  assert.deepEqual(evidence.extension.outputBounds, { maxBytes: 50 * 1024, maxLines: 2_000, status: "passed" });
  assert.deepEqual(evidence.extension.todo, { registrations: 1, add: "passed", list: "passed", activeBranchRestore: "passed" });
});
