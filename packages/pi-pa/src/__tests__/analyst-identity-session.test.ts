import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, emitStartedEvent, emitPidEvent, ensureDeployDir, MODE_CAPABILITY_SESSION, READONLY_DOCUMENT_SESSION, parseModeCapabilityBinding, TicketStore, getDeploymentEvents, type RuntimeAdapter } from "@pa-platform/pa-core";
import { recordPiProcessIdentity } from "../process-identity.js";
import { authenticatePiDocumentCaller, selectsDocumentSession } from "../document-session.js";
import { deployWithPi } from "../deploy.js";
import { registerCapabilitySessionModule, assertPolicyDocumentTool } from "../pi-extension/capability-session.js";

const binding = { schemaVersion: "pa-mode-capability-binding/v2", configRoot: "/tmp/committed-fixture", configRevision: "a".repeat(40),
  resourcePath: "teams/analyst.yaml", resourceSha256: "b".repeat(64), profile: "pa-document-policy/v1",
  policy: { version: "pa-mode-capabilities/v1", allow: ["capability.discover", "ticket.intake"] }, repoKey: "example",
  identity: { publicTeam: "analyst", publicMode: "analyze", effectiveTeam: "requirements", effectiveMode: "analyze", actor: "requirements/analyze" },
  resources: [{ path: "teams/analyst.yaml", sha256: "b".repeat(64) }] };

for (const generic of [false, true]) test(`${generic ? "PAP-318 generic v3" : "PAP-316 fixed v2"} session registers native ticket intake without reviving handoff or accepting env impersonation`, async () => {
  const publicTeam = generic ? "evidence-lab" : "analyst", publicMode = generic ? "report" : "analyze";
  const selected = generic ? { ...binding, schemaVersion: "pa-mode-capability-binding/v3", profile: "pa-readonly-document/v1", resourcePath: `teams/${publicTeam}.yaml`,
    identity: { ...binding.identity, publicTeam, publicMode }, resources: [{ path: `teams/${publicTeam}.yaml`, sha256: binding.resourceSha256 }] } : binding;
  const profile = generic ? READONLY_DOCUMENT_SESSION : MODE_CAPABILITY_SESSION;
  const prior = { ...process.env }, cwd = process.cwd(), root = mkdtempSync(join(tmpdir(), "pap316-session-")); closeDb();
  const repo = join(root, "repo"), config = join(root, "config"), usage = join(root, "usage");
  try {
    for (const path of [repo, config, usage]) mkdirSync(path);
    execFileSync("git", ["init", "-b", "develop"], { cwd: repo, stdio: "pipe" });
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "Disposable local develop"], { cwd: repo, stdio: "pipe" });
    writeFileSync(join(config, "config.yaml"), `repos:\n example:\n  path: ${repo}\n  prefix: EX\n`);
    Object.assign(process.env, { PA_PLATFORM_CONFIG: config, PA_AI_USAGE_HOME: usage, PA_REGISTRY_DB: join(root, "registry.db"),
      PA_DEPLOYMENT_ID: "d-316101", PA_TEAM: publicTeam, PA_MODE: publicMode, PA_REPO: repo, PA_WORKTREE_ROOT: repo, PA_PI_EXECUTION_MODE: "foreground" });
    delete process.env.PA_TICKET_ID; process.chdir(repo);
    const directory = ensureDeployDir("d-316101"); process.env.PA_DEPLOYMENT_DIR = directory;
    emitStartedEvent({ deploymentId: "d-316101", team: publicTeam, mode: publicMode, runtime: "pi", binary: "ppa", repo, repoRoot: repo, worktreeRoot: repo,
      note: profile, modeCapabilityBinding: JSON.stringify(generic ? parseModeCapabilityBinding(selected) : selected) });
    emitPidEvent({ deploymentId: "d-316101", team: publicTeam, pid: process.pid });
    assert.equal(recordPiProcessIdentity("d-316101", directory, process.pid), true);
    const context = { cwd: repo, mode: "tui" as const, sessionManager: { getSessionId: () => "disposable-analyst" } };
    const caller = authenticatePiDocumentCaller(context);
    assert.deepEqual(caller.capabilities, selected);
    assert.equal(caller.profile, profile);
    assert.throws(() => authenticatePiDocumentCaller(context, { ...process.env, PA_DEPLOYMENT_DIR: join(root, "foreign-deployment") }));
    const events = new EventEmitter(), registered = new Set<string>(); let active: string[] = [];
    registerCapabilitySessionModule({ on: events.on.bind(events), registerTool: tool => { registered.add(tool.name); }, setActiveTools: names => { active = names; } });
    events.emit("session_start", {}, context);
    assert.deepEqual(active.sort(), ["pa_capabilities", "pa_ticket_intake"]);
    for (const name of ["pa_handoff", "pa_document", "pa_workspace"]) {
      assert.equal(registered.has(name), false);
      assert.throws(() => assertPolicyDocumentTool("d-316101", { toolName: name, input: {} }, context), /CAPABILITY_OMITTED/);
    }
    assert.ok(registered.has("pa_ticket_intake"));
    assert.equal(authenticatePiDocumentCaller(context).ticket, null);
    assert.equal(new TicketStore().list().length, 0);
    assert.equal(getDeploymentEvents("d-316101").some(event => event.event === "ticket-associated"), false);
    for (const changes of [{ PA_TEAM: "requirements" }, { PA_MODE: "investigate" }, { PA_PI_EXECUTION_MODE: "background" }]) {
      assert.throws(() => authenticatePiDocumentCaller(context, { ...process.env, ...changes }));
    }
    assert.equal(process.env.PA_TEAM, publicTeam);
  } finally { closeDb(); process.chdir(cwd); process.env = prior; rmSync(root, { recursive: true, force: true }); }
});

test("PAP-316 omitted Analyst policy stops before allocation and spawn instead of generic fallback", async () => {
  const prior = { ...process.env }, root = mkdtempSync(join(tmpdir(), "pap316-launch-")); closeDb();
  try {
    mkdirSync(join(root, "teams")); mkdirSync(join(root, "usage"));
    writeFileSync(join(root, "config.yaml"), "repos: {}\n");
    writeFileSync(join(root, "teams/analyst.yaml"), "name: analyst\nobjective: staged\nagents: []\ndefault_mode: analyze\ndeploy_modes:\n - id: analyze\n   label: Analyze\n - id: investigate\n   label: Investigate\n - id: research\n   label: Research\n");
    Object.assign(process.env, { PA_PLATFORM_HOME: root, PA_PLATFORM_TEAMS: join(root, "teams"), PA_PLATFORM_CONFIG: root, PA_AI_USAGE_HOME: join(root, "usage"), PA_REGISTRY_DB: join(root, "must-not-create.db") });
    for (const key of ["PA_DEPLOYMENT_ID", "PA_TEAM", "PA_MODE", "PA_TICKET_ID"]) delete process.env[key];
    let probes = 0;
    const adapter: RuntimeAdapter = { name: "pi", defaultModel: "", sessionFileName: "fixture", allocateSessionId() { probes++; throw Error("not admitted"); },
      installHooks() { probes++; }, describeTools() { probes++; throw Error("not admitted"); }, async spawn() { probes++; throw Error("not admitted"); },
      async resume() { probes++; throw Error("not admitted"); }, extractActivity: () => [] };
    for (const mode of [undefined, "analyze", "investigate", "research"]) {
      const result = await deployWithPi({ team: "analyst", ...(mode ? { mode } : {}) }, adapter);
      assert.equal(result.status, "failed"); assert.equal(result.deploymentId, undefined);
      assert.match(result.reason ?? "", /REPOSITORY_ISOLATION_UNAVAILABLE/);
    }
    assert.equal(probes, 0); assert.deepEqual(readdirSync(join(root, "usage")), []);
    assert.deepEqual(readdirSync(root).sort(), ["config.yaml", "teams", "usage"]);
    const fresh = { team: "analyst", mode: "analyze", pinned: false, resume: false, inherited: false, rogue: false, background: false, ticketWorktree: false, supportedConfig: true };
    assert.equal(selectsDocumentSession(fresh), true);
    for (const key of ["pinned", "resume", "inherited", "rogue", "background", "ticketWorktree"] as const) assert.equal(selectsDocumentSession({ ...fresh, [key]: true }), false);
  } finally { closeDb(); process.env = prior; rmSync(root, { recursive: true, force: true }); }
});
