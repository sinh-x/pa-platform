import assert from "node:assert/strict";
import { test } from "node:test";
import { Check } from "typebox/value";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, readdirSync, symlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { closeDb, emitStartedEvent, emitPidEvent, ensureDeployDir, parseModeCapabilityBinding, MODE_CAPABILITY_SESSION, READONLY_DOCUMENT_SESSION,
  TicketStore, resolveTrustedTicketMutationContext, getTicketsDir, RegistryDocumentJournal, creationDigest, documentPackageSha, workflowDigest, associateDeploymentTicket, getDb, queryDeploymentStatus, type DocumentPackage } from "@pa-platform/pa-core";
import { recordPiProcessIdentity, recordPiReadonlyRoleProcessIdentity, PI_PROCESS_IDENTITY_FILE } from "../process-identity.js";
import { authenticatePiOrdinaryReportCaller, authenticatePiTicketCaller } from "../ticket-session.js";
import { mutatePiDocument } from "../document-native.js";
import { DOCUMENT_SESSION_VERSION } from "../document-session.js";
import { createPaTicketTool } from "../pi-extension/ticket-tool.js";
import { createPiSessionLifecycle, PI_PA_MODULES, registerPiSessionModules, type PiRuntime, type PiToolDefinition } from "../pi-extension/index.js";
import registerBuilderManager from "../pi-extension/builder-manager.js";
import type { ManagerCaller } from "../builder-manager.js";
import { registerOrdinaryReportModule } from "../pi-extension/ordinary-report-tool.js";
import { registerDocumentModule, assertPolicyDocumentTool } from "../pi-extension/document-tool.js";

const modes = [["requirements", "analyze"], ["requirements", "review-auto"], ["analyst", "analyze"], ["builder", "orchestrator"], ["builder", "implement"],
  ["builder", "worker"], ["coordinator", "coordinate"], ["instruction-lab", "develop"], ["review", "verify"], ["rollout", "rollout"], ["repo-setup", "setup"], ["rogue-one", "rogue-one"]] as const;
async function fixture(run: (root: string, repo: string, config: string) => Promise<void>): Promise<void> {
  const env = { ...process.env }, cwd = process.cwd(), root = mkdtempSync(join(tmpdir(), "pap334-native-admin-")); closeDb();
  try {
    for (const key of Object.keys(process.env)) if (/^(PA_|PI_)/.test(key)) delete process.env[key];
    const repo = join(root, "selected"), other = join(root, "other"), config = join(root, "config"), teams = join(root, "teams");
    for (const path of [repo, other, config, teams]) mkdirSync(path);
    for (const path of [repo, other]) execFileSync("git", ["init", "-b", "develop"], { cwd: path, stdio: "pipe" });
    for (const team of new Set(modes.map(([team]) => team))) writeFileSync(join(teams, `${team}.yaml`), `name: ${team}\nagents:\n - name: native-agent\n   role: Fixture\n`);
    writeFileSync(join(config, "config.yaml"), `repos:\n selected:\n  path: ${repo}\n  prefix: SEL\n other:\n  path: ${other}\n  prefix: OTH\n work-andafit-movement:\n  path: ${join(root, "movement")}\n  prefix: MVM\n`);
    Object.assign(process.env, { PA_PLATFORM_CONFIG: config, PA_PLATFORM_TEAMS: teams, PA_AI_USAGE_HOME: join(root, "usage"), PA_REGISTRY_DB: join(root, "registry.db"), NO_COLOR: "1" });
    process.chdir(repo); await run(root, repo, config);
  } finally { closeDb(); process.chdir(cwd); process.env = env; rmSync(root, { recursive: true, force: true }); }
}
function launch(repo: string, config: string, index: number, team: string, mode: string, selected: boolean, options: { analyst?: boolean; allow?: string[]; ticket?: string } = {}) {
  const id = `d-334${String(index).padStart(3, "0")}`, directory = ensureDeployDir(id);
  const binding = selected ? parseModeCapabilityBinding({ schemaVersion: options.analyst ? "pa-mode-capability-binding/v2" : "pa-mode-capability-binding/v3", configRoot: config, configRevision: "a".repeat(40),
    resourcePath: `teams/${team}.yaml`, resourceSha256: "b".repeat(64), profile: options.analyst ? "pa-document-policy/v1" : "pa-readonly-document/v1", policy: { version: "pa-mode-capabilities/v1", allow: options.allow ?? [] }, repoKey: "selected",
    identity: { publicTeam: team, publicMode: mode, effectiveTeam: "requirements", effectiveMode: "analyze", actor: "requirements/analyze" },
    resources: [{ path: `teams/${team}.yaml`, sha256: "b".repeat(64) }] }) : undefined;
  emitStartedEvent({ deploymentId: id, team, mode, runtime: "pi", binary: "ppa", repo, repoRoot: repo, worktreeRoot: repo,
    ...(options.ticket ? { ticketId: options.ticket } : {}),
    ...(binding ? { note: options.analyst ? MODE_CAPABILITY_SESSION : READONLY_DOCUMENT_SESSION, modeCapabilityBinding: JSON.stringify(binding) } : {}) });
  emitPidEvent({ deploymentId: id, team, pid: process.pid });
  Object.assign(process.env, { PA_DEPLOYMENT_ID: id, PA_DEPLOYMENT_DIR: directory, PA_TEAM: team, PA_MODE: mode, PA_REPO: repo,
    PA_REPO_ROOT: repo, PA_WORKTREE_ROOT: repo, PA_PI_EXECUTION_MODE: "foreground" });
  if (options.ticket) process.env.PA_TICKET_ID = options.ticket; else delete process.env.PA_TICKET_ID;
  recordPiReadonlyRoleProcessIdentity(process.env, id, directory, process.pid);
  return { id, directory, context: { cwd: repo, mode: "tui", sessionManager: { getSessionId: () => "native-admin-session", getCwd: () => repo } } };
}
test("Manager ticket port reuses ordinary data owners without phase or lifecycle authority", () => fixture(async (_root, repo, config) => {
  const f = launch(repo, config, 109, "builder", "manager", false);
  const store = new TicketStore();
  let current = true, checks = 0;
  const tool = createPaTicketTool({ store, assertManagerCurrent(context) {
    checks++;
    if (!current || context !== f.context) throw new Error();
  } });
  const invoke = (request: Record<string, unknown>, context = f.context) => tool.execute("fixture", request, undefined, undefined, context);
  const describe = (result: Awaited<ReturnType<typeof invoke>>) => JSON.parse(result.content[0]!.text);
  const create = { action: "create", project: "selected", requestId: "manager-fixture", fields: { title: "Ordinary idea" } };
  assert.equal((await invoke(create, { ...f.context })).isError, true);
  const created = describe(await invoke(create));
  assert.ok(checks > 2, "owner must recheck after the transport boundary");
  const { id, version } = created;
  assert.equal(created.status, "idea");
  assert.equal(created.executionAdmitted, false);
  assert.equal((await invoke({ action: "set-status", project: "selected", id, expectedVersion: version, requestId: "no-transition", status: "pending-implementation" })).isError, true);
  assert.equal((await invoke({ action: "update", project: "selected", id, expectedVersion: version, fields: { title: "Updated idea" } })).isError, undefined);
  assert.equal((await invoke({ action: "comment", project: "selected", id, content: "Ordinary note" })).isError, undefined);
  assert.equal(store.get(id)?.title, "Updated idea");
  assert.equal(store.get(id)?.comments[0]?.author, "builder/manager");
  current = false;
  assert.equal((await invoke({ action: "comment", project: "selected", id, content: "Stale caller" })).isError, true);
  assert.equal(store.get(id)?.comments.length, 1);
}));

test("Manager's native report tool attaches only its own report to its fixed ticket", () => fixture(async (_root, repo, config) => {
  const store = new TicketStore();
  const ticket = store.create({ project: "selected", title: "Manager handback" }).id;
  const other = store.create({ project: "selected", title: "Outside Manager assignment" }).id;
  const f = launch(repo, config, 110, "builder", "manager", false, { ticket });
  const caller = { actor: { deploymentId: f.id }, key: { repoKey: "selected", ticket } } as ManagerCaller;
  const tools = new Map<string, PiToolDefinition>(), events = new Map<string, (event: unknown, context: unknown) => unknown>();
  const pi = { registerTool(t: PiToolDefinition) { tools.set(t.name, t); }, getAllTools: () => [...tools.values()], setActiveTools() {},
    on(event: string, handler: (event: unknown, context: unknown) => unknown) { events.set(event, handler); } } as PiRuntime;
  registerBuilderManager(pi, context => { if (context !== f.context) throw new Error(); return caller; });
  events.get("session_start")!({}, f.context);
  const page = "<!doctype html><h1>Manager result</h1>";
  writeFixtureReport(f.directory, page);
  const tool = tools.get("pa_ticket_report")!, scope = { project: "selected", ticket, producer: f.id };
  const list = reportJson(await invokeReport(tool, f.context, "list", scope));
  const attach = { ...scope, path: "reports/result.html", expectedVersion: list.version, requestId: "manager-report" };
  assert.equal((await invokeReport(tool, f.context, "add-if-missing", { ...attach, producer: "d-aaaaaa" })).isError, true);
  assert.equal((await invokeReport(tool, f.context, "add-if-missing", { ...attach, ticket: other })).isError, true);
  const result = reportJson(await invokeReport(tool, f.context, "add-if-missing", attach));
  assert.equal(result.state, "verified-added");
  assert.equal(result.attachment.primary, false);
  const resolved = reportJson(await invokeReport(tool, f.context, "resolve", { ...scope, path: attach.path }));
  assert.equal(resolved.artifact.sha256, workflowDigest(page));
  assert.equal(store.get(other)?.doc_refs.length, 0);
  events.get("session_shutdown")!({}, f.context);
  assert.equal((await invokeReport(tool, f.context, "resolve", { ...scope, path: attach.path })).isError, true);
}));

test("ordinary report identity follows ordered native associations without rebinding the session", async () => fixture(async (_root, repo, config) => {
  const store = new TicketStore();
  const a = store.create({ project: "selected", title: "First report target" });
  const b = store.create({ project: "selected", title: "Second report target" });
  const f = launch(repo, config, 103, "coordinator", "coordinate", false);
  const authenticate = () => authenticatePiOrdinaryReportCaller(f.context);
  const initial = authenticate();
  assert.deepEqual(initial.caller, { deploymentId: f.id, project: "selected", ticket: null, actor: "coordinator/coordinate",
    canAdd: false, identitySha256: initial.caller.identitySha256 });
  const bind = (previous: string | null, ticketId: string) => associateDeploymentTicket({ deploymentId: f.id,
    ticketId, expectedTicketId: previous, actor: "coordinator/coordinate", reason: "Disposable report target" });
  bind(null, a.id);
  const first = authenticate();
  assert.equal(first.caller.ticket, a.id); assert.equal(first.caller.canAdd, true);
  assert.deepEqual(authenticate(), first);
  bind(a.id, b.id);
  const second = authenticate();
  assert.equal(second.caller.ticket, b.id); assert.equal(second.sessionSha256, initial.sessionSha256);
  assert.notEqual(second.caller.identitySha256, first.caller.identitySha256);
  bind(b.id, a.id);
  assert.equal(authenticate().caller.ticket, a.id);
  assert.notEqual(authenticate().caller.identitySha256, first.caller.identitySha256, "returning to A does not erase the intervening edges");
  getDb().prepare("UPDATE registry_events SET previous_ticket_id=? WHERE deployment_id=? AND event='ticket-associated' AND ticket_id=?").run(null, f.id, b.id);
  assert.throws(authenticate, /REPORT_DENIED/);
}));

test("ordinary report identity accepts a launch ticket but not a protected or non-foreground route", async () => fixture(async (_root, repo, config) => {
  const ticket = new TicketStore().create({ project: "selected", title: "Launch report target" }).id;
  const f = launch(repo, config, 104, "analyst", "analyze", false, { ticket });
  assert.equal(authenticatePiOrdinaryReportCaller(f.context).caller.ticket, ticket);
  assert.throws(() => authenticatePiOrdinaryReportCaller({ ...f.context, mode: "json" }), /REPORT_DENIED/);
  assert.throws(() => authenticatePiOrdinaryReportCaller(f.context, { ...process.env, PA_PI_EXECUTION_MODE: "background" }), /REPORT_DENIED/);
  for (const [index, team, mode, selected] of [[105, "rogue-one", "rogue-one", false], [106, "analyst", "analyze", true]] as const) {
    const route = launch(repo, config, index, team, mode, selected, { ticket });
    assert.equal(authenticatePiTicketCaller(route.context).deploymentId, route.id);
    assert.throws(() => authenticatePiOrdinaryReportCaller(route.context), /REPORT_DENIED/);
  }
}));

function loadReportModules() {
  const tools = new Map<string, PiToolDefinition>(), activeSets: string[][] = [];
  const handlers: ((event: unknown, context: unknown) => unknown)[] = [];
  const lifecycle = createPiSessionLifecycle(() => {});
  registerPiSessionModules({ registerTool(t) { assert.equal(tools.has(t.name), false, `Duplicate registration: ${t.name}`); tools.set(t.name, t); },
    setActiveTools(names) { activeSets.push(names); },
    on(event: string, handler: (event: unknown, context: unknown) => unknown) { if (event === "session_start") handlers.push(handler); } }, lifecycle,
  [registerOrdinaryReportModule, registerDocumentModule]);
  const start = async (context: unknown) => { for (const h of handlers) await h({}, context); };
  return { lifecycle, tools, activeSets, start };
}
async function mountReportTools(f: ReturnType<typeof launch>) {
  const host = loadReportModules(); await host.start(f.context); return host;
}
function invokeReport(tool: PiToolDefinition, context: unknown, action: string, fields: object = {}, signal?: AbortSignal) {
  return tool.execute("report-fixture", { request: JSON.stringify({ schemaVersion: "pa-ticket-report/v1", action, ...fields }) }, signal, undefined, context);
}

test("ordinary foreground report registers at load time; Pi still owns activation and calls need the bound session", async () => fixture(async (_root, repo, config) => {
  assert.ok(PI_PA_MODULES.includes(registerOrdinaryReportModule));
  for (const [index, [team, mode]] of modes.entries()) {
    const f = launch(repo, config, 250 + index, team, mode, false);
    const host = loadReportModules(), tool = host.tools.get("pa_ticket_report");
    if (team === "rogue-one") assert.equal(tool, undefined);
    else {
      assert.ok(tool, `${team}/${mode}`);
      assert.equal((await invokeReport(tool, f.context, "capabilities")).details.code, "REPORT_DENIED");
    }
    const registrations = [...host.tools.keys()];
    await host.start(f.context);
    // Startup omission/activation is Pi-owned: no later registration or
    // setActiveTools can revive a definition deliberately omitted by the host.
    assert.deepEqual([...host.tools.keys()], registrations);
    assert.deepEqual(host.activeSets, []);
    if (tool) {
      const r = await invokeReport(tool, f.context, "capabilities");
      assert.deepEqual(JSON.parse(r.content[0]!.text).actions, ["capabilities", "list", "resolve"]);
      const foreign = { ...f.context, sessionManager: { ...f.context.sessionManager, getSessionId: () => "another-session" } };
      assert.equal((await invokeReport(tool, foreign, "capabilities")).details.code, "REPORT_DENIED");
      assert.equal((await invokeReport(tool, f.context, "capabilities", {}, AbortSignal.abort())).details.code, "REPORT_DENIED");
    }
    await host.lifecycle.shutdown();
    if (tool) await assert.rejects(invokeReport(tool, f.context, "capabilities"), /shutting down/);
  }
  const background = launch(repo, config, 270, "coordinator", "coordinate", false);
  process.env.PA_PI_EXECUTION_MODE = "background";
  const denied = await mountReportTools(background);
  assert.equal(denied.tools.has("pa_ticket_report"), false);
  await denied.lifecycle.shutdown();
  const retained = launch(repo, config, 271, "requirements", "analyze", false);
  getDb().prepare("UPDATE registry_events SET note=? WHERE deployment_id=? AND event='started'").run(DOCUMENT_SESSION_VERSION, retained.id);
  const doc = await mountReportTools(retained);
  assert.equal(doc.tools.has("pa_document"), true);
  assert.equal(doc.tools.has("pa_ticket_report"), false);
  await doc.lifecycle.shutdown();
}));

test("document report registration follows exact selection; direct calls recheck native identity", async () => fixture(async (_root, repo, config) => {
  const store = new TicketStore();
  const create = () => store.create({ project: "selected", title: "Report route" });
  const selected = create();
  const f = launch(repo, config, 100, "analyst", "analyze", true, { analyst: true, ticket: selected.id, allow: ["ticket.report-add", "ticket.report-read"] });
  const reports = join(f.directory, "artifacts", "reports"); mkdirSync(reports, { recursive: true }); writeFileSync(join(reports, "result.html"), "<h1>Report</h1>");
  const mounted = await mountReportTools(f), tool = mounted.tools.get("pa_ticket_report")!;
  assert.deepEqual(mounted.activeSets, [["pa_ticket_report"]]);
  const execute = (action: string, fields: object = {}, context = f.context) => tool.execute("fixture", { request: JSON.stringify({ schemaVersion: "pa-ticket-report/v1", action, ...fields }) }, undefined, undefined, context);
  const scope = { project: "selected", ticket: selected.id, producer: f.id };
  const list = JSON.parse((await execute("list", scope)).content[0]!.text);
  const args = { ...scope, path: "reports/result.html", expectedVersion: list.version, requestId: "original" };
  assert.equal(JSON.parse((await execute("add-if-missing", args)).content[0]!.text).state, "verified-added");
  assert.equal(JSON.parse((await execute("add-if-missing", args)).content[0]!.text).replay, true);
  await assert.rejects(execute("add-if-missing", args, { ...f.context, cwd: `${repo}/other` }), /CAPABILITY_BINDING|DOCUMENT_AUTHORITY/);
  await mounted.lifecycle.shutdown();
  const restricted = launch(repo, config, 101, "analyst", "analyze", true, { ticket: create().id, allow: ["ticket.report-read"] });
  const r = await mountReportTools(restricted), rtool = r.tools.get("pa_ticket_report")!;
  const capability = await rtool.execute("fixture", { request: JSON.stringify({ schemaVersion: "pa-ticket-report/v1", action: "capabilities" }) }, undefined, undefined, restricted.context);
  assert.deepEqual(JSON.parse(capability.content[0]!.text).actions, ["capabilities", "list", "resolve"]);
  assert.equal((await rtool.execute("denied", { request: JSON.stringify({ schemaVersion: "pa-ticket-report/v1", action: "add-if-missing", ...args, producer: restricted.id, ticket: process.env.PA_TICKET_ID }) }, undefined, undefined, restricted.context)).details.code, "REPORT_DENIED");
  await r.lifecycle.shutdown();
  const omitted = await mountReportTools(launch(repo, config, 102, "analyst", "analyze", true));
  assert.equal(omitted.tools.has("pa_ticket_report"), false);
  assert.deepEqual(omitted.activeSets, [[]]);
  await omitted.lifecycle.shutdown();
}));

function writeFixtureReport(directory: string, content: string) {
  const reports = join(directory, "artifacts", "reports");
  mkdirSync(reports, { recursive: true });
  const absolute = join(reports, "result.html"); writeFileSync(absolute, content);
  return absolute;
}
function reportJson(result: Awaited<ReturnType<typeof invokeReport>>) {
  assert.notEqual(result.isError, true, result.content[0]!.text);
  return JSON.parse(result.content[0]!.text);
}
function reportFiles() { return readdirSync(getTicketsDir()).filter(name => name.startsWith(".ticket-report-")).sort(); }

test("ordinary report launch-ticket append preserves older refs and status; refresh and replay keep the attachment", async () => fixture(async (_root, repo, config) => {
  const store = new TicketStore();
  const old = [
    { type: "req", primary: true, path: "requirements.md", addedAt: "2025-01-01T00:00:00.000Z", addedBy: "operator" },
    { type: "attachment", primary: false, path: "deployments/d-aabbcc/artifacts/reports/older.html", addedAt: "2025-01-02T00:00:00.000Z", addedBy: "review/verify" },
  ];
  const before = store.create({ project: "selected", title: "Preserve report history", status: "pending-implementation", doc_refs: old } as Parameters<TicketStore["create"]>[0]);
  const f = launch(repo, config, 272, "analyst", "analyze", false, { ticket: before.id });
  const page = "<h1>Initial report</h1>";
  const absolute = writeFixtureReport(f.directory, page), repoFile = join(repo, "untouched.txt");
  writeFileSync(repoFile, "Unrelated source\n");
  const gitState = () => execFileSync("git", ["status", "--porcelain=v1", "--branch", "-z"], { cwd: repo });
  const originalGit = gitState(), originalAudit = store.readAudit(), originalIntents = reportFiles();
  const host = await mountReportTools(f), tool = host.tools.get("pa_ticket_report")!;
  const scope = { project: "selected", ticket: before.id, producer: f.id }, path = "reports/result.html";
  const call = async (action: string, fields?: object) => reportJson(await invokeReport(tool, f.context, action, fields));
  const list = await call("list", scope);
  assert.deepEqual(list.entries, []);
  const args = { ...scope, path, expectedVersion: list.version, requestId: "initial-report" };
  const added = await call("add-if-missing", args);
  assert.equal(added.state, "verified-added"); assert.equal(added.replay, false);
  assert.deepEqual(added.attachment, { type: "attachment", primary: false, path: `deployments/${f.id}/artifacts/${path}`,
    addedBy: "analyst/analyze", addedAt: added.attachment.addedAt });
  assert.ok(Date.parse(added.attachment.addedAt) > Date.parse(old[1]!.addedAt));
  const resolution = await call("resolve", { ...scope, path });
  assert.equal(resolution.state, "verified-native"); assert.equal(resolution.artifact.ref, added.attachment.path);
  assert.equal(resolution.artifact.sha256, createHash("sha256").update(page).digest("hex"));
  const persisted = store.get(before.id)!;
  assert.deepEqual(persisted, { ...before, doc_refs: [...old, added.attachment], updatedAt: added.attachment.addedAt });
  const audit = store.readAudit();
  assert.deepEqual(audit.slice(0, -1), originalAudit); assert.equal(audit.at(-1)!.action, "attached");
  assert.equal(reportFiles().length, originalIntents.length + 1);
  writeFileSync(absolute, '<h1>Updated report</h1><time datetime="2026-12-01">Updated 2026-12-01</time>');
  const refreshed = await call("resolve", { ...scope, path });
  assert.equal(refreshed.artifact.ref, resolution.artifact.ref); assert.notEqual(refreshed.artifact.sha256, resolution.artifact.sha256);
  const replay = await call("add-if-missing", args);
  assert.equal(replay.replay, true); assert.deepEqual(replay.attachment, added.attachment);
  assert.deepEqual(store.get(before.id), persisted); assert.deepEqual(store.readAudit(), audit);
  assert.deepEqual(gitState(), originalGit); assert.equal(readFileSync(repoFile, "utf8"), "Unrelated source\n");
  await host.lifecycle.shutdown();
}));

test("ordinary report ticketless, rebinding and unsafe requests are refused without an intent; fresh association can append", async () => fixture(async (_root, repo, config) => {
  const store = new TicketStore();
  const a = store.create({ project: "selected", title: "Old association" });
  const b = store.create({ project: "selected", title: "Current association" });
  const foreign = store.create({ project: "other", title: "Foreign association" });
  const f = launch(repo, config, 273, "coordinator", "coordinate", false);
  const absolute = writeFixtureReport(f.directory, "<p>Safe report</p>");
  const args = { project: "selected", ticket: a.id, producer: f.id, path: "reports/result.html", requestId: "bind-once",
    expectedVersion: store.inspectReportSnapshot(a.id, a.project).version };
  const host = await mountReportTools(f), tool = host.tools.get("pa_ticket_report")!;
  const audit = store.readAudit(), intents = reportFiles();
  const deny = async (patch: object, code: string) => {
    const result = await invokeReport(tool, f.context, "add-if-missing", { ...args, ...patch });
    assert.equal(result.details.code, code);
    assert.equal(result.isError, true);
  };
  await deny({}, "REPORT_DENIED");
  const bind = (expectedTicketId: string | null, ticketId: string) => associateDeploymentTicket({ deploymentId: f.id,
    expectedTicketId, ticketId, actor: "coordinator/coordinate", reason: "Report acceptance fixture" });
  bind(null, a.id);
  assert.equal(reportJson(await invokeReport(tool, f.context, "list", { project: args.project, ticket: a.id, producer: f.id })).version, args.expectedVersion);
  bind(a.id, b.id);
  await deny({}, "REPORT_DENIED");
  await deny({ ticket: foreign.id, project: foreign.project }, "REPORT_DENIED");
  await deny({ ticket: b.id, producer: "d-aabbcc" }, "REPORT_DENIED");
  await deny({ ticket: b.id, path: "checks/result.html" }, "REPORT_INPUT");
  await deny({ ticket: b.id, path: "reports/../result.html" }, "REPORT_INPUT");
  symlinkSync(absolute, join(f.directory, "artifacts/reports/linked.html"));
  await deny({ ticket: b.id, path: "reports/linked.html" }, "REPORT_UNRESOLVED");
  const marker = "PAP369_FIXTURE_REJECTED_REPORT_CONTENT";
  writeFileSync(join(config, "sensitive-patterns.yaml"), `contents:\n - '${marker}'\n`);
  writeFileSync(absolute, marker);
  const refused = await invokeReport(tool, f.context, "add-if-missing", { ...args, ticket: b.id });
  assert.equal(refused.details.code, "REPORT_UNRESOLVED"); assert.equal(JSON.stringify(refused).includes(marker), false);
  writeFileSync(absolute, "<p>Safe report again</p>");
  await deny({ ticket: b.id }, "REPORT_STALE");
  for (const prior of [a, b, foreign]) assert.deepEqual(store.get(prior.id), prior);
  assert.deepEqual(store.readAudit(), audit); assert.deepEqual(reportFiles(), intents);
  const scope = { project: args.project, ticket: b.id, producer: f.id };
  const list = reportJson(await invokeReport(tool, f.context, "list", scope));
  store.update(b.id, { summary: "Changed after report list" });
  const edited = store.get(b.id), editedAudit = store.readAudit();
  await deny({ ...scope, expectedVersion: list.version }, "REPORT_STALE");
  assert.deepEqual(store.get(b.id), edited); assert.deepEqual(store.readAudit(), editedAudit); assert.deepEqual(reportFiles(), intents);
  const fresh = reportJson(await invokeReport(tool, f.context, "list", scope));
  const added = reportJson(await invokeReport(tool, f.context, "add-if-missing", { ...args, ...scope, expectedVersion: fresh.version }));
  assert.equal(added.state, "verified-added"); assert.equal(added.attachment.addedBy, "coordinator/coordinate");
  assert.deepEqual(store.get(b.id)!.doc_refs, [added.attachment]);
  assert.deepEqual(store.get(a.id), a); assert.deepEqual(store.get(foreign.id), foreign);
  await host.lifecycle.shutdown();
}));

for (const loss of ["ticket persisted without audit", "file unavailable at readback"] as const) {
  test(`ordinary report reconciles the same request after ${loss}`, async () => fixture(async (_root, repo, config) => {
    const store = new TicketStore(), target = store.create({ project: "selected", title: "Uncertain report" });
    const f = launch(repo, config, 274, "analyst", "analyze", false, { ticket: target.id });
    const absolute = writeFixtureReport(f.directory, "<p>Original report</p>");
    const host = await mountReportTools(f), tool = host.tools.get("pa_ticket_report")!;
    const scope = { project: "selected", ticket: target.id, producer: f.id }, path = "reports/result.html";
    const list = reportJson(await invokeReport(tool, f.context, "list", scope));
    const args = { ...scope, path, expectedVersion: list.version, requestId: "original-intent" };
    const add = (patch: object = {}) => invokeReport(tool, f.context, "add-if-missing", { ...args, ...patch });
    const original = TicketStore.prototype.addReportWithIntent;
    try {
      TicketStore.prototype.addReportWithIntent = function (request, ref, actor, assertCurrent) {
        const result = original.call(this, request, ref, actor, assertCurrent, stage => {
          if (loss === "ticket persisted without audit" && stage === "ticket") throw new Error("Synthetic interruption");
        });
        if (loss === "file unavailable at readback") rmSync(absolute);
        return result;
      };
      const interrupted = await add();
      assert.equal(interrupted.details.code, "REPORT_UNCERTAIN");
      const message = interrupted.content[0]!.text;
      assert.ok(message.length <= 2000);
      for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(message.split(`${label}:`).length, 2);
      assert.match(message, /original request under fresh admission/);
    } finally { TicketStore.prototype.addReportWithIntent = original; }
    const partial = store.get(target.id)!;
    assert.equal(partial.doc_refs.length, 1); assert.equal(reportFiles().length, 1);
    const observe = () => invokeReport(tool, f.context, "resolve", { ...scope, path });
    if (loss === "ticket persisted without audit") {
      assert.equal(reportJson(await observe()).state, "visible-unproven");
      assert.equal((await add({ requestId: "replacement" })).details.code, "REPORT_UNCERTAIN");
    } else {
      assert.equal((await observe()).details.code, "REPORT_UNRESOLVED");
      writeFileSync(absolute, "<p>Original report restored</p>");
    }
    assert.equal((await add({ expectedVersion: "f".repeat(64) })).details.code, "REPORT_CONFLICT");
    const recovered = reportJson(await add());
    assert.equal(recovered.replay, true); assert.deepEqual(recovered.attachment, partial.doc_refs[0]);
    assert.equal(reportJson(await observe()).state, "verified-native");
    assert.deepEqual(store.get(target.id), partial); assert.equal(reportFiles().length, 1);
    assert.equal(store.readAudit().filter(row => row.action === "attached").length, 1);
    await host.lifecycle.shutdown();
  }));
}

test("all current public modes: direct native administration for selected and cross-project targets, with and without document selection", async () => fixture(async (_root, repo, config) => {
  let index = 0;
  for (const selected of [false, true]) for (const [team, mode] of modes) {
    const f = launch(repo, config, index++, team, mode, selected), tool = createPaTicketTool();
    const call = async (input: Record<string, unknown>) => {
      const result = await tool.execute("source-fixture", input, undefined, undefined, f.context);
      assert.notEqual(result.isError, true, `${team}/${mode}: ${result.content[0]!.text}`);
      return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
    };
    for (const project of ["selected", "other"]) {
      const create = { action: "create", project, requestId: `create-${selected}-${team}-${mode}-${project}`, fields: { title: `${team}/${mode} administration` } };
      const created = await call(create); assert.equal((await call(create)).reusedIntent, true);
      assert.equal(new TicketStore().get(String(created.id))!.assignee, "sinh", "validated default is not a team/mode agent name");
      const inspected = await call({ action: "inspect", project, id: created.id });
      const updated = await call({ action: "update", project, id: created.id, expectedVersion: inspected.version,
        fields: { title: "Updated", summary: "Summary", description: "Description", assignee: "sinh", priority: "high", estimate: "L", type: "bug", tags: ["admin"], blockedBy: [] } });
      const status = { action: "set-status", project, id: created.id, requestId: `status-${selected}-${team}-${mode}-${project}`, expectedVersion: updated.version, status: "review-uat" };
      assert.equal((await call(status)).status, "review-uat"); assert.equal((await call(status)).reusedIntent, true);
      await call({ action: "comment", project, id: created.id, content: "Native actor" });
      const store = new TicketStore(); assert.equal(store.get(String(created.id))!.comments[0]!.author, `${team}/${mode}`);
      assert.equal(store.readAudit().at(-1)!.actor, `${team}/${mode}`, "public authenticated role, not profile's effective document actor");
      const legacy = { action: "comment", id: created.id, author: `${team}/native-agent`, content: "Legacy configured agent attribution" };
      assert.equal(Check(tool.parameters, legacy), true, "published schema preserves former comment callers");
      assert.equal(Check(tool.parameters, { ...legacy, privileged: true }), false);
      await call(legacy);
      assert.equal(store.get(String(created.id))!.comments.at(-1)!.author, `${team}/${mode}`);
      assert.equal((await tool.execute("bare-author", { action: "comment", id: created.id, author: "sinh", content: "Invalid label" }, undefined, undefined, f.context)).details.code, "TICKET_ADMIN_INPUT");
      for (const author of ["foreign/agent", `${team}/invented-agent`]) {
        await call({ action: "comment", id: created.id, author, content: "Legacy label is not audit identity" });
        assert.equal(store.get(String(created.id))!.comments.at(-1)!.author, `${team}/${mode}`);
      }
      const stale = await tool.execute("stale", { action: "update", project, id: created.id, expectedVersion: inspected.version, fields: { title: "Not written" } }, undefined, undefined, f.context);
      assert.equal(stale.details.code, "TICKET_ADMIN_STALE");
    }
    if (selected) {
      // Actual guarded registration and model tool-call guard, not merely a
      // permissive direct tool factory. An empty document selection is not an
      // administrative omission and must not relabel read-comment as write.
      const tools = new Map<string, PiToolDefinition>(), handlers = new Map<string, ((event: unknown, context: unknown) => unknown)[]>(); let active: string[] = [];
      const lifecycle = createPiSessionLifecycle(() => {});
      registerPiSessionModules({ registerTool(tool) { tools.set(tool.name, tool); }, setActiveTools(names) { active = names; },
        on(event: string, handler: (event: unknown, context: unknown) => unknown) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); } }, lifecycle,
      [pi => { pi.registerTool?.(createPaTicketTool()); }, registerDocumentModule]);
      for (const handler of handlers.get("session_start") ?? []) await handler({}, f.context);
      assert.deepEqual(active, ["pa_ticket"]);
      const input = { action: "create", project: "other", requestId: `guarded-${team}-${mode}`, fields: { title: "Infrastructure" } };
      assert.doesNotThrow(() => assertPolicyDocumentTool(f.id, { toolName: "pa_ticket", input }, f.context));
      for (const handler of handlers.get("tool_call") ?? []) assert.equal(await handler({ toolName: "pa_ticket", input }, f.context), undefined);
      assert.notEqual((await tools.get("pa_ticket")!.execute("guarded", input, undefined, undefined, f.context)).isError, true);
      assert.throws(() => assertPolicyDocumentTool(f.id, { toolName: "pa_workspace", input: {} }, f.context), /CAPABILITY_OMITTED/);
      await lifecycle.shutdown();
      await assert.rejects(tools.get("pa_ticket")!.execute("late", input, undefined, undefined, f.context), /shutting down/);
      if (team === "coordinator") {
        const omittedHandlers: ((event: unknown, context: unknown) => unknown)[] = [], omittedTools = new Set<string>(); let omittedActive: string[] = [];
        const omittedLifecycle = createPiSessionLifecycle(() => {});
        registerPiSessionModules({ registerTool(t) { omittedTools.add(t.name); }, setActiveTools(names) { omittedActive = names; },
          on(name: string, handler: (event: unknown, context: unknown) => unknown) { if (name === "session_start") omittedHandlers.push(handler); } }, omittedLifecycle, [registerDocumentModule]);
        for (const handler of omittedHandlers) await handler({}, f.context);
        assert.equal(omittedTools.has("pa_ticket"), false); assert.deepEqual(omittedActive, [], "explicit module omission does not fabricate an executable tool");
        await omittedLifecycle.shutdown();
      }
    }
  }
}));
test("real native document publication and its own queue intent remain distinct from generic administration", async () => fixture(async (_root, repo, config) => {
  const f = launch(repo, config, 202, "requirements", "analyze", false), tool = createPaTicketTool();
  getDb().prepare("UPDATE registry_events SET note=? WHERE deployment_id=? AND event='started'").run(DOCUMENT_SESSION_VERSION, f.id);
  const context = { ...f.context, ui: { select: async (_title: string, choices: string[]) => choices[0] } };
  const created = await tool.execute("create", { action: "create", project: "selected", requestId: "document-ticket", fields: { title: "Document native ticket" } }, undefined, undefined, context);
  assert.notEqual(created.isError, true, JSON.stringify(created));
  const metadata = JSON.parse(created.content[0]!.text) as Record<string, unknown>, id = String(metadata.id);
  assert.notEqual((await tool.execute("document-status", { action: "set-status", project: "selected", id, requestId: "document-status", expectedVersion: metadata.version, status: "requirement-review" }, undefined, undefined, context)).isError, true);
  const artifactRoot = process.env.PA_AI_USAGE_HOME!;
  const members = (["brief", "requirements", "uat"] as const).map(role => {
    const content = `# ${role}\nNative document content.\n`, source = `agent-teams/requirements/artifacts/reviews/${id}/r001/${role}.md`;
    mkdirSync(join(artifactRoot, `agent-teams/requirements/artifacts/reviews/${id}/r001`), { recursive: true });
    writeFileSync(join(artifactRoot, source), content);
    return { id: role, role, source, mediaType: "text/markdown" as const, description: role, bytes: Buffer.byteLength(content), sha256: workflowDigest(content) };
  });
  const subject: DocumentPackage = { schemaVersion: "pa-document-package/v1", packageId: "native", revision: 1, repository: { key: "selected", root: repo }, ticket: id,
    predecessor: null, members, references: [], effects: { publish: true, queue: true, route: { team: "builder", mode: "orchestrator" } } };
  const journal = new RegistryDocumentJournal(getDb()), revision = () => journal.events("selected", id).length;
  const document = (request: Record<string, unknown>) => mutatePiDocument(JSON.stringify(request), context);
  const frozen = await document({ action: "freeze", package: subject, expectedRevision: 0 }); assert.equal(frozen.ok, true, JSON.stringify(frozen));
  const sha256 = documentPackageSha(subject);
  const captured = await document({ action: "capture", sha256, expectedRevision: revision() }); assert.equal(captured.ok, true, JSON.stringify(captured));
  const decision = journal.events("selected", id).find(e => e.data.kind === "decision")!.data;
  assert.equal(decision.kind, "decision"); if (decision.kind !== "decision") throw Error("Missing native decision");
  const coordinates = { sha256, decisionId: decision.decisionId };
  const published = await document({ action: "publish", ...coordinates, expectedRevision: revision() }); assert.equal(published.ok, true, JSON.stringify(published));
  const generic = (content: string) => tool.execute("generic", { action: "comment", project: "selected", id, content }, undefined, undefined, context);
  assert.notEqual((await generic("Completed publication is history")).isError, true);
  const update = TicketStore.prototype.update;
  try {
    TicketStore.prototype.update = () => { throw Error("Synthetic interruption before native queue"); };
    assert.equal((await document({ action: "queue", ...coordinates, expectedRevision: revision() })).ok, false);
  } finally { TicketStore.prototype.update = update; }
  const pendingBefore = journal.events("selected", id);
  const pendingReply = await generic("Comment preserves the pending queue owner");
  assert.notEqual(pendingReply.isError, true, pendingReply.content[0]!.text);
  assert.deepEqual(journal.events("selected", id), pendingBefore, "append does not settle the original document intent");
  const queued = await document({ action: "queue", ...coordinates, expectedRevision: revision() }); assert.equal(queued.ok, true, JSON.stringify(queued));
  assert.equal(new TicketStore().get(id)!.status, "pending-implementation");
  assert.notEqual((await generic("Settled native queue is not a blanket stage fence")).isError, true);
}));
test("ordinary native comments and status do not alter or depend on a peer deployment", async () => fixture(async (_root, repo, config) => {
  const f = launch(repo, config, 210, "coordinator", "coordinate", false), tool = createPaTicketTool(), store = new TicketStore();
  const invoke = (input: Record<string, unknown>) => tool.execute("comment-custody", input, undefined, undefined, f.context);
  const created = await invoke({ action: "create", project: "selected", requestId: "comment-custody", fields: { title: "Live-owned comment target" } });
  const id = JSON.parse(created.content[0]!.text).id as string;
  const other = "d-345001";
  emitStartedEvent({ deploymentId: other, team: "builder", mode: "implement", ticketId: id, runtime: "pi" });
  emitPidEvent({ deploymentId: other, team: "builder", pid: process.pid });
  for (const state of ["running", "terminal-with-pid", "terminal-no-pid"] as const) {
    if (state === "terminal-with-pid") getDb().prepare("UPDATE deployments SET status='partial' WHERE deployment_id=?").run(other);
    if (state === "terminal-no-pid") getDb().prepare("UPDATE deployments SET pid=NULL WHERE deployment_id=?").run(other);
    for (const legacy of [false, true]) {
      const before = store.get(id)!, audit = store.readAudit(), custody = queryDeploymentStatus(other);
      const reply = await invoke({ action: "comment", id, ...(legacy ? { author: "coordinator/native-agent" } : { project: "selected" }), content: "Coordination only" });
      assert.notEqual(reply.isError, true, reply.content[0]!.text);
      const after = store.get(id)!;
      assert.deepEqual({ ...after, comments: before.comments, updatedAt: before.updatedAt }, before);
      assert.equal(after.comments.length, before.comments.length + 1);
      assert.equal(after.comments.at(-1)!.author, "coordinator/coordinate");
      assert.equal(store.readAudit().length, audit.length + 1);
      assert.deepEqual(queryDeploymentStatus(other), custody);
      const status = legacy ? "implementing" : "requirement-review";
      const changed = await invoke({ action: "set-status", project: "selected", id, requestId: `guard-${state}-${legacy}`, expectedVersion: JSON.parse(reply.content[0]!.text).version, status });
      assert.notEqual(changed.isError, true, changed.content[0]!.text);
      assert.equal(store.get(id)!.status, status);
      assert.deepEqual(queryDeploymentStatus(other), custody);
    }
  }
  const before = store.get(id), audit = store.readAudit();
  for (const input of [
    { action: "comment", project: "other", id, content: "Wrong scope" },
    { action: "comment", id, author: "sinh", content: "Invalid legacy label" },
    { action: "comment", project: "selected", id, content: " " },
    { action: "comment", project: "selected", id, content: "-----BEGIN PRIVATE; KEY-----" },
  ]) assert.equal((await invoke(input)).details.code, "TICKET_ADMIN_INPUT");
  process.env.PA_MODE = "invented";
  assert.notEqual((await invoke({ action: "comment", project: "selected", id, content: "Drifted audit identity" })).isError, true);
  assert.equal(store.get(id)!.comments.length, before!.comments.length + 1);
  assert.equal(store.get(id)!.comments.at(-1)!.author, "unknown");
  assert.equal(store.readAudit().length, audit.length + 1);
}));

test("PAP-345 native incomplete status intents defer without writes and recover only the original coordinates", async () => {
  for (const stop of ["intent", "ticket"] as const) await fixture(async (_root, repo, config) => {
    const f = launch(repo, config, 211, "coordinator", "coordinate", false), tool = createPaTicketTool();
    const store = new TicketStore(undefined, resolveTrustedTicketMutationContext({ deploymentId: f.id }, false));
    const invoke = (input: Record<string, unknown>) => tool.execute("comment-recovery", input, undefined, undefined, f.context);
    const created = await invoke({ action: "create", project: "selected", requestId: "status-target", fields: { title: "Status recovery" } });
    const { id, version } = JSON.parse(created.content[0]!.text) as { id: string; version: string };
    const identity = { scope: "a".repeat(64), requestId: "original-status" };
    assert.throws(() => store.setStatusWithIntent(id, version, "requirement-review", "coordinator/coordinate", identity,
      { assertCurrent() {}, afterPersist(stage) { if (stage === stop) throw Error("Synthetic status interruption"); } }), /Synthetic status interruption/);
    const before = store.get(id), audit = store.readAudit();
    for (const legacy of [false, true]) {
      const reply = await invoke({ action: "comment", id, ...(legacy ? { author: "coordinator/coordinate" } : { project: "selected" }), content: "Deferred comment" });
      assert.equal(reply.details.code, "TICKET_COMMENT_PENDING"); assert.equal(reply.isError, true);
      assert.match(reply.content[0]!.text, /Comment not added/);
      assert.doesNotMatch(reply.content[0]!.text, /administrative status request/);
      assert.ok(reply.content[0]!.text.length <= 2000);
      for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(reply.content[0]!.text.split(`${label}:`).length, 2);
      assert.deepEqual(store.get(id), before); assert.deepEqual(store.readAudit(), audit);
    }
    const recovered = store.setStatusWithIntent(id, version, "requirement-review", "coordinator/coordinate", identity, { assertCurrent() {} });
    assert.equal(recovered.reused, true);
    const appended = await invoke({ action: "comment", project: "selected", id, content: "Recovered independently" });
    assert.notEqual(appended.isError, true, appended.content[0]!.text);
    assert.equal(store.get(id)!.status, "requirement-review"); assert.equal(store.get(id)!.comments.length, 1);
  });
});

test("PAP-345 concurrent native comments/status serialize and lost acknowledgement never triggers replay", async () => fixture(async (_root, repo, config) => {
  const f = launch(repo, config, 212, "coordinator", "coordinate", false), tool = createPaTicketTool(), store = new TicketStore();
  const created = await tool.execute("create-race", { action: "create", project: "selected", requestId: "comment-race", fields: { title: "Concurrent native append" } }, undefined, undefined, f.context);
  const { id, version } = JSON.parse(created.content[0]!.text) as { id: string; version: string };
  const source = fileURLToPath(new URL("../pi-extension/ticket-tool.ts", import.meta.url));
  const child = async (request: Record<string, unknown>) => {
    const script = `import { createPaTicketTool } from ${JSON.stringify(source)}; const r = await createPaTicketTool().execute('concurrent',${JSON.stringify(request)},undefined,undefined,{cwd:process.cwd(),mode:'tui',sessionManager:{getSessionId:()=> 'native-admin-session',getCwd:()=>process.cwd()}}); console.log(JSON.stringify(r));`;
    const result = await promisify(execFile)(process.execPath, [`--import=${import.meta.resolve("tsx")}`, "--input-type=module", "-e", script], { cwd: repo, env: process.env });
    return JSON.parse(result.stdout) as { isError?: boolean; details: { code?: string }; content: { text: string }[] };
  };
  const modern = { action: "comment", project: "selected", id, content: "Same legitimate text" };
  const legacy = { action: "comment", id, author: "coordinator/native-agent", content: "Same legitimate text" };
  const status = { action: "set-status", project: "selected", id, requestId: "concurrent-status", expectedVersion: version, status: "requirement-review" };
  const [first, second, transition] = await Promise.all([child(modern), child(legacy), child(status)]);
  for (const reply of [first, second]) assert.notEqual(reply.isError, true, reply.content[0]!.text);
  if (transition.isError) assert.equal(transition.details.code, "TICKET_STATUS_STALE");
  assert.equal(store.get(id)!.comments.length, 2);
  assert.equal(store.readAudit().filter(row => row.action === "commented").length, 2);
  const stale = await child({ ...status, requestId: "definitely-stale" });
  assert.equal(stale.details.code, "TICKET_STATUS_STALE");
  // Lose the reply after one genuine effect. No automatic retry, text-based
  // deduplication or claim of exactly-once delivery is implemented by the tool.
  await child({ ...modern, content: "Reply deliberately discarded" });
  const inspected = await tool.execute("readback-after-lost-reply", { action: "inspect", project: "selected", id }, undefined, undefined, f.context);
  assert.notEqual(inspected.isError, true);
  assert.equal(store.get(id)!.comments.length, 3);
  assert.equal(store.readAudit().filter(row => row.action === "commented").length, 3);
  const controller = new AbortController(); controller.abort();
  const before = store.readAudit();
  assert.equal((await tool.execute("aborted-before-write", modern, controller.signal, undefined, f.context)).details.code, "TICKET_ADMIN_SESSION");
  assert.deepEqual(store.readAudit(), before); assert.equal(store.get(id)!.comments.length, 3);
}));

function assertOrdinaryDiagnostic(text: string, headline: RegExp) {
  assert.match(text, headline); assert.ok(text.length <= 2000);
  for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(text.split(`${label}:`).length, 2);
  assert.doesNotMatch(text, /\u001b|Reading view fixture|Private package content/);
}

test("native ordinary Preflight, Add, Resolve and reuse preserve a different target's state and current association", async () => fixture(async (_root, repo, config) => {
  const store = new TicketStore(), tool = createPaTicketTool();
  const a = store.create({ project: "selected", title: "Unchanged association" });
  const b = store.create({ project: "other", title: "Empty target" });
  const f = launch(repo, config, 205, "analyst", "analyze", false, { ticket: a.id });
  const scope = { schemaVersion: "pa-ticket-reference/v1", project: b.project, ticket: b.id };
  const native = (data: object, context: unknown = f.context) => tool.execute("ordinary-document", { action: "document", request: JSON.stringify({ ...scope, ...data }) }, undefined, undefined, context);
  const json = (result: Awaited<ReturnType<typeof native>>) => {
    assert.notEqual(result.isError, true, result.content[0]!.text);
    return JSON.parse(result.content[0]!.text);
  };
  const html = "<p>Reading view fixture</p>", content = { repository: b.project, ticket: b.id, objective: "Private package content" };
  const rawPackage = JSON.stringify({ schemaVersion: "pa-analysis-package/v2", artifactType: "analysis-package", id: "example", revision: 1, content, contentSha256: creationDigest(content) });
  const report = { producer: f.id, path: "reports/reading.html", kind: "report-html" };
  const pkg = { producer: f.id, path: "plans/frozen/analysis-package.json", kind: "analysis-package", sha256: createHash("sha256").update(rawPackage).digest("hex") };
  for (const folder of ["reports", "plans/frozen"]) mkdirSync(join(f.directory, "artifacts", folder), { recursive: true });
  for (const [artifact, bytes] of [[report, html], [pkg, rawPackage]] as const) writeFileSync(join(f.directory, "artifacts", artifact.path), bytes);
  const names = readdirSync(getTicketsDir()).sort(), baseline = store.get(b.id), audit = store.readAudit();
  const absent = await native({ action: "resolve", artifact: report });
  assert.equal(absent.details.code, "REFERENCE_UNRESOLVED"); assert.equal(absent.details.cause, "link-absent");
  assertOrdinaryDiagnostic(absent.content[0]!.text, /^Resolve found no matching ticket link/);
  assert.match(absent.content[0]!.text, /Use native read-only Preflight/);
  const preflight = { action: "preflight", proposedAction: "add" };
  const first = json(await native({ ...preflight, artifact: report })), second = json(await native({ ...preflight, artifact: pkg }));
  assert.equal(first.version, second.version); assert.equal(first.state, "not-linked"); assert.equal(second.state, "not-linked");
  assert.doesNotMatch(JSON.stringify([first, second]), /Reading view fixture|Private package content/);
  const add = { action: "add", artifact: report, expectedVersion: first.version, requestId: "native-report" };
  const restricted = launch(repo, config, 207, "analyst", "analyze", true, { analyst: true, ticket: a.id });
  const dir = join(restricted.directory, "artifacts", "reports"); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "reading.html"), html);
  const ownRestricted = { ...report, producer: restricted.id };
  for (const data of [{ ...preflight, artifact: ownRestricted }, { ...add, artifact: ownRestricted }, { ...add, action: "add-if-missing", artifact: ownRestricted }]) {
    const denied = await native(data, restricted.context);
    assert.equal(denied.details.code, "REFERENCE_DENIED"); assertOrdinaryDiagnostic(denied.content[0]!.text, /^Attachment check or Add not started/);
  }
  // Switch back to the original real test launch. A separate live caller and
  // readable saved bytes are not proof of this caller's foreign custody.
  Object.assign(process.env, { PA_DEPLOYMENT_ID: f.id, PA_DEPLOYMENT_DIR: f.directory });
  for (const action of ["add", "add-if-missing"]) {
    assert.equal((await native({ ...add, action, artifact: ownRestricted })).details.code, "REFERENCE_DENIED");
    assert.equal((await native({ ...add, action }, { ...f.context, cwd: join(repo, "not-the-root") })).details.code, "REFERENCE_DENIED");
    assert.equal((await native({ ...add, action, project: a.project })).isError, true);
  }
  assert.equal((await native({ ...preflight, artifact: ownRestricted })).details.code, "REFERENCE_DENIED");
  assert.deepEqual(store.readAudit(), audit); assert.deepEqual(store.get(b.id), baseline); assert.deepEqual(readdirSync(getTicketsDir()).sort(), names);
  const linked = json(await native(add));
  assert.equal(linked.state, "verified-changed"); assert.equal(linked.attachment.addedBy, "analyst/analyze"); assert.equal(linked.attachment.primary, false);
  const frozen = json(await native({ ...add, artifact: pkg, expectedVersion: linked.version, requestId: "native-package" }));
  assert.equal(frozen.attachment.primary, false);
  const snapshot = store.get(b.id);
  const reuse = json(await native({ ...add, expectedVersion: frozen.version, requestId: "native-reuse" }));
  assert.deepEqual(reuse.attachment, linked.attachment); assert.equal(reuse.state, "compatible-existing"); assert.deepEqual(store.get(b.id), snapshot);
  for (const [artifact, expected, bytes] of [[report, linked, html], [pkg, frozen, rawPackage]] as const) {
    const resolved = json(await native({ action: "resolve", artifact }));
    assert.equal(resolved.referenceSha256, expected.referenceSha256); assert.equal(resolved.artifact.sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.equal(readFileSync(join(f.directory, "artifacts", artifact.path), "utf8"), bytes);
  }
  assert.equal(queryDeploymentStatus(f.id)?.ticket_id, a.id);
  const other = launch(repo, config, 208, "coordinator", "coordinate", false);
  const own = { ...report, producer: other.id };
  mkdirSync(join(other.directory, "artifacts", "reports"), { recursive: true }); writeFileSync(join(other.directory, "artifacts", own.path), html);
  const ready = json(await native({ ...preflight, artifact: own }, other.context));
  const alias = json(await native({ ...add, action: "add-if-missing", requestId: "legacy-native", artifact: own, expectedVersion: ready.version }, other.context));
  assert.equal(alias.attachment.addedBy, "coordinator/coordinate");
  assert.equal(queryDeploymentStatus(other.id)?.ticket_id ?? null, null);
  assert.equal(store.get(b.id)!.status, b.status); assert.equal(store.get(b.id)!.doc_refs.length, 3);
}));

test("ordinary Builder handback resolves for a separate receiver only at the exact report digest", async () => fixture(async (_root, repo, config) => {
  const store = new TicketStore(), tool = createPaTicketTool();
  const ticket = store.create({ project: "selected", title: "Disposable Builder handback" });
  const producer = launch(repo, config, 210, "builder", "implement", false, { ticket: ticket.id });
  assert.equal(authenticatePiOrdinaryReportCaller(producer.context).caller.actor, "builder/implement");
  const artifact = { kind: "report-html", producer: producer.id, path: "reports/handback.html" };
  const bytes = "<p>Checked disposable candidate.</p>", folder = join(producer.directory, "artifacts", "reports");
  const file = join(folder, "handback.html");
  mkdirSync(folder, { recursive: true }); writeFileSync(file, bytes);
  const expectedArtifactSha256 = createHash("sha256").update(bytes).digest("hex");
  const call = (data: object, context: unknown) => tool.execute("ordinary-builder-handback", { action: "document", request: JSON.stringify({
    schemaVersion: "pa-ticket-reference/v1", project: ticket.project, ticket: ticket.id, artifact, ...data,
  }) }, undefined, undefined, context);
  const json = (result: Awaited<ReturnType<typeof call>>) => {
    assert.notEqual(result.isError, true, result.content[0]?.text); return JSON.parse(result.content[0]!.text);
  };
  const preflight = json(await call({ action: "preflight", proposedAction: "add" }, producer.context));
  // Lose the attachment reply. The receiver can verify it but cannot adopt Add custody.
  assert.notEqual((await call({ action: "add", expectedVersion: preflight.version, requestId: "builder-handback" }, producer.context)).isError, true);
  const receiver = launch(repo, config, 211, "coordinator", "coordinate", false, { ticket: ticket.id });
  const baseline = store.get(ticket.id), audit = store.readAudit();
  const request = { action: "resolve", expectedArtifactSha256 };
  const exact = json(await call(request, receiver.context));
  assert.equal(exact.artifact.sha256, expectedArtifactSha256); assert.equal(exact.attachment.addedBy, "builder/implement");
  assert.equal(exact.executionAdmitted, false); assert.equal(exact.effect, "read-only");
  assert.equal((await call({ ...request, action: "preflight", proposedAction: "add" }, receiver.context)).details.code, "REFERENCE_INPUT");
  assert.equal((await call({ ...request, expectedArtifactSha256: "bad" }, receiver.context)).details.code, "REFERENCE_INPUT");
  assert.equal((await call({ action: "preflight", proposedAction: "add" }, receiver.context)).details.code, "REFERENCE_DENIED");
  writeFileSync(file, "<p>Later version.</p>");
  const stale = await call(request, receiver.context);
  assert.equal(stale.details.code, "REFERENCE_UNRESOLVED"); assert.equal(stale.details.cause, "report-digest-mismatch");
  assertOrdinaryDiagnostic(stale.content[0]!.text, /^Resolve could not verify the original report/);
  assert.doesNotMatch(stale.content[0]!.text, /Later version|Checked disposable candidate/);
  assert.notEqual(json(await call({ action: "resolve" }, receiver.context)).artifact.sha256, expectedArtifactSha256);
  assert.deepEqual(store.get(ticket.id), baseline); assert.deepEqual(store.readAudit(), audit);
}));

test("PPA CLI preserves inspect and linked readback output but does not admit either Add spelling", async () => fixture(async (_root, repo, config) => {
  const f = launch(repo, config, 209, "analyst", "analyze", false), tool = createPaTicketTool(), store = new TicketStore();
  const ticket = store.create({ project: "work-andafit-movement", title: "Private ticket fixture" });
  const { id, project } = ticket;
  const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
  const ppa = (...args: string[]) => promisify(execFile)(process.execPath, [`--import=${import.meta.resolve("tsx")}`, cli, ...args], { cwd: repo, env: process.env });
  const inspect = (key: string) => tool.execute("inspect", { action: "inspect", project: key, id }, undefined, undefined, f.context);
  const status = (key: string) => ppa("ticket-status", "--request", JSON.stringify({ schemaVersion: "pa-ticket-status/v1", action: "inspect", project: key, ticket: id }));
  const verified = await status(project); assert.equal(verified.stderr, ""); assert.equal(JSON.parse(verified.stdout).project, project);
  const { version } = JSON.parse((await inspect(project)).content[0]!.text);
  for (const key of ["andafit-movement", "other"]) {
    const nativeWrong = await inspect(key); assert.equal(nativeWrong.details.code, "TICKET_ADMIN_INPUT");
    await assert.rejects(status(key), (err: { code?: number; stdout?: string; stderr?: string }) => {
      assert.equal(err.code, 1); assert.equal(err.stdout, ""); assert.equal(err.stderr?.trim(), nativeWrong.content[0]!.text);
      assertOrdinaryDiagnostic(err.stderr!, /^Ticket inspection stopped/);
      assert.match(err.stderr!, /Confirm the registered project key.*authorized ticket lookup/);
      assert.doesNotMatch(err.stderr!, /work-andafit-movement|Private ticket fixture/);
      return true;
    });
  }
  const hostile = await inspect("bad\nResume Action: private injected detail");
  assert.equal(hostile.details.code, "TICKET_ADMIN_INPUT"); assert.doesNotMatch(hostile.content[0]!.text, /private injected detail/);
  const artifact = { producer: f.id, path: "reports/reading.html", kind: "report-html" };
  mkdirSync(join(f.directory, "artifacts", "reports"), { recursive: true }); writeFileSync(join(f.directory, "artifacts", artifact.path), "<p>Reading view fixture</p>");
  const raw = (fields: object) => JSON.stringify({ schemaVersion: "pa-ticket-reference/v1", project, ticket: id, ...fields });
  const document = (fields: object) => ppa("ticket", "document", "--request", raw(fields));
  const add = { action: "add", artifact, expectedVersion: version, requestId: "cli-cannot-add" };
  const names = readdirSync(getTicketsDir()).sort(), audit = store.readAudit();
  for (const request of [add, { ...add, action: "add-if-missing" }, { action: "preflight", proposedAction: "add", artifact }]) {
    await assert.rejects(document(request), (err: { code?: number; stdout?: string; stderr?: string }) => {
      assert.equal(err.code, 1); assert.equal(err.stdout, ""); assert.match(err.stderr!, /REFERENCE_DENIED/);
      assertOrdinaryDiagnostic(err.stderr!, /^Attachment check or Add not started/); return true;
    });
  }
  assert.deepEqual(readdirSync(getTicketsDir()).sort(), names); assert.deepEqual(store.readAudit(), audit); assert.deepEqual(store.get(id), ticket);
  const resolve = { action: "resolve", artifact };
  await assert.rejects(document(resolve), (err: { code?: number; stdout?: string; stderr?: string }) => {
    assert.equal(err.code, 1); assert.equal(err.stdout, ""); assert.match(err.stderr!, /REFERENCE_UNRESOLVED/);
    assertOrdinaryDiagnostic(err.stderr!, /^Resolve found no matching ticket link/); return true;
  });
  const saved = await tool.execute("document-add", { action: "document", request: raw(add) }, undefined, undefined, f.context);
  assert.notEqual(saved.isError, true, saved.content[0]!.text);
  const linked = JSON.parse(saved.content[0]!.text);
  const result = await document(resolve); assert.equal(result.stderr, "");
  assert.equal(JSON.parse(result.stdout).referenceSha256, linked.referenceSha256); assert.doesNotMatch(result.stdout, /Reading view fixture/);
  const expectedArtifactSha256 = JSON.parse(result.stdout).artifact.sha256;
  assert.equal((await document({ ...resolve, expectedArtifactSha256 })).stdout, result.stdout);
  await assert.rejects(document({ ...resolve, expectedArtifactSha256: "f".repeat(64) }), (err: { code?: number; stdout?: string; stderr?: string }) => {
    assert.equal(err.code, 1); assert.equal(err.stdout, "");
    assertOrdinaryDiagnostic(err.stderr!, /^Resolve could not verify the original report/); return true;
  });
  rmSync(join(f.directory, "artifacts", artifact.path));
  await assert.rejects(document(resolve), (err: { code?: number; stdout?: string; stderr?: string }) => {
    assert.equal(err.code, 1); assert.equal(err.stdout, ""); assert.match(err.stderr!, /REFERENCE_UNRESOLVED/);
    assertOrdinaryDiagnostic(err.stderr!, /^Resolve found the link but could not verify its artifact/); return true;
  });
  const help = await ppa("ticket", "document", "--help"); assert.equal(help.stderr, "");
  assert.match(help.stdout, /Resolve is readback, not a check for new files/); assert.match(help.stdout, /this CLI does not authenticate them/);
}));

test("malformed native requests do not initialize an absent ticket directory", async () => fixture(async (_root, repo, config) => {
  const f = launch(repo, config, 200, "coordinator", "coordinate", false), tool = createPaTicketTool();
  assert.equal(existsSync(getTicketsDir()), false);
  for (const input of [
    { action: "create", project: "other", requestId: "bad", fields: { title: "Safe", status: "done" } },
    { action: "comment", id: "OTH-001", author: "sinh", content: "Invalid native attribution" },
    { action: "update", project: "other", id: "OTH-001", expectedVersion: "bad", fields: { title: "Bad" } },
    { action: "create", project: "other", requestId: "bad", fields: { title: "-----BEGIN PRIVATE; KEY-----" } },
  ]) {
    assert.equal((await tool.execute("bad", input, undefined, undefined, f.context)).details.code, "TICKET_ADMIN_INPUT");
    assert.equal(existsSync(getTicketsDir()), false);
  }
}));
test("well-shaped native semantic rejections do not initialize an absent ticket directory", async () => fixture(async (_root, repo, config) => {
  const f = launch(repo, config, 203, "coordinator", "coordinate", false), tool = createPaTicketTool();
  const deny = async (input: Record<string, unknown>) => {
    assert.equal((await tool.execute("semantic-preflight", input, undefined, undefined, f.context)).details.code, "TICKET_ADMIN_INPUT");
    assert.equal(existsSync(getTicketsDir()), false, "semantic preflight must precede writable context/store construction");
  };
  const create = { action: "create", project: "other", requestId: "semantic", fields: { title: "Safe" } };
  assert.equal(existsSync(getTicketsDir()), false);
  await deny({ ...create, project: "unknown-project" });
  for (const project of ["unknown-project", "other"]) for (const request of [
    { action: "inspect", project, id: "OTH-001" },
    { action: "comment", project, id: "OTH-001", content: "Safe" },
    { action: "update", project, id: "OTH-001", expectedVersion: "a".repeat(64), fields: { summary: "Safe" } },
    { action: "set-status", project, id: "OTH-001", expectedVersion: "a".repeat(64), requestId: "semantic", status: "idea" },
  ]) await deny(request);
  const policy = join(config, "sensitive-patterns.yaml");
  writeFileSync(policy, "contents:\n - '^sinh$'\n");
  await deny(create);
  await deny({ ...create, fields: { title: "Safe", assignee: "sinh" } });
  writeFileSync(policy, "contents:\n - '^medium$'\n");
  await deny(create);
  writeFileSync(policy, "contents: []\n");
  const created = await tool.execute("valid-after-preflight", create, undefined, undefined, f.context);
  assert.notEqual(created.isError, true); assert.equal(existsSync(getTicketsDir()), true);
  const store = new TicketStore(), before = store.get("OTH-001"), audit = store.readAudit();
  for (const action of ["inspect", "comment", "update", "set-status"]) {
    const input = { action, project: "selected", id: "OTH-001", ...(action === "comment" ? { content: "Safe" }
      : action === "update" ? { expectedVersion: "a".repeat(64), fields: { title: "Safe" } }
        : action === "set-status" ? { expectedVersion: "a".repeat(64), requestId: "mismatch", status: "idea" } : {}) };
    assert.equal((await tool.execute("mismatched-project", input, undefined, undefined, f.context)).details.code, "TICKET_ADMIN_INPUT");
    assert.deepEqual(store.get("OTH-001"), before); assert.deepEqual(store.readAudit(), audit);
  }
}));
test("linked worktree authentication retains physical and registered common-root checks", async () => fixture(async (root, repo, config) => {
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "Fixture"], { cwd: repo, stdio: "pipe" });
  const linked = join(root, "linked");
  execFileSync("git", ["worktree", "add", "--detach", linked], { cwd: repo, stdio: "pipe" });
  const f = launch(repo, config, 201, "coordinator", "coordinate", false);
  getDb().prepare("UPDATE registry_events SET repo=?, worktree_root=? WHERE deployment_id=? AND event='started'").run(linked, linked, f.id);
  getDb().prepare("UPDATE deployments SET repo=?, worktree_root=? WHERE deployment_id=?").run(linked, linked, f.id);
  Object.assign(process.env, { PA_REPO: linked, PA_WORKTREE_ROOT: linked }); process.chdir(linked);
  const context = { ...f.context, cwd: linked, sessionManager: { getSessionId: () => "native-admin-session", getCwd: () => linked } };
  assert.equal(authenticatePiTicketCaller(context).repoKey, "selected");
  assert.notEqual((await createPaTicketTool().execute("linked-create", { action: "create", project: "other", requestId: "linked", fields: { title: "Linked administration" } }, undefined, undefined, context)).isError, true);
  getDb().prepare("UPDATE registry_events SET repo_root=? WHERE deployment_id=? AND event='started'").run(config, f.id);
  getDb().prepare("UPDATE deployments SET repo_root=? WHERE deployment_id=?").run(config, f.id);
  process.env.PA_REPO_ROOT = config;
  assert.throws(() => authenticatePiTicketCaller(context), /TICKET_ADMIN_SESSION/);
}));
test("native identity: genuine child lineage, sibling process spoof, stale anchor, environment/session and association drift fail closed", async () => fixture(async (_root, repo, config) => {
  const f = launch(repo, config, 100, "coordinator", "coordinate", false), tool = createPaTicketTool();
  const input = { action: "create", project: "selected", requestId: "safe", fields: { title: "Safe" } };
  const deny = () => assert.throws(() => authenticatePiTicketCaller(f.context), /TICKET_ADMIN_SESSION/);
  const source = fileURLToPath(new URL("../ticket-session.ts", import.meta.url));
  const script = `import { authenticatePiTicketCaller } from ${JSON.stringify(source)}; console.log(authenticatePiTicketCaller({cwd:process.cwd(),mode:'tui',sessionManager:{getSessionId:()=> 'native-admin-session'}}).team);`;
  assert.equal(execFileSync(process.execPath, [`--import=${import.meta.resolve("tsx")}`, "--input-type=module", "-e", script], { cwd: repo, env: process.env, encoding: "utf8" }).trim(), "coordinator");
  for (const [key, wrong] of Object.entries({ PA_TEAM: "analyst", PA_MODE: "analyze", PA_REPO: config, PA_WORKTREE_ROOT: config, PA_DEPLOYMENT_DIR: config, PA_TICKET_ID: "SEL-999", PI_SESSION_ID: "foreign" })) {
    const before = process.env[key]; process.env[key] = wrong; await deny(); if (before === undefined) delete process.env[key]; else process.env[key] = before;
  }
  assert.throws(() => authenticatePiTicketCaller({ ...f.context, sessionManager: { getSessionId: () => "", getCwd: () => repo } }), /TICKET_ADMIN_SESSION/);
  const path = join(f.directory, PI_PROCESS_IDENTITY_FILE), original = readFileSync(path, "utf8");
  const identity: { processFingerprint: { startTimeTicks: string } } = JSON.parse(original); identity.processFingerprint.startTimeTicks = "0";
  writeFileSync(path, JSON.stringify(identity)); await deny(); writeFileSync(path, original);
  const sibling = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  try {
    assert.ok(sibling.pid); emitPidEvent({ deploymentId: f.id, team: "coordinator", pid: sibling.pid });
    assert.equal(recordPiProcessIdentity(f.id, f.directory, sibling.pid), true); await deny();
  } finally { sibling.kill(); await new Promise<void>((resolve, reject) => { sibling.once("exit", () => resolve()); sibling.once("error", reject); }); }
  emitPidEvent({ deploymentId: f.id, team: "coordinator", pid: process.pid }); recordPiProcessIdentity(f.id, f.directory, process.pid);
  const created = await tool.execute("safe", input, undefined, undefined, f.context); assert.notEqual(created.isError, true);
  const id = String((JSON.parse(created.content[0]!.text) as Record<string, unknown>).id);
  associateDeploymentTicket({ deploymentId: f.id, ticketId: id, expectedTicketId: null, actor: "coordinator/coordinate", reason: "Disposable association" });
  assert.ok(authenticatePiTicketCaller(f.context)); assert.equal(queryDeploymentStatus(f.id)!.ticket_id, id);
  getDb().prepare("UPDATE deployments SET ticket_id=? WHERE deployment_id=?").run("SEL-999", f.id); await deny();
  getDb().prepare("UPDATE deployments SET ticket_id=? WHERE deployment_id=?").run(id, f.id);
  const inspected = await tool.execute("inspect-race", { action: "inspect", project: "selected", id }, undefined, undefined, f.context);
  const version = (JSON.parse(inspected.content[0]!.text) as Record<string, unknown>).version;
  const toolSource = fileURLToPath(new URL("../pi-extension/ticket-tool.ts", import.meta.url));
  const race = async (summary: string) => {
    const request = { action: "update", project: "selected", id, expectedVersion: version, fields: { summary } };
    const script = `import { createPaTicketTool } from ${JSON.stringify(toolSource)}; const r = await createPaTicketTool().execute('race',${JSON.stringify(request)},undefined,undefined,{cwd:process.cwd(),mode:'tui',sessionManager:{getSessionId:()=> 'native-admin-session'}}); console.log(JSON.stringify({isError:r.isError===true,code:r.details.code}));`;
    const child = await promisify(execFile)(process.execPath, [`--import=${import.meta.resolve("tsx")}`, "--input-type=module", "-e", script], { cwd: repo, env: process.env });
    return JSON.parse(child.stdout) as { isError: boolean; code?: string };
  };
  const contenders = await Promise.all([race("First contender"), race("Second contender")]);
  assert.equal(contenders.filter(row => !row.isError).length, 1);
  assert.equal(contenders.find(row => row.isError)!.code, "TICKET_ADMIN_STALE");
  const before = new TicketStore().readAudit();
  for (const bad of [{ ...input, actor: "sinh" }, { ...input, fields: { title: "-----BEGIN PRIVATE KEY-----" } }, { ...input, fields: { title: "Safe", status: "done" } }]) {
    assert.equal((await tool.execute("bad", bad, undefined, undefined, f.context)).details.code, "TICKET_ADMIN_INPUT");
  }
  assert.deepEqual(new TicketStore().readAudit(), before);
  const abort = new AbortController(); abort.abort(); assert.equal((await tool.execute("abort", input, abort.signal, undefined, f.context)).details.code, "TICKET_ADMIN_SESSION");
  const large = await tool.execute("large", { action: "create", project: "other", requestId: "large", fields: { title: "Large response", description: '"'.repeat(30000) } }, undefined, undefined, f.context);
  assert.notEqual(large.isError, true);
  const largeId = (JSON.parse(large.content[0]!.text) as Record<string, unknown>).id;
  const bounded = await tool.execute("inspect-large", { action: "inspect", project: "other", id: largeId }, undefined, undefined, f.context);
  const summary = JSON.parse(bounded.content[0]!.text) as Record<string, unknown>;
  assert.equal(summary.output, "bounded-summary-body-omitted"); assert.match(String(summary.version), /^[a-f0-9]{64}$/);
  assert.ok(Buffer.byteLength(bounded.content[0]!.text) <= 50 * 1024);
  delete process.env.PA_DEPLOYMENT_ID; await deny();
}));
