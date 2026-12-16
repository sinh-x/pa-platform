import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeDb, emitTrackedStart, deploymentTaskSnapshotPath, writeDeploymentTaskSnapshot } from "@pa-platform/pa-core";
import { sessionTask } from "../session-tools.js";
import { bindCodexThread, taskThreadFile } from "../events.js";
import { footer, respond } from "../statusline.js";

test("the PA provider advertises one entry and clears an unassociated thread", () => {
  const { tools } = respond("tools/list", {}) as { tools: Array<{ _meta: { "openai/ui": { entrypoints: unknown[] } } }> };
  assert.equal(tools.length, 1);
  const uri = "ui://pa-task-status/footer";
  assert.deepEqual(tools[0]!._meta["openai/ui"].entrypoints, [{ type: "statusline", resourceUri: uri }]);
  const reply = respond("resources/read", { uri }) as { contents: { text: string; mimeType: string }[] };
  assert.equal(reply.contents.length, 1);
  assert.equal(reply.contents[0]!.mimeType, "application/json");
  assert.deepEqual(JSON.parse(reply.contents[0]!.text).children, ["PA unavailable"]);
});

test("manual provider ignores unrelated launches but rejects ambiguous bindings and stale reads", t => {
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
  assert.match(read("thread1"), /Model · d-111aaa · 0\/2 #1 › #2 Check d-111aaa · 5m \/ est 8m/);
  assert.doesNotMatch(read("thread2"), /111aaa/);
  assert.match(read("thread2"), /222aaa/);
  assert.equal(read("thread1", false), "PA unavailable");
  assert.equal(read("other"), "PA unavailable");
  const dir = start("d-444aaa");
  assert.match(read("thread1"), /d-111aaa/);
  bindCodexThread(dir, "thread1");
  assert.equal(read("thread1"), "PA unavailable");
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

test("the first authenticated task links a scoped footer without granting hook authority", t => {
  const create = taskFixture(t);
  const { env, dir, launch, proof } = create("d-b309a2", true);
  // Scoped providers do not depend on a complete or small global roster.
  for (let n = 0; n < 129; n++) {
    emitTrackedStart({ deploymentId: "d-" + String(n).padStart(6, "0"), runtime: "codex", team: "demo", repo: dir });
  }
  Object.assign(process.env, env);
  const read = (thread = "native-1", current = true) => footer({ thread: { id: thread } }, () => current);
  assert.equal(read(), "PA · Waiting for first task");
  sessionTask(["list"]);
  assert.throws(() => sessionTask(["add", "private"], { ...env, PA_CODEX_LAUNCH: "foreign" }));
  assert.equal(existsSync(proof), false);
  sessionTask(["add", "Check progress", "--estimate-seconds", "90"]);
  const first = readFileSync(proof, "utf8");
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(statSync(proof).mode & 0o777, 0o600);
  assert.equal(existsSync(join(dir, "session-id-codex.txt")), false);
  sessionTask(["start", "1"]);
  assert.match(read(), /d-b309a2 · 0\/1 #1 Check progress .*est 1m 30s/);
  assert.equal(read("native-2"), "PA unavailable");
  assert.equal(read("native-1", false), "PA unavailable");
  assert.match(read(), /Check progress/);
  sessionTask(["complete", "1"]);
  assert.equal(read(), "d-b309a2 · 1/1");
  assert.equal(readFileSync(proof, "utf8"), first);
  const original = readFileSync(launch, "utf8");
  writeFileSync(launch, original.replace("private-launch", "another-launch"));
  assert.equal(read(), "PA unavailable");
  writeFileSync(launch, original);
  bindCodexThread(dir, "native-2");
  assert.equal(read("native-2"), "PA unavailable");
  assert.equal(read(), "PA unavailable");
});

test("later writes cannot adopt an existing unbound list, including headless and legacy launches", t => {
  const create = taskFixture(t);
  for (const [index, interactive] of [true, false, undefined, true].entries()) {
    const { env, proof } = create("d-aaaaa" + index, interactive);
    sessionTask(["add", "Private task"], { ...env, CODEX_THREAD_ID: index === 0 ? undefined : "native-1",
      CODEX_SESSION_ID: index === 3 ? "conflicting" : "native-1" });
    sessionTask(["start", "1"], { ...env, CODEX_THREAD_ID: "other", CODEX_SESSION_ID: "other" });
    assert.equal(existsSync(proof), false);
  }
  assert.equal(footer({ thread: { id: "other" } }, () => true), "PA unavailable");
});
