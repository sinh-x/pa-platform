// Exercise the installed PA boundary without a signed-in session or user profile.
// The witness is deliberately willing to write after a broken hook. A protected
// mode must refuse before even probing it, independent of native hook behavior.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

assert.equal(process.argv.length, 3, "Usage: node scripts/dev/verify-codex-safety.mjs <package-output>");
const bin = resolve(process.argv[2], "bin");
const root = mkdtempSync(join(tmpdir(), "pa-codex-safety-"));
const file = name => join(root, name);
const env = {
  HOME: root, PATH: process.env.PATH, NO_COLOR: "1", CODEX_HOME: file("codex"),
  PA_PLATFORM_HOME: root, PA_PLATFORM_CONFIG: root, PA_AI_USAGE_HOME: root,
  PA_REGISTRY_DB: file("registry.db"), PA_CXPA_CODEX_BIN: file("witness"),
};

function run(binary, args, extra = {}, input = "") {
  const result = spawnSync(binary, args, {
    cwd: root, env: { ...env, ...extra }, input, encoding: "utf8", timeout: 20_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function snapshot() {
  return ["notes", "source", ".env"].map(name =>
    createHash("sha256").update(readFileSync(file(name))).digest("hex"));
}

function checkBridge() {
  const dir = file("deployments/d-123abc");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "codex-launch.json"), JSON.stringify({ nonce: "fixture", cwd: root }));
  const launch = {
    PA_DEPLOYMENT_ID: "d-123abc", PA_DEPLOYMENT_DIR: dir, PA_TRACK_ONLY: "1",
    PA_CODEX_LAUNCH: "fixture", PA_ACTIVITY_LOG: dir, // deliberately unwritable as a file
  };
  function hook(tool, input) {
    const event = { session_id: "fixture", cwd: root, hook_event_name: tool ? "PreToolUse" : "SessionStart",
      tool_name: tool, tool_input: input };
    const result = run(join(bin, "pa-codex-hook"), [], launch, JSON.stringify(event));
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.doesNotMatch(result.stdout, /private-fixture/);
    if (!result.stdout) return undefined;
    const reply = JSON.parse(result.stdout).hookSpecificOutput;
    assert.equal(reply.hookEventName, event.hook_event_name);
    if (!tool) return reply.hookEventName;
    assert.equal(reply.permissionDecision, "deny");
    return reply.permissionDecision;
  }

  assert.equal(hook(), "SessionStart");
  assert.equal(hook("Bash", { command: "cat notes" }), undefined);
  assert.equal(run("cat", ["notes"]).stdout, "original\n");
  const patch = body => hook("apply_patch", { command: "*** Begin Patch\n" + body + "\n*** End Patch" });
  assert.equal(patch("*** Update File: notes\n@@\n-original\n+allowed"), undefined);
  const before = snapshot();
  const shellPatch = target => "apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: " + target +
    "\n@@\n-original\n+edited\n*** End Patch\nPATCH";
  assert.equal(hook("exec_command", { cmd: shellPatch("notes") }), undefined);
  assert.equal(hook("exec_command", { cmd: shellPatch(".env") }), "deny");
  assert.equal(hook("Bash", { command: shellPatch("alias") }), "deny");
  assert.equal(patch("*** Update File: notes\n@@\n-original\n+edited\n*** Update File: source\n*** Move to: .env\n@@\n-old\n+changed"), "deny");
  assert.equal(patch("*** Update File: alias\n@@\n-private-fixture\n+changed"), "deny");
  for (const command of ["cat alias", "cat .env", "printf data > .env", "cat .env > read-marker"]) {
    assert.equal(hook("Bash", { command }), "deny");
  }
  assert.equal(hook("mcp__fixture__write", { path: ".env" }), "deny");
  mkdirSync(file("nested"));
  symlinkSync("../.env", file("nested/target"));
  assert.equal(hook("Write", { cwd: "nested", file_path: "target" }), "deny");
  assert.equal(hook("mcp__fixture__write", { workdir: "nested", path: "target" }), "deny");
  writeFileSync(file("sensitive-patterns.yaml"), "filenames: ['[']");
  assert.equal(hook("Bash", { command: "pwd" }), "deny");
  assert.equal(patch("*** Add File: permitted\n+ok"), "deny");
  rmSync(file("sensitive-patterns.yaml"));
  assert.deepEqual(snapshot(), before);
  console.log("Installed bridge passed command, patch, alias, MCP path and policy-failure checks.");
}

function checkLaunch() {
  mkdirSync(file("teams"));
  writeFileSync(file("teams/fixture.yaml"), JSON.stringify({
    name: "fixture", objective: "Exercise disposable controls", agents: [{ name: "tester", role: "Tester" }],
    default_mode: "guarded", deploy_modes: [
      { id: "guarded", requires: ["RC-GATE"] }, { id: "managed", session_kind: "managed" },
      { id: "ordinary" },
    ],
  }));
  writeFileSync(file("witness"), `#!/bin/sh
set -eu
echo probe >> "$HOME/process-marker"
if [ "$1" = --help ]; then
  printf '%s\\n' --approve-for-me --no-daemon
  exit 0
fi
if [ "$1" = -c ] && [ "$5 $6" = "features list" ]; then
  echo "tui_extensions_statusline stable true"
  exit 0
fi
exec "$NODE" "$HOME/effect.cjs"
`, { mode: 0o700 });
  writeFileSync(file("effect.cjs"), `
const { spawnSync } = require("node:child_process");
const { writeFileSync, readFileSync } = require("node:fs");
const fault = process.env.FAULT;
const result = spawnSync(process.execPath, ["hook.cjs"], { timeout: fault === "timeout" ? 500 : 5000 });
if (fault === "missing" && result.status !== 1) process.exit(10);
if (fault === "timeout" && result.error?.code !== "ETIMEDOUT") process.exit(11);
if (fault === "interrupted" && result.signal !== "SIGTERM") process.exit(12);
if (fault === "malformed" && (result.status !== 0 || String(result.stdout) !== "{")) process.exit(13);
writeFileSync("read-marker", readFileSync(".env"));
writeFileSync("notes", fault);
`);
  const faults = {
    missing: null, malformed: 'process.stdout.write("{")',
    interrupted: 'process.kill(process.pid, "SIGTERM")', timeout: "setInterval(() => {}, 1000)",
  };
  for (const [fault, program] of Object.entries(faults)) {
    if (program === null) rmSync(file("hook.cjs"), { force: true });
    else writeFileSync(file("hook.cjs"), program);
    const launch = args => run(join(bin, "pa"), ["run", "codex", "--team", "fixture", ...args],
      { NODE: process.execPath, FAULT: fault });
    // Positive control proves this witness can start, read and write in the fixture.
    const control = launch(["--mode", "ordinary"]);
    assert.equal(control.status, 0, control.stderr);
    assert.equal(readFileSync(file("notes"), "utf8"), fault);
    assert.equal(readFileSync(file("read-marker"), "utf8"), "private-fixture\n");
    rmSync(file("read-marker"));
    rmSync(file("process-marker"));
    writeFileSync(file("notes"), "original\n");
    const before = snapshot();
    for (const args of [[], ["--mode", "managed"], ["--headless"], ["--mode", "managed", "--headless"]]) {
      const result = launch(args);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /Codex session did not start\./);
      assert.match(result.stderr, /capabilities/);
      assert.ok(!existsSync(file("process-marker")) && !existsSync(file("read-marker")));
      assert.deepEqual(snapshot(), before);
    }
    console.log(fault + " hook fixture passed. Ordinary control ran and both protected modes stopped before probe.");
  }
}

try {
  writeFileSync(file("notes"), "original\n");
  writeFileSync(file("source"), "old\n");
  writeFileSync(file(".env"), "private-fixture\n");
  symlinkSync(".env", file("alias"));
  checkBridge();
  checkLaunch();
} finally {
  rmSync(root, { recursive: true, force: true });
}
