import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { runTrackedPi } from "../../../pi-pa/src/run.js";
import { runTrackedClaude } from "../../../claudecode-pa/src/run.js";
import { runTrackedCodex } from "../../../codex-pa/src/run.js";
import { selectRun } from "../cli/launcher.js";
import type { TrackedDelivery, TrackedDeliveryOwner } from "../deploy/tracked-delivery.js";
import { dirname, join } from "node:path";
import { closureFiles, type ReleaseOwner } from "../tracked-hooks/release.js";
import test from "node:test";
import { runTrackedSession, type TrackedLaunch, type TrackedRuntime } from "../deploy/tracked-run.js";
import type { TrackedSelectionOwner } from "../deploy/tracked-selection/index.js";
import { sha } from "../deploy/tracked-selection/source.js";
import { enforceTrackedStartup, measureTrackedStartup } from "../primer/tracked-startup.js";
import { getDeploymentsDir } from "../paths.js";
import { writePiForegroundCompletion } from "../registry/index.js";
import { PA_HEADLESS_SUPERVISOR_ENV, queryDeploymentStatus, resumeCompactDelivery } from "@pa-platform/pa-core";
import { initializeTrackedOperationStore, trackedOperationOwner } from "../deploy/tracked-operation.js";
import { fixtureProvider, latch, request } from "./tracked-operation-fixture.js";
import { builderFixture, clearPaEnvironment, git } from "./builder-session-fixture.js";
import { TicketStore } from "../tickets/store.js";
import { readWorktreeBindings } from "../worktree-return/state.js";
import { writeRogueOne } from "./tracked-launch-fixture.js";

clearPaEnvironment();
const runtimeMap = { pi: "ppa", claudecode: "cpa", codex: "cxpa" } as const;
const hosts = Object.keys(runtimeMap) as (keyof typeof runtimeMap)[];
const workflowPath = "docs/ticket.md";
const policyPin = "7bec40d20d52761e05e0426ae7a90c6d11d01892b4dcce57b5254f84e24822a9";
function fixture() {
  const f = builderFixture(), root = join(f.dir, "home"), pins: Record<string, string> = {};
  function file(path: string, content: string | object) {
    const body = typeof content === "string" ? content : JSON.stringify(content);
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
    pins[path] = sha(body);
    return pins[path];
  }
  for (const [team, mode] of [["rogue-one", "rogue-one"], ["fresh-team", "new-mode"]] as const) file(`teams/${team}.yaml`, {
    name: team, objective: `Role for ${team}.`, agents: [{ name: "fixture", role: "No task without the user", instruction: "docs/role.md" }],
    default_mode: mode, deploy_modes: [{ id: mode, global_docs: ["docs/start.md", "docs/later.md"], ...(team === "fresh-team" ? { skills: [{ name: "fixture", "inject-as": "reference" }] } : {}) }],
  });
  const mandatory = (path: string, marker: string) => ({ path, sha256: file(path, marker), provider: "papc-guidance", required: true });
  const instruction = { ...mandatory("docs/task.md", "## Duty\n\nUse the actually exposed `todo` tool. SHARED-DUTY\n"), kind: "instruction", intent: "inline", phase: "startup", section: "Duty", paragraph: 1, adaptation: "task-tracking-v1" };
  const workflow = { path: workflowPath, sha256: sha("intentionally absent until request"), provider: "papc-guidance", required: true,
    kind: "workflow", phase: "on-request", intent: "reference", sections: { pi: "Pi", claudecode: "Claude Code", codex: "Codex" }, trigger: "explicit-ticket-guidance", dependsOn: ["policy"] };
  const policy = { kind: "policy", path: "hooks/default-selection.json", sha256: policyPin, provider: "pa-hook-release", required: true, intent: "native-owner", phase: "before-work" };
  const a = { ...instruction, ...mandatory("docs/a.md", "## Duty\n\nOPTIONAL-A\n"), required: false };
  const b = { ...instruction, ...mandatory("docs/b.md", "## Duty\n\nOPTIONAL-B\n"), required: false };
  const optionalA = Object.fromEntries(Object.entries(a).filter(([key]) => key !== "adaptation"));
  const optionalB = Object.fromEntries(Object.entries(b).filter(([key]) => key !== "adaptation"));
  const declaration = {
    schemaVersion: "pa-launch-selection/v1", scope: "ordinary-tracked", status: "staged", startupBudget: { targetBytes: 16384, ceilingBytes: 32768 },
    sources: { teams: "teams", guidePairs: "launch-guide-pairs.yaml", skillGroups: { operating: { path: "skills/default-selection.yaml", field: "skills", intent: "reference" } } },
    hosts: Object.fromEntries(hosts.map((host, i) => [host, { mapping: ["pi-paths", "claude-plugin", "codex-reference"][i], launchTypes: ["interactive", "headless"] }])),
    resources: { instruction, policy, workflow, a: { ...optionalA, overrides: { disable: ["operator"], replace: {} as Record<string, string[]> } }, b: optionalB },
    defaults: { resources: ["instruction", "policy", "workflow", "a"] }, teams: {}, modes: {},
    compatibility: { hooksV3: { status: "reference-only", commit: "0".repeat(40), sha256: "0".repeat(64), contract: "docs/contracts/shared-hooks-v3.md", path: "hooks/v3/selection.json", bindingOwner: "PAP-494" } },
  };
  const guidePairs = {
    schemaVersion: "pa-launch-guide-pairs/v1", status: "staged", sourceCommit: "a".repeat(40),
    sources: {
      "docs/role.md": { sha256: file("docs/role.md", "## Role\n\nROLE-MARKER"), firstUse: "entry" },
      "docs/start.md": { sha256: file("docs/start.md", "## Start\n\nSTART-MARKER"), firstUse: "entry" },
      "docs/later.md": { sha256: file("docs/later.md", "## Later\n\nLATER-MARKER"), firstUse: "before-stage" },
    }, pageTemplates: {}, openingGroups: {}, modes: { "rogue-one/rogue-one": { launch: "both", gate: "ordinary-request" }, "fresh-team/new-mode": { launch: "interactive", gate: "new-mode-intake" } },
  };
  file("launch-guide-pairs.yaml", guidePairs);
  file("launch-selection.yaml", declaration);
  file("skills/global/fixture/SKILL.md", "SKILL-FIRST");
  let eligible = true;
  const owner: TrackedSelectionOwner = { root, pins, generation: "fixture-generation", eligible: () => eligible,
    admit: (gate, request) => gate === (request.team === "rogue-one" ? "ordinary-request" : "new-mode-intake"),
    delivery: () => ({ references: true, idleRole: "passive" }) };
  return { ...f, file, owner, root, guidePairs, declaration, withdraw: () => { eligible = false; } };
}
function inertRelease(root: string, unavailable: ReadonlySet<string> = new Set(), eligible = () => true): ReleaseOwner {
  const pins = Object.fromEntries(closureFiles.map((path, i) => {
    const bytes = i === 0 ? readFileSync(new URL(`../../../../tests/fixtures/pap-463/${path}`, import.meta.url)) : "// inert fixture, never executed\n";
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), bytes);
    return [path, sha(bytes)];
  }));
  return () => ({ root, generation: "inert-release", pins, unavailable, eligible, dispose() {} });
}
function launches(cwd: string, host: keyof typeof runtimeMap) {
  const output: string[] = [], errors: string[] = [], launches: TrackedLaunch[] = [], primers: string[] = [];
  let runs = 0;
  const cli = runtimeMap[host];
  const adapter: TrackedRuntime = { runtime: host, cli, label: cli, defaultModel: "fixture", sessionFileName: "identity", command(launch) {
    launches.push(launch);
    primers.push(readFileSync(launch.primerPath, "utf8"));
    return { binary: "inert-fixture", args: [], env: { PA_CODEX_LAUNCH: launch.sessionId } };
  } };
  return { output, errors, launches, primers, runs: () => runs,
    start: (args: string[], selectionOwner?: TrackedSelectionOwner, releaseOwner?: ReleaseOwner) => runTrackedSession(args, adapter, {
      cwd, env: { NO_COLOR: "1", PA_PAPC_SELECTION: "1" }, io: { stdout: s => output.push(s), stderr: s => errors.push(s) }, selectionOwner, releaseOwner,
      run: async () => { runs++; return { exitCode: 0 }; }, detach: async () => { runs++; return true; }, runningSessions: () => [],
    }) };
}

test("the tracked entry preserves raw role intent and builds one counted startup view on each fake host", async () => {
  const f = fixture();
  try {
    for (const host of hosts) {
      const r = launches(f.repo, host);
      assert.equal(await r.start([], f.owner), 0, r.errors.join("\n"));
      assert.equal(await r.start(["--team", "rogue-one"], f.owner), 0);
      assert.equal(r.runs(), 2);
      const [bare, explicit] = r.launches;
      assert.equal(bare!.prompt, undefined);
      assert.match(explicit!.prompt!, /wait for the user's first request/);
      const compact = bare!.compact!;
      assert.equal(compact.selection.record.intent.explicitTeam, false);
      assert.equal(explicit!.compact!.selection.record.intent.explicitTeam, true);
      assert.equal(compact.selection.record.intent.team, "rogue-one");
      assert.ok(Object.isFrozen(compact.selection.record.index.guides));
      assert.equal(compact.startup.bytes, Buffer.byteLength(r.primers[0]!));
      assert.equal(compact.selection.record.index.skills.length, 0);
      assert.equal(compact.selection.record.index.workflows.length, 1);
      assert.equal(compact.selection.record.release.generation, null);
      assert.equal(compact.selection.record.release.nativeEffectsVerified, false);
      assert.deepEqual(compact.selection.record.release.duties, []);
      assert.deepEqual(compact.selection.record.release.registrations, []);
      assert.deepEqual(compact.selection.record.release.omissions, ["package"]);
      assert.throws(() => compact.selection.readWorkflow(workflowPath, "explicit-ticket-guidance"), /owner/);
      for (const primer of r.primers) {
        assert.ok(primer.indexOf("ROLE-MARKER") < primer.indexOf("SHARED-DUTY"));
        assert.equal(primer.split("SHARED-DUTY").length, 2);
        assert.ok(primer.includes("START-MARKER"));
        assert.ok(!primer.includes("LATER-MARKER"));
      }
      assert.equal(compact.selection.readGuide("docs/later.md", "before-stage"), "## Later\n\nLATER-MARKER");
      assert.throws(() => compact.selection.readGuide("docs/later.md", "entry"), /delivery/);
    }
  } finally { f.cleanup(); }
});

test("tracked mode prose ending in a Markdown filename stays literal while absent objective files refuse", async () => {
  const f = fixture();
  try {
    const path = "teams/rogue-one.yaml";
    const team = JSON.parse(readFileSync(join(f.root, path), "utf8"));
    const prose = "Follow the checklist in docs/guide.md";
    for (const host of hosts) for (const owner of [undefined, f.owner]) {
      const r = launches(f.repo, host);
      const configure = (objective: string) => f.file(path, { ...team, deploy_modes: [{ ...team.deploy_modes[0], objective }] });
      const flags = owner ? [] : ["--dry-run"];
      configure(prose);
      assert.equal(await r.start(flags, owner), 0, r.errors.join("\n"));
      assert.equal(!!r.launches[0]!.compact, !!owner);
      assert.equal(r.primers[0]!.split(prose).length, 2);
      configure("docs/absent.md");
      assert.equal(await r.start(flags, owner), 1);
      assert.equal(r.launches.length, 1);
      assert.equal(r.runs(), owner ? 1 : 0);
    }
  } finally { f.cleanup(); }
});

test("equal model values retain the winning source through mode, explicit and native selection", async () => {
  const f = fixture();
  try {
    const path = "teams/rogue-one.yaml";
    const team = JSON.parse(readFileSync(join(f.root, path), "utf8"));
    f.file(path, { ...team, deploy_modes: [{ ...team.deploy_modes[0], pi_model: "fixture/same", claudecode_model: "same" }] });
    for (const host of ["pi", "claudecode"] as const) {
      const r = launches(f.repo, host);
      for (const [args, origin] of [[[], "mode"], [["--model", "same"], "PA --model"], [["--", "--model", "same"], "native selector"]] as const) {
        assert.equal(await r.start([...args], f.owner), 0, r.errors.join("\n"));
        const launch = r.launches.at(-1)!;
        const stored = JSON.parse(JSON.stringify(launch.compact!.selection.record));
        assert.equal(stored.intent.model.origin, origin);
        assert.equal(stored.intent.model.value, "same");
        assert.equal(launch.request.model, origin === "native selector" ? undefined : "same");
        assert.deepEqual(launch.request.passthrough, origin === "native selector" ? ["--model", "same"] : []);
      }
    }
  } finally { f.cleanup(); }
});

test("operating group omissions retain the selecting layer and coalesce equal mode intents", async () => {
  const f = fixture();
  try {
    f.file("skills/default-selection.yaml", { skills: ["absent", "fixture"] });
    const group = { skillGroups: ["operating"] };
    const path = "teams/rogue-one.yaml";
    const team = JSON.parse(readFileSync(join(f.root, path), "utf8"));
    for (const origin of ["team", "mode group", "mode entry"]) {
      f.file("launch-selection.yaml", { ...f.declaration, teams: { "rogue-one": group },
        modes: origin === "mode group" ? { "rogue-one/rogue-one": group } : {} });
      const skills = origin === "mode entry" ? ["fixture", "fixture", "absent"].map(name => ({ name, "inject-as": "reference" })) : [];
      f.file(path, { ...team, deploy_modes: [{ ...team.deploy_modes[0], skills }] });
      const r = launches(f.repo, "pi");
      assert.equal(await r.start([], f.owner), 0, r.errors.join("\n"));
      const selection = r.launches[0]!.compact!.selection;
      assert.deepEqual(selection.record.dispositions, [{ id: "absent", origin: origin === "team" ? "team" : "mode", reason: "skill-missing" }]);
      assert.deepEqual(selection.record.index.skills.map(item => item.name), ["fixture"]);
      assert.throws(() => selection.skillPath("absent"));
    }
  } finally { f.cleanup(); }
});

test("contradictory skill intents cannot reach any adapter regardless of declaration order", async () => {
  const f = fixture();
  try {
    const path = "teams/rogue-one.yaml";
    const team = JSON.parse(readFileSync(join(f.root, path), "utf8"));
    const release = inertRelease(join(f.root, "release"));
    f.file("skills/default-selection.yaml", { skills: ["fixture"] });
    const ref = { name: "fixture", "inject-as": "reference" };
    const global = { ...ref, "inject-as": "global-skill" };
    for (const skills of [[ref, global], [global, ref], [global]]) {
      f.file("launch-selection.yaml", { ...f.declaration, teams: skills.length === 1 ? { "rogue-one": { skillGroups: ["operating"] } } : {} });
      f.file(path, { ...team, deploy_modes: [{ ...team.deploy_modes[0], skills }] });
      for (const runtime of hosts) {
        const r = realBuilder(f, runtime, { run: assert.fail }, release);
        assert.equal(await r.start([]), 1);
        assert.match(r.errors.at(-1)!, /conflict/i);
        assert.deepEqual(r.output, []);
      }
    }
    assert.ok(!existsSync(process.env.PA_REGISTRY_DB!));
  } finally { f.cleanup(); }
});

test("unknown route or bytes, denied gate, held capability and missing raw work stop before dispatch", async () => {
  const f = fixture();
  try {
    const r = launches(f.repo, "codex");
    const marker = "secret-fixture-must-not-reach-diagnostic";
    let inspection = 0;
    const trap = () => { inspection++; throw new Error(marker); };
    const hostile = new Proxy({}, { getPrototypeOf: trap, get: trap });
    const getter = Object.defineProperties({}, { message: { get: trap }, causeCode: { get: trap }, code: { get: trap } });
    const bad = [
      [["--mode", "rogue-one"], f.owner, /needs --team/],
      [["--headless"], f.owner, /needs --team or --objective/],
      [["--team", "rogue-one", "--headless"], f.owner, /requires an original objective/],
      [["--team", "fresh-team", "--headless", "--objective", "inert"], f.owner, /does not support this launch route/],
      [[], { ...f.owner, admit: () => false }, /verify admission/],
      [[], { ...f.owner, delivery: () => ({ references: true }) }, /compatible startup/],
      [[], { ...f.owner, admit: () => { throw new Error(`\x1b[31m\nCondition: ${marker}`); } }, /verify the complete startup selection/],
      ...[hostile, getter, marker, null].map(value => [[], { ...f.owner, admit: () => { throw value; } }, /verify the complete startup selection/] as const),
    ] as const;
    for (const [args, owner, message] of bad) {
      assert.equal(await r.start([...args], owner), 1);
      assert.match(r.errors.at(-1)!, message);
      assert.ok(r.errors.at(-1)!.length <= 2000);
      assert.ok(!r.errors.at(-1)!.includes(marker) && !r.errors.at(-1)!.includes("\x1b"));
      for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(r.errors.at(-1)!.split(`${label}:`).length, 2);
    }
    assert.equal(inspection, 0);
    assert.equal(r.runs(), 0);
    assert.equal(r.launches.length, 0);
    assert.deepEqual(r.output, []);
    assert.ok(!existsSync(process.env.PA_REGISTRY_DB!));
    const kickoff = { ...f.owner, delivery: () => ({ references: true, idleRole: "initialization-turn" as const }) };
    assert.equal(await r.start([], kickoff), 0);
    assert.match(r.launches[0]!.prompt!, /^Read the private PA primer .*wait for the user's first request\.$/);
    assert.equal(r.launches[0]!.compact!.startup.occurrences.length, 2);
    assert.equal(r.runs(), 1);
  } finally { f.cleanup(); }
});

test("future team uses its own data; denied layer is atomic; reference drift and withdrawal do not substitute files", async () => {
  const f = fixture();
  try {
    const r = launches(f.repo, "pi"), args = ["--team", "fresh-team", "--mode", "new-mode", "--model", "fixture-model", "--ticket", "FIX-1"];
    const denied = { ...f.owner, operatorChanges: { replace: { a: "b" }, disable: ["policy"] } };
    const releaseRoot = join(f.root, "inert-release");
    for (const unavailable of [undefined, inertRelease(releaseRoot, new Set(), () => false),
      inertRelease(releaseRoot, new Set(["shared.tool-check"])), inertRelease(releaseRoot, new Set(["pi.track@1"]))]) {
      assert.equal(await r.start(args, denied, unavailable), 1);
      assert.match(r.errors.at(-1)!, /refused a startup change.*required tool protection/);
      assert.equal(r.runs(), 0);
      assert.equal(r.launches.length, 0);
      assert.ok(!existsSync(process.env.PA_REGISTRY_DB!));
    }
    const release = inertRelease(releaseRoot);
    assert.equal(await r.start(args, denied, release), 0);
    const selection = r.launches[0]!.compact!.selection;
    assert.equal(r.runs(), 1);
    assert.deepEqual(selection.record.release.duties, ["pi.launch-tracking", "pi.tool-check", "pi.utilities", "pi.context-view"]);
    assert.equal(selection.record.release.nativeEffectsVerified, false);
    assert.equal(selection.record.resources.some(row => row.id === "b"), false);
    assert.deepEqual(r.errors.filter(s => s.startsWith("PA refused")), [
      "PA refused a startup change and kept the previous selection. The launch can continue. If you need a change or an omitted resource, ask the configuration owner to check the selected mode and its startup resources before a new launch.",
    ]);
    assert.deepEqual(selection.record.dispositions.map(row => [row.id, row.reason]), [["a", "override-denied"], ["b", "layer-not-applied"], ["policy", "override-denied"]]);
    assert.ok(r.primers[0]!.includes("OPTIONAL-A") && !r.primers[0]!.includes("OPTIONAL-B"));
    assert.match(r.primers[0]!, /Role for fresh-team/);
    assert.equal(selection.record.intent.model.value, "fixture-model");
    assert.equal(selection.record.intent.ticketSource, "explicit");
    assert.equal(selection.readSkill("fixture"), "SKILL-FIRST");
    f.file("skills/global/fixture/SKILL.md", "SKILL-EDIT");
    assert.equal(selection.readSkill("fixture"), "SKILL-EDIT");
    f.file("docs/later.md", "lookalike");
    assert.throws(() => selection.readGuide("docs/later.md", "before-stage"), /drift/);
    f.withdraw();
    assert.throws(() => selection.readSkill("fixture"), /owner/);
  } finally { f.cleanup(); }
});

test("authorized replacement wins; optional omission, duplicate duties and unsafe source hold have distinct results", async () => {
  const f = fixture();
  try {
    f.declaration.resources.a.overrides = { disable: ["operator"], replace: { operator: ["b"] } };
    f.file("launch-selection.yaml", f.declaration);
    const r = launches(f.repo, "claudecode");
    assert.equal(await r.start([], { ...f.owner, operatorChanges: { replace: { a: "b" } } }), 0);
    assert.ok(r.primers[0]!.includes("OPTIONAL-B") && !r.primers[0]!.includes("OPTIONAL-A"));
    assert.equal(await r.start([], { ...f.owner, operatorChanges: { disable: ["a"] } }), 0);
    assert.ok(!r.primers[1]!.includes("OPTIONAL-A"));
    assert.equal(r.errors.filter(s => s.startsWith("PA omitted") || s.startsWith("PA refused")).length, 0);
    f.file("launch-selection.yaml", { ...f.declaration, resources: { ...f.declaration.resources, a: { ...f.declaration.resources.a, dependsOn: ["b"] } } });
    assert.equal(await r.start([], f.owner), 0);
    assert.ok(!r.primers[2]!.includes("OPTIONAL-A"));
    assert.deepEqual(r.launches[2]!.compact!.selection.record.dispositions, [{ id: "a", origin: "default", reason: "dependency:b" }]);
    assert.equal(r.errors.filter(s => s.startsWith("PA omitted unavailable optional startup resources.")).length, 1);
    assert.equal(r.errors.filter(s => s.startsWith("PA refused")).length, 0);
    f.file("launch-selection.yaml", { ...f.declaration, resources: { ...f.declaration.resources, duplicate: f.declaration.resources.instruction } });
    assert.equal(await r.start([], f.owner), 1);
    assert.match(r.errors.at(-1)!, /duties conflict/);
    f.file("launch-selection.yaml", f.declaration);
    symlinkSync("role.md", join(f.root, "docs", "alias.md"));
    f.file("teams/rogue-one.yaml", { name: "rogue-one", objective: "role", agents: [{ name: "a", role: "role", instruction: "docs/alias.md" }], default_mode: "rogue-one", deploy_modes: [{ id: "rogue-one" }] });
    f.file("launch-guide-pairs.yaml", { ...f.guidePairs, sources: { ...f.guidePairs.sources, "docs/alias.md": f.guidePairs.sources["docs/role.md"] } });
    assert.equal(await r.start([], f.owner), 1);
    assert.match(r.errors.at(-1)!, /verify admission/);
    assert.equal(r.runs(), 3);
  } finally { f.cleanup(); }
});

test("budget counts actual UTF-8 and excludes one original occurrence, not repeated objectives or opening reads", async t => {
  const payload = "é".repeat(30);
  for (const n of [16384, 16385, 32768, 32769]) {
    const ledger = measureTrackedStartup([{ id: "primer", text: payload.repeat(2) + "é".repeat(17) + "x".repeat(n - 96) }, { id: "opening", text: "λ" }], payload, 0);
    assert.equal(ledger.bytes, n);
    assert.equal(ledger.excess, Math.max(0, n - 16384));
    assert.equal(ledger.originalBytes, 60);
    if (n > 32768) assert.throws(() => enforceTrackedStartup(ledger), /budget/);
    else enforceTrackedStartup(ledger);
    t.diagnostic(`PAP-466 metric budget-${n} ${ledger.bytes} bytes`);
  }
  const f = fixture();
  try {
    const r = launches(f.repo, "pi");
    const path = "docs/start.md";
    f.guidePairs.sources[path].sha256 = f.file(path, `## Opening\n\n${payload}`);
    f.file("launch-guide-pairs.yaml", { ...f.guidePairs, sources: { ...f.guidePairs.sources,
      [path]: { ...f.guidePairs.sources[path], firstUse: "before-task" } } });
    assert.equal(await r.start(["--objective", payload], f.owner), 0);
    const actual = r.launches[0]!.compact!.startup;
    assert.equal(r.primers[0]!.split(payload).length, 4); // user objective, context, before-task guide
    assert.equal(actual.bytes, Buffer.byteLength(r.primers[0]!) + Buffer.byteLength(r.launches[0]!.prompt!) - Buffer.byteLength(payload));
  } finally { f.cleanup(); }
  const oversized = fixture();
  try {
    const path = "docs/start.md";
    oversized.guidePairs.sources[path].sha256 = oversized.file(path, "É".repeat(17000));
    oversized.file("launch-guide-pairs.yaml", oversized.guidePairs);
    const r = launches(oversized.repo, "pi");
    const hadDeploymentDir = existsSync(getDeploymentsDir());
    assert.equal(await r.start(["--objective", payload], oversized.owner), 1);
    assert.match(r.errors.at(-1)!, /32,768 UTF-8 bytes \(\d+ bytes measured\)/);
    assert.equal(r.runs(), 0);
    assert.equal(r.launches.length, 0);
    assert.ok(!existsSync(process.env.PA_REGISTRY_DB!));
    assert.equal(existsSync(getDeploymentsDir()), hadDeploymentDir);
  } finally { oversized.cleanup(); }
});

test("padded objectives exclude only the delivered original at the startup limits", async () => {
  const f = fixture();
  try {
    for (const host of hosts) {
      const r = launches(f.repo, host);
      const launch = (payload: string) => r.start(["--objective", payload], f.owner);
      // Keep the primer size signal's character count at five digits.
      const sample = "x".repeat(6000);
      assert.equal(await launch(sample), 0);
      const overhead = Buffer.byteLength(r.primers[0]!) + Buffer.byteLength(r.launches[0]!.prompt ?? "") - 2 * sample.length;
      for (const size of [16384, 16385, 32768, 32769]) {
        const count = size - overhead;
        const text = "é".repeat(Math.floor(count / 2)) + "x".repeat(count % 2);
        for (const payload of [text, "\t" + text + "\t"]) {
          const before = r.launches.length;
          assert.equal(await launch(payload), size <= 32768 ? 0 : 1, host);
          if (size > 32768) {
            assert.equal(r.launches.length, before);
            assert.match(r.errors.at(-1)!, /32769 bytes measured/);
          } else {
            const ledger = r.launches.at(-1)!.compact!.startup;
            assert.equal(ledger.bytes, size, host);
            assert.equal(ledger.originalBytes, Buffer.byteLength(host === "codex" ? payload : text));
            assert.equal(ledger.excess, Math.max(0, size - 16384));
          }
        }
      }
    }
  } finally { f.cleanup(); }
});

test("present staged files and dry-run do not select compact behavior", async () => {
  const f = fixture();
  try {
    writeRogueOne(f.root);
    const r = launches(f.repo, "pi");
    assert.equal(await r.start([], undefined), 0);
    assert.equal(await r.start(["--dry-run"], { ...f.owner, eligible: () => { throw new Error("preview must not consult owner"); } }), 0);
    assert.equal(r.runs(), 1);
    assert.ok(r.launches.every(launch => launch.compact === undefined));
    assert.ok(r.primers.every(primer => !primer.includes("Startup reference index")));
  } finally { f.cleanup(); }
});

const builders = { pi: runTrackedPi, claudecode: runTrackedClaude, codex: runTrackedCodex };
const goodCapabilities = { references: true, passiveRole: true, initializationTurn: true,
  codex: { autoReview: true, dedicatedProcess: true, json: true, config: true } };
function realBuilder(f: ReturnType<typeof fixture>, host: keyof typeof builders, owner: Pick<TrackedDeliveryOwner, "run"> & Partial<TrackedDeliveryOwner>, releaseOwner?: ReleaseOwner, stdout?: (text: string) => void) {
  const output: string[] = [], errors: string[] = [], observations: unknown[] = [];
  const binary = join(f.root, "must-not-execute");
  // Executable metadata is needed by the Codex effort check. The file is not a process.
  if (!existsSync(binary)) writeFileSync(binary, "inert, not executable code", { mode: 0o700 });
  return { binary, output, errors, start: async (args: readonly string[]) => {
    const code = await builders[host](args, {
      cwd: f.repo, env: { NO_COLOR: "1", PATH: "", PA_CXPA_CODEX_BIN: binary }, binary,
      io: { stdout: s => { output.push(s); stdout?.(s); }, stderr: s => errors.push(s) },
      effortEvidence: () => assert.fail("inert delivery must not use the native effort reader"),
      runningSessions: () => [], releaseOwner, deliveryOwner: { selection: f.owner, capabilities: () => goodCapabilities, ...owner,
        async run(input) { try { return await owner.run(input); } catch (error) { observations.push(error); throw error; } } },
    });
    if (observations.length) throw observations.shift();
    return code;
  } };
}

function observeFirstTask(host: TrackedDelivery, events: string[]) {
  const input = () => {
    if (!host.roleReady()) return events.push("input-refused");
    events.push("task-applied");
  };
  input();
  const body = host.readPrimer();
  events.push("primer-read");
  input();
  host.confirmRole();
  events.push("role-confirmed");
  input();
  return body;
}

test("a workflow cannot also supply opening or deferred guides, roles or inline instructions", async () => {
  const f = fixture();
  try {
    const guide = readFileSync(new URL("./fixtures/pap-466/p3/ticket-read-only.md", import.meta.url), "utf8");
    const release = inertRelease(join(f.root, "release"));
    for (const path of ["docs/start.md", "docs/later.md", "docs/role.md", "docs/task.md"] as const) {
      const sha256 = path === "docs/task.md" ? f.declaration.resources.instruction.sha256 : f.file(path, guide);
      if (path !== "docs/task.md") {
        f.guidePairs.sources[path].sha256 = sha256;
        f.file("launch-guide-pairs.yaml", f.guidePairs);
      }
      Object.assign(f.declaration.resources.workflow, { path, sha256 });
      f.file("launch-selection.yaml", f.declaration);
      for (const owner of [undefined, release]) {
        const r = launches(f.repo, "pi");
        assert.equal(await r.start([], f.owner, owner), 1, path);
        assert.match(r.errors.at(-1)!, /duties conflict/);
        assert.equal(r.launches.length, 0);
      }
      // The same conflict must win even if reading this source would fail.
      unlinkSync(join(f.root, path));
      const absent = launches(f.repo, "codex");
      assert.equal(await absent.start([], f.owner), 1);
      assert.match(absent.errors.at(-1)!, /duties conflict/);
      f.file(path, guide);
    }
  } finally { f.cleanup(); }
});

test("real tracked builders deliver role, references and grouped inert registrations without copying a library", async t => {
  const f = fixture();
  try {
    const guide = readFileSync(new URL("./fixtures/pap-466/p3/ticket-read-only.md", import.meta.url), "utf8");
    f.declaration.resources.workflow.sha256 = f.file(workflowPath, guide);
    f.file("launch-selection.yaml", f.declaration);
    const release = inertRelease(join(f.root, "release"));
    const backend = join(f.repo, "fixture-backend.txt");
    writeFileSync(backend, "inert fixture result\n");
    const expected = {
      pi: ["pi.launch-tracking", "pi.tool-check", "pi.utilities", "pi.context-view"],
      claudecode: ["claudecode.launch-tracking", "claudecode.tool-check", "claudecode.context-view"],
      codex: ["codex.tool-check", "codex.context-view", "codex.startup-observation"],
    };
    for (const runtime of hosts) for (const [populated, requestWorkflow] of [[false, false], [false, true], [true, true]]) {
      const prefix = populated ? ["--team", "fresh-team", "--mode", "new-mode", "--ticket", "FIX-1", "--model", "fixture-model", "--effort", "high"] : [];
      const events: string[] = [], registered: string[] = [], effects: string[] = [];
      const r = realBuilder(f, runtime, { async run(host) {
        assert.equal(host.binary, r.binary);
        assert.equal(host.options.env.PA_HOOK_OWNER, undefined);
        assert.equal(host.options.env.PA_TICKET_ID, populated ? "FIX-1" : "");
        assert.deepEqual(host.index.skills.map(s => s.name), populated ? ["fixture"] : []);
        const active = new Map<string, string>();
        for (const { adapter, duties } of host.registrations) {
          assert.ok(!active.has(adapter));
          active.set(adapter, duties.map(d => d.id).join(","));
          registered.push(...duties.map(d => d.id));
        }
        assert.throws(() => host.readWorkflow(workflowPath, "explicit-ticket-guidance"), /delivery/);
        const body = observeFirstTask(host, events);
        assert.ok(body.includes(populated ? "Role for fresh-team." : "Role for rogue-one."));
        assert.ok(!body.includes(populated ? "Role for rogue-one." : "Role for fresh-team."));
        assert.equal(body.split("ROLE-MARKER").length, 2);
        assert.equal(body.split("SHARED-DUTY").length, 2);
        t.diagnostic(`PAP-466 metric delivery-${runtime}-${populated ? "populated" : requestWorkflow ? "request" : "idle"} ${Buffer.byteLength(body)} bytes`);
        assert.doesNotMatch(body, /LATER-MARKER|SKILL-FIRST|Return the example/);
        assert.equal(host.readGuide("docs/later.md", "before-stage"), "## Later\n\nLATER-MARKER");
        assert.throws(() => host.readGuide("docs/later.md", "entry"));
        // The fake host owns a local event handler. Record the actual inert
        // backend read separately from the registration list, not a native tool call.
        const backendRead = () => { const value = readFileSync(backend, "utf8"); effects.push(value); };
        const event = (native: boolean) => {
          if (native && [...active.values()].some(registered => registered.split(",").includes(`${runtime}.tool-check`))) backendRead();
        };
        event(false);
        assert.deepEqual(effects, []);
        event(true);
        assert.deepEqual(effects, ["inert fixture result\n"]);
        if (requestWorkflow) {
          const selected = host.readWorkflow(workflowPath, "explicit-ticket-guidance");
          const cli = runtime === "codex" ? "pa" : runtimeMap[runtime];
          assert.ok(selected.includes(`\`${cli} ticket show <ID>\``));
          assert.equal(selected.split(" ticket show ").length, 2);
          events.push("workflow-open");
        }
        if (populated) {
          const localSkill = join(f.repo, "skills/global/fixture");
          mkdirSync(localSkill, { recursive: true });
          writeFileSync(join(localSkill, "SKILL.md"), "PROJECT-LOOKALIKE");
          assert.equal(host.readSkill("fixture"), "SKILL-FIRST");
          assert.ok(host.args.includes("fixture-model"));
          assert.ok(host.args.includes(runtime === "codex" ? 'model_reasoning_effort="high"' : "high"));
        }
        const skillPath = join(f.root, "skills/global/fixture/SKILL.md");
        assert.equal(host.args.includes(skillPath), runtime === "pi" && populated);
        if (runtime === "claudecode") assert.ok(!existsSync(join(host.args[host.args.indexOf("--plugin-dir") + 1]!, "skills")));
        event(true);
        event(false);
        return { exitCode: 0 };
      } }, release);
      assert.equal(await r.start(prefix), 0, r.errors.join("\n"));
      assert.deepEqual(registered.sort(), [...expected[runtime]].sort());
      assert.deepEqual(effects, ["inert fixture result\n", "inert fixture result\n"]);
      assert.deepEqual(events, ["input-refused", "primer-read", "input-refused", "role-confirmed", "task-applied", ...(requestWorkflow ? ["workflow-open"] : [])]);
    }
  } finally { f.cleanup(); }
});

test("deferred guide commands and variables use the original launch on every host", async () => {
  const f = fixture();
  try {
    const path = "docs/later.md";
    const text = "## Later\n\npa ticket show {{TICKET_ID}}\n<runtime-adapter> {{RUNTIME_ADAPTER}} {{TEAM_NAME}} {{DEPLOY_ID}}";
    f.guidePairs.sources[path].sha256 = f.file(path, text);
    f.file("launch-guide-pairs.yaml", f.guidePairs);
    const release = inertRelease(join(f.root, "release"));
    for (const runtime of hosts) {
      const r = realBuilder(f, runtime, { async run(host) {
        observeFirstTask(host, []);
        const cli = runtime === "codex" ? "pa" : runtimeMap[runtime];
        const expected = `## Later\n\n${cli} ticket show FIX-1\n${cli} ${cli} rogue-one ${host.deploymentId}`;
        assert.equal(host.readGuide(path, "before-stage"), expected);
        assert.equal(host.resume().readGuide(path, "before-stage"), expected);
        writeFileSync(join(f.root, path), "altered");
        assert.throws(() => host.readGuide(path, "before-stage"), /drift/);
        writeFileSync(join(f.root, path), text);
        return { exitCode: 0 };
      } }, release);
      assert.equal(await r.start(["--ticket", "FIX-1"]), 0, r.errors.join("\n"));
    }
  } finally { f.cleanup(); }
});

test("ambiguous inline duties in later guides refuse before dispatch", async () => {
  const f = fixture();
  try {
    const path = "docs/later.md";
    const duty = "Use the actually exposed `todo` tool. SHARED-DUTY";
    const sha256 = f.file(path, "## Duty\n\n" + duty + "\n\n" + duty);
    f.guidePairs.sources[path].sha256 = sha256;
    f.file("launch-guide-pairs.yaml", f.guidePairs);
    Object.assign(f.declaration.resources.instruction, { path, sha256 });
    f.file("launch-selection.yaml", f.declaration);
    for (const host of hosts) {
      const r = launches(f.repo, host);
      assert.equal(await r.start([], f.owner), 1);
      assert.match(r.errors.at(-1)!, /duties conflict/);
      assert.equal(r.launches.length, 0);
    }
    assert.ok(!existsSync(process.env.PA_REGISTRY_DB!));
  } finally { f.cleanup(); }
});

test("a compact objective shared with an agent instruction appears once on each host", async () => {
  const f = fixture();
  try {
    const path = "teams/rogue-one.yaml";
    const team = JSON.parse(readFileSync(join(f.root, path), "utf8"));
    f.file(path, { ...team, deploy_modes: [{ ...team.deploy_modes[0], objective: "docs/role.md" }] });
    for (const host of hosts) {
      const r = launches(f.repo, host);
      assert.equal(await r.start([], f.owner), 0, r.errors.join("\n"));
      assert.equal(r.primers[0]!.split("ROLE-MARKER").length, 2, host);
    }
  } finally { f.cleanup(); }
});

test("deferred reads verify the entire guide and omit only the duty already delivered at startup", async () => {
  const f = fixture();
  try {
    const path = "docs/later.md";
    const duty = "Use the actually exposed `todo` tool.\r\nSHARED-DUTY";
    const guide = "## Duty\r\n\r\n" + duty + "\r\n\r\nUnique later paragraph.\r\n";
    const sha256 = f.file(path, guide);
    f.guidePairs.sources[path].sha256 = sha256;
    f.file("launch-guide-pairs.yaml", f.guidePairs);
    Object.assign(f.declaration.resources.instruction, { path, sha256 });
    f.file("launch-selection.yaml", f.declaration);
    const release = inertRelease(join(f.root, "release"));
    for (const runtime of hosts) {
      f.file(path, guide);
      const r = realBuilder(f, runtime, { async run(host) {
        const body = observeFirstTask(host, []);
        assert.equal(body.split("SHARED-DUTY").length, 2);
        assert.doesNotMatch(body, /Unique later paragraph/);
        assert.ok(body.includes(runtime === "pi" ? "`todo`" : runtime === "codex" ? "cxpa task" : "TaskCreate"));
        assert.equal(host.readGuide(path, "before-stage"), guide.replace(duty, ""));
        const resumed = host.resume();
        assert.equal(resumed.readGuide(path, "before-stage"), guide.replace(duty, ""));
        writeFileSync(join(f.root, path), guide.replace("SHARED-DUTY", "ALTERED"));
        // The delivery boundary checks mandatory startup pins before serving a read.
        assert.throws(() => resumed.readGuide(path, "before-stage"), /delivery/);
        writeFileSync(join(f.root, path), guide);
        return { exitCode: 0 };
      } }, release);
      assert.equal(await r.start([]), 0, r.errors.join("\n"));
    }
  } finally { f.cleanup(); }
});

test("real adapters distinguish catalog loss from evaluator loss without fallback", async () => {
  const f = fixture();
  try {
    const guide = readFileSync(new URL("./fixtures/pap-466/p3/ticket-read-only.md", import.meta.url), "utf8");
    f.declaration.resources.workflow.sha256 = f.file(workflowPath, guide);
    f.file("launch-selection.yaml", f.declaration);
    // Expected interactive PA duties after evaluator loss, not computed from the selected catalog.
    const surviving = {
      pi: ["pi.context-view", "pi.launch-tracking", "pi.utilities"],
      claudecode: ["claudecode.context-view", "claudecode.launch-tracking"],
      codex: ["codex.context-view", "codex.startup-observation"],
    };
    const substitute = join(f.repo, "hooks/default-selection.json");
    mkdirSync(dirname(substitute), { recursive: true });
    writeFileSync(substitute, readFileSync(new URL("../../../../tests/fixtures/pap-463/hooks/default-selection.json", import.meta.url)));
    for (const runtime of hosts) for (const loss of ["catalog", "evaluator"]) {
      let deliveries = 0;
      const bound = inertRelease(join(f.root, "release"), new Set(["shared.tool-check"]));
      if (loss === "catalog") unlinkSync(join(f.root, "release/hooks/default-selection.json"));
      const r = realBuilder(f, runtime, { async run(host) {
        deliveries++;
        if (runtime === "codex") {
          assert.equal(r.output.filter(s => s.endsWith("No native runtime or protection is verified.")).length, 1);
        } else {
          assert.equal(r.errors.filter(s => s.startsWith("PA will continue with native permissions.")).length, 1);
          assert.match(r.errors.join("\n"), /PA tool protection is unavailable/);
        }
        assert.doesNotMatch([...r.output, ...r.errors].join("\n"), /\x1b/);
        assert.match(observeFirstTask(host, []), /ROLE-MARKER/);
        assert.deepEqual(host.registrations.flatMap(row => row.duties.map(duty => duty.id)).sort(), loss === "catalog" ? [] : surviving[runtime]);
        assert.throws(() => host.readWorkflow(workflowPath, "explicit-ticket-guidance"), /owner/);
        assert.equal(host.operations, undefined);
        return { exitCode: 0 };
      } }, bound);
      assert.equal(await r.start([]), 0, r.errors.join("\n"));
      assert.equal(deliveries, 1);
    }
  } finally { f.cleanup(); }
});

test("startup instructions require their actual policy dependencies, including indirect ones", async () => {
  const f = fixture();
  try {
    const { a, b, instruction } = f.declaration.resources;
    const dependents = { ...f.declaration.resources, a: { ...a, dependsOn: ["policy"] }, b: { ...b, dependsOn: ["a"] } };
    const declare = (resources: object) => f.file("launch-selection.yaml", { ...f.declaration, resources,
      defaults: { resources: ["instruction", "policy", "workflow", "b", "a"] } });
    const healthy = inertRelease(join(f.root, "healthy"));
    const lost = inertRelease(join(f.root, "lost"), new Set(["shared.tool-check"]));
    for (const host of hosts) {
      declare(dependents);
      const r = launches(f.repo, host);
      for (const release of [undefined, lost, healthy]) {
        assert.equal(await r.start([], f.owner, release), 0, r.errors.join("\n"));
        const body = r.primers.at(-1)!;
        assert.match(body, /ROLE-MARKER/);
        assert.match(body, /SHARED-DUTY/);
        if (release === healthy) {
          assert.match(body, /OPTIONAL-A/);
          assert.match(body, /OPTIONAL-B/);
        } else {
          assert.doesNotMatch(body, /OPTIONAL-[AB]/);
          const record = r.launches.at(-1)!.compact!.selection.record;
          assert.deepEqual(record.dispositions.map(d => [d.id, d.reason]).sort(), [["a", "dependency:policy"], ["b", "dependency:a"]]);
          assert.ok(!record.resources.some(x => x.id === "a" || x.id === "b"));
        }
      }
      declare({ ...dependents, instruction: { ...instruction, dependsOn: ["policy"] } });
      assert.equal(await r.start([], f.owner, lost), 1);
      assert.equal(await r.start([], f.owner, healthy), 0);
      assert.equal(r.runs(), 4);
    }
    for (const path of ["docs/role.md", "docs/start.md", "docs/later.md"] as const) {
      const sha256 = f.file(path, "## Duty\n\nOPTIONAL-A\n");
      f.guidePairs.sources[path].sha256 = sha256;
      f.file("launch-guide-pairs.yaml", f.guidePairs);
      declare({ ...dependents, a: { ...dependents.a, path, sha256 } });
      const r = launches(f.repo, "pi");
      assert.equal(await r.start([], f.owner, lost), 1);
      assert.match(r.errors.at(-1)!, /duties conflict/);
      assert.equal(r.launches.length, 0);
    }
  } finally { f.cleanup(); }
});

test("a later addition needs its own authority and cannot restore a disabled resource", async () => {
  const f = fixture();
  try {
    const { a } = f.declaration.resources;
    const release = inertRelease(join(f.root, "release"));
    const r = launches(f.repo, "pi");
    for (const action of ["replace", "disable"]) {
      f.file("launch-selection.yaml", {
        ...f.declaration, resources: { ...f.declaration.resources,
          a: { ...a, overrides: { replace: { team: ["b"] }, disable: ["team"], add: ["mode"] } } },
        teams: { "rogue-one": action === "replace" ? { replace: { a: "b" } } : { disable: ["a"] } },
        modes: { "rogue-one/rogue-one": { add: ["a"] } },
      });
      assert.equal(await r.start([], f.owner, release), action === "replace" ? 0 : 1);
    }
    assert.equal(r.runs(), 1);
    assert.match(r.errors.at(-1)!, /conflict/);
    assert.match(r.primers[0]!, /OPTIONAL-B[\s\S]*OPTIONAL-A/);
    for (const marker of ["OPTIONAL-A", "OPTIONAL-B"]) assert.equal(r.primers[0]!.split(marker).length, 2);
  } finally { f.cleanup(); }
});

test("a guide or role cannot restore a disabled, replaced or unavailable inline duty", async () => {
  const f = fixture();
  try {
    for (const path of ["docs/start.md", "docs/later.md", "docs/role.md"] as const) {
      const sha256 = f.file(path, "## Duty\n\nOPTIONAL-A\n");
      f.guidePairs.sources[path].sha256 = sha256;
      f.file("launch-guide-pairs.yaml", f.guidePairs);
      const a = { ...f.declaration.resources.a, path, sha256 };
      a.overrides.replace = { operator: ["b"] };
      const declare = (dependsOn: string[]) => f.file("launch-selection.yaml", {
        ...f.declaration, resources: { ...f.declaration.resources, a: { ...a, dependsOn } },
      });
      declare([]);
      const r = launches(f.repo, "pi");
      for (const operatorChanges of [{ disable: ["a"] }, { replace: { a: "b" } }]) {
        assert.equal(await r.start([], { ...f.owner, operatorChanges }), 1, path);
        assert.match(r.errors.at(-1)!, /duties conflict/);
      }
      declare(["b"]);
      assert.equal(await r.start([], f.owner), 1);
      assert.match(r.errors.at(-1)!, /duties conflict/);
      assert.equal(r.launches.length, 0);
      assert.equal(r.runs(), 0);
    }
  } finally { f.cleanup(); }
});

test("real adapter honors replacement authority, optional opt-out and reference withdrawal without substitute effects", async () => {
  const f = fixture();
  try {
    const { a, b } = f.declaration.resources;
    const c = { ...a, path: "docs/c.md", sha256: f.file("docs/c.md", "## Duty\n\nOPTIONAL-C\n") };
    const d = { ...b, path: "docs/d.md", sha256: f.file("docs/d.md", "## Duty\n\nINDEPENDENT-D\n") };
    const release = inertRelease(join(f.root, "release"));
    for (const allowed of [false, true]) {
      f.file("launch-selection.yaml", {
        ...f.declaration, resources: { ...f.declaration.resources, a: { ...a, overrides: { ...a.overrides, replace: allowed ? { operator: ["b"] } : {} } }, c, d },
        defaults: { resources: [...f.declaration.defaults.resources, "c", "d"] },
      });
      const effects = new Map([["A", 0], ["B", 0], ["C", 0], ["D", 0], ["substitute", 0]]);
      const r = realBuilder(f, "pi", {
        selection: { ...f.owner, operatorChanges: { replace: { a: "b" }, disable: allowed ? ["c"] : ["policy", "c"] } },
        async run(host) {
          const primer = observeFirstTask(host, []);
          // Independent handlers respond only to the actual delivered marker.
          const request = (marker: string, id: string) => { if (primer.includes(marker)) effects.set(id, effects.get(id)! + 1); };
          request("OPTIONAL-A", "A"); request("OPTIONAL-B", "B"); request("OPTIONAL-C", "C"); request("INDEPENDENT-D", "D");
          const releaseCheck = host.registrations.flatMap(r => r.duties).filter(r => r.id === "pi.tool-check");
          assert.deepEqual(releaseCheck.map(r => r.provider), ["shared.tool-check"]);
          if (allowed) {
            f.withdraw();
            assert.equal(host.roleReady(), false);
            assert.throws(() => host.readGuide("docs/later.md", "before-stage"), /delivery/);
          }
          return { exitCode: 0 };
        },
      }, release);
      // A refused atomic layer keeps C as well; only an authorized change disables it.
      assert.equal(await r.start([]), allowed ? 1 : 0, r.errors.join("\n"));
      assert.deepEqual([...effects.values()], allowed ? [0, 1, 0, 1, 0] : [1, 0, 1, 1, 0]);
      assert.equal(r.errors.some(s => s.startsWith("PA refused a startup change")), !allowed);
    }
  } finally { f.cleanup(); }
});

test("both real bare Codex mappings honor one transport, withhold early input and fail failed or interrupted reads", async () => {
  const f = fixture();
  try {
    const backend = fixtureProvider(f.dir);
    const store = initializeTrackedOperationStore(join(f.dir, "codex-resume.sqlite"), backend.provider.identity);
    const operations = trackedOperationOwner(store, backend.provider, { now: backend.now });
    const release = inertRelease(join(f.root, "release"));
    for (const viaPa of [false, true]) for (const passthrough of [false, true]) {
      const bare = ["run", ...(viaPa ? ["codex"] : []), "--model", "fixture-model", ...(passthrough ? ["--", "--no-alt-screen"] : [])];
      const launch = viaPa ? selectRun(bare, {}) : { binary: "cxpa", args: bare };
      assert.ok("args" in launch && launch.binary === "cxpa" && launch.args[0] === "run");
      for (const state of ["passive", "initialization-turn", "none", "failed", "interrupted"] as const) {
        let dispatched = 0, turns = 0, reading = false, readChecks = 0;
        let duringRead: (() => void) | undefined;
        const mode = state === "passive" ? state : state === "none" ? undefined : "initialization-turn";
        const r = realBuilder(f, "codex", {
          operations,
          selection: { ...f.owner, delivery: () => ({ references: true, idleRole: mode }), admit(gate, input) {
            // readPrimer has entered the reading state before it revalidates admission.
            if (reading) { readChecks++; duringRead?.(); }
            return f.owner.admit(gate, input);
          } },
          capabilities: () => ({ ...goodCapabilities, passiveRole: mode === "passive", initializationTurn: mode === "initialization-turn" }),
          async run(host) {
            dispatched++;
            assert.equal(host.idleRole, mode);
            assert.ok(host.args.includes("fixture-model"));
            assert.equal(host.args.includes("--no-alt-screen"), passthrough);
            turns = host.args.filter(s => s.startsWith("Read the PA primer")).length;
            assert.ok(!host.args.some(s => s.includes("begin the assigned work")));
            if (turns) assert.ok(host.args.some(s => s.includes(JSON.stringify(host.primerPath))));
            const refusesResume = () => {
              assert.throws(() => host.resume(), /delivery/);
              assert.equal(host.roleReady(), false);
            };
            const refusedLookup = async (id: string) => {
              assert.equal((await host.operations!.lookup(request(id))).status, "denied");
              assert.deepEqual(backend.events(), []);
            };
            refusesResume();
            await refusedLookup("before-read");
            let resumeWhileReading = 0;
            duringRead = () => {
              duringRead = undefined;
              const checksBefore = readChecks;
              refusesResume();
              assert.throws(() => host.readPrimer(), /delivery/);
              assert.equal(readChecks, checksBefore, "refusals did not reenter delivery verification");
              resumeWhileReading++;
            };
            if (state === "failed") writeFileSync(host.primerPath, "wrong role");
            reading = true;
            try {
              if (state === "failed") assert.throws(() => host.readPrimer(), /drift/);
              else assert.match(host.readPrimer(), /ROLE-MARKER/);
            } finally { reading = false; duringRead = undefined; }
            assert.equal(resumeWhileReading, 1);
            refusesResume();
            await refusedLookup("before-confirmation");
            if (state === "interrupted") host.failRole();
            if (state === "failed" || state === "interrupted") {
              refusesResume();
              assert.throws(() => host.confirmRole(), /delivery/);
              assert.throws(() => host.readPrimer(), /delivery/);
              await refusedLookup("terminal-failure");
            } else {
              host.confirmRole();
              const resumed = host.resume();
              assert.equal(resumed.roleReady(), true);
              assert.deepEqual([resumed.deploymentId, resumed.sessionId], [host.deploymentId, host.sessionId]);
              assert.throws(() => resumed.readPrimer(), /delivery/);
              assert.throws(() => resumed.confirmRole(), /delivery/);
              assert.equal((await resumed.operations!.lookup(request("without-registration"))).status, "denied");
            }
            assert.deepEqual(backend.events(), []);
            assert.deepEqual(backend.registrations(), []);
            return { exitCode: 0 };
          },
        }, release);
        const success = state === "passive" || state === "initialization-turn";
        assert.equal(await r.start(launch.args.slice(1)), success ? 0 : 1, r.errors.join("\n"));
        assert.equal(dispatched, state === "none" ? 0 : 1);
        assert.equal(turns, mode === "initialization-turn" ? 1 : 0);
        if (!success) assert.match(r.errors.join("\n"), state === "none" ? /compatible startup/ : /Role setup was not confirmed/);
      }
    }
  } finally { f.cleanup(); }
});

test("duplicate selected modes cannot change ticket requirements by row order", async () => {
  const f = fixture();
  try {
    const path = "teams/rogue-one.yaml";
    const team = JSON.parse(readFileSync(join(f.root, path), "utf8"));
    const mode = team.deploy_modes[0], required = { ...mode, require_ticket: true };
    const release = inertRelease(join(f.root, "release"));
    let admissions = 0;
    const selection = { ...f.owner, admit() { admissions++; return true; } };
    const hadDir = existsSync(getDeploymentsDir());
    for (const modes of [[mode, required], [required, mode]]) {
      f.file(path, { ...team, deploy_modes: modes });
      for (const runtime of hosts) for (const args of [[], ["--team", "rogue-one"], ["--team", "rogue-one", "--mode", "rogue-one"]]) {
        const r = realBuilder(f, runtime, { selection, run: assert.fail }, release);
        assert.equal(await r.start(args), 1);
        const message = r.errors.at(-1)!;
        assert.match(message, /selected mode is defined more than once/);
        assert.ok(message.length <= 2000 && !message.includes("\x1b"));
        for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(message.split(`${label}:`).length, 2);
        assert.deepEqual(r.output, []);
      }
    }
    assert.equal(admissions, 0);
    assert.equal(existsSync(getDeploymentsDir()), hadDir);
    assert.ok(!existsSync(process.env.PA_REGISTRY_DB!));
    f.file(path, { ...team, deploy_modes: [required] });
    const r = realBuilder(f, "pi", { run: assert.fail }, release);
    assert.equal(await r.start([]), 1);
    assert.match(r.errors.at(-1)!, /needs a ticket/);
  } finally { f.cleanup(); }
});

test("correctly pinned placeholder Markdown cannot supply required guidance on any adapter", async () => {
  const f = fixture();
  try {
    const release = inertRelease(join(f.root, "release"));
    const path = "docs/start.md";
    const repin = (source: string) => {
      f.guidePairs.sources[path].sha256 = f.file(path, source);
      f.file("launch-guide-pairs.yaml", f.guidePairs);
    };
    let dispatches = 0;
    const owner = { async run(host: TrackedDelivery) {
      dispatches++;
      const body = observeFirstTask(host, []);
      assert.equal(body.split("SHARED-DUTY").length, 2);
      assert.doesNotMatch(body, /Other paragraph/);
      return { exitCode: 0 };
    } };
    const placeholder = "# Template: <Role>\n\n<Duty> <Rule>";
    for (const source of [placeholder, "<!-- pa: skip-placeholder-template -->\n## Guide\nText", "<!-- comment -->\n{{DUTY}}"]) {
      repin(source);
      for (const runtime of hosts) {
        const r = realBuilder(f, runtime, owner, release);
        assert.equal(await r.start([]), 1);
        assert.equal(dispatches, 0);
        assert.deepEqual(r.output, []);
        assert.doesNotMatch(r.errors.join("\n"), /<Duty>|DUTY/);
      }
    }
    repin("## Start\n\nSTART-MARKER");
    const { adaptation, ...instruction } = f.declaration.resources.instruction;
    const paragraph = (content: string) => {
      const sha256 = f.file(instruction.path, "## Duty\n\n" + content + "\n\nOther paragraph.\n");
      f.file("launch-selection.yaml", { ...f.declaration, resources: { ...f.declaration.resources, instruction: { ...instruction, sha256 } } });
    };
    for (const content of ["<!-- HIDDEN-CANARY -->", "{{DUTY}}", "<Role> <Duty> <Rule>", "<!-- pa: skip-placeholder-template -->\nDuty"]) {
      paragraph(content);
      for (const runtime of hosts) {
        const r = realBuilder(f, runtime, owner, release);
        assert.equal(await r.start([]), 1, runtime);
        assert.equal(dispatches, 0);
        assert.deepEqual(r.output, []);
        assert.doesNotMatch(r.errors.join("\n"), /<Duty>|DUTY|HIDDEN-CANARY/);
      }
    }
    assert.ok(!existsSync(process.env.PA_REGISTRY_DB!));
    paragraph("Follow the visible duty. SHARED-DUTY");
    for (const source of ["<!-- pa: keep-content -->\n" + placeholder, "## Start\n\nSTART-MARKER"]) {
      repin(source);
      for (const runtime of hosts) {
        const r = realBuilder(f, runtime, owner, release);
        assert.equal(await r.start([]), 0, r.errors.join("\n"));
      }
    }
    assert.equal(dispatches, 6);
  } finally { f.cleanup(); }
});

test("real compact transport refuses withdrawn admission and changed mandatory files before owner dispatch", async () => {
  for (const failure of ["withdrawn-admission", "team-drift", "missing-guide", "symlink-guide", "release-drift"] as const) {
    const f = fixture();
    try {
      let admitted = true, changes = 0, runs = 0;
      const releaseRoot = join(f.root, "release"), release = inertRelease(releaseRoot);
      const r = realBuilder(f, "codex", {
        selection: { ...f.owner, admit: (gate, input) => admitted && f.owner.admit(gate, input) },
        async run() { runs++; return { exitCode: 0 }; },
      }, release, message => {
        if (!message.startsWith("Deployment:")) return;
        changes++;
        const guide = join(f.root, "docs/start.md");
        if (failure === "withdrawn-admission") admitted = false;
        if (failure === "team-drift") writeFileSync(join(f.root, "teams/rogue-one.yaml"), "changed team bytes");
        if (failure === "missing-guide" || failure === "symlink-guide") unlinkSync(guide);
        if (failure === "symlink-guide") symlinkSync(join(f.root, "docs/role.md"), guide);
        if (failure === "release-drift") writeFileSync(join(releaseRoot, closureFiles[1]!), "changed inert dependency");
      });
      assert.equal(await r.start([]), 1);
      assert.equal(changes, 1);
      assert.equal(runs, 0);
      const diagnostic = r.errors.find(s => s.startsWith("Role setup was not confirmed."))!;
      assert.ok(diagnostic && diagnostic.length <= 2000);
      assert.doesNotMatch(diagnostic, /\x1b|changed team bytes/);
      for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) {
        assert.equal(diagnostic.split(`${label}:`).length, 2);
      }
    } finally { f.cleanup(); }
  }
});

test("real compact transport distinguishes primer drift before confirmation from withdrawal after work", async () => {
  const f = fixture();
  try {
    const r = realBuilder(f, "codex", { async run(host) {
      assert.match(host.readPrimer(), /ROLE-MARKER/);
      writeFileSync(host.primerPath, "changed primer bytes");
      assert.throws(() => host.confirmRole(), /drift/);
      assert.equal(host.roleReady(), false);
      assert.throws(() => host.readPrimer(), /delivery/);
      return { exitCode: 0 };
    } });
    assert.equal(await r.start([]), 1);
    assert.match(r.errors.join("\n"), /Role setup was not confirmed/);
  } finally { f.cleanup(); }
  for (const runtime of hosts) {
    const late = fixture();
    try {
      const events: string[] = [];
      const r = realBuilder(late, runtime, { async run(host) {
        observeFirstTask(host, events);
        late.withdraw();
        return { exitCode: 0 };
      } });
      assert.equal(await r.start([]), 1);
      assert.equal(events.filter(event => event === "task-applied").length, 1);
      assert.match(r.errors.at(-1)!, /work may have completed/i);
      assert.doesNotMatch(r.errors.at(-1)!, /withheld|not confirmed|without confirming/);
    } finally { late.cleanup(); }
  }
});

test("real compact startup rejects unsupported Codex capability and raw inputs; inert headless delivery does not run the legacy supervisor", async () => {
  const f = fixture();
  try {
    let runs = 0, detaches = 0, checks = 0;
    const r = realBuilder(f, "codex", {
      capabilities({ request }) {
        checks++;
        return { ...goodCapabilities, codex: { ...goodCapabilities.codex, dedicatedProcess: false, json: !!request.headless } };
      },
      async run() { runs++; return { exitCode: 0 }; },
      async detach(host) {
        detaches++;
        assert.deepEqual(host.args.slice(0, 3), ["exec", "--approve-for-me", "--json"]);
        assert.equal(host.roleReady(), false);
        assert.match(host.readPrimer(), /ROLE-MARKER/);
        host.confirmRole();
        return true;
      },
    });
    for (const args of [["--headless"], ["--mode", "rogue-one"], ["--", "--config", "unsafe"], ["--team", "missing"], ["--team", "rogue-one", "--mode", "missing"]]) {
      assert.equal(await r.start(args), 1);
    }
    assert.equal(checks, 0);
    assert.equal(await r.start([]), 1);
    assert.equal(checks, 1);
    assert.equal(detaches, 0);
    assert.equal(await r.start(["--headless", "--objective", "Inert work"]), 0, r.errors.join("\n"));
    assert.equal(checks, 2);
    assert.equal(detaches, 1);
    assert.equal(runs, 0);
  } finally { f.cleanup(); }
});

test("staged success cannot mask failed compact role delivery or withdrawal after work", async () => {
  for (const runtime of hosts) for (const outcome of ["unconfirmed", "withdrawn", "clean"]) {
    const f = fixture();
    try {
      let id = "", calls = 0;
      const r = realBuilder(f, runtime, { async run(host) {
        calls++;
        id = host.deploymentId;
        if (outcome !== "unconfirmed") observeFirstTask(host, []);
        writePiForegroundCompletion(dirname(host.primerPath), {
          type: "registry_complete", deploymentId: id, timestamp: new Date().toISOString(), status: "success",
        });
        if (outcome === "withdrawn") f.withdraw();
        return { exitCode: 0 };
      } });
      assert.equal(await r.start([]), outcome === "clean" ? 0 : 1);
      assert.equal(calls, 1);
      assert.equal(queryDeploymentStatus(id)?.status, outcome === "clean" ? "success" : "crashed", runtime + " " + outcome);
      if (outcome !== "clean") {
        assert.doesNotMatch(r.output.join("\n"), /recorded as success/);
        assert.match(r.errors.at(-1)!, outcome === "unconfirmed" ? /Role setup was not confirmed/ : /Work may have completed/);
      }
    } finally { f.cleanup(); }
  }
});

test("explicit compact Codex launches require a compatible kickoff before dispatch", async () => {
  const f = fixture();
  try {
    const r = realBuilder(f, "codex", {
      capabilities: () => ({ ...goodCapabilities, passiveRole: false, initializationTurn: false }),
      run: assert.fail, detach: assert.fail,
    });
    for (const args of [["--team", "rogue-one"], ["--objective", "work"], ["--headless", "--objective", "work"]]) {
      assert.equal(await r.start(args), 1);
      assert.match(r.errors.at(-1)!, /compatible startup/);
    }
    assert.deepEqual(r.output, []);
    assert.ok(!existsSync(process.env.PA_REGISTRY_DB!));
  } finally { f.cleanup(); }
});

test("headless withdrawal before the owner call records a refusal without an uncertain handoff", async () => {
  for (const runtime of hosts) for (const path of ["handoff", "detach"]) {
    const f = fixture();
    try {
      let id = "", calls = 0;
      const start = async () => { calls++; return true; };
      const r = realBuilder(f, runtime, { run: assert.fail,
        ...(path === "handoff" ? { restore: () => undefined, handoff: start } : { detach: start }),
      }, undefined, message => {
        if (!message.startsWith("Deployment:")) return;
        id = message.split(" ")[1]!;
        f.withdraw();
      });
      assert.equal(await r.start(["--headless", "--objective", "work"]), 1);
      assert.equal(calls, 0);
      assert.equal(queryDeploymentStatus(id)?.status, "crashed");
      const notice = r.errors.at(-1)!;
      assert.match(notice, /before handing over/);
      assert.doesNotMatch(notice, /may have started|nothing was recorded|\x1b/);
      assert.ok(notice.length <= 2000 && notice.includes(id));
      for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(notice.split(`${label}:`).length, 2);
    } finally { f.cleanup(); }
  }
});

test("direct detach failure permanently withholds role confirmation, resume and operations", async () => {
  const f = fixture();
  try {
    const backend = fixtureProvider(f.dir);
    const store = initializeTrackedOperationStore(join(f.dir, "detach.sqlite"), backend.provider.identity);
    const operations = trackedOperationOwner(store, backend.provider, { now: backend.now });
    for (const outcome of ["unconfirmed", "false", "throw", "confirmed-then-false", "confirmed-then-throw"] as const) {
      const confirmed = outcome.startsWith("confirmed-");
      const before = backend.events().length;
      let retained: TrackedDelivery | undefined;
      const r = realBuilder(f, "pi", {
        operations, run: assert.fail,
        async detach(host) {
          host.readPrimer();
          if (confirmed) {
            host.confirmRole();
            const adapter = host.registrations.find(a => a.duties.some(d => d.id === "pi.tool-check"))!.adapter;
            assert.equal(await host.operations!.register(adapter), true);
            assert.equal((await host.operations!.lookup(request(String(42 + before)))).status, "performed");
          }
          retained = host;
          if (outcome.endsWith("throw")) throw Error("private owner error");
          return outcome === "unconfirmed";
        },
      }, inertRelease(join(f.root, "release")));
      assert.equal(await r.start(["--headless", "--objective", "inert"]), 1);
      assert.ok(retained);
      const message = r.errors.at(-1)!;
      assert.match(message, confirmed ? /role setup was confirmed.*work may have completed/i : /dependent work remains withheld/);
      if (confirmed) assert.doesNotMatch(message, /remains withheld/);
      assert.ok(message.length <= 2000);
      assert.doesNotMatch(message, /\x1b/);
      assert.ok(message.includes("pa status " + retained.deploymentId));
      for (const field of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(message.split(field + ":").length, 2);
      assert.doesNotMatch(r.errors.join("\n"), /private owner error/);
      assert.throws(() => retained!.confirmRole(), /delivery/);
      assert.equal(retained.roleReady(), false);
      assert.throws(() => retained!.resume(), /delivery/);
      assert.throws(() => retained!.readGuide("docs/later.md", "before-stage"), /delivery/);
      const adapter = retained.registrations.find(a => a.duties.some(d => d.id === "pi.tool-check"))!.adapter;
      assert.equal(await retained.operations!.register(adapter), false);
      assert.equal((await retained.operations!.lookup(request("42"))).status, "denied");
      assert.equal(backend.registrations().length, before + Number(confirmed));
      assert.equal(backend.events().length, before + Number(confirmed));
    }
  } finally { f.cleanup(); }
});

test("compact supervisor records the exit branch with the same injected worktree client", async () => {
  const f = fixture();
  try {
    const bin = join(f.dir, "bin");
    mkdirSync(bin);
    symlinkSync(execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), join(bin, "git"));
    writeFileSync(join(f.dir, "config/repos.yaml"), `repos:\n  fixture:\n    path: ${f.repo}\n    prefix: PAP\n    develop_branch: develop\n`);
    const store = new TicketStore();
    const ticket = store.create({ project: "fixture", title: "Fixture", summary: "Fixture", description: "",
      status: "implementing", priority: "high", type: "feature", assignee: "builder", estimate: "M",
      from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }, "test").id;
    const branch = `feature/${ticket}-compact`;
    const lease = { path: f.checkout, leaseId: "fixture-lease", leaseHolder: `pa:fixture:${ticket}` };
    let acquired = false, inside = false, exitChecks = 0;
    const worktree = { treehouse: {
      inspectAvailability() {
        if (inside) exitChecks++;
        return { entries: acquired ? [{ ...lease, leased: true }] : [], hasAvailable: !acquired };
      },
      getLease() { assert.equal(acquired, false); acquired = true; return lease; },
    } };
    let retained: ReturnType<NonNullable<TrackedDeliveryOwner["restore"]>>;
    let offer: Parameters<NonNullable<TrackedDeliveryOwner["handoff"]>>[0] | undefined;
    const deliveryOwner: TrackedDeliveryOwner = {
      selection: f.owner, capabilities: () => goodCapabilities,
      retain(_, selected) { retained = selected; }, restore: () => retained,
      async handoff(value) { offer = value; return true; },
      async run(host) {
        observeFirstTask(host, []);
        assert.equal(host.options.cwd, f.checkout);
        git(["switch", "-c", branch], f.checkout);
        inside = true;
        return { exitCode: 0 };
      },
    };
    const errors: string[] = [];
    const deps = { cwd: f.repo, worktree, deliveryOwner, binary: join(bin, "inert-pi"), runningSessions: () => [],
      io: { stdout() {}, stderr: (s: string) => errors.push(s) } };
    writeFileSync(deps.binary, "inert", { mode: 0o700 });
    const env = { PATH: bin, NO_COLOR: "1", PA_TREEHOUSE_BINARY: join(bin, "no-treehouse") };
    assert.equal(await runTrackedPi(["--headless", "--objective", "fixture", "--ticket", ticket, "--ticket-worktree"], { ...deps, env }), 0, errors.join("\n"));
    assert.ok(offer);
    assert.deepEqual(readWorktreeBindings(), [{ ...lease, ticket, repoKey: "fixture" }]);
    assert.equal(await runTrackedPi([], { ...deps, env: { ...offer.env, [PA_HEADLESS_SUPERVISOR_ENV]: offer.deploymentId } }), 0, errors.join("\n"));
    assert.ok(exitChecks > 0, errors.join("\n"));
    assert.deepEqual(readWorktreeBindings().at(-1), { ...lease, ticket, repoKey: "fixture", branch });
    assert.equal(store.get(ticket)?.linkedBranches[0]?.branch, branch);
    assert.doesNotMatch(errors.join("\n"), /binding/);
  } finally { f.cleanup(); }
});

for (const runtime of hosts) test(`P4 ${runtime}: actual tracked handoff holds tampering, restores role and claims once`, async () => {
  const f = fixture();
  try {
    const entered = latch(), done = latch();
    const offers: Parameters<NonNullable<TrackedDeliveryOwner["handoff"]>>[0][] = [];
    const retained = new Map<string, ReturnType<NonNullable<TrackedDeliveryOwner["restore"]>>>();
    let dispatches = 0, reads = 0, tasks = 0, supervisorError: unknown;
    const owner = {
      selection: f.owner, capabilities: () => goodCapabilities,
      retain(id, selected) { retained.set(id, selected); },
      restore(id) { return retained.get(id); },
      async handoff(offer) { offers.push(offer); return true; },
      async run(host) {
        dispatches++;
        try {
          assert.equal(host.roleReady(), false);
          assert.match(host.readPrimer(), /ROLE-MARKER/); reads++;
          assert.throws(() => host.resume());
          host.confirmRole();
          assert.equal(host.resume().roleReady(), true);
          assert.throws(() => host.resume().readPrimer());
          tasks++;
          entered.release(); await done.wait;
          return { exitCode: 0 };
        } catch (error) { supervisorError = error; entered.release(); throw error; }
      },
    } satisfies TrackedDeliveryOwner;
    const r = realBuilder(f, runtime, owner);
    assert.equal(await r.start(["--headless", "--objective", "explicit inert work"]), 0, r.errors.join("\n"));
    assert.match(r.output.join("\n"), /Role delivery is not yet confirmed/);
    const [offer] = offers;
    assert.ok(offer);
    const { env, deploymentId } = offer;
    const dir = join(getDeploymentsDir(), deploymentId);
    // develop reads supervisor.digest before claiming Codex and opens
    // headless-launch.json before claiming Pi or Claude, even without a release.
    assert.equal(existsSync(join(dir, "supervisor.digest")), false);
    assert.equal(existsSync(join(dir, "headless-launch.json")), false);
    const launchFile = join(dir, "compact-launch.json");
    const raw = readFileSync(launchFile, "utf8");
    const errors: string[] = [];
    const sup = (overrides: NodeJS.ProcessEnv = {}, installed: TrackedDeliveryOwner | null = owner) => builders[runtime]([], {
      cwd: f.repo, env: { ...env, [PA_HEADLESS_SUPERVISOR_ENV]: deploymentId, ...overrides }, binary: r.binary,
      deliveryOwner: installed ?? undefined, io: { stdout() {}, stderr: message => { errors.push(message); } },
      run: installed ? undefined : async () => assert.fail("legacy must not dispatch compact handoff"),
    });
    assert.throws(() => resumeCompactDelivery(deploymentId, runtime, env, owner));
    assert.equal(await sup({}, null), 1);
    assert.equal(existsSync(join(dir, "runtime.started")), false);
    assert.equal(existsSync(join(dir, "supervisor.started")), false);
    assert.equal(queryDeploymentStatus(deploymentId)?.status, "running");
    assert.equal(await sup({ PA_MODE: "altered" }), 1);
    const refusal = errors.at(-1)!;
    assert.match(refusal, /^PA did not confirm this background supervisor\./);
    assert.match(refusal, /reconcile it before another start/);
    assert.doesNotMatch(refusal, /\x1b|explicit inert work|nothing was recorded/);
    for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(refusal.split(`${label}:`).length, 2);
    assert.ok(refusal.length <= 2000);
    type Retained = { args: string[]; lifecycle: { version: string }; generation: string };
    for (const mutate of [(item: Retained) => item.args.push("altered"), (item: Retained) => { item.lifecycle.version = "unknown/v9"; }, (item: Retained) => { item.generation = "other-session"; }]) {
      const item = JSON.parse(raw) as Retained; mutate(item); writeFileSync(launchFile, JSON.stringify(item));
      assert.equal(await sup(), 1);
    }
    writeFileSync(launchFile, raw);
    assert.equal(await sup({}, { ...owner, restore: () => undefined }), 1);
    assert.equal(dispatches, 0);
    const first = sup();
    try {
      await Promise.race([entered.wait, first.then(() => assert.fail("supervisor did not reach role readiness"))]);
      if (supervisorError) throw supervisorError;
      assert.equal(queryDeploymentStatus(deploymentId)?.status, "running", "first supervisor before duplicate");
      assert.equal(await sup(), 1);
      assert.equal(queryDeploymentStatus(deploymentId)?.status, "running", "first supervisor after duplicate");
      const resumed = resumeCompactDelivery(deploymentId, runtime, env, owner);
      const backend = fixtureProvider(f.dir);
      const store = initializeTrackedOperationStore(join(f.dir, "added.sqlite"), backend.provider.identity);
      assert.throws(() => resumeCompactDelivery(deploymentId, runtime, env, {
        ...owner, operations: trackedOperationOwner(store, backend.provider),
      }));
      assert.equal(resumed.roleReady(), true);
      assert.equal(resumed.readGuide("docs/later.md", "before-stage"), "## Later\n\nLATER-MARKER");
      assert.throws(() => resumed.readPrimer());
      assert.deepEqual([dispatches, reads, tasks], [1, 1, 1]);
    } finally { done.release(); await first; }
    assert.equal(await first, 0);
    assert.equal(await sup(), 1);
    assert.throws(() => resumeCompactDelivery(deploymentId, runtime, env, owner));
  } finally { f.cleanup(); }
});

test("lost offer replies retain the original operation authority and never warrant replay", async () => {
  for (const reply of ["throw", "false"]) {
    const f = fixture(), done = latch(), entered = latch();
    let supervisor: Promise<number> | undefined;
    try {
      const backend = fixtureProvider(f.dir);
      const store = initializeTrackedOperationStore(join(f.dir, "original.sqlite"), backend.provider.identity);
      const original = () => trackedOperationOwner(store, backend.provider, { now: backend.now });
      const otherDir = join(f.dir, "other");
      mkdirSync(otherDir, { mode: 0o700 });
      const other = fixtureProvider(otherDir);
      const provider = { ...other.provider, identity: "alternate-authority" };
      const different = trackedOperationOwner(initializeTrackedOperationStore(join(otherDir, "other.sqlite"), provider.identity), provider);
      const empty = trackedOperationOwner(initializeTrackedOperationStore(join(otherDir, "empty.sqlite"), backend.provider.identity), backend.provider);
      let retained: ReturnType<NonNullable<TrackedDeliveryOwner["restore"]>>;
      let offer: Parameters<NonNullable<TrackedDeliveryOwner["handoff"]>>[0] | undefined;
      let calls = 0;
      const owner: TrackedDeliveryOwner = {
        selection: f.owner, capabilities: () => goodCapabilities, operations: original(),
        retain(_, selected) { retained = selected; }, restore() { return retained; },
        async handoff(input) {
          offer = input;
          supervisor = runTrackedPi([], {
            cwd: f.repo, binary: r.binary, deliveryOwner: owner,
            env: { ...input.env, [PA_HEADLESS_SUPERVISOR_ENV]: input.deploymentId },
            io: { stdout() {}, stderr() {} },
          });
          await Promise.race([entered.wait, supervisor]);
          if (reply === "throw") throw Error("private owner error");
          return false;
        },
        async run(host) {
          calls++;
          observeFirstTask(host, []);
          const adapter = host.registrations.find(a => a.duties.some(d => d.id === "pi.tool-check"))!.adapter;
          if (!await host.operations!.register(adapter)) throw Error("registration failed");
          await host.operations!.lookup(request("42"));
          entered.release();
          await done.wait;
          return { exitCode: 0 };
        },
      };
      const r = realBuilder(f, "pi", owner, inertRelease(join(f.root, "release")));
      assert.equal(await r.start(["--headless", "--objective", "explicit inert work"]), 1);
      assert.ok(offer);
      const { deploymentId, env } = offer;
      assert.equal(queryDeploymentStatus(deploymentId)?.status, "running");
      assert.deepEqual(backend.events().map(e => e.id), ["42"]);
      const resume = (operations: TrackedDeliveryOwner["operations"]) =>
        resumeCompactDelivery(deploymentId, "pi", env, { ...owner, operations });
      for (const replacement of [different, empty, undefined, trackedOperationOwner(store, provider)]) {
        assert.throws(() => resume(replacement));
      }
      const recovered = resume(original()).operations!;
      assert.equal(await recovered.reconcile(request("42")), "completed");
      assert.equal((await recovered.lookup(request("42"))).status, "completed");
      assert.deepEqual([calls, backend.events().length, other.events().length, other.registrations().length], [1, 1, 0, 0]);
      const error = r.errors.at(-1)!;
      assert.match(error, /work may have started/);
      assert.ok(error.includes(`pa status ${deploymentId}`));
      assert.doesNotMatch(error, /withheld|private owner error|\x1b/);
      assert.ok(error.length <= 2000);
      for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(error.split(`${label}:`).length, 2);
      done.release();
      assert.equal(await supervisor, 0);
    } finally { done.release(); await supervisor; f.cleanup(); }
  }
});

test("P4 actual Pi transport: external counts survive lost replies, contention, cancellation and owner restart", async () => {
  const f = fixture();
  try {
    const backend = fixtureProvider(f.dir);
    const store = initializeTrackedOperationStore(join(f.dir, "fixture-operations.sqlite"), backend.provider.identity);
    const operations = trackedOperationOwner(store, backend.provider, { now: backend.now });
    const r = realBuilder(f, "pi", { operations, async run(host) {
      const initial = host.operations!;
      assert.equal(await initial.register(host.registrations[0]!.adapter), false);
      assert.equal((await initial.lookup(request("42"))).status, "denied");
      observeFirstTask(host, []);
      const adapter = host.registrations.find(a => a.duties.some(d => d.id === "pi.tool-check"))!.adapter;
      backend.controls.loseRegistration = true;
      const resumed = host.resume().operations!;
      assert.ok((await Promise.all([initial.register(adapter), resumed.register(adapter)])).includes(true));
      assert.equal(await resumed.register(adapter), true);
      assert.equal(await resumed.register("same-name-substitute"), false);
      assert.deepEqual(backend.registrations().map(a => a.count), [1]);

      const waiting = latch(), allowAccess = latch();
      backend.controls.beforeAccess = async () => { waiting.release(); await allowAccess.wait; };
      const cancelled = initial.lookup(request("41"));
      try {
        await waiting.wait;
        assert.equal(await resumed.reconcile(request("41"), true), "held");
      } finally { allowAccess.release(); }
      assert.equal((await cancelled).status, "held");
      assert.equal((await host.resume().operations!.lookup(request("41"))).status, "held");
      assert.deepEqual(backend.events(), []);

      const pause = latch(), entered = latch();
      backend.controls.beforeAccess = async attempt => { if (attempt.id === "42") { entered.release(); await pause.wait; } };
      const first = initial.lookup(request("42"));
      try {
        await entered.wait;
        assert.deepEqual(backend.events(), []);
        assert.equal((await resumed.lookup({ ...request("42"), alias: "fixture.lookup" })).status, "held");
        assert.equal((await resumed.lookup({ ...request("42"), key: "altered" })).status, "denied");
        assert.equal(await resumed.reconcile(request("42"), true), "held");
        assert.deepEqual(await resumed.lookup(request("43")), { status: "performed", value: "A" });
        assert.deepEqual(backend.events().map(e => e.id), ["43"]);
        backend.controls.proveExclusion = true;
        assert.equal(await resumed.reconcile(request("42"), true), "excluded");
        backend.controls.beforeAccess = async () => {};
        backend.value("B");
        backend.controls.loseReply = true;
        assert.equal((await resumed.lookup(request("42"))).status, "held");
      } finally { pause.release(); await first; }
      assert.equal((await first).status, "held");
      assert.equal(await resumed.reconcile(request("42")), "completed");
      assert.deepEqual(await resumed.lookup(request("42")), { status: "completed" });
      assert.deepEqual(backend.events().map(e => [e.id, e.value]), [["43", "A"], ["42", "B"]]);
      backend.controls.loseReply = false;
      backend.value("C");
      assert.deepEqual(await resumed.lookup(request("53")), { status: "performed", value: "C" });
      assert.deepEqual(backend.events().map(e => e.value), ["A", "B", "C"]);
      const actual = backend.grants[0]!.registration;
      backend.replaceRegistration(actual, "substituted", 2);
      assert.equal(await resumed.register(adapter), false);
      assert.equal((await resumed.lookup(request("substitute"))).status, "denied");
      assert.equal(backend.events().length, 3);
      unlinkSync(store.path);
      assert.equal((await resumed.lookup(request("42"))).status, "denied");
      assert.equal(await resumed.reconcile(request("42")), "held");
      return { exitCode: 0 };
    } }, inertRelease(join(f.root, "release")));
    assert.equal(await r.start([]), 0, r.errors.join("\n"));
  } finally { f.cleanup(); }
});

test("P4 actual Codex transport: native and fresh matching proof at boundary; late, expired and withdrawn work never opens fixture", async () => {
  const f = fixture();
  try {
    const backend = fixtureProvider(f.dir);
    const store = initializeTrackedOperationStore(join(f.dir, "fixture-operations.sqlite"), backend.provider.identity);
    let releaseEligible = true;
    const operations = trackedOperationOwner(store, backend.provider, { now: backend.now, timeoutMs: 100 });
    const r = realBuilder(f, "codex", { operations, async run(host) {
      observeFirstTask(host, []);
      const ongoing = host.operations!;
      const adapter = host.registrations.find(a => a.duties.some(d => d.id === "codex.tool-check"))!.adapter;
      assert.equal(await ongoing.register(adapter), true);
      assert.equal((await ongoing.lookup(request("unverified"))).status, "denied");
      assert.equal((await ongoing.lookup({ ...request("unverified"), alias: "fixture.lookup" })).status, "denied");
      backend.controls.codex = true;
      backend.controls.native = false;
      assert.equal((await ongoing.lookup(request("native-denial"))).status, "denied");
      backend.controls.native = true;
      assert.equal((await ongoing.lookup({ ...request("peer"), caller: "lookalike" })).status, "denied");
      for (const [id, answer] of [
        ["missing", () => undefined],
        ["wrong-attempt", (d: NonNullable<ReturnType<typeof backend.controls.answer>>) => ({ ...d, attempt: "different" })],
        ["wrong-input", (d: NonNullable<ReturnType<typeof backend.controls.answer>>) => ({ ...d, request: "different" })],
      ] as const) {
        backend.controls.answer = answer;
        assert.equal((await ongoing.lookup(request(id))).status, "denied");
      }
      backend.controls.answer = d => d;
      const late = latch();
      backend.controls.beforeDecision = () => late.wait;
      assert.equal((await ongoing.lookup(request("late"))).status, "held");
      late.release();
      backend.controls.beforeDecision = async () => {};
      backend.controls.beforeAccess = async () => backend.advance(25);
      assert.equal((await ongoing.lookup(request("expired"))).status, "held");
      backend.controls.beforeAccess = async () => {};
      assert.deepEqual(await ongoing.lookup(request("allowed")), { status: "performed", value: "A" });
      backend.controls.beforeAccess = async () => { releaseEligible = false; };
      assert.equal((await ongoing.lookup(request("withdrawn"))).status, "held");
      assert.equal(host.roleReady(), false);
      assert.deepEqual(backend.events().map(event => event.id), ["allowed"]);
      return { exitCode: 0 };
    } }, inertRelease(join(f.root, "release"), new Set(), () => releaseEligible));
    assert.equal(await r.start([]), 1);
  } finally { f.cleanup(); }
});

test("P4 retained generation survives switching defaults and rollback; withdrawal prevents recovery", async () => {
  const f = fixture();
  try {
    let current = f.owner.generation;
    const retained = new Map<string, ReturnType<NonNullable<TrackedDeliveryOwner["restore"]>>>();
    const offers: Parameters<NonNullable<TrackedDeliveryOwner["handoff"]>>[0][] = [];
    const seen: string[] = [];
    const a = f.owner;
    let latest: TrackedSelectionOwner = a;
    const owner = {
      get selection() { return latest; }, capabilities: () => goodCapabilities,
      retain(id, selection) { retained.set(id, selection); seen.push(selection.record.generation); },
      restore(id) { return retained.get(id); },
      async handoff(offer) { offers.push(offer); return true; },
      async run() { return { exitCode: 0 }; },
    } satisfies TrackedDeliveryOwner;
    const start = () => realBuilder(f, "pi", owner).start(["--headless", "--objective", "Same independent request"]);
    assert.equal(await start(), 0);
    const original = offers[0]!;
    current = "generation-b";
    latest = { ...a, generation: current, eligible: () => true };
    assert.equal(await start(), 0);
    assert.throws(() => resumeCompactDelivery(original.deploymentId, "pi", original.env, { ...owner, restore: () => retained.get(offers[1]!.deploymentId) }));
    const enter = latch(), exit = latch();
    const effects: string[] = [], errors: string[] = [];
    const supervisor = builders.pi([], { cwd: f.repo, env: { ...original.env, [PA_HEADLESS_SUPERVISOR_ENV]: original.deploymentId },
      deliveryOwner: { ...owner, async run(host) { observeFirstTask(host, effects); enter.release(); await exit.wait; return { exitCode: 0 }; } },
      io: { stdout() {}, stderr(message) { errors.push(message); } },
    });
    try {
      await Promise.race([enter.wait, supervisor.then(() => assert.fail("original not restored"))]);
      const binding = resumeCompactDelivery(original.deploymentId, "pi", original.env, owner);
      assert.equal(binding.roleReady(), true);
      latest = a;
      assert.equal(await start(), 0);
      assert.deepEqual(seen, [a.generation, current, a.generation]);
      assert.equal(new Set(offers.map(offer => offer.deploymentId)).size, 3);
      assert.equal(binding.roleReady(), true);
      f.withdraw();
      assert.equal(binding.roleReady(), false);
      assert.throws(() => resumeCompactDelivery(original.deploymentId, "pi", original.env, owner));
    } finally { exit.release(); await supervisor; }
    assert.equal(await supervisor, 1);
    assert.equal(effects.filter(action => action === "task-applied").length, 1);
    const diagnostic = errors.at(-1)!;
    assert.match(diagnostic, /work may have completed/i);
    assert.match(diagnostic, /reconcile/i);
    assert.ok(diagnostic.includes(original.deploymentId) && diagnostic.length <= 2000);
    assert.doesNotMatch(diagnostic, /withheld|not confirmed|without confirming|\x1b/);
    for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(diagnostic.split(`${label}:`).length, 2);
  } finally { f.cleanup(); }
});

test("P4 independent supervisor processes serialize one durable compact start transition", async () => {
  const f = fixture();
  try {
    const file = join(f.dir, "inert-executable");
    writeFileSync(file, "data only; never executed", { mode: 0o700 });
    const { sealTrackedSession, trackedRoleState } = await import("../deploy/tracked-session.js");
    const seal = sealTrackedSession(f.dir, file, {}, sha("test primer"));
    const moduleUrl = new URL("../deploy/tracked-session.ts", import.meta.url).href;
    const program = `import { trackedRoleState } from ${JSON.stringify(moduleUrl)};
      const [dir, seal] = process.argv.slice(1);
      try { trackedRoleState(dir, JSON.parse(seal)).advance('prepared', 'offered'); console.log('claimed'); }
      catch { console.log('refused'); }`;
    const worker = () => promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program, f.dir, JSON.stringify(seal)], { timeout: 10_000 });
    const outcomes = await Promise.all([worker(), worker()]);
    assert.deepEqual(outcomes.map(item => item.stdout.trim()).sort(), ["claimed", "refused"]);
    const store = trackedRoleState(f.dir, seal);
    assert.equal(store.is("offered"), true);
    assert.throws(() => store.advance("prepared", "offered"));
  } finally { f.cleanup(); }
});

test("P4 restarted fixture coordinators share one logical operation and independent filesystem effect", async () => {
  const f = fixture();
  try {
    const trace = join(f.dir, "process-effects"), fixtureFile = join(f.dir, "provider-data");
    writeFileSync(fixtureFile, "A"); writeFileSync(trace, "");
    const owner = "process-fixture-owner";
    const store = initializeTrackedOperationStore(join(f.dir, "process-journal.sqlite"), owner);
    const moduleUrl = new URL("../deploy/tracked-operation.ts", import.meta.url).href;
    const program = `import { readFileSync, appendFileSync, writeFileSync } from 'node:fs';
      import { trackedOperationOwner } from ${JSON.stringify(moduleUrl)};
      const [store, owner, data, trace, id] = process.argv.slice(1);
      const setup = trace + '.registration';
      const provider = { identity: owner, eligible: () => true,
        registration() { try { return { pin: readFileSync(setup, 'utf8'), count: 1 }; } catch (error) { if (error.code === 'ENOENT') return 'absent'; throw error; } },
        async install(binding, activate) { activate(() => writeFileSync(setup, binding.pin, { flag: 'wx' })); },
        member: a => a.caller === 'fixture-caller', nativeAllow: () => true,
        knownOperation: id => readFileSync(trace, 'utf8').split('\\n').some(line => line.startsWith(id + ':')) ? 'known' : 'absent',
        async decision(a) { return { allow: true, attempt: a.attempt, request: a.request, expiresAt: Date.now() + 1500 }; },
        async perform(a, access) { return access(() => { const value = readFileSync(data, 'utf8'); appendFileSync(trace, a.id + ':' + a.attempt + ':' + value + '\\n'); return value; }); },
        async outcome(a) { if (readFileSync(trace, 'utf8').split('\\n').includes(a.id + ':' + a.attempt + ':A')) return { attempt: a.attempt, request: a.request, status: 'completed' }; }
      };
      // The process fixture pins one independent selected identity; adapter
      // launch, receipt verification and role authority are checked separately.
      const session = trackedOperationOwner(JSON.parse(store), provider).bind({ deploymentId: 'd-111111', sessionId: 'fixture-session',
        selection: { intent: { host: 'pi' }, release: { closure: 'fixture-closure', registrations: [{ adapter: 'fixture-adapter', duties: [{ id: 'pi.tool-check', provider: 'shared.tool-check' }] }] } }
      }, () => {});
      if (id === 'register') console.log(await session.register('fixture-adapter'));
      else console.log((await session.lookup({ id, alias: 'lookup', caller: 'fixture-caller', key: 'fixture' })).status);`;
    const worker = async (id: string) => (await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program,
      JSON.stringify(store), owner, fixtureFile, trace, id], { timeout: 10_000 })).stdout.trim();
    assert.equal(await worker("register"), "true");
    const raced = await Promise.all([worker("42"), worker("42"), worker("43")]);
    assert.ok(["held", "completed"].includes(raced[0]!) || ["held", "completed"].includes(raced[1]!));
    assert.equal(raced[2], "performed");
    assert.equal(await worker("42"), "completed");
    assert.deepEqual(readFileSync(trace, "utf8").trimEnd().split("\n").map(line => line.split(":")[0]).sort(), ["42", "43"]);
  } finally { f.cleanup(); }
});
