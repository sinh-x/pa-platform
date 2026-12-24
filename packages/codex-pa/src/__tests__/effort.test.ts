import { writeRogueOne } from "../../../pa-core/src/__tests__/tracked-launch-fixture.js";
import { fixtureOwner } from "../../../pa-core/src/__tests__/tracked-hooks-owner.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { closeDb, getDeploymentEvents, queryDeploymentStatus, type TrackedEffortEvidenceReader } from "@pa-platform/pa-core";
import { codexRuntime, runTrackedCodex } from "../run.js";

const effortArg = (level: string) => `model_reasoning_effort="${level}"`;
const levels = ["low", "medium", "high", "xhigh", "max"] as const;
const stable: TrackedEffortEvidenceReader = ({ executable }) => ({ executable, defaultModel: { withoutEffort: "native", withEffort: "native" } });

function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "pa-codex-effort-"));
  const previous = process.env;
  t.after(() => { closeDb(); process.env = previous; rmSync(root, { recursive: true, force: true }); });
  const binary = join(root, "codex"), witness = join(root, "probes");
  const env = process.env = { PATH: previous.PATH, HOME: root, NO_COLOR: "1", PA_PLATFORM_HOME: root, PA_PLATFORM_CONFIG: root,
    PA_AI_USAGE_HOME: root, PA_REGISTRY_DB: join(root, "registry.db"), PA_CXPA_CODEX_BIN: binary };
  const help = (path: string, config = true) => writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$0 $*" >> "$HOME/probes"\n` +
    `printf '%s\\n' --approve-for-me --no-daemon --json${config ? " '  -c, --config <key=value>'" : ""}\n`, { mode: 0o700 });
  writeRogueOne(root);
  help(binary);
  const stdout: string[] = [], stderr: string[] = [];
  const deps = { releaseOwner: fixtureOwner(root), cwd: root, env, io: { stdout: (line: string) => stdout.push(line), stderr: (line: string) => stderr.push(line) } };
  return { root, env, binary, help, witness, stdout, stderr, deps };
}

test("Codex previews and interactive launches keep the independent model and emit one fixed effort assignment", async t => {
  const f = fixture(t);
  const dir = join(f.root, "teams");
  mkdirSync(dir, { recursive: true });
  const team = join(dir, "effort.yaml");
  const config = "name: effort\nobjective: Fixture\ncodex_model: fixed\nreasoning_effort: medium\ndefault_mode: analyze\ndeploy_modes:\n- id: analyze\n  reasoning_effort: high\n- id: inspect\n";
  writeFileSync(team, config);
  const args = ["--team", "effort"];
  for (const [tail, level, source] of [[[], "high", "mode"], [["--mode", "analyze"], "high", "mode"], [["--mode", "inspect"], "medium", "team"],
    [["--effort=low"], "low", "launch override"], [[], "high", "mode"]] as const) {
    assert.equal(await runTrackedCodex([...args, ...tail, "--dry-run"], { ...f.deps, run: assert.fail, detach: assert.fail }), 0);
    assert.ok(f.stdout.at(-1)!.includes(`--model fixed -c ${effortArg(level)}`));
    assert.ok(f.stdout.at(-1)!.includes(`Requested effort: ${level} (${source})`));
  }
  assert.ok(!existsSync(f.witness) && !existsSync(f.env.PA_REGISTRY_DB!));
  for (const level of levels) {
    assert.equal(await runTrackedCodex([...args, "--effort", level, "--", "--no-alt-screen"], { ...f.deps, run: async (path, argv, { env }) => {
      assert.equal(path, f.binary);
      assert.deepEqual(argv.slice(0, -1), ["--approve-for-me", "--no-daemon", "--model", "fixed", "-c", effortArg(level), "--no-alt-screen"]);
      assert.match(argv.at(-1)!, /^Read the PA primer/);
      assert.equal(env.PA_MODEL, "fixed");
      assert.equal(env.PA_THINKING, undefined);
      assert.match(readFileSync(join(env.PA_DEPLOYMENT_DIR!, "primer.md"), "utf8"), /Runtime acceptance and effective effort are unverified/);
      assert.equal(getDeploymentEvents(env.PA_DEPLOYMENT_ID!)[0]?.models?.team, "fixed");
      return { exitCode: 0 };
    } }), 0);
  }
  assert.equal(await runTrackedCodex([], { ...f.deps, run: async (path, argv) => {
    assert.equal(path, f.binary);
    assert.match(argv.at(-1)!, /Wait for the user/);
    assert.deepEqual(argv.slice(0, -1), ["--approve-for-me", "--no-daemon"]);
    return { exitCode: 0 };
  } }), 0);
  assert.equal(readFileSync(team, "utf8"), config);
});

test("the existing interactive footer and the effort override coexist without granting native config passthrough", async t => {
  const f = fixture(t);
  const env = { ...f.env, PA_RUN_CONTEXT: "1" };
  writeFileSync(f.binary, `#!/bin/sh
if [ "$1" = '-c' ]; then
  printf '%s\\n' 'tui_extensions_statusline fixture true'
else
  printf '%s\\n' --approve-for-me --no-daemon '  -c, --config <key=value>'
fi
`, { mode: 0o700 });
  const args = ["--effort=high", "--model=chosen"];
  assert.equal(await runTrackedCodex([...args, "--", "-c", "model_reasoning_effort=low"], { ...f.deps, env, run: assert.fail }), 1);
  assert.ok(!existsSync(f.env.PA_REGISTRY_DB!));
  assert.equal(await runTrackedCodex(args, { ...f.deps, env, run: async (binary, argv) => {
    assert.equal(binary, f.binary);
    const config = argv.flatMap((arg, i) => arg === "-c" ? [argv[i + 1]!] : []);
    assert.equal(config.length, 3);
    assert.equal(config[0], effortArg("high"));
    assert.match(config[1]!, /^mcp_servers\.pa-task-status=/);
    assert.match(config[2]!, /^tui\.status_line_provider=/);
    return { exitCode: 0 };
  } }), 0);
});

test("each headless shape is independently bound, validated and single-use; legacy no-effort shapes still validate", async t => {
  const f = fixture(t);
  const base = ["--headless", "--objective", "fixture"];
  for (const [model, effort] of [[null, null], ["chosen", null], [null, "high"], ...levels.map(level => ["chosen", level] as const)] as const) {
    let handoff: NodeJS.ProcessEnv = {};
    const chosen = [...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : [])];
    assert.equal(await runTrackedCodex([...base, ...chosen, "--dry-run"], { ...f.deps, effortEvidence: stable, run: assert.fail, detach: assert.fail }), 0);
    const control = [...(model ? ["--model", model] : []), ...(effort ? ["-c", effortArg(effort)] : [])];
    assert.ok(f.stdout.at(-1)!.includes(["codex", "exec", "--approve-for-me", "--json", ...control].join(" ")));
    assert.equal(await runTrackedCodex([...base, ...chosen], { ...f.deps, effortEvidence: stable, detach: async opts => {
      handoff = { ...opts.env, PA_RUN_HEADLESS_SUPERVISOR: opts.deploymentId };
      if (effort === "low") throw Error("lost fixture reply");
      return true;
    }, run: assert.fail }), effort === "low" ? 1 : 0, f.stderr.join("\n"));
    const id = handoff.PA_DEPLOYMENT_ID!;
    if (effort === "low") {
      assert.match(f.stderr.at(-1)!, /background start is uncertain/);
      assert.equal(queryDeploymentStatus(id)?.status, "running");
      assert.equal(await runTrackedCodex([...base, ...chosen], { ...f.deps, detach: assert.fail, run: assert.fail }), 1);
      assert.match(f.stderr.at(-1)!, /Another session is recorded/);
    }
    const data = JSON.parse(readFileSync(join(handoff.PA_DEPLOYMENT_DIR!, "headless-launch.json"), "utf8"));
    assert.equal(data.version, 2);
    assert.deepEqual(data.selection, { model, effort, executableStamp: effort ? data.selection.executableStamp : null });
    assert.deepEqual(data.args.slice(0, -1), ["exec", "--approve-for-me", "--json", ...control]);
    const validate = codexRuntime(f.env).background!.validate;
    const prefix = data.args.slice(0, 3), prompt = data.args.at(-1);
    assert.equal(validate(f.binary, data.args, handoff, data.selection), true);
    assert.equal(validate("/other/codex", data.args, handoff, data.selection), false);
    for (const alternate of ["none", "low", "max"]) {
      if (alternate === (effort ?? "none")) continue;
      const altered = [...prefix, ...(model ? ["--model", model] : []), ...(alternate === "none" ? [] : ["-c", effortArg(alternate)]), prompt];
      assert.equal(validate(f.binary, altered, handoff, data.selection), false);
    }
    const differentModel = [...prefix, ...(model ? [] : ["--model", "other"]), ...(effort ? ["-c", effortArg(effort)] : []), prompt];
    assert.equal(validate(f.binary, differentModel, handoff, data.selection), false);
    if (model && effort) assert.equal(validate(f.binary, [...prefix, ...control.slice(2), ...control.slice(0, 2), prompt], handoff, data.selection), false);
    if (!effort) assert.equal(validate(f.binary, data.args, handoff), true);
    if (effort) {
      assert.equal(validate(f.binary, data.args, handoff), false);
      assert.equal(validate(f.binary, data.args, handoff, { ...data.selection, executableStamp: "older build" }), false);
    }
    assert.equal(validate(f.binary, data.args, handoff, { ...data.selection, effort: "ultra" }), false);
    if (effort === "max") {
      const changed = { ...data, selection: { ...data.selection, effort: "xhigh" }, args: data.args.map((arg: string) => arg === effortArg("max") ? effortArg("xhigh") : arg) };
      writeFileSync(join(handoff.PA_DEPLOYMENT_DIR!, "headless-launch.json"), JSON.stringify(changed));
      assert.equal(await runTrackedCodex([], { ...f.deps, env: handoff, run: assert.fail }), 1);
      assert.equal(queryDeploymentStatus(id)?.status, "crashed");
      continue;
    }
    let invokes = 0;
    assert.equal(await runTrackedCodex([], { ...f.deps, env: handoff, run: async (path, argv, { onData }) => {
      invokes++;
      assert.equal(path, f.binary);
      assert.deepEqual(argv, data.args);
      onData!(Buffer.from('{"type":"thread.started","thread_id":"fixture"}\n{"type":"turn.started"}\n{"type":"turn.completed"}\n'));
      return { exitCode: 0 };
    } }), 0);
    assert.equal(invokes, 1);
    assert.equal(queryDeploymentStatus(id)?.status, "partial");
    assert.equal(await runTrackedCodex([], { ...f.deps, env: handoff, run: assert.fail }), 1);
    assert.equal(getDeploymentEvents(id).filter(row => ["crashed", "completed"].includes(row.event)).length, 1);
  }
});

test("Codex needs positive model stability and an exact active capability match before consuming resources", async t => {
  const f = fixture(t);
  const coupled: TrackedEffortEvidenceReader = ({ executable }) => ({ executable, defaultModel: { withoutEffort: "managed", withEffort: "native" } });
  const stale: TrackedEffortEvidenceReader = context => ({ ...stable(context)!, executable: { ...context.executable, stamp: "previous install" } });
  const active: TrackedEffortEvidenceReader = ({ executable }) => ({ executable, model: { id: "chosen", levels: ["low", "medium", "high", "xhigh"] } });
  const needle = ["--ticket-worktree", "--ticket", "PAP-449"];
  const guarded = { ...f.deps, run: assert.fail, detach: assert.fail, worktree: { git: assert.fail } };
  for (const route of [[], ["--headless", "--objective", "fixture"]]) {
    for (const dry of [[], ["--dry-run"]]) {
      for (const effortEvidence of [undefined, coupled, stale]) {
        assert.equal(await runTrackedCodex([...route, ...dry, ...needle, "--effort", "high"], { ...guarded, effortEvidence }), 1);
        assert.match(f.stderr.at(-1)!, /model would stay the same/);
      }
      assert.equal(await runTrackedCodex([...route, ...dry, ...needle, "--effort", "max", "--model", "chosen"], { ...guarded, effortEvidence: active }), 1);
      assert.match(f.stderr.at(-1)!, /does not support max/);
      assert.equal(await runTrackedCodex([...route, ...dry, ...needle, "--effort", "high", "--model", "chosen"], {
        ...guarded, env: { ...f.env, PA_CXPA_CODEX_BIN: "./codex" }, effortEvidence: assert.fail,
      }), 1);
      assert.match(f.stderr.at(-1)!, /stable absolute Codex executable/);
    }
  }
  assert.ok(!existsSync(f.witness) && !existsSync(f.env.PA_REGISTRY_DB!) && !existsSync(join(f.root, "deployments")));
  for (const [level, model, evidence] of [["high", "chosen", active], ["max", "custom", active], ["high", "chosen", coupled]] as const) {
    assert.equal(await runTrackedCodex(["--effort", level, "--model", model], { ...f.deps, effortEvidence: evidence, run: async (path, argv) => {
      assert.equal(path, f.binary);
      assert.match(argv.at(-1)!, /Wait for the user/);
      assert.deepEqual(argv.slice(0, -1), ["--approve-for-me", "--no-daemon", "--model", model, "-c", effortArg(level)]);
      return { exitCode: 0 };
    } }), 0);
  }
});

function assertFailedProbe(f: ReturnType<typeof fixture>) {
  const id = /recorded (d-[a-f0-9]{6}) as failed/.exec(f.stderr.at(-1)!)?.[1];
  assert.ok(id, f.stderr.at(-1));
  assert.equal(queryDeploymentStatus(id)?.status, "failed");
  assert.deepEqual(getDeploymentEvents(id).map(row => row.event), ["started", "completed"]);
  assert.ok(existsSync(join(f.root, "deployments", id, "primer.md")));
}

test("an inconclusive Codex effort help probe times out and retains the failed deployment", async t => {
  const f = fixture(t);
  writeFileSync(f.binary, "#!/bin/sh\nexec sleep 20\n", { mode: 0o700 });
  const started = Date.now();
  assert.equal(await runTrackedCodex(["--headless", "--objective", "fixture", "--model", "chosen", "--effort=high"],
    { ...f.deps, run: assert.fail, detach: assert.fail }), 1);
  assert.ok(Date.now() - started < 15_000);
  assert.match(f.stderr.at(-1)!, /could not verify that this Codex executable accepts a reasoning effort override/);
  assertFailedProbe(f);
});

test("only real Codex effort launches require the configuration switch in the selected binary's help", async t => {
  const f = fixture(t);
  const other = join(f.root, "other");
  mkdirSync(other);
  const unsupported = join(other, "codex");
  f.help(unsupported, false);
  const deps = { ...f.deps, cwd: other, env: { ...f.env, PA_CXPA_CODEX_BIN: "./codex" } };
  for (const route of [[], ["--headless", "--objective", "fixture"]]) {
    const args = [...route, "--model", "chosen", "--effort", "high"];
    assert.equal(await runTrackedCodex([...args, "--dry-run"], { ...deps, run: assert.fail, detach: assert.fail }), 0);
    assert.equal(await runTrackedCodex(args, { ...deps, run: assert.fail, detach: assert.fail }), 1);
    assert.match(f.stderr.at(-1)!, /could not verify that this Codex executable accepts a reasoning effort override/);
    assertFailedProbe(f);
  }
  assert.deepEqual(readFileSync(f.witness, "utf8").trim().split("\n"), [`${unsupported} --help`, `${unsupported} exec --help`]);
  assert.equal(await runTrackedCodex(["--effort=high", "--model=chosen"], { ...deps, env: f.env, run: async (path, argv, { cwd }) => {
    assert.equal(path, f.binary);
    assert.equal(cwd, other);
    assert.ok(argv.includes(effortArg("high")));
    return { exitCode: 0 };
  } }), 0);
});

test("Codex preview matches startup selection and both probes drop inherited channels", async t => {
  const f = fixture(t);
  const channels = ["PA_TASK_SOCKET", "PA_TASK_OWNER", "PA_HOOK_GENERATION", "PA_HOOK_SOCKET", "PA_HOOK_OWNER", "PA_HOOK_DUTIES"];
  const base = { ...f.env, ...Object.fromEntries(channels.map(key => [key, "outer"])) };
  writeFileSync(f.binary, `#!${process.execPath}
const presence = ${JSON.stringify(channels)}.some(key => key in process.env);
require("node:fs").appendFileSync(process.env.HOME + "/probes", process.argv.at(-1) + " " + presence + "\\n");
console.log("--approve-for-me\\n--no-daemon\\ntui_extensions_statusline stable true\\nhooks stable true");
`, { mode: 0o700 });
  const choices = [undefined, "0", "1"];
  for (const setting of choices) {
    const env = setting ? { ...base, PA_RUN_SESSION_START: setting } : base;
    assert.equal(await runTrackedCodex(["--dry-run"], { ...f.deps, env, run: assert.fail }), 0);
    assert.equal(f.stdout.at(-1)!.match(/hooks\.SessionStart=/g)?.length ?? 0, setting === "0" ? 0 : 1);
  }
  assert.ok(!existsSync(f.witness) && !existsSync(f.env.PA_REGISTRY_DB!));
  for (const setting of choices) {
    const env = setting ? { ...base, PA_RUN_SESSION_START: setting } : base;
    assert.equal(await runTrackedCodex([], { ...f.deps, env, run: async (_, args, opts) => {
      assert.equal(args.filter(arg => arg.startsWith("hooks.SessionStart=")).length, setting === "0" ? 0 : 1);
      assert.ok(opts.env.PA_TASK_SOCKET);
      for (const key of channels) assert.notEqual(opts.env[key], "outer");
      return { exitCode: 0 };
    } }), 0);
  }
  assert.equal(readFileSync(f.witness, "utf8"), "--help false\nlist false\n".repeat(3));
});

test("each Codex probe observes one committed receipt before dispatch in both modes", async t => {
  const f = fixture(t);
  writeFileSync(f.binary, `#!${process.execPath}
const db = new (require("node:sqlite").DatabaseSync)(process.env.PA_REGISTRY_DB, {readOnly:true});
const rows = db.prepare("SELECT d.deployment_id AS id FROM deployments d JOIN tracked_launch_receipts USING(deployment_id) JOIN registry_events e USING(deployment_id) WHERE d.status='running' AND e.event='started'").all();
if (rows.length !== 1) process.exit(1);
require("node:fs").appendFileSync(process.env.HOME + "/probes", rows[0].id + " " + process.argv.at(-1) + "\\n");
console.log("--approve-for-me\\n--no-daemon\\n--json");
`, {mode: 0o700});
  let foreground = "", background = "";
  assert.equal(await runTrackedCodex([], { ...f.deps, run: async (_, __, { env }) => {
    foreground = env.PA_DEPLOYMENT_ID!;
    return { exitCode: 0 };
  } }), 0);
  assert.equal(await runTrackedCodex(["--headless", "--objective", "fixture"], { ...f.deps,
    detach: async opts => { background = opts.deploymentId; return true; }, run: assert.fail }), 0);
  assert.notEqual(foreground, background);
  assert.equal(readFileSync(f.witness, "utf8"), `${foreground} --help\n${foreground} list\n${background} --help\n`);
});
