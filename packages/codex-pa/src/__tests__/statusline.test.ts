import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeDb, emitTrackedStart, deploymentTaskSnapshotPath, writeDeploymentTaskSnapshot } from "@pa-platform/pa-core";
import { bindCodexThread } from "../events.js";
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

test("same-directory thread switch, stale response, duplicate and missing pointer fail closed", t => {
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
  start("d-111aaa", "thread1");
  start("d-222aaa", "thread2");
  start("d-333aaa", "thread1", false);
  assert.match(read("thread1"), /Model · d-111aaa · 0\/2 #1 › #2 Check d-111aaa · 5m \/ est 8m/);
  assert.doesNotMatch(read("thread2"), /111aaa/);
  assert.match(read("thread2"), /222aaa/);
  assert.equal(read("thread1", false), "PA unavailable");
  assert.equal(read("other"), "PA unavailable");
  const dir = start("d-444aaa");
  assert.equal(read("thread1"), "PA unavailable");
  bindCodexThread(dir, "thread1");
  assert.equal(read("thread1"), "PA unavailable");
});
