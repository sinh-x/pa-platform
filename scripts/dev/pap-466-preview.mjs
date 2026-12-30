// Private worker of pap-466-compare.mts. Uses inert --dry-run on all paths.
import assert from "node:assert/strict";
import { readFileSync, realpathSync, existsSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { runTrackedPi } from "../../packages/pi-pa/dist/run.js";
import { runTrackedClaude } from "../../packages/claudecode-pa/dist/run.js";
import { runTrackedCodex } from "../../packages/codex-pa/dist/run.js";

const [scratch, config, rawRows] = process.argv.slice(2);
assert.ok(scratch && config && rawRows);
assert.equal(process.env.HOME, scratch);
assert.equal(process.env.PA_AI_USAGE_HOME, scratch);
assert.equal(process.env.PA_PLATFORM_CONFIG, scratch);
assert.equal(process.env.PA_REGISTRY_DB, `${scratch}/registry.db`);
assert.equal(process.env.PA_PLATFORM_HOME, config);
assert.equal(process.env.PA_CXPA_CODEX_BIN, "/bin/sh");
assert.ok(!existsSync(process.env.PA_REGISTRY_DB));
const runners = { pi: runTrackedPi, claudecode: runTrackedClaude, codex: runTrackedCodex };
const result = [];
for (const row of JSON.parse(rawRows)) {
  const { id, host, launch, variant } = row;
  const [team, mode] = id.split("/");
  const args = ["--dry-run", ...(variant === "implicit" ? [] : ["--team", team]),
    ...(variant === "explicit" ? ["--mode", mode] : []), "--ticket", "FIX-466",
    ...(launch === "headless" ? ["--headless", "--objective", "Offline fixture work."] : [])];
  const stdout = [], stderr = [];
  const rc = await runners[host](args, { cwd: process.cwd(), env: process.env,
    io: { stdout: text => stdout.push(text), stderr: text => stderr.push(text) },
    run: () => assert.fail("Preview attempted native dispatch"), detach: () => assert.fail("Preview attempted detachment") });
  assert.equal(rc, 0, `P0 preview refused ${id} ${host} ${launch} ${variant}: ${stderr.join(" ")}`);
  const path = stdout.join("\n").match(/^Primer: (.+)$/m)?.[1];
  assert.ok(path);
  const rel = relative(scratch, realpathSync(path));
  assert.ok(rel && !isAbsolute(rel) && !rel.startsWith(`..${sep}`) && rel !== "..");
  const primer = readFileSync(path);
  result.push({ ...row, primerBytes: primer.length, primerSha256: createHash("sha256").update(primer).digest("hex"), diagnosticCount: stderr.length });
}
assert.ok(!existsSync(process.env.PA_REGISTRY_DB), "Preview must not create a registry");
process.stdout.write(JSON.stringify(result));
