import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeDb, emitTrackedStart, deploymentTaskSnapshotPath, writeDeploymentTaskSnapshot } from "@pa-platform/pa-core";
import { spawnSync } from "node:child_process";
import { sessionTask, sessionReport, TaskLockConflict } from "../session-tools.js";
import { handle } from "../bridge/hook.js";
import { observeStatusStart } from "../bridge/status-start.js";
import { bindCodexThread, taskThreadFile } from "../events.js";
import { footer, footerLayout, footerTree, respond } from "../statusline.js";
import { layoutStatusLine } from "@pa-platform/pa-core/session-context";

test("the PA provider advertises one entry and clears an unassociated thread", async () => {
  const { tools } = await respond("tools/list", {}) as { tools: Array<{ _meta: { "openai/ui": { entrypoints: unknown[] } } }> };
  assert.equal(tools.length, 1);
  const uri = "ui://pa-task-status/footer";
  assert.deepEqual(tools[0]!._meta["openai/ui"].entrypoints, [{ type: "statusline", resourceUri: uri }]);
  const reply = await respond("resources/read", { uri }) as { contents: { text: string; mimeType: string }[] };
  assert.equal(reply.contents.length, 1);
  assert.equal(reply.contents[0]!.mimeType, "application/json");
  assert.deepEqual(JSON.parse(reply.contents[0]!.text).children, ["PA unavailable"]);
});

test("manual provider ignores unrelated launches but rejects ambiguous bindings and stale reads", async t => {
  const root = mkdtempSync(join(tmpdir(), "cxpa-footer-"));
  const saved = process.env;
  process.env = { HOME: root, PA_PLATFORM_CONFIG: root, PA_AI_USAGE_HOME: root, PA_REGISTRY_DB: join(root, "registry.db") };
  t.after(() => { closeDb(); process.env = saved; rmSync(root, { recursive: true, force: true }); });
  const start = (id: string, thread?: string, interactive = true) => {
    const dir = join(root, "deployments", id);
    mkdirSync(dir, { recursive: true });
    emitTrackedStart({ deploymentId: id, runtime: "codex", team: "demo", repo: root, note: "cxpa-run/v1 track-only" });
    writeFileSync(join(dir, "codex-launch.json"), JSON.stringify({ nonce: "fixture", cwd: root, interactive }), { mode: 0o600 });
    if (thread) bindCodexThread(dir, thread);
    writeDeploymentTaskSnapshot(deploymentTaskSnapshotPath(dir), { deploymentId: id, schemaVersion: 1,
      updatedAt: "2026-12-16T09:14:00.000Z", nextId: 3, tasks: [
        { id: 1, text: "Root", status: "pending", startedAt: "2026-12-16T09:00:00.000Z", dependencies: [], order: 1 },
        { id: 2, parentId: 1, text: "Check " + id, status: "in_progress", startedAt: "2026-12-16T09:14:00.000Z",
          estimateSeconds: 480, dependencies: [], order: 2 },
      ] });
    return dir;
  };
  const read = (id: string, current = true) => footer({ thread: { id, model: { display_name: "Model" } } },
    () => current, new Date("2026-12-16T09:19:00.000Z"));
  const legacy = start("d-000aaa");
  writeFileSync(join(legacy, "codex-launch.json"), JSON.stringify({ nonce: "old", cwd: root }));
  const broken = start("d-000bbb");
  writeFileSync(join(broken, "codex-launch.json"), "{");
  start("d-111aaa", "thread1");
  start("d-222aaa", "thread2");
  start("d-333aaa", "thread1", false);
  // PAP-456: model and effort first, then path and Git; identity and tasks on the second row.
  // This fixture has no PATH, so Git is unavailable and shown as unknown, never clean.
  assert.match(await read("thread1"), /^Model effort \? · .*\ndemo · d-111aaa · <> · 0\/2 · #1 › #2 Check d-111aaa · 5m \/ est 8m( · L \?)?$/);
  assert.doesNotMatch(await read("thread2"), /111aaa/);
  assert.match(await read("thread2"), /222aaa/);
  assert.equal(await read("thread1", false), "PA unavailable");
  assert.equal(await read("other"), "PA unavailable");
  const dir = start("d-444aaa");
  assert.match(await read("thread1"), /d-111aaa/);
  bindCodexThread(dir, "thread1");
  assert.equal(await read("thread1"), "PA unavailable");
});

function taskFixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "cxpa-task-binding-"));
  const saved = process.env;
  process.env = { HOME: root, PA_PLATFORM_CONFIG: root, PA_AI_USAGE_HOME: root, PA_REGISTRY_DB: join(root, "registry.db") };
  t.after(() => { closeDb(); process.env = saved; rmSync(root, { recursive: true, force: true }); });
  return (id: string, interactive?: boolean) => {
    const dir = join(root, "deployments", id);
    mkdirSync(dir, { recursive: true });
    emitTrackedStart({ deploymentId: id, runtime: "codex", team: "demo", repo: root, note: "cxpa-run/v1 track-only" });
    const launch = join(dir, "codex-launch.json");
    writeFileSync(launch, JSON.stringify({ nonce: "private-launch", cwd: root, interactive }), { mode: 0o600 });
    const env = { PA_DEPLOYMENT_ID: id, PA_DEPLOYMENT_DIR: dir, PA_TEAM: "demo", PA_MODE: "", PA_TICKET_ID: "",
      PA_TRACK_ONLY: "1", PA_CODEX_LAUNCH: "private-launch", CODEX_THREAD_ID: "native-1", CODEX_SESSION_ID: "native-1" };
    return { env, dir, launch, proof: join(dir, taskThreadFile) };
  };
}

test("superseding a footer read aborts its Git work and clears the result", async t => {
  const { dir, env } = taskFixture(t)("d-123abc", true);
  Object.assign(process.env, env);
  bindCodexThread(dir, "native-1");
  const controller = new AbortController();
  let observed: AbortSignal | undefined;
  const result = footerLayout({ thread: { id: "native-1" } }, () => true, new Date(), {
    signal: controller.signal,
    git: (_args, _cwd, _timeout, signal) => new Promise<string>((_, reject) => {
      observed = signal;
      signal?.addEventListener("abort", () => reject(Error("cancelled")), { once: true });
    }),
  });
  controller.abort();
  assert.equal(observed, controller.signal);
  assert.equal(await result, "PA unavailable");
});

test("trusted SessionStart proves emptiness once and never binds the first footer reader", async t => {
  const { dir, env } = taskFixture(t)("d-123abc", true);
  Object.assign(process.env, env);
  const read = (id: string) => footer({ thread: { id } }, () => true);
  writeFileSync(join(dir, "codex-launch.json"), JSON.stringify({ nonce: env.PA_CODEX_LAUNCH, cwd: process.env.HOME, interactive: true, statusStart: true }), { mode: 0o600 });
  const start = () => handle(JSON.stringify({ hook_event_name: "SessionStart", session_id: "native-1", cwd: process.env.HOME }), env);
  assert.equal(await read("foreign"), "PA · Waiting for first task");
  assert.equal(await start(), undefined);
  assert.equal(existsSync(deploymentTaskSnapshotPath(dir)), false);
  const observe = () => observeStatusStart(JSON.stringify({ hook_event_name: "SessionStart", session_id: "native-1",
    source: "startup", cwd: process.env.HOME }), { ...env, PA_REPO: process.env.HOME });
  observe();
  assert.match(await read("native-1"), /demo · d-123abc · <> · Waiting for first task/);
  assert.equal(await read("foreign"), "PA unavailable");
  sessionTask(["add", "Check startup"]);
  assert.equal(await start(), undefined);
  assert.match(await read("native-1"), /0\/1/);
  rmSync(deploymentTaskSnapshotPath(dir));
  assert.equal(await start(), undefined);
  assert.match(await read("native-1"), /Tasks unavailable/);
});

test("launch-only startup links one empty footer without a tool or transcript binding", async t => {
  const { dir, env, launch, proof } = taskFixture(t)("d-123abc", true);
  const cwd = process.env.HOME!;
  const context = { ...env, PA_REPO: cwd };
  Object.assign(process.env, context);
  const event = { hook_event_name: "SessionStart", source: "startup", session_id: "native-1", cwd };
  const raw = JSON.stringify(event);
  const path = deploymentTaskSnapshotPath(dir);
  const pointer = join(dir, "session-id-codex.txt");
  const read = (id: string) => footer({ thread: { id } }, () => true);
  observeStatusStart(raw, context);
  assert.equal(existsSync(proof), false);
  const register = (interactive: boolean) => writeFileSync(launch, JSON.stringify({ nonce: env.PA_CODEX_LAUNCH, cwd, interactive, statusStart: true }));
  register(false);
  observeStatusStart(raw, context);
  assert.equal(existsSync(proof), false);
  register(true);
  for (const patch of [{ source: "resume" }, { hook_event_name: "PreToolUse" }, { session_id: "../invalid" }, { cwd: "/foreign" }]) {
    observeStatusStart(JSON.stringify({ ...event, ...patch }), context);
  }
  for (const patch of [{ PA_CODEX_LAUNCH: "other" }, { PA_TEAM: "other" }, { PA_RUN_CONTEXT: "0" }, { PA_TRACK_ONLY: "0" }]) {
    observeStatusStart(raw, { ...context, ...patch });
  }
  observeStatusStart("{", context);
  observeStatusStart(raw.padEnd(65537), context);
  for (const file of [pointer, path + ".lock", path]) {
    writeFileSync(file, "foreign", { mode: 0o600 });
    observeStatusStart(raw, context);
    assert.equal(readFileSync(file, "utf8"), "foreign");
    rmSync(file);
  }
  assert.equal(existsSync(proof), false);
  assert.equal(await read("other"), "PA · Waiting for first task");
  observeStatusStart(raw, context);
  assert.match(await read("native-1"), /demo · d-123abc · <> · Waiting for first task/);
  assert.equal(statSync(proof).mode & 0o777, 0o600);
  assert.equal(existsSync(pointer), false);
  sessionTask(["add", "Do work"]);
  observeStatusStart(raw, context);
  observeStatusStart(JSON.stringify({ ...event, session_id: "other" }), context);
  assert.match(await read("native-1"), /0\/1/);
  assert.equal(await read("other"), "PA unavailable");
  rmSync(path);
  observeStatusStart(raw, context);
  assert.match(await read("native-1"), /Tasks unavailable/);
  assert.equal(existsSync(pointer), false);
});

test("the first authenticated task links a scoped footer without granting hook authority", async t => {
  const create = taskFixture(t);
  const { env, dir, launch, proof } = create("d-b309a2", true);
  // Scoped providers do not depend on a complete or small global roster.
  for (let n = 0; n < 129; n++) {
    emitTrackedStart({ deploymentId: "d-" + String(n).padStart(6, "0"), runtime: "codex", team: "demo", repo: dir });
  }
  Object.assign(process.env, env);
  const read = (thread = "native-1", current = true) => footer({ thread: { id: thread } }, () => current);
  assert.equal(await read(), "PA · Waiting for first task");
  sessionTask(["list"]);
  assert.throws(() => sessionTask(["add", "private"], { ...env, PA_CODEX_LAUNCH: "foreign" }));
  assert.equal(existsSync(proof), false);
  sessionTask(["add", "Check progress", "--estimate-seconds", "90"]);
  const first = readFileSync(proof, "utf8");
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(statSync(proof).mode & 0o777, 0o600);
  assert.equal(existsSync(join(dir, "session-id-codex.txt")), false);
  sessionTask(["start", "1"]);
  assert.match(await read(), /d-b309a2 · <> · 0\/1 · #1 Check progress · .*est 1m 30s/);
  assert.equal(await read("native-2"), "PA unavailable");
  assert.equal(await read("native-1", false), "PA unavailable");
  assert.match(await read(), /Check progress/);
  sessionTask(["complete", "1"]);
  assert.match(await read(), /\ndemo · d-b309a2 · <> · 1\/1( · L \?)?$/);
  assert.equal(readFileSync(proof, "utf8"), first);
  const original = readFileSync(launch, "utf8");
  writeFileSync(launch, original.replace("private-launch", "another-launch"));
  assert.equal(await read(), "PA unavailable");
  writeFileSync(launch, original);
  bindCodexThread(dir, "native-2");
  assert.equal(await read("native-2"), "PA unavailable");
  assert.equal(await read(), "PA unavailable");
});

test("later writes cannot adopt an existing unbound list, including headless and legacy launches", async t => {
  const create = taskFixture(t);
  for (const [index, interactive] of [true, false, undefined, true].entries()) {
    const { env, proof } = create("d-aaaaa" + index, interactive);
    sessionTask(["add", "Private task"], { ...env, CODEX_THREAD_ID: index === 0 ? undefined : "native-1",
      CODEX_SESSION_ID: index === 3 ? "conflicting" : "native-1" });
    sessionTask(["start", "1"], { ...env, CODEX_THREAD_ID: "other", CODEX_SESSION_ID: "other" });
    assert.equal(existsSync(proof), false);
  }
  assert.equal(await footer({ thread: { id: "other" } }, () => true), "PA unavailable");
});

test("the footer tree styles fields by role, keeps groups whole and honours NO_COLOR", () => {
  const layout = layoutStatusLine({
    model: { name: "GPT-6.3-Astra", effort: "xhigh" }, cwd: "/w/pa-platform", git: {
      state: "ok", branch: "feature/x", comparison: { state: "ok", base: "develop", ahead: 3, behind: 1 },
      committed: { state: "ok", files: 8, additions: 126, deletions: 34 },
      local: { state: "ok", files: 3, additions: 42, deletions: 8, untracked: 1, linesKnown: true } },
    identity: { state: "ok", team: "analyst", mode: "analyze", deployment: "d-ba7503", ticket: { state: "none" } }, tasks: { state: "empty" },
  });
  const tree = footerTree(layout) as { type: string; children: { type: string; children: unknown[] }[] };
  assert.equal(tree.type, "col");
  assert.equal(tree.children.length, 2);
  const json = JSON.stringify(tree);
  for (const color of ["status-model", "status-path", "status-branch", "green", "red", "status-progress"]) assert.ok(json.includes(color), color);
  // The committed and local groups are pushed right on the identity row.
  assert.ok(tree.children[1]!.children.some(child => (child as { type?: string }).type === "spacer"));
  const plain = JSON.stringify(footerTree(layout, false));
  assert.doesNotMatch(plain, /"color"/);
  assert.match(plain, /No task added yet/);
  assert.match(plain, /"<>"/);
});

test("resource reads require advertised UI styling and respect NO_COLOR", async t => {
  const { dir, env } = taskFixture(t)("d-111111", true);
  Object.assign(process.env, env);
  bindCodexThread(dir, "native-1");
  const read = async (version?: number, noColor?: string) => {
    const state = { thread: { id: "native-1" }, app: { ui_extensions_version: version } };
    const result = await respond("resources/read", { uri: "ui://pa-task-status/footer",
      _meta: { "com.openai/codex-statusline-state": state } }, () => true, { NO_COLOR: noColor }) as { contents: { text: string }[] };
    assert.match(result.contents[0]!.text, /d-111111/);
    return result.contents[0]!.text;
  };
  assert.doesNotMatch(await read(), /"color"/);
  assert.doesNotMatch(await read(0), /"color"/);
  assert.doesNotMatch(await read(1, "1"), /"color"/);
  assert.match(await read(1), /"color":"status-mode"/);
});

type ResourceNode = string | { type: string; children?: ResourceNode[] };

function resourceText(node: ResourceNode): string {
  if (typeof node === "string") return node;
  const parts = (node.children ?? []).map(resourceText);
  return parts.join(node.type === "text" ? "" : " ");
}

async function readTaskResource(thread = "native-1", current = () => true) {
  const uri = "ui://pa-task-status/footer";
  const response = await respond("resources/read", { uri,
    _meta: { "com.openai/codex-statusline-state": { thread: { id: thread } } },
  }, current) as { contents: { uri: string; mimeType: string; text: string }[] };
  assert.equal(response.contents.length, 1);
  const [resource] = response.contents;
  assert.equal(resource!.uri, uri);
  assert.equal(resource!.mimeType, "application/json");
  return resourceText(JSON.parse(resource!.text));
}

test("a scoped task resource moves from waiting through two local tasks", async t => {
  // The fixture authenticates local task writes through the legacy snapshot path.
  // Resource replies here are independent of any Codex host refresh or paint.
  const { dir, env } = taskFixture(t)("d-123abc", true);
  Object.assign(process.env, env);
  assert.match(await readTaskResource(), /Waiting for first task/);
  assert.equal(existsSync(deploymentTaskSnapshotPath(dir)), false);

  assert.equal(sessionTask(["add", "Inspect"]).tasks[0]?.status, "pending");
  const pending = await readTaskResource();
  assert.match(pending, /\b0\/1\b/);
  assert.doesNotMatch(pending, /Waiting for first task|#1/);

  assert.equal(sessionTask(["start", "1"]).tasks[0]?.status, "in_progress");
  const inspecting = await readTaskResource();
  assert.match(inspecting, /\b0\/1\b/);
  assert.match(inspecting, /#1 Inspect\b/);

  sessionTask(["add", "Verify"]);
  sessionTask(["complete", "1"]);
  const verifying = sessionTask(["start", "2"]);
  assert.deepEqual(verifying.tasks.map(task => task.status), ["completed", "in_progress"]);
  const progress = await readTaskResource();
  assert.match(progress, /\b1\/2\b/);
  assert.match(progress, /#2 Verify\b/);
  assert.doesNotMatch(progress, /#1|Inspect/);
  assert.equal(await readTaskResource("native-2"), "PA unavailable");
  assert.equal(await readTaskResource("native-1", () => false), "PA unavailable");

  const finished = sessionTask(["complete", "2"]);
  assert.deepEqual(finished.tasks.map(task => task.status), ["completed", "completed"]);
  const complete = await readTaskResource();
  assert.match(complete, /\b2\/2\b/);
  assert.doesNotMatch(complete, /#\d|Inspect|Verify/);
});

test("a separate scoped task resource reports a verified startup as waiting", async t => {
  const { dir, env, launch } = taskFixture(t)("d-456abc", true);
  const cwd = process.env.HOME!;
  const context = { ...env, PA_REPO: cwd };
  Object.assign(process.env, context);
  writeFileSync(launch, JSON.stringify({ nonce: env.PA_CODEX_LAUNCH, cwd, interactive: true, statusStart: true }));
  observeStatusStart(JSON.stringify({
    hook_event_name: "SessionStart", source: "startup", session_id: "native-1", cwd,
  }), context);

  const snapshot = deploymentTaskSnapshotPath(dir);
  const initialized = readFileSync(snapshot, "utf8");
  const empty = await readTaskResource();
  assert.match(empty, /d-456abc · <> · Waiting for first task/);
  assert.doesNotMatch(empty, /No task added yet|#\d/);
  assert.equal(await readTaskResource("native-2"), "PA unavailable");
  assert.equal(readFileSync(snapshot, "utf8"), initialized);
});

test("legacy task writers keep their lock and error contracts", t => {
  const fixture = taskFixture(t)("d-123abc", true);
  const env = { ...process.env, ...fixture.env };
  const explicit = true;
  const lock = join(env.PA_DEPLOYMENT_DIR!, "deployment-tasks.json.lock");
  writeFileSync(lock, "another writer");
  assert.throws(() => sessionTask(["add", "blocked"], env),
    (error: unknown) => error instanceof TaskLockConflict && error.deployment === env.PA_DEPLOYMENT_ID);
  if (explicit) {
    const conflict = spawnSync(process.execPath, ["--import=tsx", "src/cli.ts", "task", "add", "private-marker"],
      { env: { ...env, NO_COLOR: "1" }, encoding: "utf8", timeout: 15000 });
    assert.equal(conflict.status, 1);
    assert.equal(conflict.stdout, "");
    assert.ok(conflict.stderr.startsWith("Task update blocked.") && conflict.stderr.includes(env.PA_DEPLOYMENT_ID!));
    assert.ok(conflict.stderr.length <= 2000);
    assert.doesNotMatch(conflict.stderr, /private-marker|another writer|\x1b/);
    for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(conflict.stderr.split(label + ":").length, 2);
  }
  assert.equal(readFileSync(lock, "utf8"), "another writer");
  assert.deepEqual(sessionTask(["list"], env).tasks, []);
  rmSync(lock);
  assert.equal(sessionTask(["add", "Review"], env).tasks[0]?.status, "pending");
  assert.equal(sessionTask(["start", "1"], env).tasks[0]?.status, "in_progress");
  sessionTask(["add", "Other"], env);
  assert.throws(() => sessionTask(["start", "2"], env));
  assert.throws(() => sessionTask(["cancel", "1"], { ...env, PA_CODEX_LAUNCH: "foreign" }));
  assert.throws(() => sessionReport(["resolve", "../other.html"], env));
  assert.throws(() => sessionReport(["add-if-missing", "reports/a.html"], env));
  sessionTask(["complete", "1"], env);
  sessionTask(["cancel", "2"], env);
  assert.deepEqual(sessionTask(["list"], env).tasks.map(t => t.status), ["completed", "cancelled"]);
});
