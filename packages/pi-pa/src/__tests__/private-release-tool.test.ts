import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { closeDb, emitPidEvent, emitStartedEvent, ensureDeployDir } from "@pa-platform/pa-core";
import { recordPiProcessIdentity } from "../process-identity.js";
import { createPiSessionLifecycle, PI_PA_MODULES, registerPiSessionModules, type PiToolDefinition } from "../pi-extension/index.js";
import { registerPrivateReleaseModule } from "../pi-extension/private-release-tool.js";
import { interceptToolCall } from "../pi-extension/safety.js";

const id = "d-365abc";
const name = "pa_private_release_json";
const config = '{"region":"us-east-1","label":"fixture"}\n';
const create = { action: "create", task: "release-prep-pap-365-fixture", kind: "config-draft", content: config };
function fixture(t: TestContext, route: { team?: string; mode?: string; channel?: "cli" | "agent-api"; foreground?: boolean } = {}) {
  const env = { ...process.env }, cwd = process.cwd(), root = mkdtempSync(join(realpathSync(tmpdir()), "pap365-session-"));
  closeDb();
  t.after(() => { closeDb(); process.chdir(cwd); process.env = env; rmSync(root, { recursive: true, force: true }); });
  const canonical = join(root, "canonical"), worktree = join(root, "worktree"), configDir = join(root, "config");
  mkdirSync(canonical); mkdirSync(configDir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: canonical, stdio: "pipe" });
  git("init", "-b", "develop");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture");
  git("worktree", "add", "-b", "feature/FIX-365-fixture", worktree);
  writeFileSync(join(configDir, "config.yaml"), `repos:\n fixture:\n  path: ${canonical}\n  prefix: FIX\n`);
  for (const key of Object.keys(process.env)) if (/^(PA_|PI_)/.test(key)) delete process.env[key];
  Object.assign(process.env, { PA_PLATFORM_CONFIG: configDir, PA_AI_USAGE_HOME: join(root, "usage"), PA_REGISTRY_DB: join(root, "registry.db") });
  const directory = ensureDeployDir(id), otherDir = ensureDeployDir("d-365abd");
  const team = route.team ?? "rogue-one", mode = route.mode ?? team;
  emitStartedEvent({ deploymentId: id, team, mode, runtime: "pi", binary: "ppa", repo: worktree, repoRoot: canonical,
    worktreeRoot: worktree, ticketId: "FIX-365", rogueOne: team === "rogue-one", invocationChannel: route.channel ?? "cli" });
  emitPidEvent({ deploymentId: id, team, pid: process.pid });
  assert.equal(recordPiProcessIdentity(id, directory, process.pid), true);
  process.chdir(worktree);
  Object.assign(process.env, { PA_DEPLOYMENT_ID: id, PA_DEPLOYMENT_DIR: directory, PA_TEAM: team, PA_MODE: mode,
    PA_REPO: worktree, PA_WORKTREE_ROOT: worktree, PA_REPO_ROOT: canonical, PA_REPO_KEY: "fixture", PA_TICKET_ID: "FIX-365",
    PA_ROGUE_ONE: team === "rogue-one" ? "1" : "", PA_PI_EXECUTION_MODE: route.foreground === false ? "background" : "foreground" });
  const context = { cwd: worktree, mode: "tui", sessionManager: { getSessionId: () => "fixture-session", getCwd: () => worktree } };
  return { canonical, worktree, directory, otherDir, context };
}
function host() {
  const tools = new Map<string, PiToolDefinition>(), start: ((event: unknown, context: unknown) => unknown)[] = [];
  const lifecycle = createPiSessionLifecycle(() => {});
  registerPiSessionModules({ registerTool(tool) { tools.set(tool.name, tool); },
    on(event: string, handler: (event: unknown, context: unknown) => unknown) { if (event === "session_start") start.push(handler); },
    setActiveTools() { assert.fail("Registration must not force tool activation"); },
  }, lifecycle, [registerPrivateReleaseModule]);
  return { tool: tools.get(name), start: (context: unknown) => start.forEach(handler => handler({}, context)), lifecycle };
}

test("guarded foreground tool proves separate canonical/worktree domains and exact private fixture bytes", async t => {
  const f = fixture(t), runtime = host();
  assert.ok(PI_PA_MODULES.includes(registerPrivateReleaseModule));
  const tool = runtime.tool;
  assert.ok(tool);
  const run = (input: Record<string, unknown>, context: unknown = f.context, signal?: AbortSignal) => tool.execute("fixture", input, signal, undefined, context);
  assert.equal((await run(create)).details.code, "denied");
  runtime.start(f.context);
  assert.equal((await run(create, { ...f.context, mode: "json" })).details.code, "denied");
  assert.equal((await run(create, f.context, AbortSignal.abort())).details.code, "denied");
  assert.equal((await run(create, { ...f.context, sessionManager: { ...f.context.sessionManager, getSessionId: () => "not-the-owner" } })).details.code, "denied");
  for (const [key, wrong] of [["PA_REPO", f.canonical], ["PA_WORKTREE_ROOT", f.canonical], ["PA_REPO_ROOT", f.worktree],
    ["PA_DEPLOYMENT_DIR", f.otherDir], ["PA_DEPLOYMENT_ID", "d-365abd"], ["PA_REPO_KEY", "foreign"]] as const) {
    const original = process.env[key]!;
    process.env[key] = wrong;
    try { assert.equal((await run(create)).details.code, "denied", key); }
    finally { process.env[key] = original; }
  }
  const bad = await run({ ...create, deploymentId: "d-365abd" });
  assert.equal(bad.details.code, "input");
  assert(!existsSync(join(f.directory, "artifacts")) && !existsSync(join(f.otherDir, "artifacts")));
  for (const [kind, content] of [["config-draft", config], ["task-definition", '{"containerDefinitions":[{"name":"fixture","image":"local-fixture:unsigned"}]}\n']] as const) {
    const result = await run({ ...create, kind, content });
    const path = join(f.directory, "artifacts/checks", create.task, `${kind}.json`);
    const sha256 = createHash("sha256").update(content).digest("hex");
    assert.deepEqual(result.details, { path, bytes: Buffer.byteLength(content), sha256 });
    assert.equal(result.isError, undefined);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(readFileSync(path, "utf8"), content);
    const verified = await run({ action: "verify", kind, task: create.task, sha256 });
    assert.deepEqual(verified.details, result.details);
    assert(!verified.content[0]!.text.includes(content));
    // Test the deployment-shaped target outside the system-temp allowance.
    const nonTempTarget = `/home/fixture/pa-usage/deployments/${id}/artifacts/checks/${create.task}/${kind}.json`;
    assert.match(interceptToolCall({ name: "bash", input: { command: `printf x > '${nonTempTarget}'` } }).reason!, /SAFETY_ARBITRARY_OUTPUT/);
    assert.match(interceptToolCall({ name: "bash", input: { command: 'printf x > "$target"' } }).reason!, /SAFETY_AMBIGUOUS_OUTPUT/);
  }
  assert.equal(statSync(join(f.directory, "artifacts/checks", create.task)).mode & 0o777, 0o700);
  const conflict = await run(create);
  assert.equal(conflict.details.code, "conflict");
  assert.match(conflict.content[0]!.text, /not overwritten/);
  const canary = "PRIVATE-FIXTURE-DO-NOT-ECHO";
  const sensitive = await run({ ...create, content: JSON.stringify({ environment: { JWT_SECRET: canary } }) });
  assert.equal(sensitive.details.code, "sensitive");
  assert(!JSON.stringify(sensitive).includes(canary));
  for (const result of [bad, sensitive, conflict]) {
    const text = result.content[0]!.text;
    assert.equal(result.isError, true);
    for (const field of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(text.split(`\n${field}: `).length, 2);
    assert(text.length <= 2000);
  }
  assert(!existsSync(join(f.otherDir, "artifacts")));
  await runtime.lifecycle.shutdown();
  await assert.rejects(run(create), /shutting down/);
});

for (const route of [{ foreground: false }, { team: "builder", mode: "implement" }, { channel: "agent-api" as const }]) {
  test(`private release tool is not selected for ${JSON.stringify(route)}`, async t => {
    const f = fixture(t, route), runtime = host();
    assert.equal(runtime.tool, undefined);
    runtime.start(f.context);
    assert(!existsSync(join(f.directory, "artifacts")));
    await runtime.lifecycle.shutdown();
  });
}

test("copied environment and working tree are not sufficient without the launch incarnation anchor", async t => {
  const f = fixture(t), runtime = host();
  assert.ok(runtime.tool);
  assert(recordPiProcessIdentity(id, f.directory, process.ppid));
  runtime.start(f.context);
  assert.equal((await runtime.tool.execute("fixture", create, undefined, undefined, f.context)).details.code, "denied");
  assert(!existsSync(join(f.directory, "artifacts")));
  await runtime.lifecycle.shutdown();
});
