// Run after building pa-core and claudecode-pa. Measures the CLI boundary, not
// an in-process policy microbenchmark or the model's round-trip time.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = mkdtempSync(join(tmpdir(), "pa-tracked-hook-"));
const args = [fileURLToPath(new URL("../dist/bridge/hook.js", import.meta.url)), "PreToolUse", "--track-only"];
const env = { ...process.env, PA_PLATFORM_CONFIG: dir, PA_DEPLOYMENT_ID: "d-000000", PA_ACTIVITY_LOG: join(dir, "activity.jsonl") };
try {
  for (const [command, denied] of [["pwd", false], ["rm fixture", true]]) {
    const input = JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: dir });
    const samples = [];
    for (let i = 0; i <= 30; i++) {
      const start = performance.now();
      const child = spawnSync(process.execPath, args, { input, env, encoding: "utf8", timeout: 5000 });
      const elapsed = performance.now() - start;
      assert.equal(child.status, 0);
      if (denied) assert.equal(JSON.parse(child.stdout).hookSpecificOutput.permissionDecision, "deny");
      else assert.equal(child.stdout, "");
      if (i > 0) samples.push(elapsed);
    }
    samples.sort((a, b) => a - b);
    console.log(`${denied ? "deny" : "allow"}  n=30  median=${((samples[14] + samples[15]) / 2).toFixed(1)} ms  p95=${samples[28].toFixed(1)} ms`);
  }
} finally { rmSync(dir, { recursive: true, force: true }); }
