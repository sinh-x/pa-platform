import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import yaml from "js-yaml";
import { hosts, launches, modeRules, selection, type Host, type Launch } from "../../packages/pa-core/src/__tests__/fixtures/pap-466/expectations.js";
import { bytes, ceiling, compareHooks, containedRead, measure, measureReads, opening, resolveMode, route, selectedSkills, sha, sharedParagraph, target, taskAdapt, verifySource, type Phase, type Read } from "../../packages/pa-core/src/__tests__/pap-466-prototype.js";

const expectedPAPC = "429263761c6abd8e4c5f9c6d7590cb4db4bd1a5c";
const sourceCommit = "8bc024d6bd82586d325296f0d7f338c793e43484";
const p0 = "83fbaa62baa585a9cb311e87bc1e8a32762a6b91";
const delivery = "docs/contracts/launch-guide-pairs-v1.md";
const [configArg, scratchArg, ...extra] = process.argv.slice(2);
assert.ok(configArg && scratchArg && !extra.length,
  "Provide the exact PAPC checkout and an existing directory for disposable P0 preview files.");
assert.ok(existsSync(configArg), "Requested PAPC checkout is missing.");
const config = realpathSync(configArg), scratch = realpathSync(scratchArg);
const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], {
  env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
});
const head = (root: string, ref: string) => git(root, "rev-parse", ref).toString().trim();
assert.equal(head(config, "--show-toplevel"), config, "Select the PAPC worktree root");
assert.equal(head(config, "HEAD"), expectedPAPC, "PAPC pin changed; rebaseline under the contract owners");
assert.equal(head(config, "HEAD^"), sourceCommit);
assert.equal(git(config, "status", "--porcelain").length, 0, "PAPC input must be clean");
const pa = process.cwd();
assert.equal(head(pa, "--show-toplevel"), pa, "Run from the PA worktree root");
assert.ok(["HEAD", "HEAD^"].some(ref => head(pa, ref) === p0), "Select P0 or its P1 child");
const runtimePaths = ["packages/pa-core/src", "packages/pi-pa/src", "packages/claudecode-pa/src", "packages/codex-pa/src"];
const changed = git(pa, "diff", "--name-only", p0, "--", ...runtimePaths).toString().trim().split("\n").filter(Boolean);
assert.ok(changed.every(path => /^packages\/pa-core\/src\/__tests__\/(pap-466-|fixtures\/pap-466\/)/.test(path)), "P0 runtime sources changed; no inherited baseline");
assert.ok(scratch !== config && !scratch.startsWith(config + "/"), "Preview fixtures must stay outside PAPC");
assert.ok(scratch !== pa && !scratch.startsWith(pa + "/"), "Preview fixtures must stay outside the PA worktree");

const sources = new Map<string, Buffer>();
function data(path: string) {
  let value = sources.get(path);
  if (!value) {
    value = containedRead(config, path);
    assert.equal(sha(value), sha(git(config, "show", `${expectedPAPC}:${path}`)), `Working source differs from release: ${path}`);
    sources.set(path, value);
  }
  return value;
}
const text = (path: string) => new TextDecoder("utf-8", { fatal: true }).decode(data(path));
const yamlFile = <T,>(path: string) => yaml.load(text(path), { schema: yaml.JSON_SCHEMA }) as T;
type Resource = { path: string; sha256: string; kind: string; provider: string; required: boolean; intent: string; phase: string; section?: string; paragraph?: number; dependsOn?: string[]; trigger?: string; sections?: Record<Host, string> };
type Contract = { schemaVersion: string; status: string; scope: string; startupBudget: { targetBytes: number; ceilingBytes: number }; defaults: { resources: string[] };
  sources: { teams: string; guidePairs: string; skillGroups: { operating: { path: string; field: string; intent: string } } }; resources: Record<string, Resource>; teams: object; modes: object; hosts: Record<Host, { mapping: string; launchTypes: Launch[] }> };
const contract = yamlFile<Contract>("launch-selection.yaml");
assert.deepEqual([contract.schemaVersion, contract.status, contract.scope], ["pa-launch-selection/v1", "staged", "ordinary-tracked"]);
assert.deepEqual(contract.startupBudget, { targetBytes: target, ceilingBytes: ceiling });
assert.deepEqual(contract.defaults.resources, selection);
assert.deepEqual(Object.keys(contract.resources), selection);
assert.deepEqual([contract.teams, contract.modes], [{}, {}]);
assert.deepEqual(contract.sources.skillGroups, { operating: { path: "skills/default-selection.yaml", field: "skills", intent: "reference" } });
assert.deepEqual(contract.hosts, {
  pi: { mapping: "pi-paths", launchTypes: launches }, claudecode: { mapping: "claude-plugin", launchTypes: launches }, codex: { mapping: "codex-reference", launchTypes: launches },
});
const [instruction, policy, workflow] = selection.map(id => contract.resources[id]!);
assert.ok(instruction && policy && workflow);
for (const res of [instruction, policy, workflow]) {
  assert.equal(res.required, true);
  verifySource(res.path, data(res.path), res.sha256);
}
assert.deepEqual([instruction.kind, instruction.provider, instruction.intent, instruction.phase], ["instruction", "papc-guidance", "inline", "startup"]);
assert.deepEqual([policy.kind, policy.provider, policy.intent, policy.phase], ["policy", "pa-hook-release", "native-owner", "before-work"]);
assert.deepEqual([workflow.kind, workflow.provider, workflow.intent, workflow.phase, workflow.dependsOn, workflow.trigger, workflow.sections],
  ["workflow", "papc-guidance", "reference", "on-request", ["tracked-hook-policy"], "explicit-ticket-guidance", { pi: "Pi", claudecode: "Claude Code", codex: "Codex" }]);
const task = sharedParagraph(text(instruction.path), instruction.section!, instruction.paragraph!);
const workflowText = text(workflow.path);
for (const host of hosts) assert.ok(workflowText.includes(`\n## ${workflow.sections![host]}\n`), `Missing workflow guidance section: ${host}`);
const hookChecks = Object.fromEntries(hosts.flatMap(host => launches.map(launch => [`${host}.${launch}`, compareHooks(host, launch, data(policy.path))])));

type Gate = { gate: string; launch: string; holdHosts?: string[]; excludeHosts?: string[]; opening?: string; page?: string };
type GuideMap = { schemaVersion: string; status: string; sourceCommit: string; sources: Record<string, { sha256: string; firstUse: Phase }>;
  pageTemplates: Record<string, string>; openingGroups: Record<string, string[]>; modes: Record<string, Gate> };
const map = yamlFile<GuideMap>(contract.sources.guidePairs);
assert.deepEqual([map.schemaVersion, map.status, map.sourceCommit], ["pa-launch-guide-pairs/v1", "staged", sourceCommit]);
for (const [path, meta] of Object.entries(map.sources)) {
  verifySource(path, data(path), meta.sha256);
  assert.equal(sha(git(config, "show", `${sourceCommit}:${path}`)), meta.sha256, `Retained source drift: ${path}`);
}

type Agent = { name: string; role: string; instruction?: string };
type Skill = { name: string; "inject-as": string };
type Mode = { id: string; agents?: string[]; objective?: string; global_docs?: string[]; require_ticket?: boolean; project_guides?: object; skills?: Skill[]; [key: string]: unknown };
type Team = { name: string; default_mode: string; objective: string; instruction?: string; context?: object; description: string; agents?: Agent[]; global_docs?: string[]; deploy_modes: Mode[]; [key: string]: unknown };
const unique = <T,>(items: T[]) => [...new Set(items)];
const modeInventory = [];
const routes = [];
const previewRows: { id: string; host: Host; launch: Launch; variant: string }[] = [];
const directory = contract.sources.teams;
for (const name of readdirSync(join(config, directory)).filter(file => file.endsWith(".yaml")).sort()) {
  const teamFile = `${directory}/${name}`;
  const team = yamlFile<Team>(teamFile);
  assert.equal(team.name, basename(name, ".yaml"));
  const defaultMode = resolveMode(team.deploy_modes, team.default_mode);
  for (const mode of team.deploy_modes) {
    assert.equal(resolveMode(team.deploy_modes, team.default_mode, mode.id), mode);
    const id = `${team.name}/${mode.id}`;
    const gate = map.modes[id];
    assert.ok(Object.hasOwn(modeRules, id) && gate, `Need independent mode-owner expectation: ${id}`);
    const { default: isDefault = false, ticket = false, ...expected } = modeRules[id as keyof typeof modeRules] as Gate & { default?: boolean; ticket?: boolean };
    assert.deepEqual(gate, expected, `Route declaration drift: ${id}`);
    assert.equal(defaultMode === mode, isDefault);
    assert.equal(!!mode.require_ticket, ticket);
    assert.deepEqual(Object.keys(mode.project_guides ?? {}), [], `Project-specific opening duties require a new map: ${id}`);
    // At this pin neither layer selects operating; do not open the profile list.
    const skills = selectedSkills([], [], mode.skills ?? []);
    assert.deepEqual(skills, [], `Rebaseline explicit mode skills: ${id}`);
    const agents = (team.agents ?? []).filter(agent => !mode.agents || mode.agents.includes(agent.name));
    if (mode.agents) assert.deepEqual(new Set(agents.map(agent => agent.name)), new Set(mode.agents));
    const own = (team.instruction ? [team.instruction] : []).concat(agents.flatMap(agent => agent.instruction ? [agent.instruction] : []));
    const guides = unique([...(team.global_docs ?? []), ...(mode.global_docs ?? [])]);
    const cycle = gate.opening ? map.openingGroups[gate.opening] : [];
    const page = gate.page && map.pageTemplates[gate.page];
    assert.ok(cycle && (!gate.page || page));
    const ordered = unique([...own, ...guides, ...cycle, ...(page ? [page] : [])]);
    const byTrigger = ordered.map(path => {
      const source = map.sources[path];
      assert.ok(source, `Missing required guide pair: ${id}: ${path}`);
      return { id: path, digest: source.sha256, phase: (cycle.includes(path) ? "cycle-opening" : source.firstUse) as Phase };
    });
    const reads = [...opening, ...unique(byTrigger.map(x => x.phase)).filter(x => !(opening as readonly Phase[]).includes(x))]
      .flatMap(phase => byTrigger.filter(duty => duty.phase === phase));
    const objective = mode.objective ?? team.objective;
    assert.ok(objective?.trim(), `Missing objective: ${id}`);
    const objectivePath = !objective.includes("\n") && objective.endsWith(".md") ? objective : undefined;
    if (gate.opening) assert.ok(objectivePath, `Missing separate cycle objective: ${id}`);
    const objectiveText = objectivePath ? text(objectivePath) : objective;
    assert.ok(objectiveText.trim(), `Empty configured objective: ${id}`);
    const executed: Read[] = reads.map(duty => ({ ...duty, text: text(duty.id) }));
    const guideLedger = measureReads(reads, executed);
    for (const required of executed) assert.throws(() => measureReads(reads, executed.filter(read => read !== required)), /required read/);
    const rawOpening = guideLedger.filter(r => r.window === "startup").reduce((n, r) => n + r.bytes, 0);
    const rawLater = guideLedger.filter(r => r.window === "later").reduce((n, r) => n + r.bytes, 0);
    const biggest = guideLedger.filter(r => r.window === "startup").sort((a, b) => b.bytes - a.bytes)[0];
    const missing = (host: Host, launch: Launch) => ({
      withoutTicket: route({ ...gate, ticket }, host, launch, { ticket: false, work: true, ownerInput: true }),
      withoutWork: route({ ...gate, ticket }, host, launch, { ticket: true, work: false, ownerInput: true }),
      withoutOwnerInput: route({ ...gate, ticket }, host, launch, { ticket: true, work: true, ownerInput: false }),
    });
    modeInventory.push({ id, teamFile, owner: team.name, default: isDefault, requiresTicket: ticket, gate: gate.gate,
      rawGuideBytes: guides.reduce((n, path) => n + data(path).length, 0), rawOpening, rawLater, orderedSources: byTrigger, guideLedger,
      objective: { source: objectivePath ?? teamFile, bytes: bytes(objectiveText), sha256: sha(objectiveText) }, largestOpeningSource: biggest?.id ?? null,
      correction: biggest ? `Mode owner ${team.name} and PAPC guidance owner: review ${biggest.id} first; preserve its entry rules, dividing only at witnessed later duties. If the page template alone could resolve excess, verify a smaller lossless first-page path first.` : `Mode owner ${team.name}: verify idle role and for-request-only references; no guide truncation.` });
    for (const host of hosts) for (const launch of launches) {
      const state = route({ ...gate, ticket }, host, launch, { ticket: true, work: true, ownerInput: true });
      previewRows.push({ id, host, launch, variant: "explicit" });
      if (isDefault) previewRows.push({ id, host, launch, variant: "default" });
      if (id === "rogue-one/rogue-one") previewRows.push({ id, host, launch, variant: "implicit" });
      // Render actual offline text, not a sum of unrelated raw estimates.
      // The wrapper is a prototype of the transport, not native dispatch evidence.
      const header = { pi: "Pi retained primer + reference reader", claudecode: "Claude Code retained primer + reference reader", codex: "Codex private primer + bootstrap turn" }[host];
      const original = launch === "headless" ? "Offline fixture work." : "";
      const parts: Parameters<typeof measure>[0][number][] = [
        { label: "primer frame", text: `# ${header}\nMode: ${id}; launch: ${launch}\nIntake: ${gate.gate}; ticket required: ${ticket}.\nEstablish native policy before work. Stop before dependent work on any missing required binding.\n` },
        { label: "configured objective", text: `\n## Objective\n${objectiveText}\n` },
        { label: "role/context", text: JSON.stringify({ description: team.description, context: team.context, agents }) + "\n" },
        { label: "shared instruction", text: `\n## Shared task duty\n${taskAdapt(task, host)}\n` },
      ];
      if (original) parts.push({ label: "objective frame", text: "\n## Original user objective\n" }, { label: "original objective", text: original, original: true }, { label: "objective separator", text: "\n" });
      const reference = JSON.stringify({ guides: byTrigger, workflow: { path: workflow.path, sha256: workflow.sha256,
        trigger: workflow.trigger, section: workflow.sections![host] }, skills });
      parts.push({ label: "reference index", text: `\n${reference}\n` });
      for (const read of guideLedger.filter(r => r.window === "startup")) {
        const full = text(read.id);
        // Authenticate the whole read first. Split only the identical already
        // delivered paragraph; remaining source text is not shortened.
        const rendered = read.id === instruction.path ? full.replace(task, "") : full;
        parts.push({ label: `read frame:${read.id}`, text: `\n## Retained read: ${read.id} (${read.phase})\n` }, { label: read.id, text: rendered });
      }
      if (host === "codex") {
        const prefix = "Read the exact bound private primer and apply its mandatory inputs. ";
        parts.push({ label: "prototype transport turn", text: prefix + (original ? "Requested work: " : "Wait for the first request.") });
        if (original) parts.push({ label: "PA-added repeated objective", text: original });
      }
      const budget = measure(parts, original);
      assert.equal(budget.occurrences.filter(r => r.label === "shared instruction").length, 1);
      assert.ok(!budget.occurrences.some(r => r.label === workflow.path));
      routes.push({ id, host, launch, state, gate: gate.gate, prerequisites: missing(host, launch), owner: team.name,
        declaration: delivery, source: teamFile, hooks: `${host}.${launch}`, skillCount: 0, policyBeforeWork: policy.path,
        nativeEvidence: "unobserved", indexBytes: bytes(reference), rawOpening, rawLater, budget });
    }
  }
}
assert.deepEqual(modeInventory.map(x => x.id).sort(), Object.keys(modeRules).sort());
assert.deepEqual(Object.keys(map.modes).sort(), Object.keys(modeRules).sort());
assert.equal(routes.length, 84);
assert.equal(new Set(routes.map(({ id, host, launch }) => `${id}:${host}.${launch}`)).size, 84);

const fixture = mkdtempSync(join(scratch, "pap-466-preview-"));
let previews;
try {
  const worker = resolve("scripts/dev/pap-466-preview.mjs");
  previews = JSON.parse(execFileSync(process.execPath, [worker, fixture, config, JSON.stringify(previewRows)], {
    env: { PATH: process.env.PATH, HOME: fixture, PA_PLATFORM_CONFIG: fixture, PA_PLATFORM_HOME: config, PA_AI_USAGE_HOME: fixture,
      PA_REGISTRY_DB: join(fixture, "registry.db"), PA_CXPA_CODEX_BIN: "/bin/sh", NO_COLOR: "1" }, maxBuffer: 10 * 1024 * 1024,
  }).toString()) as (typeof previewRows[number] & { primerBytes: number; primerSha256: string; diagnosticCount: number })[];
} finally {
  rmSync(fixture, { recursive: true, force: true });
}
assert.deepEqual(previews.map(({ id, host, launch, variant }) => ({ id, host, launch, variant })), previewRows);
const p0ByRoute = new Map(previews.filter(r => r.variant === "explicit").map(r => [`${r.id}:${r.host}.${r.launch}`, r]));
const countedRoutes = routes.map(r => ({ ...r, p0: p0ByRoute.get(`${r.id}:${r.host}.${r.launch}`)! }));
const coverage = Object.fromEntries(unique(routes.map(r => r.state)).map(state => [state, countedRoutes.filter(r => r.state === state).reduce((n, r) => ({
  rows: n.rows + 1, p0AboveCeiling: n.p0AboveCeiling + Number(r.p0.primerBytes > ceiling), prototypeAboveCeiling: n.prototypeAboveCeiling + Number(!r.budget.admittedByBudget),
}), { rows: 0, p0AboveCeiling: 0, prototypeAboveCeiling: 0 })]));
assert.deepEqual(Object.fromEntries(Object.entries(coverage).map(([key, v]) => [key, v.rows])),
  { "excluded-launch": 33, "excluded-host": 2, "held-owner": 2, "needs-paired-evidence": 47 });
assert.equal(countedRoutes.filter(r => r.id.startsWith("builder/implement") && r.state === "held-owner").length, 2);
for (const mode of modeInventory) Object.assign(mode, { paired: countedRoutes.filter(r => r.id === mode.id).map(r => ({ host: r.host, launch: r.launch, state: r.state,
  beforePrimerBytes: r.p0.primerBytes, prototypeBytes: r.budget.generated, remainingOverflow: r.budget.ceilingExcess })) });
process.stdout.write(JSON.stringify({ baseline: p0, papc: expectedPAPC, sourceCommit, node: process.version,
  composition: "P0 saved primer only versus rendered offline prototype including required opening reads; neither is observed host input",
  digests: Object.fromEntries([...sources].map(([name, buf]) => [name, sha(buf)])),
  modes: modeInventory, coverage, routes: countedRoutes, hookChecks, aliases: previews.filter(r => r.variant !== "explicit") }, null, 2) + "\n");
