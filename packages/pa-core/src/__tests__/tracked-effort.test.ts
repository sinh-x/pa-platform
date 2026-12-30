import { writeRogueOne } from "./tracked-launch-fixture.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { bindTrackedExecutable, REASONING_EFFORTS, resolveTrackedEffort, trackedEffortNotStarted } from "../deploy/tracked-effort.js";
import { parseTrackedRunArgs, runTrackedSession, type TrackedRuntime } from "../deploy/tracked-run.js";
import { listTeamConfigs, loadTeamConfig } from "../teams/index.js";
import { parseTeamYamlContent } from "../yaml-parser.js";
import { builderFixture, clearPaEnvironment } from "./builder-session-fixture.js";

clearPaEnvironment();
const empty = { passthrough: [] };
const runtimes = ["pi", "claudecode", "codex"] as const;
const labels = ["Condition", "Source", "Reason", "Correction", "Resume Action"];

function assertDenial(out: string[], reason: RegExp) {
  assert.equal(out.length, 1);
  const message = out.pop()!;
  assert.match(message, /^Session did not start\./);
  assert.match(message, reason);
  assert.ok(`${message}\n`.length <= 2_000);
  assert.doesNotMatch(message, /secret-marker|\x1b/);
  for (const label of labels) assert.equal(message.split(`${label}:`).length, 2);
}

test("ordinary YAML retains all five values only for the tracked reader; deleting the key restores inheritance", () => {
  const f = builderFixture();
  try {
    const dir = join(f.dir, "teams");
    mkdirSync(dir);
    const file = join(dir, "effort.yaml");
    const baseline = "name: effort\nobjective: Preserve the model\nagents: []\ndefault_mode: analyze\n";
    const yaml = (team?: string, mode?: string) => baseline + (team ? `reasoning_effort: ${team}\n` : "") +
      `deploy_modes:\n- id: analyze\n  label: Analyze\n  provider: openai\n  model: unchanged\n${mode ? `  reasoning_effort: ${mode}\n` : ""}` +
      "- id: inspect\n  solo: true\n";
    writeFileSync(file, yaml());
    const prior = listTeamConfigs(dir);
    const nontracked = loadTeamConfig("effort", dir);
    for (const level of REASONING_EFFORTS) {
      const content = yaml(level, level);
      writeFileSync(file, content);
      const team = loadTeamConfig("effort", dir, "tracked");
      const [analyze, inspect] = team.deploy_modes!;
      assert.equal(analyze!.model, "unchanged");
      assert.equal(inspect!.solo, true);
      for (const runtime of runtimes) {
        assert.deepEqual(resolveTrackedEffort(runtime, empty, {}, team, analyze), { effort: { level, source: "mode" } });
        assert.deepEqual(resolveTrackedEffort(runtime, empty, {}, team, inspect), { effort: { level, source: "team" } });
        const parsed = parseTrackedRunArgs([`--effort=${level}`], { cli: "fixture", runtime });
        assert.ok("dryRun" in parsed && parsed.effort === level);
      }
      assert.deepEqual(listTeamConfigs(dir), prior);
      assert.deepEqual(loadTeamConfig("effort", dir), nontracked);
      assert.equal(readFileSync(file, "utf8"), content);
    }
    for (const value of ["null", '""', "[high]", "42", "High", "ultra"]) {
      writeFileSync(file, yaml("medium", value));
      const team = loadTeamConfig("effort", dir, "tracked");
      assert.deepEqual(resolveTrackedEffort("pi", empty, {}, team, team.deploy_modes![0]), { issue: "mode" });
      assert.deepEqual(resolveTrackedEffort("pi", { ...empty, effort: "low" }, {}, team, team.deploy_modes![0]), { effort: { level: "low", source: "launch override" } });
      assert.deepEqual(resolveTrackedEffort("pi", empty, {}, team, team.deploy_modes![1]), { effort: { level: "medium", source: "team" } });
      writeFileSync(file, yaml(value, "high"));
      const corruptTeam = loadTeamConfig("effort", dir, "tracked");
      assert.deepEqual(resolveTrackedEffort("pi", empty, {}, corruptTeam, corruptTeam.deploy_modes![0]), { effort: { level: "high", source: "mode" } });
      assert.deepEqual(resolveTrackedEffort("pi", empty, {}, corruptTeam), { issue: "team" });
      assert.deepEqual(loadTeamConfig("effort", dir), nontracked);
      assert.deepEqual(listTeamConfigs(dir), prior);
    }
    for (const value of ["medium", undefined]) {
      writeFileSync(file, yaml(value));
      const cleared = loadTeamConfig("effort", dir, "tracked");
      assert.ok(!Object.hasOwn(cleared.deploy_modes![0]!, "reasoning_effort"));
      assert.deepEqual(resolveTrackedEffort("pi", empty, {}, cleared, cleared.deploy_modes![0]), value ? { effort: { level: value, source: "team" } } : {});
    }
  } finally { f.cleanup(); }
});

test("configured pairs resolve model and effort independently on all tracked routes before allocation", async () => {
  const f = builderFixture();
  try {
    const external = join(f.dir, "home/config.yaml"), local = join(f.dir, "config/config.yaml");
    for (const runtime of runtimes) {
      const model = runtime === "pi" ? "openai-codex/chosen" : "chosen";
      const prefs = `defaults:\n  require_tracked_pair: true\n  ${runtime}_model: ${model}\n`;
      const io = { stdout: (_: string) => {}, stderr: (line: string) => errors.push(line) };
      const errors: string[] = [], observed: unknown[] = [];
      const adapter: TrackedRuntime = { runtime, cli: "fixture", label: runtime, defaultModel: "unused", sessionFileName: "id",
        effort: { binary: process.execPath }, command(launch) {
          observed.push([launch.request.model, launch.effort?.level, launch.effort?.source]);
          return { binary: process.execPath, args: [] };
        } };
      const run = (...args: string[]) => runTrackedSession(["--dry-run", ...args], adapter, { io, cwd: f.repo, run: assert.fail });
      writeFileSync(local, "{}\n");
      writeFileSync(external, prefs);
      assert.equal(await run(), 1); assert.match(errors.pop()!, new RegExp(`defaults.${runtime}_reasoning_effort`));
      writeFileSync(external, prefs + `  ${runtime}_reasoning_effort: medium\n`);
      assert.equal(await run(), 0); assert.deepEqual(observed.pop(), ["chosen", "medium", "runtime default"]);
      writeFileSync(local, `defaults: {${runtime}_reasoning_effort: high}`);
      assert.equal(await run(), 0); assert.deepEqual(observed.pop(), ["chosen", "high", "runtime default"]);
      assert.equal(await run("--model", "other"), 0); assert.deepEqual(observed.pop(), ["other", "high", "runtime default"]);
      assert.equal(await run("--effort", "low"), 0); assert.deepEqual(observed.pop(), ["chosen", "low", "launch override"]);
      writeFileSync(local, `defaults: {${runtime}_reasoning_effort: null}`);
      assert.equal(await run(), 1); assertDenial(errors, /configured default effort is invalid/);
      writeFileSync(external, "defaults: {require_tracked_pair: true}\n");
      assert.equal(await run("--effort", "low"), 1); assert.match(errors.pop()!, new RegExp(`defaults.${runtime}_model`));
      assert.deepEqual(errors, []); assert.deepEqual(observed, []);
    }
  } finally { f.cleanup(); }
});

test("strict document profiles keep rejecting unlisted keys at both scopes", () => {
  const strict = `name: analysis-lab
agents: []
deploy_modes:
 - id: report
   label: Report
   objective: docs/report.md
   document_profile: pa-readonly-document/v1
   capability_policy: {version: pa-mode-capabilities/v1, allow: []}
`;
  for (const policy of [undefined, "tracked"] as const) {
    assert.equal(parseTeamYamlContent(strict, policy).deploy_modes![0]!.id, "report");
    for (const text of [`reasoning_effort: low\n${strict}`, `${strict}   reasoning_effort: low\n`]) {
      assert.throws(() => parseTeamYamlContent(text, policy), /CAPABILITY_POLICY_INVALID/);
    }
    assert.throws(() => parseTeamYamlContent("name: sample\ndeploy_modes: [null]", policy), /must be a mapping/);
  }
});

test("effort diagnostics on returned and thrown failures are safe and precede checkout, record and spawn", async () => {
  const f = builderFixture();
  try {
    const messages: string[] = [];
    const output = { stdout: assert.fail, stderr: (line: string) => messages.push(line) };
    const witness = { cwd: f.repo, io: output, run: assert.fail, detach: assert.fail, runningSessions: assert.fail, worktree: { git: assert.fail } };
    let inspections = 0;
    const hostile = new Proxy(new Error("secret-marker"), { get() { inspections++; throw Error(); }, getPrototypeOf() { inspections++; throw Error(); } });
    const bounded = "\u001b[0m\nCondition: secret-marker";
    for (const runtime of runtimes) {
      const adapter: TrackedRuntime = { runtime, cli: "fixture", label: runtime, defaultModel: "fixture", sessionFileName: "id", command: assert.fail,
        effort: { binary: process.execPath }, preflight: assert.fail };
      for (const [args, reason] of [
        [["--effort"], /needs a level/], [["--effort="], /needs a level/], [["--effort", "--"], /needs a level/],
        [["--effort=low", "--effort", "low"], /more than once/],
        ...[1999, 2000, 2001, 12000].map(length => [["--effort=" + bounded.padEnd(length, "🧪")], /not a supported level/] as const),
      ] as const) {
        assert.equal(await runTrackedSession(args, adapter, witness), 1);
        assertDenial(messages, reason);
      }
      const args = ["--model", "chosen", "--effort", "high", "--ticket-worktree", "--ticket", "PAP-449"];
      for (const [preflight, reason] of [[() => ({ effortIssue: "evidence" as const }), /could not complete/], [() => { throw hostile; }, /could not complete/]] as const) {
        assert.equal(await runTrackedSession(args, { ...adapter, preflight }, witness), 1);
        assertDenial(messages, reason);
      }
      assert.equal(await runTrackedSession(args, { ...adapter, effort: { binary: process.execPath, evidence: () => { throw hostile; } } }, witness), 1);
      assertDenial(messages, /could not complete/);
    }
    assert.equal(existsSync(join(f.dir, "ai-usage", "deployments")), false);
    assert.equal(existsSync(process.env.PA_REGISTRY_DB!), false);
    assert.equal(inspections, 0);
    assert.ok(trackedEffortNotStarted("pi", "unsupported", bounded.padEnd(2001, "x") as never).length <= 2000);
    assert.doesNotMatch(trackedEffortNotStarted("pi", "unsupported", bounded as never), /secret-marker/);
  } finally { f.cleanup(); }
});

test("executable binding uses the launch cwd or a path stable across worktrees", () => {
  const f = builderFixture();
  try {
    for (const dir of [f.repo, f.checkout]) {
      mkdirSync(join(dir, "bin"));
      writeFileSync(join(dir, "bin", "fixture"), dir, { mode: 0o700 });
    }
    const binary = "fixture";
    const relative = { PATH: `bin:${join(f.repo, "bin")}` };
    const absolute = { PATH: `${join(f.repo, "bin")}:bin` };
    const first = bindTrackedExecutable(binary, f.repo, relative, false);
    const second = bindTrackedExecutable(binary, f.checkout, relative, false);
    assert.equal(first?.path, join(f.repo, "bin", binary));
    assert.equal(second?.path, join(f.checkout, "bin", binary));
    assert.notEqual(first?.stamp, second?.stamp);
    assert.equal(bindTrackedExecutable(binary, f.repo, relative, true), undefined);
    assert.equal(bindTrackedExecutable("./bin/fixture", f.repo, absolute, true), undefined);
    assert.deepEqual(bindTrackedExecutable(binary, f.checkout, absolute, true), first);
    assert.deepEqual(bindTrackedExecutable(first!.path, f.checkout, {}, true), first);
    symlinkSync(join(f.checkout, "bin"), join(f.repo, "linked"));
    assert.deepEqual(bindTrackedExecutable(`${f.repo}/linked/../bin/fixture`, f.repo, {}, true), second);
  } finally { f.cleanup(); }
});

test("PAP-466 omitted and explicit team resolve the same model and effort before overrides", async () => {
  const f = builderFixture();
  try {
    for (const [runtime, expected] of [["pi", "gpt-6.3-astra"], ["claudecode", "claude-opus-5-6"], ["codex", "codex-fixture"]] as const) {
      const seen: unknown[] = [];
      const adapter: TrackedRuntime = { runtime, cli: "fixture", label: runtime, defaultModel: "unused",
        effort: { binary: process.execPath }, sessionFileName: "id", command(launch) {
          seen.push([launch.request.model, launch.effort?.level, launch.effort?.source]);
          return { binary: process.execPath, args: [] };
        } };
      for (const modeLevel of [undefined, "high"]) {
        writeRogueOne(join(f.dir, "home"), { reasoning_effort: "medium", deploy_modes: [
          { id: "rogue-one", pi_model: "openai-codex/gpt-6.3-astra", claudecode_model: "claude-opus-5-6",
            codex_model: "codex-fixture", reasoning_effort: modeLevel },
        ] });
        for (const selection of [[], ["--team", "rogue-one"]]) {
          for (const override of [[], ["--model", "chosen", "--effort", "low"]]) {
            assert.equal(await runTrackedSession(["--dry-run", ...selection, ...override], adapter, {
              cwd: f.repo, io: { stdout() {}, stderr: assert.fail }, run: assert.fail,
            }), 0);
            assert.deepEqual(seen.pop(), override.length ? ["chosen", "low", "launch override"]
              : [expected, modeLevel ?? "medium", modeLevel ? "mode" : "team"]);
          }
        }
      }
    }
  } finally { f.cleanup(); }
});
