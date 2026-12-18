import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, realpathSync, readFileSync, readdirSync, writeFileSync, linkSync, statSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const root = process.env.PA_TEST_SELECTED_PPA_ROOT;
const prefix = root && join(root, "share", "pa-platform");
const selectedModule = root && await import(pathToFileURL(join(prefix, "packages", "pi-pa", "dist", "selected-pi-launch.js")).href);
const selected = selectedModule?.resolveSelectedPiLaunch();

async function execute(file, args, env, onSpawn) {
  const child = spawn(file, args, { env, cwd: env.HOME, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "", closed = false;
  child.stdout.on("data", chunk => {
    if (stdout.length + chunk.length > 8 * 1024 * 1024) {
      if (!closed && child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch {} }
    } else stdout += chunk;
  });
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-65536); });
  const completion = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => { closed = true; resolve({ code, signal, stdout, stderr }); });
  });
  const timer = setTimeout(() => { if (!closed && child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch {} } }, 15000);
  try { await onSpawn?.(child); return await completion; }
  finally {
    clearTimeout(timer);
    if (!closed && child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch {} await completion; }
  }
}

async function executeTerminal(prefix, file, args, env, cwd, completionText, afterCompletion) {
  const require = createRequire(pathToFileURL(join(prefix, "packages", "pi-pa", "package.json")));
  const pty = require("node-pty").spawn(file, args, { name: "xterm-256color", cols: 120, rows: 40, cwd, env });
  let stdout = "", query = "", closed = false, timedOut = false, sentExit = false, sentCommand = false, exitTimer, killTimer;
  pty.onData(chunk => {
    stdout += chunk;
    query += chunk;
    let index;
    while ((index = query.indexOf("\x1b[6n")) !== -1) { pty.write("\x1b[1;1R"); query = query.slice(index + 4); }
    query = query.slice(-3);
    if (!sentExit && stdout.includes(completionText)) {
      if (afterCompletion && !sentCommand) {
        sentCommand = true;
        setTimeout(() => { if (!closed) pty.write(`${afterCompletion.command}\r`); }, 300);
      }
      if (!afterCompletion || stdout.includes(afterCompletion.match)) {
        sentExit = true; exitTimer = setTimeout(() => { if (!closed) pty.write("\x04"); }, 300);
      }
    }
  });
  const completion = new Promise(resolve => pty.onExit(event => { closed = true; resolve({ code: event.exitCode, stdout, timedOut }); }));
  const timer = setTimeout(() => {
    timedOut = true;
    if (!closed) { try { pty.kill("SIGTERM"); } catch {} }
    killTimer = setTimeout(() => { if (!closed) { try { pty.kill("SIGKILL"); } catch {} } }, 5000);
  }, 45000);
  try { return await completion; }
  finally { clearTimeout(timer); clearTimeout(exitTimer); clearTimeout(killTimer); }
}

// Exact built-output tests, not an install/default selection or a read grant.
test("selected PPA native host binds its stopped child before Node and preserves its PID across exec", { skip: !root }, async () => {
  assert.ok(selected);
  const directory = mkdtempSync(join(tmpdir(), "selected-pi-gate-")), agent = join(directory, "agent"); mkdirSync(agent);
  const env = selectedModule.selectedPiEnvironment(selected, { HOME: directory, TMPDIR: directory, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", NO_COLOR: "1" });
  try {
    const result = await execute(selected.entryFile, ["--pa-managed-child", "--version"], env, async child => {
      const gate = await selectedModule.awaitSelectedPiChild(selected, child.pid);
      assert.notEqual(gate.pid, child.pid, "registry/runtime PID is the child, not its native supervisor");
      assert.equal(realpathSync(`/proc/${gate.pid}/exe`), selected.entryFile);
      gate.release();
      assert.throws(() => gate.release(), "native start-gate release is one-use");
      const start = performance.now();
      let nodeObserved = false;
      while (performance.now() - start < 2000) {
        try { if (realpathSync(`/proc/${gate.pid}/exe`) === selected.nodeFile) { nodeObserved = true; break; } } catch {}
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      assert.equal(nodeObserved, true, "same admitted PID executes the exact pinned Node");
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), "1.6.0");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("native owner termination cannot strand or execute an unreleased selected runtime child", { skip: !root }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "selected-pi-owner-exit-"));
  const env = selectedModule.selectedPiEnvironment(selected, { HOME: directory, TMPDIR: directory, PATH: process.env.PATH, PI_OFFLINE: "1", NO_COLOR: "1" });
  try {
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      let runtimePid;
      const result = await execute(selected.entryFile, ["--pa-managed-child", "--version"], env, async child => {
        const gate = await selectedModule.awaitSelectedPiChild(selected, child.pid); runtimePid = gate.pid;
        child.kill(signal);
      });
      assert.equal(result.stdout, "", "unreleased child never executes Node or delivers output");
      assert.ok(result.code !== 0);
      const start = performance.now(); let stopped = false;
      while (performance.now() - start < 3000) {
        try {
          const stat = readFileSync(`/proc/${runtimePid}/stat`, "utf8");
          if (stat.slice(stat.lastIndexOf(") ") + 2).startsWith("Z ")) { stopped = true; break; }
        } catch (error) { if (error.code === "ENOENT" || error.code === "ESRCH") { stopped = true; break; } throw error; }
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      assert.equal(stopped, true, "original native child is absent or dead, never left stopped awaiting admission");
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("journal gate proves only reaped pre-dispatch closure on the real PTY path", { skip: !root }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "selected-pi-journal-gate-"));
  const env = selectedModule.selectedPiEnvironment(selected, { HOME: directory, TMPDIR: directory, PATH: process.env.PATH, PI_OFFLINE: "1", NO_COLOR: "1" });
  const ptyModule = createRequire(pathToFileURL(join(prefix, "packages", "pi-pa", "package.json")))("node-pty");
  try {
    for (const scenario of ["abort", "interrupt", "dispatch"]) {
      const pty = ptyModule.spawn(selected.entryFile, [selectedModule.SELECTED_JOURNAL_ARGUMENT, "--version"],
        { name: "xterm-256color", cols: 80, rows: 24, cwd: directory, env });
      let output = "", exited = false;
      pty.onData(bytes => { output += bytes; });
      const wait = new Promise(resolve => pty.onExit(event => { exited = true; resolve(event); }));
      const deadline = setTimeout(() => { if (!exited) pty.kill("SIGKILL"); }, 10000);
      try {
        const gate = await selectedModule.awaitSelectedPiChild(selected, pty.pid, true);
        assert.equal(gate.supervisor.pid, pty.pid);
        assert.notEqual(gate.fingerprint.pid, pty.pid);
        if (scenario === "dispatch") gate.release();
        else pty.kill(scenario === "abort" ? "SIGTERM" : "SIGKILL");
        const result = await wait;
        if (scenario === "abort") {
          assert.equal(result.exitCode, selectedModule.SELECTED_GATE_CLOSED);
          assert.ok(!result.signal);
          assert.equal(output, "");
          for (const pid of [pty.pid, gate.pid]) assert.throws(() => statSync(`/proc/${pid}`), { code: "ENOENT" });
        } else if (scenario === "interrupt") {
          assert.equal(result.signal, 9);
          assert.notEqual(result.exitCode, selectedModule.SELECTED_GATE_CLOSED);
          assert.equal(output, "");
        } else {
          assert.equal(result.exitCode, 0, output);
          assert.equal(output.trim(), selected.piVersion);
        }
      } finally {
        clearTimeout(deadline);
        if (!exited) { pty.kill("SIGKILL"); await wait; }
      }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("selected foreground adapter journals a reaped gate when PID publication fails", { skip: !root }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "selected-pi-journal-adapter-"));
  try {
    const core = pathToFileURL(join(prefix, "packages", "pa-core", "dist", "index.js")).href;
    const adapter = pathToFileURL(join(prefix, "packages", "pi-pa", "dist", "adapter.js")).href;
    const worker = `
      import assert from 'node:assert/strict';
      import { mkdirSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { PassThrough } from 'node:stream';
      import { appendRegistryEvent, beginPiLaunchLifecycle, inspectTerminalSettlement, inspectTerminalDeployment, queryDeploymentStatus } from ${JSON.stringify(core)};
      import { PiAdapter } from ${JSON.stringify(adapter)};
      const root = process.cwd(), scope = { deploymentId: 'd-359001', ticket: 'EX-1', repoRoot: root };
      const deployment = join(root, scope.deploymentId), primerPath = join(deployment, 'primer.md');
      mkdirSync(deployment); writeFileSync(primerPath, 'Inert startup fixture.');
      appendRegistryEvent({ deployment_id: scope.deploymentId, team: 'rogue-one', mode: 'rogue-one', runtime: 'pi', binary: 'ppa', rogue_one: true,
        invocation_channel: 'cli', event: 'started', timestamp: new Date().toISOString(), ticket_id: scope.ticket, repo: root, repo_root: root, worktree_root: root });
      const owner = beginPiLaunchLifecycle(scope);
      const adapter = new PiAdapter({ cwd: root, env: process.env, versionProbe: () => ${JSON.stringify(selected.piVersion)}, nativeRegistryProbe: () => undefined,
        supervision: { input: new PassThrough() } });
      adapter.registerLaunchBoundary(scope.deploymentId, owner);
      let publications = 0;
      const result = await adapter.spawn({ primerPath, deployId: scope.deploymentId, mode: 'foreground', onPid: () => {
        publications++; throw Error('Inert pre-publication failure.');
      } });
      assert.equal(publications, 1, result.errorMessage);
      assert.notEqual(result.exitCode, 0);
      assert.equal(inspectTerminalSettlement(scope).outcome, 'blocked', 'running projection cannot settle');
      appendRegistryEvent({ deployment_id: scope.deploymentId, team: 'rogue-one', event: 'completed', status: 'failed', timestamp: new Date().toISOString() });
      owner.noStart();
      const prior = queryDeploymentStatus(scope.deploymentId);
      assert.ok(prior);
      assert.equal(prior.pid, undefined, 'no PID was published to the registry');
      assert.equal(inspectTerminalDeployment(scope).outcome, 'blocked');
      assert.equal(inspectTerminalSettlement(scope).cause, 'settled-after-spawn');
    `;
    const result = await execute(selected.nodeFile, ["--input-type=module", "--eval", worker], {
      HOME: directory, TMPDIR: directory, PATH: process.env.PATH, NO_COLOR: "1", PI_OFFLINE: "1",
      PA_AI_USAGE_HOME: directory, PA_REGISTRY_DB: join(directory, "registry.db"), PA_SQLITE_NATIVE_BINDING: selected.addonFile,
    });
    assert.equal(result.code, 0, result.stderr);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("selected native entry rejects startup loaders, copied entry and direct Node without a read grant", { skip: !root }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "selected-pi-negative-")), agent = join(directory, "agent"); mkdirSync(agent);
  const env = selectedModule.selectedPiEnvironment(selected, { HOME: directory, TMPDIR: directory, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", NO_COLOR: "1" });
  try {
    for (const name of ["NODE_OPTIONS", "OPENSSL_CONF", "LD_PRELOAD", "PI_PACKAGE_DIR"]) {
      const result = await execute(selected.entryFile, ["--version"], { ...env, [name]: "INERT_STARTUP_CONFLICT" });
      assert.equal(result.code, 1); assert.equal(result.stdout, "");
      assert.match(result.stderr, /SELECTED_HOST_ENTRY/);
      assert.doesNotMatch(result.stderr, /INERT_STARTUP_CONFLICT/);
      assert.ok(result.stderr.length <= 2000);
      for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(result.stderr.split(`${label}:`).length, 2);
    }
    const copied = join(directory, "copied-native-entry"); copyFileSync(selected.entryFile, copied);
    const copy = await execute(copied, ["--version"], env);
    assert.equal(copy.code, 1); assert.equal(copy.stdout, "");
    const direct = await execute(selected.nodeFile, [join(prefix, "selected-pi", "host.mjs"), "--version"], env);
    assert.equal(direct.code, 1); assert.equal(direct.stdout, "");
    assert.match(direct.stderr, /SELECTED_HOST_BINDING/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("selected build preserves the native addon and all managed PPA tool probes without a document grant", { skip: !root }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "selected-pi-tools-")), agent = join(directory, "agent"), config = join(directory, "config");
  mkdirSync(agent); mkdirSync(config); writeFileSync(join(config, "sensitive-patterns.yaml"), "contents: []\n");
  try {
    const env = selectedModule.selectedPiEnvironment(selected, { HOME: directory, TMPDIR: directory, PATH: process.env.PATH,
      PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", NO_COLOR: "1", PA_PLATFORM_CONFIG: config, PA_AI_USAGE_HOME: directory,
      PA_REGISTRY_DB: join(directory, "registry.db") });
    const result = await execute(join(root, "bin", "ppa"), ["pi", "smoke-tools"], env);
    assert.equal(result.code, 0, result.stderr);
    const evidence = JSON.parse(result.stdout);
    assert.equal(evidence.nodePath, selected.nodeFile); assert.equal(evidence.node, "v24.22.2");
    assert.deepEqual(evidence.tools.map(tool => [tool.name, tool.status]), ["read", "bash", "question", "todo", "pa_ticket", "pa_bulletin", "pa_registry", "pa_status"].map(name => [name, "passed"]));
    assert.deepEqual(evidence.extension.guards, { destructiveCommand: "passed", sensitivePath: "passed" });
    assert.equal(evidence.extension.todo.activeBranchRestore, "passed");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("default PPA probes and setup ignore absent and conflicting PATH Pi; startup denial leaves settings unchanged", { skip: !root }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "bundled-pi-setup-"));
  const config = join(directory, "config"), empty = join(directory, "empty"), conflicting = join(directory, "conflicting");
  for (const path of [config, empty, conflicting]) mkdirSync(path);
  const sentinel = join(directory, "external-pi-used"), settings = join(directory, ".pi", "settings.json");
  writeFileSync(join(conflicting, "pi"), `#!/bin/sh\n: > '${sentinel}'\nexit 23\n`, { mode: 0o700 });
  const env = { HOME: directory, TMPDIR: directory, PI_OFFLINE: "1", NO_COLOR: "1", PA_PLATFORM_CONFIG: config, PA_PLATFORM_CONFIG_DIR: config,
    PA_AI_USAGE_HOME: directory, PA_REGISTRY_DB: join(directory, "registry.db") };
  const run = (args, extra, input) => spawnSync(join(root, "bin", "ppa"), args, {
    cwd: directory, env: { ...env, ...extra }, input, encoding: "utf8", timeout: 20_000,
  });
  try {
    for (const extra of [{ PATH: empty }, { PATH: conflicting },
      { PATH: conflicting, LD_LIBRARY_PATH: empty }]) {
      const probe = run(["pi", "preflight"], extra);
      assert.equal(probe.status, 0, probe.stderr);
      const evidence = JSON.parse(probe.stdout);
      assert.equal(evidence.nodePath, selected.nodeFile);
      assert.equal(evidence.addonPath, selected.addonFile);
    }
    const startup = { PATH: conflicting, LD_LIBRARY_PATH: empty, PI_PACKAGE_DIR: "INERT_STARTUP_CONFLICT" };
    for (const args of [["--help"], ["pi", "status", "--local"]]) assert.equal(run(args, startup).status, 0);
    for (const args of [["pi", "preflight"], ["pi", "smoke-tools"], ["pi", "setup", "--local"]]) {
      const result = run(args, startup, "y\n");
      assert.equal(result.status, 1); assert.equal(result.stdout, "");
      assert.match(result.stderr, /startup environment conflicts/);
      assert.doesNotMatch(result.stderr, /INERT_STARTUP_CONFLICT|install Pi|Register pi-pa/i);
      assert.ok(result.stderr.length <= 2000);
      for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(result.stderr.split(`${label}:`).length, 2);
    }
    const declined = run(["pi", "setup", "--local"], { PATH: conflicting }, "n\n");
    assert.equal(declined.status, 0, declined.stderr);
    assert.throws(() => statSync(settings), { code: "ENOENT" });
    const accepted = run(["pi", "setup", "--local"], { PATH: empty }, "y\n");
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")).packages, [join(prefix, "packages/pi-pa"), config]);
    assert.throws(() => statSync(sentinel), { code: "ENOENT" });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("PAP-396 packaged foreground lookup delivers only to the model and preserves guarded read and legacy CLI", { skip: !root }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "selected-evidence-workspace-"));
  const config = join(directory, "config"), local = join(directory, "operator"), repo = join(directory, "project");
  const storage = join(directory, "storage"), canary = join(storage, "INERT_WORKSPACE_PATH_CANARY"), agent = join(directory, ".pi", "agent");
  const requests = [], responseErrors = [];
  let form, changeSelection;
  const doneText = "INERT_WORKSPACE_FIXTURE_DONE", model = "pap396-fixture";
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      try {
        requests.push(JSON.parse(body));
        const first = requests.length === 1;
        if (first && form === "stale-config") changeSelection();
        const privateResult = requests[requests.length - 1].messages.find(message => message.role === "tool" && message.tool_call_id === "workspace-fixture");
        const reading = form === "absolute" && requests.length === 2 && privateResult
          && JSON.parse(privateResult.content)?.path === canary;
        const tool = (index, id, name, args) => ({ index, id, type: "function", function: { name, arguments: JSON.stringify(args) } });
        const delta = first ? { role: "assistant", tool_calls: [tool(0, "workspace-fixture", "pa_evidence_workspace", {})] }
          : reading ? { role: "assistant", content: `Requested from ${canary}`, tool_calls: [tool(0, "allowed", "read", { path: join(canary, "index.md") }),
            tool(1, "forbidden", "read", { path: join(canary, ".env") })] }
            : { role: "assistant", content: doneText };
        const event = (value, finish_reason) => JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 0, model,
          choices: [{ index: 0, delta: value, finish_reason }] });
        res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
        res.end(`data: ${event(delta, null)}\n\ndata: ${event({}, first || reading ? "tool_calls" : "stop")}\n\ndata: [DONE]\n\n`);
      } catch { responseErrors.push("invalid inert fixture request"); res.writeHead(500); res.end(); }
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  try {
    for (const path of [config, local, repo, storage, canary, agent, join(config, "teams"), join(config, "docs")]) mkdirSync(path, { mode: 0o700, recursive: true });
    const provider = { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "$OPENAI_API_KEY",
      models: [{ id: model, name: "Inert workspace fixture", api: "openai-completions", reasoning: false, contextWindow: 131072, maxTokens: 256,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] };
    writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { openai: provider, "openai-codex": provider } }), { mode: 0o600 });
    writeFileSync(join(agent, "settings.json"), JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false } }), { mode: 0o600 });
    writeFileSync(join(canary, "index.md"), `INERT_INDEX_IS_READABLE\nWorkspace: ${canary}\n`, { mode: 0o600 });
    writeFileSync(join(canary, ".env"), "INERT_FORBIDDEN_BODY\n", { mode: 0o600 });
    writeFileSync(join(local, "config.yaml"), `config_dir: ${JSON.stringify(config)}\nevidence_workspace_root: ${JSON.stringify(storage)}\n`, { mode: 0o600 });
    writeFileSync(join(config, "teams", "rogue-one.yaml"), "name: rogue-one\ndescription: Inert workspace qualification fixture\nagents: []\ndefault_mode: direct\ndeploy_modes:\n  - id: direct\n    label: Direct\n    mode_type: interactive\n    objective: docs/objective.md\n    agents: []\n    skills: []\n");
    writeFileSync(join(config, "docs", "objective.md"), "Run only the inert workspace fixture.");
    const gitEnv = { HOME: directory, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    const git = (cwd, ...args) => {
      const result = spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd, env: gitEnv, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    };
    git(repo, "init", "--quiet", "--initial-branch=develop"); git(repo, "commit", "--quiet", "--allow-empty", "-m", "Fixture");
    git(config, "init", "--quiet", "--initial-branch=develop");
    changeSelection = () => git(config, "commit", "--quiet", "--allow-empty", "-m", "Drift after native session startup");
    const env = selectedModule.selectedPiEnvironment(selected, { HOME: directory, TMPDIR: directory, PATH: process.env.PATH,
      PA_PLATFORM_HOME: config, PA_PLATFORM_CONFIG: local, PA_PLATFORM_TEAMS: join(config, "teams"), PA_AI_USAGE_HOME: directory,
      PA_REGISTRY_DB: join(directory, "registry.db"), PI_OFFLINE: "1", NO_COLOR: "1", OPENAI_API_KEY: randomUUID() });
    const ppa = join(root, "bin", "ppa"), deploymentRoot = join(directory, "deployments");
    for (form of ["absolute", "locator", "unassigned", "stale-config"]) {
      const definition = ["absolute", "stale-config"].includes(form) ? `path: ${JSON.stringify(canary)}` : "locator: INERT_WORKSPACE_PATH_CANARY";
      writeFileSync(join(config, "config.yaml"), `evidence_workspaces:\n  shared: { ${definition} }\nrepos:\n  fixture:\n    path: ${JSON.stringify(repo)}\n${form === "unassigned" ? "" : "    evidenceWorkspace: shared\n"}`);
      git(config, "add", "."); git(config, "commit", "--quiet", "-m", `Fixture ${form}`);
      const cli = spawnSync(ppa, ["evidence-workspace", "check"], { cwd: repo, env, encoding: "utf8", timeout: 20000 });
      const cliDiagnostic = (cli.stderr ?? "").replaceAll(directory, "[fixture]").replaceAll("INERT_WORKSPACE_PATH_CANARY", "[canary]");
      assert.equal(cli.status, form === "locator" ? 0 : 1, `${form}: ${cliDiagnostic}`);
      assert.equal((cli.stdout + cli.stderr).includes("INERT_WORKSPACE_PATH_CANARY"), false, form);
      requests.length = 0;
      const previous = new Set(form === "absolute" ? [] : readdirSync(deploymentRoot));
      const exportPath = join(directory, "fixture-export.html");
      const attempt = await executeTerminal(prefix, ppa, ["deploy", "rogue-one", "--repo", "fixture", "--provider", "openai", "--model", `openai/${model}`,
        "--objective", "Invoke the inert fixture workspace tool."], env, repo, doneText,
      form === "absolute" ? { command: `/export ${exportPath}`, match: "Session exported" } : undefined);
      const observed = attempt.stdout.replaceAll(directory, "[fixture]").replaceAll("INERT_WORKSPACE_PATH_CANARY", "[canary]").slice(-2000);
      assert.equal(attempt.timedOut, false, `${form}: ${observed}`); assert.equal(attempt.code, 0, `${form}: ${observed}`);
      assert.deepEqual(responseErrors, []); assert.equal(requests.length, form === "absolute" ? 3 : 2, `${form}: private delivery did not reach the model`);
      assert.ok(requests[0].tools.some(tool => tool.function?.name === "pa_evidence_workspace"), form);
      const result = requests[1].messages.find(message => message.role === "tool" && message.tool_call_id === "workspace-fixture");
      if (form === "absolute") {
        assert.deepEqual(JSON.parse(result.content), { status: "available", path: canary });
        const later = requests[2].messages;
        assert.match(later.find(message => message.tool_call_id === "allowed")?.content ?? "", /INERT_INDEX_IS_READABLE/);
        assert.match(later.find(message => message.tool_call_id === "forbidden")?.content ?? "", /LOCAL_SOURCE_BLOCKED/);
        assert.equal(JSON.stringify(later).includes("INERT_WORKSPACE_PATH_CANARY"), false);
        assert.equal(readFileSync(exportPath, "utf8").includes("INERT_WORKSPACE_PATH_CANARY"), false);
      } else assert.match(JSON.stringify(result), /unavailable/);
      const entries = readdirSync(deploymentRoot).filter(name => /^d-[a-f0-9]{6}$/.test(name) && !previous.has(name));
      assert.equal(entries.length, 1, form);
      const deployDir = join(deploymentRoot, entries[0]);
      for (const file of ["pi.log", "pi-output.jsonl", "activity.jsonl"]) {
        assert.equal(readFileSync(join(deployDir, file), "utf8").includes("INERT_WORKSPACE_PATH_CANARY"), false, `${form}: ${file}`);
      }
      assert.equal(attempt.stdout.includes("INERT_WORKSPACE_PATH_CANARY"), false, form);
      assert.equal(JSON.stringify(requests).includes("INERT_FORBIDDEN_BODY"), false, form);
      if (form !== "absolute") assert.equal(JSON.stringify(requests).includes("INERT_WORKSPACE_PATH_CANARY"), false, form);
    }
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});

const fixture = process.env.PA_TEST_SELECTED_PPA_FIXTURE;
const fixturePi = process.env.PA_TEST_SELECTED_PI_FIXTURE;
test("production bootstrap and full PPA reader deliver qualified hard links through real parallel Pi dispatch", { skip: !root || !fixture || !fixturePi }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "selected-pi-dispatch-"));
  const agent = join(directory, "agent"), config = join(directory, "config"); mkdirSync(agent); mkdirSync(config);
  writeFileSync(join(config, "sensitive-patterns.yaml"), "contents:\n - 'INERT_PRIVATE_[A-Z_]+'\n");
  const mutable = join(directory, "mutable.txt"); writeFileSync(mutable, "INERT_MUTABLE_DOCUMENT_BODY"); linkSync(mutable, join(directory, "mutable-alias.txt"));
  const documents = join(fixturePi, "lib", "node_modules", "pi-monorepo");
  const fixturePrefix = join(fixture, "share", "pa-platform");
  const fixtureModule = await import(pathToFileURL(join(fixturePrefix, "packages", "pi-pa", "dist", "selected-pi-launch.js")).href);
  const { readProcessFingerprint } = await import(pathToFileURL(join(fixturePrefix, "packages", "pa-core", "dist", "index.js")).href);
  const launch = fixtureModule.resolveSelectedPiLaunch();
  const alive = (pid, fingerprint) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8"), state = stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[0];
      if (["Z", "X", "x"].includes(state)) return false;
      const current = readProcessFingerprint(pid);
      assert.ok(current, "live actor fingerprint is unproven, not established dead");
      return JSON.stringify(current) === JSON.stringify(fingerprint);
    } catch (error) { if (error.code === "ENOENT" || error.code === "ESRCH") return false; throw error; }
  };
  assert.ok(launch); assert.equal(launch.packageRoot, documents);
  assert.ok(statSync(join(documents, "README.md")).nlink > 1, "real immutable fixture has multiple links");
  const calls = [
    { id: "readme", name: "read", arguments: { path: join(documents, "README.md") } },
    { id: "redaction", name: "read", arguments: { path: join(documents, "docs", "pap298-note.txt"), offset: 3, limit: 1 } },
    { id: "example", name: "read", arguments: { path: join(documents, "examples", "pap298-example.ts") } },
    { id: "outside", name: "read", arguments: { path: join(documents, "pap298-outside.txt") } },
    { id: "mutable", name: "read", arguments: { path: mutable } },
    { id: "image", name: "read", arguments: { path: join(documents, "docs", "pap298-image.gif") } },
  ];
  const requests = [], failures = [], credentialChecks = [];
  const providerCredential = randomUUID();
  let completionText = "INERT_FIXTURE_DONE", providerBarrier, releaseProvider, preserve = false, completed = false;
  let discoverUserResources = false;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += chunk; });
    request.on("end", async () => {
      try {
        requests.push(JSON.parse(body));
        if (providerBarrier) await providerBarrier;
        credentialChecks.push(request.headers.authorization === `Bearer ${providerCredential}`);
        const first = requests.length === 1;
        response.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
        const chunk = delta => ({ id: "inert-completion", object: "chat.completion.chunk", created: 0, model: "pap298-fixture", choices: [{ index: 0, delta, finish_reason: null }] });
        const turnCalls = discoverUserResources ? [...calls, { id: "user-resource", name: "inert_user_discovery", arguments: {} }] : calls;
        const delta = first ? { role: "assistant", tool_calls: turnCalls.map((call, index) => ({ index, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) }
          : { role: "assistant", content: completionText };
        response.write(`data: ${JSON.stringify(chunk(delta))}\n\n`);
        const final = chunk({}); final.choices[0].finish_reason = first ? "tool_calls" : "stop";
        response.end(`data: ${JSON.stringify(final)}\n\ndata: [DONE]\n\n`);
      } catch (error) { failures.push(String(error)); response.writeHead(500); response.end("inert fixture failure"); }
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  try {
    const address = server.address();
    const provider = { baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", apiKey: "$OPENAI_API_KEY",
      models: [{ id: "pap298-fixture", name: "Inert local fixture", api: "openai-completions", reasoning: false, contextWindow: 131072, maxTokens: 256,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] };
    writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { openai: provider, "openai-codex": provider } }));
    const defaultAgent = join(directory, ".pi", "agent");
    for (const agentDir of [agent, defaultAgent]) {
      mkdirSync(join(agentDir, "extensions"), { recursive: true });
      mkdirSync(join(agentDir, "skills", "inert-user-skill"), { recursive: true });
      if (agentDir !== agent) copyFileSync(join(agent, "models.json"), join(agentDir, "models.json"));
      writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false },
        packages: [join(fixturePrefix, "packages", "pi-pa")] }));
      symlinkSync(join(fixturePrefix, "packages", "pi-pa", "dist", "pi-extension", "index.js"), join(agentDir, "extensions", "pa-alias.js"));
      writeFileSync(join(agentDir, "extensions", "user-discovery.ts"), `export default function(pi) {
        pi.registerTool({ name: "inert_user_discovery", label: "Inert user resource", description: "Disposable resource discovery fixture.",
          parameters: { type: "object", properties: {} },
          async execute() { return { content: [{ type: "text", text: "INERT_USER_EXTENSION_LOADED" }], details: {} }; }
        });
      }`);
      writeFileSync(join(agentDir, "skills", "inert-user-skill", "SKILL.md"), "---\nname: inert-user-skill\ndescription: Disposable user resource discovery fixture.\n---\nInert user skill.\n");
    }
    const env = fixtureModule.selectedPiEnvironment(launch, { HOME: directory, TMPDIR: directory, PATH: process.env.PATH,
      PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", NO_COLOR: "1", OPENAI_API_KEY: providerCredential, PA_TEAM: "fixture", PA_MODE: "fixture",
      PA_PLATFORM_CONFIG: config, PA_AI_USAGE_HOME: directory, PA_REGISTRY_DB: join(directory, "registry.db") });
    const selectedSkill = join(directory, "selected-skill", "SKILL.md");
    mkdirSync(join(directory, "selected-skill"));
    writeFileSync(selectedSkill, "---\nname: inert-selected-skill\ndescription: Explicit managed skill fixture.\n---\nInert selected skill.\n");
    const args = ["--pa-managed-child", "--print", "--mode", "json", "--session-id", "pap298-inert-runtime",
      "--no-extensions", "--extension", join(fixturePrefix, "packages", "pi-pa", "dist", "pi-extension", "index.js"),
      "--no-skills", "--skill", selectedSkill, "--no-prompt-templates", "--no-themes", "--no-context-files", "--offline",
      "--provider", "openai", "--model", "pap298-fixture", "--thinking", "off", "Run the inert fixture reads."];
    const result = await execute(launch.entryFile, args, env, async child => {
      const gate = await fixtureModule.awaitSelectedPiChild(launch, child.pid); gate.release();
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(failures, []);
    assert.equal(requests.length, 2, "only the owned loopback simulator receives model requests");
    assert.deepEqual(credentialChecks, [true, true], "finite production environment preserves the required provider credential without publishing it");
    assert.doesNotMatch(JSON.stringify(requests[0]), /inert_user_discovery|inert-user-skill/);
    assert.match(JSON.stringify(requests[0]), /inert-selected-skill/);
    const events = result.stdout.split("\n").filter(Boolean).map(line => JSON.parse(line));
    const finished = events.filter(event => event.type === "tool_execution_end");
    assert.equal(finished.length, 6);
    const get = id => { const event = finished.find(event => event.toolCallId === id); assert.ok(event, id); return event; };
    assert.equal(get("readme").isError, false); assert.match(JSON.stringify(get("readme")), /INERT_PPA_SELECTED_README/);
    assert.equal(get("redaction").isError, false); assert.match(JSON.stringify(get("redaction")), /REDACTED/);
    assert.equal(get("example").isError, false); assert.match(JSON.stringify(get("example")), /INERT_PPA_SELECTED_EXAMPLE/);
    for (const id of ["outside", "mutable", "image"]) {
      assert.equal(get(id).isError, true, id);
      assert.equal(get(id).result.details.code, "LOCAL_SOURCE_UNSUPPORTED_FILE", id);
    }
    const all = JSON.stringify([events, requests]);
    assert.doesNotMatch(all, /INERT_PRIVATE_DOCUMENT_CANARY|INERT_MUTABLE_DOCUMENT_BODY/);
    assert.equal(all.includes(providerCredential), false);
    assert.match(all, /INERT_FIXTURE_DONE/);

    // The public foreground CLI must use this same production producer, not a
    // special SDK reader. Its existing adapter owns the nested PTY and PID gate.
    const repo = join(directory, "repo"); mkdirSync(repo);
    writeFileSync(join(repo, "README.txt"), "Inert PAP-298 repository fixture.\n");
    for (const args of [["init", "--quiet", "--initial-branch=fixture"], ["add", "README.txt"],
      ["-c", "user.name=PAP-298 fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "inert fixture"]]) {
      const git = spawnSync("git", args, { cwd: repo, env: { HOME: directory, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, encoding: "utf8" });
      assert.equal(git.status, 0, git.stderr);
    }
    writeFileSync(join(config, "config.yaml"), `config_dir: ${JSON.stringify(config)}\nrepos:\n  fixture:\n    path: ${JSON.stringify(repo)}\n    mainBranch: fixture\n    developBranch: fixture\n`);
    mkdirSync(join(config, "teams"));
    writeFileSync(join(config, "teams", "rogue-one.yaml"), "name: rogue-one\ndescription: Inert production-reader fixture\nagents: []\ndefault_mode: direct\ndeploy_modes:\n  - id: direct\n    label: Direct\n    mode_type: interactive\n    objective: unused.txt\n    agents: []\n    skills: []\n");
    writeFileSync(join(config, "teams", "fixture.yaml"), "name: fixture\ndescription: Inert ordinary background fixture\nagents: []\n");
    writeFileSync(join(config, "unused.txt"), "Run only the inert production-reader fixture.\n");
    const deployRoot = join(directory, "deployments");
    let original;
    discoverUserResources = true;
    for (const [phaseIndex, phase] of ["foreground", "resume", "background"].entries()) {
      const prior = phase === "resume" ? readdirSync(deployRoot).filter(name => /^d-[a-f0-9]{6}$/.test(name))[0] : undefined;
      requests.length = 0; credentialChecks.length = 0; completionText = `INERT_FIXTURE_DONE_${phase.toUpperCase()}`;
      const args = ["deploy", phase === "background" ? "fixture" : "rogue-one", "--repo", "fixture", "--provider", "openai", "--model", "openai/pap298-fixture",
        "--objective", "Run the inert fixture reads.", ...(prior ? ["--resume", prior] : [])];
      let cli;
      const phaseEnv = { ...env };
      if (phase !== "background") delete phaseEnv.PI_CODING_AGENT_DIR;
      if (phase !== "background") cli = await executeTerminal(fixturePrefix, join(fixture, "bin", "ppa"), args, phaseEnv, repo, completionText);
      else {
        const old = new Set(readdirSync(deployRoot));
        const unsupported = await execute(join(fixture, "bin", "ppa"), [args[0], "rogue-one", ...args.slice(2), "--background"], env);
        assert.equal(unsupported.code, 1);
        assert.match(unsupported.stdout + unsupported.stderr, /General sessions require a supported foreground CLI route\. Background and Agent API launch are unavailable\./);
        assert.equal(requests.length, 0, "configured Rogue-One background denial precedes provider access");
        assert.deepEqual(readdirSync(deployRoot).sort(), [...old].sort());
        providerBarrier = new Promise(resolve => { releaseProvider = resolve; });
        preserve = true;
        cli = await execute(join(fixture, "bin", "ppa"), [...args, "--background"], env);
        assert.equal(cli.code, 0, cli.stderr);
        const added = readdirSync(deployRoot).filter(id => !old.has(id)); assert.equal(added.length, 1);
        const backgroundDir = join(deployRoot, added[0]), ownershipPath = join(backgroundDir, "pi-supervisor.json");
        let ownership, fingerprint;
        try {
          ownership = JSON.parse(readFileSync(ownershipPath, "utf8"));
          fingerprint = readProcessFingerprint(ownership.supervisorPid); assert.ok(fingerprint);
          assert.ok(readFileSync(`/proc/${ownership.supervisorPid}/cmdline`, "utf8").split("\0").includes(join(backgroundDir, "pi-background.json")));
          // Hold the owned loopback provider until the exact real topology is
          // observed. No sleeps guess that a short model turn is still alive.
          const firstRequest = performance.now();
          while (!requests.length && performance.now() - firstRequest < 10000) await new Promise(resolve => setTimeout(resolve, 5));
          assert.equal(requests.length, 1);
          const runtimeFingerprint = readProcessFingerprint(ownership.childPid); assert.ok(runtimeFingerprint);
          assert.equal(realpathSync(`/proc/${ownership.childPid}/exe`), launch.nodeFile);
          const childStat = readFileSync(`/proc/${ownership.childPid}/stat`, "utf8"), parent = Number(childStat.slice(childStat.lastIndexOf(") ") + 2).split(" ")[1]);
          assert.notEqual(ownership.childPid, ownership.supervisorPid); assert.notEqual(parent, ownership.supervisorPid);
          const parentFingerprint = readProcessFingerprint(parent); assert.ok(parentFingerprint);
          assert.equal(realpathSync(`/proc/${parent}/exe`), launch.entryFile);
          const parentStat = readFileSync(`/proc/${parent}/stat`, "utf8");
          assert.equal(Number(parentStat.slice(parentStat.lastIndexOf(") ") + 2).split(" ")[1]), ownership.supervisorPid);
          providerBarrier = undefined; releaseProvider(); releaseProvider = undefined;
          const start = performance.now();
          while (performance.now() - start < 45000) {
            ownership = JSON.parse(readFileSync(ownershipPath, "utf8"));
            if (ownership.state === "finalized" && !alive(ownership.supervisorPid, fingerprint)) break;
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          assert.equal(ownership.state, "finalized"); assert.equal(ownership.terminalStatus, "success");
          assert.equal(alive(ownership.supervisorPid, fingerprint), false, "original background runner is absent or dead");
          assert.equal(alive(ownership.childPid, runtimeFingerprint), false, "original runtime child is absent or dead");
          assert.equal(alive(parent, parentFingerprint), false, "original native parent is absent or dead");
          preserve = false;
        } finally {
          providerBarrier = undefined; releaseProvider?.(); releaseProvider = undefined;
          if (preserve && fingerprint) {
            if (alive(ownership.supervisorPid, fingerprint)) process.kill(ownership.supervisorPid, "SIGTERM");
            const start = performance.now();
            while (performance.now() - start < 5000 && alive(ownership.supervisorPid, fingerprint)) await new Promise(resolve => setTimeout(resolve, 10));
            preserve = alive(ownership.supervisorPid, fingerprint);
          }
        }
      }
      assert.notEqual(cli.timedOut, true, `public ${phase} did not settle`);
      assert.equal(cli.code, 0, cli.stdout.slice(-2000)); assert.equal(requests.length, 2, phase);
      assert.deepEqual(credentialChecks, [true, true], phase);
      assert.match(JSON.stringify(requests[0]), /inert_user_discovery/);
      assert.doesNotMatch(JSON.stringify(requests[0]), /inert-user-skill/);
      assert.match(JSON.stringify(requests[1]), /INERT_USER_EXTENSION_LOADED/);
      const paTicketTools = requests[0].tools.filter(tool => tool.function?.name === "pa_ticket");
      assert.equal(paTicketTools.length, 1, "settings package and symlink discovery do not duplicate native PA registration");
      if (phase !== "background") assert.ok(cli.stdout.includes(completionText));
      assert.match(JSON.stringify(requests[1]), /INERT_PPA_SELECTED_README/); assert.match(JSON.stringify(requests[1]), /INERT_PPA_SELECTED_EXAMPLE/);
      assert.doesNotMatch(JSON.stringify([cli, requests]), /INERT_PRIVATE_DOCUMENT_CANARY|INERT_MUTABLE_DOCUMENT_BODY/);
      assert.equal(JSON.stringify([cli, requests]).includes(providerCredential), false);
      const deployments = readdirSync(deployRoot).filter(name => /^d-[a-f0-9]{6}$/.test(name));
      assert.equal(deployments.length, phaseIndex + 1);
      original ??= deployments[0];
      for (const id of deployments) {
        const evidence = join(deployRoot, id, "pi-selected-host.json"), value = JSON.parse(readFileSync(evidence, "utf8"));
        assert.equal(statSync(evidence).mode & 0o777, 0o600); assert.equal(statSync(evidence).nlink, 1);
        assert.equal(value.deploymentId, id); assert.equal(value.entryFile, launch.entryFile);
        if (prior) assert.equal(value.sessionId, JSON.parse(readFileSync(join(deployRoot, prior, "pi-selected-host.json"), "utf8")).sessionId);
      }
    }
    const ordinary = process.env.PA_TEST_ORDINARY_PPA_ROOT;
    assert.ok(ordinary, "required route qualification supplies the actual ordinary build too");
    const resumeArgs = ["deploy", "rogue-one", "--repo", "fixture", "--provider", "openai", "--model", "openai/pap298-fixture", "--resume", original];
    const before = readdirSync(deployRoot).sort();
    const originalEvidence = readFileSync(join(deployRoot, original, "pi-selected-host.json"), "utf8");
    for (const packageRoot of [root, ordinary]) {
      requests.length = 0; credentialChecks.length = 0;
      const rejected = await execute(join(packageRoot, "bin", "ppa"), resumeArgs, env);
      assert.equal(rejected.code, 1); assert.equal(requests.length, 0, "mismatch/downgrade never reaches a model");
      const diagnostic = rejected.stdout + rejected.stderr;
      assert.match(diagnostic, /verified host contract/); assert.ok(diagnostic.length <= 2000);
      for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(diagnostic.split(`${label}:`).length, 2);
      assert.deepEqual(readdirSync(deployRoot).sort(), before, "reject before allocating another deployment");
      assert.equal(readFileSync(join(deployRoot, original, "pi-selected-host.json"), "utf8"), originalEvidence);
    }
    // Explicitly unqualified historical fixture: no native marker, no minted
    // producer or claimed prior execution. It must never be silently upgraded.
    let serial = 0, legacy;
    do { legacy = `d-${(serial++).toString(16).padStart(6, "0")}`; } while (before.includes(legacy));
    const legacyDir = join(deployRoot, legacy); mkdirSync(legacyDir, { mode: 0o700 });
    writeFileSync(join(legacyDir, "session-id-pi.txt"), "inert-unqualified-session\n", { mode: 0o600 });
    const withLegacy = readdirSync(deployRoot).sort();
    requests.length = 0;
    const upgrade = await execute(join(fixture, "bin", "ppa"), [...resumeArgs.slice(0, -1), legacy], env);
    assert.equal(upgrade.code, 1); assert.equal(requests.length, 0);
    assert.match(upgrade.stdout + upgrade.stderr, /REPOSITORY_ISOLATION_UNAVAILABLE/);
    assert.deepEqual(readdirSync(deployRoot).sort(), withLegacy);
    assert.deepEqual(readdirSync(legacyDir), ["session-id-pi.txt"]);
    completed = true;
  } finally {
    providerBarrier = undefined; releaseProvider?.();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    if (completed && !preserve) rmSync(directory, { recursive: true, force: true });
    else console.error(`Failed production fixture preserved at ${directory}; inspect the original evidence before repeating. Background settlement ${preserve ? "is unproven" : "was observed"}.`);
  }
});
