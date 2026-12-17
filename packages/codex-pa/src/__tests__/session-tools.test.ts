import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeDb, emitTrackedStart } from "@pa-platform/pa-core";

test("V5/V10 authenticated CLI transfers parent, protects sibling, owner, lock and rejection bytes", t => {
  const root = mkdtempSync(join(tmpdir(), "cxpa-tasks-"));
  const id = "d-123abc", dir = join(root, "deployments", id);
  mkdirSync(dir, { recursive: true });
  const saved = process.env;
  const env = { PATH: saved.PATH, HOME: root, PA_PLATFORM_CONFIG: root, PA_AI_USAGE_HOME: root,
    PA_REGISTRY_DB: join(root, "registry.db"), PA_DEPLOYMENT_ID: id, PA_DEPLOYMENT_DIR: dir,
    PA_CODEX_LAUNCH: "fixture", PA_TRACK_ONLY: "1", PA_TEAM: "demo", PA_MODE: "", PA_TICKET_ID: "", NO_COLOR: "1" };
  process.env = env;
  t.after(() => { closeDb(); process.env = saved; rmSync(root, { recursive: true, force: true }); });
  emitTrackedStart({ deploymentId: id, runtime: "codex", team: "demo", repo: root, note: "cxpa-run/v1 track-only" });
  writeFileSync(join(dir, "codex-launch.json"), JSON.stringify({ nonce: "fixture", cwd: root }));
  const path = join(dir, "deployment-tasks.json");
  const hash = () => createHash("sha256").update(readFileSync(path)).digest("hex");
  const run = (args: string[], reject = false, nonce = "fixture") => {
    const before = reject && hash();
    const result = spawnSync(process.execPath, ["--import=tsx", "src/cli.ts", "task", ...args],
      { env: { ...env, PA_CODEX_LAUNCH: nonce }, encoding: "utf8" });
    assert.equal(result.status, reject ? 1 : 0, result.stderr);
    if (!reject) return JSON.parse(result.stdout).tasks;
    assert.equal(result.stdout, "");
    assert.equal(hash(), before);
    assert.ok(result.stderr.length <= 2000);
    for (const key of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(result.stderr.split(key + ":").length, 2);
    return result.stderr;
  };
  run(["add", "Parent"]);
  run(["add", "Child", "--parent", "1", "--estimate-seconds", "90"]);
  const start = run(["start", "1"])[0].startedAt;
  assert.ok(start);
  run(["start", "2"]);
  const rows = run(["list"]);
  assert.equal(rows[0].startedAt, start);
  assert.equal(rows[0].status, "pending");
  assert.equal(rows[1].estimateSeconds, 90);
  assert.ok(rows[1].startedAt);
  assert.match(run(["complete", "1"], true), /#2/);
  run(["add", "Sibling", "--parent", "1"]);
  assert.match(run(["cancel", "1"], true), /#2, #3/);
  assert.doesNotMatch(run(["start", "3"], true), /hierarchy/);
  run(["add", "X", "--estimate-seconds", "0"], true);
  run(["complete", "2"], true, "foreign");
  assert.ok(run(["complete", "2"])[1].endedAt);
  run(["start", "3"]);
  run(["cancel", "3"]);
  assert.ok(run(["complete", "1"])[0].endedAt);
  writeFileSync(path + ".lock", "owner");
  assert.match(run(["add", "Other"], true), /lock/);
  assert.equal(readFileSync(path + ".lock", "utf8"), "owner");
});
