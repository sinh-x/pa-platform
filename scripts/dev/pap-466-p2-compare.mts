// Explicit offline P2 comparator. Independent expectations are P1's test inputs,
// not a second loader used by PA. No production launcher or evaluator runs here.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bindHooks, closureFiles } from "../../packages/pa-core/src/tracked-hooks/release.js";
import { openTrackedSelection } from "../../packages/pa-core/src/deploy/tracked-selection/index.js";
import { runTrackedSession, type TrackedLaunch, type TrackedRuntime } from "../../packages/pa-core/src/deploy/tracked-run.js";
import { hosts, hookRules, launches, modeRules, selection as shouldSelect } from "../../packages/pa-core/src/__tests__/fixtures/pap-466/expectations.js";
import { sha } from "../../packages/pa-core/src/deploy/tracked-selection/source.js";

const expectedPAPC = "429263761c6abd8e4c5f9c6d7590cb4db4bd1a5c";
const [configArg, ...rest] = process.argv.slice(2);
assert.ok(configArg && !rest.length, "Pass the exact PAPC checkout explicitly");
const config = realpathSync(configArg);
const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, maxBuffer: 32 * 1024 ** 2 });
assert.equal(git(config, "rev-parse", "--show-toplevel").toString().trim(), config);
assert.equal(git(config, "rev-parse", "HEAD").toString().trim(), expectedPAPC);
assert.equal(git(config, "status", "--porcelain").length, 0);
const scratch = mkdtempSync(join(realpathSync(tmpdir()), "pap-466-p2-"));
try {
  const root = join(scratch, "papc"), work = join(scratch, "work"), hookRoot = join(scratch, "hook-release");
  for (const directory of [root, work, hookRoot, join(scratch, "config")]) mkdirSync(directory);
  execFileSync("tar", ["-x", "-C", root], { input: git(config, "archive", expectedPAPC) });
  Object.assign(process.env, { PA_PLATFORM_HOME: root, PA_PLATFORM_CONFIG: join(scratch, "config"), PA_PLATFORM_TEAMS: join(root, "teams"), PA_PLATFORM_SKILLS: join(root, "skills/global"),
    PA_PLATFORM_DATA: join(scratch, "data"), PA_AI_USAGE_HOME: join(scratch, "ai-usage"), PA_REGISTRY_DB: join(scratch, "data", "registry.sqlite"), NO_COLOR: "1" });
  const files = git(config, "ls-tree", "-r", "--name-only", expectedPAPC).toString().trim().split("\n");
  const pins = Object.fromEntries(files.filter(path => /^(?:launch-.*\.yaml|teams\/.*\.yaml|docs\/workflow\/reviewer\/.*-objective\.md)$/.test(path))
    .map(path => [path, sha(readFileSync(join(root, path)))]));
  const hookPins = Object.fromEntries(closureFiles.map((name, index) => {
    const destination = join(hookRoot, name);
    mkdirSync(dirname(destination), { recursive: true });
    // No evaluator is imported or invoked; stubs only keep the closure test inert.
    const bytes = index ? Buffer.from("// inert release fixture\n") : readFileSync(join(root, name));
    writeFileSync(destination, bytes);
    return [name, sha(bytes)];
  }));
  let gateSeen: string | undefined;
  const owner = { root, pins, generation: "offline-p2", eligible: () => true,
    admit(gate: string) { gateSeen = gate; return true; }, delivery: () => ({ references: true, idleRole: "passive" as const }) };
  const rows = [];
  let launchCount = 0;
  for (const [id, rule] of Object.entries(modeRules)) for (const host of hosts) for (const kind of launches) for (const variant of ["explicit", ...("default" in rule && rule.default ? ["default-mode"] : []), ...(id === "rogue-one/rogue-one" ? ["implicit-team"] : [])]) {
    const [team, mode] = id.split("/") as [string, string];
    const headless = kind === "headless";
    const excluded = (rule.launch !== "both" && rule.launch !== kind) || ("excludeHosts" in rule && (rule.excludeHosts as readonly string[]).includes(host));
    const held = "holdHosts" in rule && (rule.holdHosts as readonly string[]).includes(host);
    const cli = { pi: "ppa", claudecode: "cpa", codex: "cxpa" }[host];
    const model = { pi: "openai-codex/gpt-6.3-astra", claudecode: "opus", codex: "gpt-5.4" }[host];
    let prepared: TrackedLaunch | undefined;
    const stderr: string[] = [];
    const runtime: TrackedRuntime = { runtime: host, cli, label: cli, defaultModel: "inert", sessionFileName: "identity", effort: { binary: process.execPath },
      command(launch) { prepared = launch; return { binary: "inert-fixture", args: [], env: { PA_CODEX_LAUNCH: launch.sessionId } }; } };
    gateSeen = undefined;
    const start = launchCount;
    const code = await runTrackedSession([...(variant === "implicit-team" ? [] : ["--team", team]), ...(variant === "explicit" ? ["--mode", mode] : []), "--model", model, "--ticket", "FIX-1", "--objective", "Inspect inert fixture only", ...(headless ? ["--headless"] : [])], runtime, {
      cwd: work, env: { PATH: process.env.PATH, NO_COLOR: "1" }, selectionOwner: owner, runningSessions: () => [],
      io: { stdout() {}, stderr: line => stderr.push(line) },
      run: async () => { launchCount++; return { exitCode: 0 }; }, detach: async () => { launchCount++; return true; },
    });
    const shouldFit = id === "rogue-one/rogue-one";
    const expected = excluded ? "excluded" : held ? "held-owner" : shouldFit ? "inert-dispatch" : "over-ceiling";
    const context = `${id} ${host} ${kind} ${variant}: ${stderr.join(" ")}`;
    assert.equal(code, shouldFit ? 0 : 1, context);
    assert.equal(launchCount - start, shouldFit ? 1 : 0, context);
    let bytes: number | undefined;
    if (excluded) assert.match(stderr.join("\n"), /does not support this launch route/, context);
    else if (held) assert.match(stderr.join("\n"), /could not verify admission/, context);
    else {
      assert.equal(gateSeen, rule.gate, context);
      if (shouldFit) {
        assert.ok(prepared?.compact, context);
        const { record } = prepared.compact.selection;
        bytes = prepared.compact.startup.bytes;
        assert.equal(record.intent.mode, mode);
        assert.equal(record.intent.explicitMode, variant === "explicit");
        assert.equal(record.intent.explicitTeam, variant !== "implicit-team");
        assert.deepEqual(record.resources.map(r => r.id), shouldSelect);
        assert.equal(record.index.workflows.length, 1);
        assert.deepEqual(record.release.duties, []);
      } else {
        const measurement = /exceeds 32,768 UTF-8 bytes \((\d+) bytes measured\)/.exec(stderr.join("\n"));
        assert.ok(measurement && Number(measurement[1]) > 32768, context);
        bytes = Number(measurement[1]);
      }
    }
    // Independently compare exact v2 provider tuple and grouping for each route
    // without turning that selection into registration or enforcement evidence.
    const lease = () => ({ root: hookRoot, generation: "fixture-v2", pins: hookPins, unavailable: new Set<string>(), eligible: () => true, dispose() {} });
    const release = bindHooks(host, headless, {}, true, lease);
    const expectedHooks = hookRules[host].filter(([duty]) => !headless || !["context-view", "startup-observation"].includes(duty));
    assert.deepEqual([...release.hooks.selected].map(([key, value]) => [key, value.adapter, value.provider]),
      expectedHooks.map(([duty, adapter, provider]) => [`${host}.${duty}`, adapter, provider ?? "pa"]));
    assert.deepEqual(release.hooks.resources, [...new Set(expectedHooks.map(([, adapter]) => adapter))]);
    if (prepared?.compact) {
      const reader = openTrackedSelection(owner);
      const selectedTeam = reader.teamConfig(team);
      const selectedMode = selectedTeam.deploy_modes!.find(x => x.id === mode)!;
      const bound = reader.resolve(selectedTeam, selectedMode, prepared.compact.selection.record.intent).bind(release);
      const ref = bound.record.index.workflows[0]!;
      assert.ok(bound.readWorkflow(ref.path, "explicit-ticket-guidance").includes("`" + (host === "codex" ? "pa" : cli) + " ticket show <ID>`"));
      assert.equal(bound.record.release.nativeEffectsVerified, false);
    }
    release.lease?.dispose();
    rows.push({ id, host, kind, variant, expected, bytes, gate: gateSeen, exit: code, inertDispatch: launchCount - start, v2Selected: [...release.hooks.selected.keys()] });
  }
  assert.equal(rows.filter(row => row.variant === "explicit").length, 84);
  assert.equal(rows.filter(row => row.variant !== "explicit").length, 48);
  assert.equal(launchCount, 18);
  assert.equal(git(config, "rev-parse", "HEAD").toString().trim(), expectedPAPC);
  assert.equal(git(config, "status", "--porcelain").length, 0);
  process.stdout.write(JSON.stringify({ papc: expectedPAPC, paBase: git(process.cwd(), "rev-parse", "HEAD").toString().trim(), rows, nativeEffectsObserved: 0 }, null, 2) + "\n");
} finally { rmSync(scratch, { recursive: true, force: true }); }