import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configuredClaudeCodeModel, parseTeamYamlContent, resolvePreferredRuntime } from "../index.js";
import { selectLauncher, selectRun } from "../cli/launcher.js";

const base = "name: demo\ndescription: Demo\nobjective: Demo\nagents: []\n";

test("team and mode accept flat runtime and claudecode_model keys and reject invalid values", () => {
  const team = parseTeamYamlContent(`${base}runtime: claudecode\nclaudecode_model: claude-team\ndeploy_modes:\n  - id: a\n    label: A\n    runtime: pi\n  - id: b\n    label: B\n    claudecode_model: claude-mode\n`);
  assert.equal(team.runtime, "claudecode"); assert.equal(team.claudecode_model, "claude-team");
  assert.equal(team.deploy_modes![0]!.runtime, "pi"); assert.equal(team.deploy_modes![1]!.claudecode_model, "claude-mode");
  const plain = parseTeamYamlContent(base);
  assert.equal(Object.hasOwn(plain, "runtime"), false); assert.equal(Object.hasOwn(plain, "claudecode_model"), false);
  assert.throws(() => parseTeamYamlContent(`${base}runtime: opencode\n`), /team\.runtime must be pi or claudecode/);
  assert.throws(() => parseTeamYamlContent(`${base}deploy_modes:\n  - id: a\n    label: A\n    runtime: 5\n`), /deploy_modes\[0\]\.runtime/);
  assert.throws(() => parseTeamYamlContent(`${base}claudecode_model: "two words"\n`), /claudecode_model/);
  assert.throws(() => parseTeamYamlContent(`${base}runtimes:\n  pi: {}\n`), /no longer supported/);
});

test("preferred runtime: explicit, then mode, team, platform config, then pi", () => {
  assert.deepEqual(resolvePreferredRuntime({}), { runtime: "pi", source: "default" });
  assert.deepEqual(resolvePreferredRuntime({ configDefault: "claudecode" }), { runtime: "claudecode", source: "config" });
  assert.deepEqual(resolvePreferredRuntime({ team: { runtime: "claudecode" }, configDefault: "pi" }), { runtime: "claudecode", source: "team" });
  assert.deepEqual(resolvePreferredRuntime({ team: { runtime: "claudecode" }, mode: { runtime: "pi" } }), { runtime: "pi", source: "mode" });
  assert.deepEqual(resolvePreferredRuntime({ requested: "claudecode", team: { runtime: "pi" } }), { runtime: "claudecode", source: "cli" });
  assert.throws(() => resolvePreferredRuntime({ requested: "opencode" }), /retired/);
  assert.deepEqual(configuredClaudeCodeModel({ claudecode_model: "t" }, { claudecode_model: "m" }), { model: "m", source: "mode" });
  assert.deepEqual(configuredClaudeCodeModel({ claudecode_model: "t" }, {}), { model: "t", source: "team" });
  assert.equal(configuredClaudeCodeModel({}, undefined), undefined);
});

test("pa launcher selects ppa or cpa from team, mode, config and --runtime, and strips --runtime", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-launcher-"));
  const saved = { ...process.env };
  try {
    const teams = join(root, "teams"), config = join(root, "config"); mkdirSync(teams); mkdirSync(config);
    writeFileSync(join(teams, "claude-team.yaml"), `${base.replace("demo", "claude-team")}runtime: claudecode\ndefault_mode: a\ndeploy_modes:\n  - id: a\n    label: A\n  - id: b\n    label: B\n    runtime: pi\n`);
    writeFileSync(join(teams, "plain.yaml"), base.replace("demo", "plain"));
    writeFileSync(join(config, "config.yaml"), "repos: {}\n");
    process.env["PA_PLATFORM_TEAMS"] = teams; process.env["PA_PLATFORM_CONFIG"] = config;
    const pick = (args: string[], env = {}) => { const s = selectLauncher(args, env); return [s.runtime, s.source, s.binary, s.args.join(" ")]; };
    assert.deepEqual(pick(["deploy", "claude-team", "--ticket", "X-1"]), ["claudecode", "team", "cpa", "deploy claude-team --ticket X-1"]);
    assert.deepEqual(pick(["deploy", "--mode", "b", "claude-team"]), ["pi", "mode", "ppa", "deploy --mode b claude-team"]);
    assert.deepEqual(pick(["deploy", "claude-team", "--runtime", "pi", "--dry-run"]), ["pi", "cli", "ppa", "deploy claude-team --dry-run"]);
    assert.deepEqual(pick(["deploy", "plain", "--runtime=claudecode"], { PA_CPA_BIN: "/opt/cpa" }), ["claudecode", "cli", "/opt/cpa", "deploy plain"]);
    assert.deepEqual(pick(["deploy", "plain"]), ["pi", "default", "ppa", "deploy plain"]);
    assert.deepEqual(pick(["ticket", "list"]), ["pi", "default", "ppa", "ticket list"]);
    writeFileSync(join(config, "config.yaml"), "repos: {}\ndefaults:\n  runtime: claudecode\n");
    assert.deepEqual(pick(["deploy", "plain"]), ["claudecode", "config", "cpa", "deploy plain"]);
    for (const child of ["pi", "claudecode", "codex"]) {
      const args = ["delegate", "--runtime", child, "--headless", "--json"];
      assert.deepEqual(pick(args), ["claudecode", "config", "cpa", args.join(" ")]);
    }
    assert.throws(() => selectLauncher(["deploy", "plain", "--runtime", "codex"]));
    assert.deepEqual(pick(["status"]), ["claudecode", "config", "cpa", "status"]);
    assert.throws(() => selectLauncher(["deploy", "missing-team"]), /Team not found/);
    assert.throws(() => selectLauncher(["deploy", "plain", "--runtime", "droid"]), /retired/);
  } finally { process.env = saved; rmSync(root, { recursive: true, force: true }); }
});

test("pa run routes to the runtime's launcher and names a runtime it does not know", () => {
  assert.deepEqual(selectRun(["run", "--ticket", "PAP-1"], {}), { binary: "cpa", args: ["run", "--ticket", "PAP-1"] });
  assert.deepEqual(selectRun(["run", "claude", "--team", "builder"], { PA_CPA_BIN: "/opt/cpa" }), { binary: "/opt/cpa", args: ["run", "--team", "builder"] });
  assert.deepEqual(selectRun(["run", "pi", "--ticket", "PAP-1"], { PA_PPA_BIN: "/opt/ppa" }), { binary: "/opt/ppa", args: ["run", "--ticket", "PAP-1"] });
  const passthrough = ["--", "--runtime", "fixture", "prompt with spaces and $literal"];
  for (const [selector, binary, otherDefault] of [["pi", "ppa", "claudecode"], ["claude", "cpa", "pi"]] as const) {
    assert.deepEqual(selectRun(["run", selector, "--objective", "Read this repo", ...passthrough], {}, otherDefault),
      { binary, args: ["run", "--objective", "Read this repo", ...passthrough] });
  }
  // Without a runtime word the configured default decides; Claude Code when none is set.
  assert.deepEqual(selectRun(["run", "--dry-run"], {}, "pi"), { binary: "ppa", args: ["run", "--dry-run"] });
  assert.deepEqual(selectRun(["run", "help"], {}, "pi"), { binary: "ppa", args: ["run", "help"] });
  assert.deepEqual(selectRun(["run"], {}, "claudecode"), { binary: "cpa", args: ["run"] });
  assert.match((selectRun(["run", "gemini"], {}) as { error: string }).error, /pa run pi, pa run claude or pa run codex/);
});

test("Codex is explicit and tracked only", () => {
  assert.deepEqual(selectRun(["run", "codex", "--auto"], { PA_CXPA_BIN: "/opt/cxpa" }, "pi"),
    { binary: "/opt/cxpa", args: ["run", "--auto"] });
  assert.deepEqual(selectRun(["run"], {}, "codex"), { binary: "cpa", args: ["run"] });
  assert.throws(() => resolvePreferredRuntime({ requested: "codex" }));
});
