import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { codexTranscript } from "../deploy/codex-transcript.js";
import type { DeploymentStatus } from "../types.js";

test("status only attributes a unique native thread from the selected checkout and launch interval", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-transcript-"));
  const original = process.env;
  try {
    process.env = { ...original, PA_AI_USAGE_HOME: root };
    const id = "00000000-1234-5678-9012-123456789abc";
    const row: DeploymentStatus = { runtime: "codex", repo: root, deploy_id: "d-123abc", team: "fixture", agents: [],
      started_at: "2026-12-04T23:59:59Z", completed_at: "2026-12-05T00:05:00Z", status: "partial" };
    const dir = join(root, "deployments", row.deploy_id);
    const day = join(root, "sessions/2026/12/05");
    mkdirSync(dir, { recursive: true });
    mkdirSync(day, { recursive: true });
    writeFileSync(join(dir, "session-id-codex.txt"), id);
    const path = join(day, "rollout-2026-12-05T00-00-00-" + id + ".jsonl");
    const meta = { type: "session_meta", timestamp: "2026-12-05T00:00:00Z", payload: { id, cwd: root } };
    const line = JSON.stringify(meta) + "\n";
    writeFileSync(path, line);
    assert.equal(codexTranscript(row, root), path);
    assert.equal(codexTranscript({ ...row, repo: "/" }, root), undefined);
    assert.equal(codexTranscript({ ...row, started_at: row.completed_at! }, root), undefined);
    writeFileSync(path, line.replace(id, "other"));
    assert.equal(codexTranscript(row, root), undefined);
    rmSync(path);
    writeFileSync(join(root, "other"), line);
    symlinkSync(join(root, "other"), path);
    assert.equal(codexTranscript(row, root), undefined);
  } finally { process.env = original; rmSync(root, { recursive: true, force: true }); }
});
