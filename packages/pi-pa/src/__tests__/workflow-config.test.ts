import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { appendRegistryEvent, PA_PI_EXECUTION_MODE_ENV, closeDb, captureWorkflowResources, generatePrimer, loadSelectedWorkflows, workflowReadService, readProcessFingerprint, resolveTrustedTicketMutationContext, TicketStore, workflowDigest } from "@pa-platform/pa-core";
import { bytes, fixtureEvidence } from "../../../pa-core/src/__tests__/workflow-fixtures.js";
import { committedConfigFixture } from "../../../pa-core/src/__tests__/committed-config-fixture.js";
import { workflowRuntimeFixture } from "../../../pa-core/src/__tests__/workflow-runtime-fixture.js";
import { ticketOwnerFixture } from "../../../pa-core/src/__tests__/workflow-ticket-owner-fixture.js";
import { readBuilderPhasePackage } from "../builder-phase-intake.js";
import { authenticatePiWorkflowCaller, createPiWorkflowCapture, type PiWorkflowContext } from "../workflow-native.js";
import { mutatePiWorkflow, piRetainedTemplateHost, piWorkflowReadHost } from "../workflow-host.js";
import { assertPiDocumentContinuation, piDocumentContinuationView } from "../workflow-document.js";
import { pinnedPiWorkflowConfig } from "../workflow-config.js";
import { createPaTemplateTool } from "../pi-extension/template-tool.js";
import { recordPiProcessIdentity } from "../process-identity.js";
import { assertPiWorkflowCoordinatorInactive } from "../workflow-native.js";

function fixture(legacy = false, native = false, identity = false) {
  const env = process.env, cwd = process.cwd();
  process.env = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(PA_|PI_|GIT_)/.test(key) || key === "PA_SQLITE_NATIVE_BINDING"));
  const f = workflowRuntimeFixture(), config = committedConfigFixture(), repo = join(f.root, "repo"); mkdirSync(repo);
  if (identity) {
    config.write("docs/team.md", "RETAINED-469");
    config.write("teams/requirements.yaml", config.git("show", "HEAD:teams/requirements.yaml") + "\ninstruction: docs/team.md\n");
    config.commit();
  }
  mkdirSync(join(config.root, "operator-config"));
  writeFileSync(join(config.root, "operator-config/config.yaml"), JSON.stringify({ repos: { example: { path: repo, prefix: "EX" } } }));
  Object.assign(process.env, { PA_AI_USAGE_HOME: f.root, PA_REGISTRY_DB: join(f.root, "registry.db"), PA_TEAM: "requirements", PA_MODE: "analyze", PA_TICKET_ID: "EX-1" });
  f.bundle.repository.root = repo; f.selection = loadSelectedWorkflows(); f.bundle.workflow.sha256 = f.selection.definitions[0]!.sha256;
  for (const [ref, raw] of fixtureEvidence(f.bundle)) {
    f.evidence.set(ref, raw); const path = join(f.root, ref.slice(ref.indexOf(":") + 1)); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, raw);
  }
  let cancel = true;
  const context: PiWorkflowContext = { mode: "tui", cwd: repo, sessionManager: { getSessionId: () => "synthetic-native-recovery" }, ui: { select: async (_title, choices) => cancel ? "Cancel" : choices[0] } };
  if (native) {
    execFileSync("git", ["init", "-q", "-b", "develop", repo]); process.chdir(repo);
    const id = "d-abcdef", dir = join(f.root, "deployments", id); mkdirSync(dir, { recursive: true });
    Object.assign(process.env, { [PA_PI_EXECUTION_MODE_ENV]: "foreground", PA_DEPLOYMENT_ID: id, PA_DEPLOYMENT_DIR: dir, PA_REPO: repo, PA_WORKTREE_ROOT: repo });
    appendRegistryEvent({ deployment_id: id, team: "requirements", mode: "analyze", event: "started", runtime: "pi", binary: "ppa", invocation_channel: "cli", timestamp: new Date().toISOString(), pid: process.pid, repo, repo_root: repo, worktree_root: repo, ticket_id: "EX-1" });
    f.host.authenticate = () => authenticatePiWorkflowCaller(context);
    f.host.capture = createPiWorkflowCapture(context);
  }
  if (legacy) delete f.host.resources; else f.host.resources = captureWorkflowResources;
  const request = bytes({ action: "render", id: "review-bundle", version: "1", bindings: { bundle: f.bundle } });
  const state = legacy ? f.service.admit(f.selection, bytes(f.bundle)) : f.service.admitProduced(f.selection, request, {});
  mkdirSync(join(f.root, "tickets")); writeFileSync(join(f.root, "tickets/EX-1.json"), JSON.stringify({ id: "EX-1", project: "example", linkedBranches: [], doc_refs: [{ type: "workflow", path: `registry-workflow:${state.runId}` }] }));
  return { ...f, config, state, context, approve: () => { cancel = false; }, close: () => { process.chdir(cwd); closeDb(); config.close(); f.close(); process.env = env; } };
}

test("default native template host and planner retain the exact run config after compatible selected changes", async () => {
  const f = fixture(); try {
    f.config.write("docs/identity.md", "UNSELECTED-TEAM-469");
    f.config.write("skills/requirements/analyst.md", "# New current analyst\nCURRENT ONLY\n");
    const current = f.config.commit(); assert.notEqual(current, f.state.configRevision);
    const host = piRetainedTemplateHost(); assert.equal(host.selection!.configRevision, f.state.configRevision);
    assert.match(Buffer.from(host.resources!.get("skills/requirements/analyst.md")!).toString(), /Read \[the shared guide\]/);
    const tool = createPaTemplateTool();
    const view = await tool.execute("native-retained", { request: '{"action":"list"}' }, undefined, undefined, {});
    const result = JSON.parse(view.content[0]!.text);
    assert.equal(result.ok, true); assert.equal(result.registry.configRevision, f.state.configRevision);
    const pinned = pinnedPiWorkflowConfig({ team: "requirements", mode: "analyze", ticket: "EX-1" })!;
    const directory = join(f.root, "new-deployment"); mkdirSync(directory); const root = pinned.materialize(directory);
    assert.equal(Reflect.get(pinned.team, "instruction"), undefined);
    assert.ok(!existsSync(join(root, "docs/identity.md")));
    const primer = generatePrimer({ runtime: "pi", teamConfig: pinned.team, mode: "analyze", configResourceRoot: root, skillsDir: join(root, "skills/global"), resolveFile: relative => join(root, relative) });
    assert.ok(primer.includes("Read [the shared guide]")); assert.ok(!primer.includes("CURRENT ONLY"));
    assert.match(readFileSync(join(root, "skills/global/pa-startup/SKILL.md"), "utf8"), /Inspect current bulletins/);
    const preflight = workflowReadService('{"action":"preflight","ticket":"EX-1"}', piWorkflowReadHost());
    assert.equal(preflight.ok, true); assert.equal((preflight.result as any).status, "static-compatible");
    assert.equal((preflight.result as any).selected.configRevision, f.state.configRevision);
    // Current unsupported contracts cannot silently become the retained run's producer.
    Object.assign(f.config.registry, { runtimeContract: "pa-template-runtime/future" }); f.config.commit();
    assert.equal((workflowReadService('{"action":"preflight","ticket":"EX-1"}', piWorkflowReadHost()).result as any).status, "static-compatible");
    assert.equal(JSON.parse((await tool.execute("still-retained", { request: '{"action":"list"}' }, undefined, undefined, {})).content[0]!.text).ok, true);
  } finally { f.close(); }
});

test("retained foreground workflow does not let a separate Analyst launch act on the publisher's approved run", async () => {
  const f = fixture(false, true); try {
    f.approve();
    await f.service.decide(f.state.runId, f.state.revision, "approve");
    const state = f.service.status(f.state.runId), before = f.journal.read(state.runId);
    const repo = state.subject.repository.root, ticketPath = join(f.root, "tickets/EX-1.json");
    const ticket = readFileSync(ticketPath);
    const id = "d-aabbcc", dir = join(f.root, "deployments", id); mkdirSync(dir);
    Object.assign(process.env, { PA_TEAM: "analyst", PA_DEPLOYMENT_ID: id, PA_DEPLOYMENT_DIR: dir });
    appendRegistryEvent({ deployment_id: id, team: "analyst", mode: "analyze", event: "started", runtime: "pi", binary: "ppa", invocation_channel: "cli",
      timestamp: new Date().toISOString(), pid: process.pid, repo, repo_root: repo, worktree_root: repo, ticket_id: "EX-1" });
    const context = { ...f.context, sessionManager: { getSessionId: () => "synthetic-analyst" }, ui: { select: async () => assert.fail("must not open a review") } };
    await assert.rejects(mutatePiWorkflow({ action: "request-step", revision: state.revision, stepId: "publish" }, context), /analyst-foreground-identity/);
    assert.deepEqual(f.journal.read(state.runId), before);
    assert.deepEqual(readFileSync(ticketPath), ticket);
  } finally { f.close(); }
});

test("selected v2 native workflow binds Analyst HTML through review, publication, queue and Manager readback", async () => {
  const env = process.env, cwd = process.cwd();
  process.env = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(PA_|PI_|GIT_)/.test(key) || key === "PA_SQLITE_NATIVE_BINDING"));
  const f = ticketOwnerFixture(), workflow = structuredClone(f.selection.definitions[0]!.definition);
  for (const step of workflow.steps) step.inputs = step.inputs.map(input => input.source === "context" && input.field === "bundle"
    ? { ...input, field: "bundleWithReport", schemaVersion: "pa-review-bundle/v2" } : input);
  const config = committedConfigFixture(workflow);
  try {
    const ticket = f.bundle.ticket, repo = join(f.root, "repo"), id = "d-abcdef", dir = join(f.root, "deployments", id);
    mkdirSync(join(config.root, "operator-config"));
    config.write("operator-config/config.yaml", JSON.stringify({ repos: { example: { path: repo, prefix: "EX" } } }));
    execFileSync("git", ["init", "-q", "-b", "develop", repo]); process.chdir(repo);
    mkdirSync(dir, { recursive: true });
    Object.assign(process.env, { PA_AI_USAGE_HOME: f.root, PA_REGISTRY_DB: join(f.root, "registry.db"), PA_TEAM: "requirements", PA_MODE: "analyze",
      PA_TICKET_ID: ticket, [PA_PI_EXECUTION_MODE_ENV]: "foreground", PA_DEPLOYMENT_ID: id, PA_DEPLOYMENT_DIR: dir, PA_REPO: repo, PA_WORKTREE_ROOT: repo });
    const start = { event: "started" as const, runtime: "pi" as const, binary: "ppa", invocation_channel: "cli" as const,
      timestamp: new Date().toISOString(), pid: process.pid, repo, repo_root: repo, worktree_root: repo };
    appendRegistryEvent({ ...start, deployment_id: id, team: "requirements", mode: "analyze", ticket_id: ticket });
    const html = "<!doctype html><html lang=\"en\"><title>EX-1</title><p>FR-01 / AC-01. UAT: Not run.</p></html>";
    const changed = html.replace("Not run", "not run");
    const reportFor = (deploymentId: string, reportTicket: string) => {
      appendRegistryEvent({ ...start, pid: undefined, deployment_id: deploymentId, team: "analyst", mode: "analyze", ticket_id: reportTicket });
      appendRegistryEvent({ event: "completed", deployment_id: deploymentId, team: "analyst", timestamp: new Date().toISOString(), status: "success" });
      const locator = `deployments/${deploymentId}/artifacts/reports/final.html`, path = join(f.root, locator);
      mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, html);
      return { path, ref: { schemaVersion: "pa-workflow-evidence-ref/v1" as const, ref: `report-html:${locator}`, version: "r001", sha256: workflowDigest(html) } };
    };
    const report = reportFor("d-abc123", ticket), differentTicket = reportFor("d-123abc", "EX-2");
    const selected = loadSelectedWorkflows().definitions[0]!;
    const base = structuredClone(f.bundle); base.repository.root = repo; base.workflow.sha256 = selected.sha256;
    base.requestedPermissions = ["artifact.publish-pair", "ticket.queue.advance"];
    const exports = fixtureEvidence(base), preview = join(f.root, "agent-teams/requirements/artifacts/reviews", ticket, "r001");
    const requirements = Buffer.concat([Buffer.from("# EX-1 Requirements\n\nTrace: FR-01 / AC-01\n"), exports.get(base.requirements.ref)!]);
    const uat = Buffer.from("# EX-1 UAT Plan\n\nTrace: FR-01 / AC-01\n\nStatus: Not run\n");
    base.requirements.sha256 = workflowDigest(requirements); base.uat.sha256 = workflowDigest(uat);
    mkdirSync(preview, { recursive: true }); writeFileSync(join(preview, "requirements.md"), requirements); writeFileSync(join(preview, "uat-preview.md"), uat);
    const bundle = { ...base, schemaVersion: "pa-review-bundle/v2" as const, report: report.ref };
    const admit = (binding: unknown, template = "review-bundle-v2") => ({ action: "admit" as const, producer: JSON.stringify({ action: "render", id: template, version: "1", bindings: { bundle: binding } }) });
    let mutateAtDecision = true;
    const views: string[] = [];
    const context: PiWorkflowContext = { mode: "tui", cwd: repo, sessionManager: { getSessionId: () => "synthetic-v2" },
      ui: { select: async (title, choices) => { views.push(title); if (mutateAtDecision && choices[0]?.startsWith("Approve")) writeFileSync(report.path, changed); return choices[0]; } } };
    await assert.rejects(mutatePiWorkflow(admit(base), context), /TEMPLATE_REJECTED/);
    await assert.rejects(mutatePiWorkflow(admit({ ...bundle, report: { ...report.ref, ref: report.ref.ref.replace("reports/", "reports/../") } }), context), /TEMPLATE_REJECTED/);
    await assert.rejects(mutatePiWorkflow(admit(base, "review-bundle"), context), /subject-binding/);
    await assert.rejects(mutatePiWorkflow(admit({ ...bundle, report: differentTicket.ref }), context), /review-report-bytes/);
    assert.deepEqual(f.journal.runs("example", ticket), []);
    const result = await mutatePiWorkflow(admit(bundle), context);
    assert.equal(result.ok, true);
    const { runId } = result.result as { runId: string };
    const run = f.service.status(runId);
    assert.deepEqual(run.subject.report, report.ref);
    assert.deepEqual(Buffer.from(f.journal.snapshot(report.ref.sha256)), Buffer.from(html));
    const capture = { action: "capture" as const, revision: run.revision, stepId: "approve" };
    await assert.rejects(mutatePiWorkflow(capture, context), /review-report-bytes/);
    assert.deepEqual(f.service.status(runId).decisions, []);
    assert.ok(views.join("\n").includes(report.ref.sha256));
    mutateAtDecision = false; writeFileSync(report.path, html);
    await mutatePiWorkflow(capture, context);
    const approved = f.service.status(runId), decision = approved.decisions[0]!;
    assert.equal(decision.subjectSha256, run.subjectSha256);
    const publish = { action: "request-step" as const, revision: approved.revision, stepId: "publish" };
    const canonical = (ref: string) => join(f.root, ref.slice(ref.indexOf(":") + 1));
    const reqPath = canonical(base.requirements.ref), uatPath = canonical(base.uat.ref);
    writeFileSync(report.path, changed);
    await assert.rejects(mutatePiWorkflow(publish, context), /review-report-bytes/);
    assert.equal(f.service.status(runId).revision, approved.revision);
    assert.ok(!existsSync(reqPath) && !existsSync(uatPath));
    writeFileSync(report.path, html);
    await mutatePiWorkflow(publish, context);
    const published = f.service.status(runId);
    assert.equal(published.outcomes.queue, undefined);
    assert.deepEqual(readFileSync(reqPath), requirements); assert.deepEqual(readFileSync(uatPath), uat);
    const queue = { action: "request-step" as const, revision: published.revision, stepId: "queue" };
    const competitor = "d-654321", ticketPath = join(f.root, "tickets", `${ticket}.json`), beforeQueue = readFileSync(ticketPath);
    appendRegistryEvent({ ...start, pid: undefined, deployment_id: competitor, team: "analyst", mode: "analyze", ticket_id: ticket });
    await assert.rejects(mutatePiWorkflow(queue, context), /competing deployment lifecycle/);
    const pending = f.service.status(runId);
    assert.equal(pending.pending.length, 1); assert.equal(pending.pending[0]!.stepId, "queue");
    assert.deepEqual(readFileSync(ticketPath), beforeQueue);
    appendRegistryEvent({ event: "completed", deployment_id: competitor, team: "analyst", timestamp: new Date().toISOString(), status: "success" });
    const ordinary = new TicketStore(undefined, resolveTrustedTicketMutationContext({ deploymentId: id }, false));
    assert.throws(() => ordinary.update(ticket, { status: "pending-implementation" }), /pending workflow operations/);
    assert.deepEqual(readFileSync(ticketPath), beforeQueue);
    await mutatePiWorkflow({ action: "reconcile", revision: pending.revision, intentId: pending.pending[0]!.intentId }, context);
    const selector = { repo: "example", ticket, runId, subjectSha256: run.subjectSha256, decisionId: decision.decisionId };
    const manager = readBuilderPhasePackage(selector);
    assert.equal(manager.executionAdmitted, false); assert.deepEqual(manager.report, report.ref);
    const links = f.store.get(ticket)!.doc_refs;
    assert.deepEqual(links.filter(link => link.type === "requirements" || link.type === "uat").map(link => [link.type, link.primary]), [["requirements", true], ["uat", false]]);
    assert.equal(readFileSync(report.path, "utf8"), html);
    writeFileSync(report.path, changed);
    assert.throws(() => readBuilderPhasePackage(selector), /review-report-bytes/);
  } finally { process.chdir(cwd); closeDb(); config.close(); f.close(); process.env = env; }
});

test("default native mutation host recovers a cancelled package through supported continuation and compatible config advance without publication", async () => {
  const f = fixture(false, true); try {
    const cancelled = await f.service.decide(f.state.runId, 1, "approve"); assert.equal(cancelled.outcome, "cancelled");
    f.config.write("skills/requirements/analyst.md", "# New instructions\nCURRENT ONLY\n"); f.config.commit();
    // Registry/process/session authentication is real; terminal predecessor and
    // same-process successor lifecycle are disposable fixtures, not live resume.
    appendRegistryEvent({ deployment_id: "d-abcdef", team: "requirements", event: "completed", timestamp: new Date().toISOString(), status: "partial" });
    const unrelated = "d-aabbcc", unrelatedDir = join(f.root, "deployments", unrelated); mkdirSync(unrelatedDir);
    Object.assign(process.env, { PA_DEPLOYMENT_ID: unrelated, PA_DEPLOYMENT_DIR: unrelatedDir });
    appendRegistryEvent({ deployment_id: unrelated, team: "requirements", mode: "analyze", event: "started", runtime: "pi", binary: "ppa", invocation_channel: "cli", timestamp: new Date().toISOString(), pid: process.pid,
      repo: f.state.subject.repository.root, repo_root: f.state.subject.repository.root, worktree_root: f.state.subject.repository.root, ticket_id: "EX-1" });
    await assert.rejects(mutatePiWorkflow({ action: "recover", revision: 2, decisionId: cancelled.decisionId, subjectSha256: f.state.subjectSha256 }, f.context), /WORKFLOW_AUTHORITY/);
    assert.equal(f.service.status(f.state.runId).revision, 2);
    const id = "d-fedcba", dir = join(f.root, "deployments", id); mkdirSync(dir);
    Object.assign(process.env, { PA_DEPLOYMENT_ID: id, PA_DEPLOYMENT_DIR: dir });
    appendRegistryEvent({ deployment_id: id, team: "requirements", mode: "analyze", event: "started", runtime: "pi", binary: "ppa", invocation_channel: "cli", timestamp: new Date().toISOString(), pid: process.pid,
      repo: f.state.subject.repository.root, repo_root: f.state.subject.repository.root, worktree_root: f.state.subject.repository.root, ticket_id: "EX-1", resumed_from_deployment_id: "d-abcdef" });
    f.approve();
    const abort = new AbortController(), select = f.context.ui!.select;
    f.context.ui!.select = async (title, choices, options) => {
      const answer = await select(title, choices, options); if (choices[0]?.startsWith("Approve")) abort.abort(); return answer;
    };
    await assert.rejects(mutatePiWorkflow({ action: "recover", revision: 2, decisionId: cancelled.decisionId, subjectSha256: f.state.subjectSha256 }, f.context, abort.signal), /cancelled-native-request/);
    assert.equal(f.service.status(f.state.runId).revision, 2); f.context.ui!.select = select;
    const result = await mutatePiWorkflow({ action: "recover", revision: 2, decisionId: cancelled.decisionId, subjectSha256: f.state.subjectSha256 }, f.context);
    assert.equal(result.ok, true); const state = f.service.status(f.state.runId);
    assert.equal(state.revision, 3); assert.deepEqual(state.resources, f.state.resources); assert.equal(state.configRevision, f.state.configRevision);
    assert.equal(state.subjectSha256, f.state.subjectSha256); assert.deepEqual(state.decisions[0], cancelled); assert.equal(state.decisions[1]!.outcome, "approved");
    assert.equal(state.decisions[1]!.captureEvidenceRef.version, "v2"); assert.equal(state.pending.length, 0); assert.equal(state.outcomes.publish, undefined);
    assert.equal(f.journal.runs(state.subject.repository.key, state.subject.ticket).length, 1);
  } finally { f.close(); }
});

for (const outcome of ["cancelled", "approved"] as const) test(`fresh default foreground host adopts a dead coordinator without resume for ${outcome} continuation`, async () => {
  const f = fixture(); const child = spawn(process.execPath, ["-e", "process.stdin.resume();process.stdout.write('ready');"], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    await once(child.stdout!, "data");
    const repo = f.state.subject.repository.root, oldDir = join(f.root, "deployments/d-abcdef"); mkdirSync(oldDir, { recursive: true });
    appendRegistryEvent({ deployment_id: "d-abcdef", team: "requirements", mode: "analyze", event: "started", runtime: "pi", binary: "ppa", timestamp: new Date().toISOString(), pid: child.pid!, repo, repo_root: repo, worktree_root: repo, ticket_id: "EX-1" });
    assert.equal(recordPiProcessIdentity("d-abcdef", oldDir, child.pid!), true);
    const capture = f.host.capture; f.host.capture = async r => ({ ...await capture(r), outcome });
    const cancelled = await f.service.decide(f.state.runId, 1, "approve");
    appendRegistryEvent({ deployment_id: "d-abcdef", team: "requirements", event: "completed", timestamp: new Date().toISOString(), status: "partial" });
    assert.throws(() => assertPiWorkflowCoordinatorInactive(f.state.caller), /coordinator-live/);
    execFileSync("git", ["init", "-q", "-b", "develop", repo]); process.chdir(repo);
    const id = "d-fedcba", dir = join(f.root, "deployments", id); mkdirSync(dir);
    Object.assign(process.env, { [PA_PI_EXECUTION_MODE_ENV]: "foreground", PA_DEPLOYMENT_ID: id, PA_DEPLOYMENT_DIR: dir, PA_REPO: repo, PA_WORKTREE_ROOT: repo });
    appendRegistryEvent({ deployment_id: id, team: "requirements", mode: "analyze", event: "started", runtime: "pi", binary: "ppa", invocation_channel: "cli", timestamp: new Date().toISOString(), pid: process.pid, repo, repo_root: repo, worktree_root: repo, ticket_id: "EX-1" });
    const adoption = { action: "adopt" as const, revision: 2, subjectSha256: f.state.subjectSha256 };
    await assert.rejects(mutatePiWorkflow(adoption, f.context), /coordinator-live/);
    const liveView = workflowReadService('{"action":"status","ticket":"EX-1"}', piWorkflowReadHost(f.context)) as any;
    assert.equal(liveView.result.coordinatorContinuation.caller.status, "blocked"); assert.equal(liveView.result.coordinatorContinuation.caller.gateId, "coordinator-live");
    const exited = once(child, "exit"); child.stdin!.end(); await exited;
    const eligibleView = workflowReadService('{"action":"status","ticket":"EX-1"}', piWorkflowReadHost(f.context)) as any;
    assert.equal(eligibleView.result.coordinatorContinuation.caller.status, "eligible-for-native-adoption-consent");
    // Cancellation creates neither a succession nor a package decision.
    assert.equal((await mutatePiWorkflow(adoption, f.context)).ok, true); assert.equal(f.service.status(f.state.runId).revision, 2);
    f.approve(); const before = f.journal.read(f.state.runId);
    const adopted = await mutatePiWorkflow(adoption, f.context); assert.equal(adopted.ok, true);
    const state = f.service.status(f.state.runId); assert.equal(state.coordinator!.deploymentId, id); assert.deepEqual(state.caller, f.state.caller);
    assert.deepEqual(f.journal.read(state.runId).slice(0, 2), before); assert.deepEqual(state.resources, f.state.resources);
    const adoptedView = workflowReadService('{"action":"status","ticket":"EX-1"}', piWorkflowReadHost(f.context)) as any;
    assert.equal(adoptedView.result.coordinatorContinuation.caller.status, "authenticated-coordinator");
    if (outcome === "cancelled") {
      const recovered = await mutatePiWorkflow({ action: "recover", revision: 3, decisionId: cancelled.decisionId, subjectSha256: state.subjectSha256 }, f.context);
      assert.equal(recovered.ok, true); assert.equal(f.service.status(state.runId).decisions.at(-1)!.outcome, "approved");
    } else {
      assert.equal(state.coordinatorDocumentOnly, true); assert.deepEqual(state.decisions, [cancelled]);
      assert.equal(adoptedView.result.coordinatorContinuation.scope, "document-continuation-only");
      await assert.rejects(mutatePiWorkflow({ action: "request-step", revision: 3, stepId: "queue" }, f.context), /WORKFLOW_/);
      assert.equal(f.service.status(state.runId).revision, 3);
    }
    assert.equal(f.journal.runs("example", "EX-1").length, 1); assert.equal(f.service.status(state.runId).pending.length, 0);
  } finally { child.stdin?.end(); f.close(); }
});

test("native adoption denies missing anchors, PID reuse, unsettled owners and live explicit resume descendants", async () => {
  const f = fixture(); const child = spawn(process.execPath, ["-e", "process.stdin.resume();process.stdout.write('ready');"], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    await once(child.stdout!, "data"); const owner = f.state.caller, repo = owner.repoRoot, dir = join(f.root, "deployments", owner.deploymentId); mkdirSync(dir, { recursive: true });
    appendRegistryEvent({ deployment_id: owner.deploymentId, team: owner.team, mode: owner.mode, event: "started", runtime: "pi", binary: "ppa", timestamp: new Date().toISOString(), pid: child.pid!, repo, repo_root: repo, worktree_root: repo, ticket_id: owner.ticket });
    assert.throws(() => assertPiWorkflowCoordinatorInactive(owner), /coordinator-lifecycle-unsettled/);
    appendRegistryEvent({ deployment_id: owner.deploymentId, team: owner.team, event: "completed", timestamp: new Date().toISOString(), status: "partial" });
    assert.throws(() => assertPiWorkflowCoordinatorInactive(owner), /coordinator-liveness-unknown/);
    recordPiProcessIdentity(owner.deploymentId, dir, child.pid!);
    const path = join(dir, "pi-process-identity.json"), original = readFileSync(path, "utf8"), tampered = JSON.parse(original); tampered.processFingerprint.startTimeTicks = "0";
    writeFileSync(path, JSON.stringify(tampered)); assert.throws(() => assertPiWorkflowCoordinatorInactive(owner), /coordinator-pid-reused/); writeFileSync(path, original);
    const exited = once(child, "exit"); child.stdin!.end(); await exited;
    assert.doesNotThrow(() => assertPiWorkflowCoordinatorInactive(owner));
    // A live audit session without a resume edge is not the owning coordinator.
    appendRegistryEvent({ deployment_id: "d-aabbcc", team: owner.team, mode: owner.mode, event: "started", runtime: "pi", binary: "ppa", timestamp: new Date().toISOString(), pid: process.pid, repo, repo_root: repo, worktree_root: repo, ticket_id: owner.ticket });
    assert.doesNotThrow(() => assertPiWorkflowCoordinatorInactive(owner));
    appendRegistryEvent({ deployment_id: "d-fedcba", team: owner.team, mode: owner.mode, event: "started", runtime: "pi", binary: "ppa", timestamp: new Date().toISOString(), pid: process.pid, repo, repo_root: repo, worktree_root: repo, ticket_id: owner.ticket, resumed_from_deployment_id: owner.deploymentId });
    assert.throws(() => assertPiWorkflowCoordinatorInactive(owner), /coordinator-lifecycle-unsettled/);
  } finally { child.stdin?.end(); f.close(); }
});

test("retained native selection denies changed physical root/unretained route instead of falling back", async () => {
  const f = fixture(); try {
    process.env.PA_MODE = "unsupported";
    assert.throws(() => piRetainedTemplateHost(), /retained-resource-closure/);
    assert.throws(() => pinnedPiWorkflowConfig({ team: "requirements", mode: "unsupported", ticket: "EX-1" }), /retained-resource-closure/);
    process.env.PA_MODE = "analyze"; process.env.PA_PLATFORM_HOME = f.root;
    assert.throws(() => piRetainedTemplateHost(), /retained-resource-closure/);
    const response = await createPaTemplateTool().execute("denied", { request: '{"action":"list"}' }, undefined, undefined, {});
    assert.equal(response.isError, true); assert.equal(JSON.parse(response.content[0]!.text).code, "TEMPLATE_PAIR");
  } finally { f.close(); }
});

test("default native producer revises an approved fresh package without materialization or reusing approval", async () => {
  const f = fixture(false, true); try {
    f.approve(); const old = await f.service.decide(f.state.runId, 1, "approve");
    const before = f.journal.read(f.state.runId), ticket = readFileSync(join(f.root, "tickets/EX-1.json")), repo = f.bundle.repository.root;
    const status = execFileSync("git", ["status", "--porcelain=v2"], { cwd: repo });
    const next = structuredClone(f.bundle); next.revision++; next.subjectId = "native-document-revision";
    next.requirements.ref = "requirements:agent-teams/requirements/artifacts/native-document-r002.md";
    next.uat.ref = "uat:agent-teams/requirements/artifacts/native-document-r002-uat.md"; next.matrix.ref = next.requirements.ref;
    const preview = join(f.root, "agent-teams/requirements/artifacts/reviews/EX-1/r002"); mkdirSync(preview, { recursive: true });
    for (const [ref, raw] of fixtureEvidence(next)) writeFileSync(join(preview, ref === next.requirements.ref ? "requirements.md" : "uat-preview.md"), raw);
    const producer = JSON.stringify({ action: "render", id: "review-bundle", version: "1", bindings: { bundle: next } });
    const result = await mutatePiWorkflow({ action: "revise", revision: 2, producer }, f.context);
    assert.equal(result.ok, true); const revised = f.service.status(f.state.runId);
    assert.equal(revised.attempts[1]!.reason, "document-revision"); assert.equal(revised.subject.handoff.type, "fresh");
    assert.deepEqual(revised.decisions, [old]); assert.equal(revised.outcomes.approve, undefined);
    assert.deepEqual(f.journal.read(f.state.runId).slice(0, before.length), before);
    assert.deepEqual(readFileSync(join(f.root, "tickets/EX-1.json")), ticket);
    assert.deepEqual(execFileSync("git", ["status", "--porcelain=v2"], { cwd: repo }), status);
    const read = workflowReadService('{"action":"next","ticket":"EX-1"}', piWorkflowReadHost(f.context)) as any;
    assert.equal(read.result.packageReview.approved, false); assert.equal(read.result.coordinatorContinuation.caller.relation, "exact");
    assert.equal(read.result.documentCustody.freshToFresh.status, "unmaterialized-observed");
    const approval = await mutatePiWorkflow({ action: "capture", revision: revised.revision, stepId: "approve" }, f.context);
    assert.equal(approval.ok, true); assert.notEqual(f.service.status(f.state.runId).decisions.at(-1)!.decisionId, old.decisionId);
  } finally { f.close(); }
});

test("fresh document proof rejects an unlinked existing branch and never treats Git failure as absence", () => {
  const f = fixture(false, true); try {
    const state = f.state, repo = state.subject.repository.root;
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Synthetic document proof"], { cwd: repo });
    execFileSync("git", ["branch", state.subject.handoff.branch], { cwd: repo });
    const before = execFileSync("git", ["show-ref"], { cwd: repo });
    assert.throws(() => assertPiDocumentContinuation(state, state.subject, true), /document-branch-materialized-or-uncertain/);
    assert.deepEqual(execFileSync("git", ["show-ref"], { cwd: repo }), before);
    const path = process.env.PATH; process.env.PATH = "/nonexistent";
    try { assert.throws(() => assertPiDocumentContinuation(state, state.subject, true), /document-custody-unknown|document-branch-inspection/); }
    finally { process.env.PATH = path; }
  } finally { f.close(); }
});

test("document custody separates inert materialization from live/unknown writers without repairing or acquiring resources", async () => {
  const f = fixture(false, true); try {
    const state = f.state, repo = state.subject.repository.root;
    assert.doesNotThrow(() => assertPiDocumentContinuation(state, state.subject, true));
    const head = "c".repeat(40), path = join(f.root, "tickets/EX-1.json"), ticket = JSON.parse(readFileSync(path, "utf8"));
    ticket.linkedBranches = [{ repo: "example", branch: state.subject.handoff.branch, state: "materialized", baseSha: state.subject.handoff.baseSha, headSha: head }]; writeFileSync(path, JSON.stringify(ticket));
    assert.throws(() => assertPiDocumentContinuation(state, state.subject, true), /document-branch-materialized-or-uncertain/);
    const amendment = { ...state.subject, handoff: { type: "amendment" as const, branch: state.subject.handoff.branch, baseSha: state.subject.handoff.baseSha, featureSha: head, branchAction: "reuse" as const } };
    assert.doesNotThrow(() => assertPiDocumentContinuation(state, amendment, false)); // no slot acquisition just to draft documents
    const dir = join(repo, ".git/pa-ticket-builder-slots"); mkdirSync(dir, { mode: 0o700 });
    const slot = join(dir, `${createHash("sha256").update(state.subject.ticket).digest("hex")}.json`);
    writeFileSync(slot, JSON.stringify({ schemaVersion: 1, slotToken: "synthetic", slotId: "pa:example:EX-1", canonicalRepoKey: "example", canonicalRepoRoot: repo,
      ticket: "EX-1", deploymentId: "d-aabbcc", deploymentDirectory: join(f.root, "deployments/d-aabbcc"), repositoryPermit: 1,
      processFingerprint: readProcessFingerprint(process.pid), acquiredAt: new Date().toISOString() }), { mode: 0o600 });
    const before = readFileSync(slot);
    assert.throws(() => assertPiDocumentContinuation(state, amendment, false), /document-live-writer/);
    assert.deepEqual(readFileSync(slot), before);
    writeFileSync(slot, "malformed protected custody");
    assert.throws(() => assertPiDocumentContinuation(state, amendment, false), /document-custody-unknown/);
    const view = piDocumentContinuationView(state); assert.equal(view.status, "blocked"); assert.equal(view.correctionOwner, "custody-owner");
    assert.equal(readFileSync(slot, "utf8"), "malformed protected custody");
  } finally { f.close(); }
});

test("legacy native continuation is readable but cannot acquire current templates or planner instructions", async () => {
  const f = fixture(true); try {
    const status = workflowReadService('{"action":"status","ticket":"EX-1"}', piWorkflowReadHost());
    assert.equal(status.ok, true); assert.equal((status.result as any).resourceState, "legacy-missing");
    assert.throws(() => piRetainedTemplateHost(), /retained-resource-closure/);
    assert.throws(() => pinnedPiWorkflowConfig({ team: "requirements", mode: "analyze", ticket: "EX-1" }), /retained-resource-closure/);
    const result = await createPaTemplateTool().execute("legacy", { request: '{"action":"list"}' }, undefined, undefined, {});
    assert.equal(result.isError, true); assert.equal(JSON.parse(result.content[0]!.text).code, "TEMPLATE_PAIR");
    assert.equal(f.service.status(f.state.runId).resources, undefined);
  } finally { f.close(); }
});

test("PAP-469 pinned workflow projects the captured team instruction and refuses absent retained data", () => {
  const f = fixture(false, false, true);
  try {
    f.config.write("docs/team.md", "CURRENT-469");
    f.config.commit();
    const pinned = pinnedPiWorkflowConfig({ team: "requirements", mode: "analyze", ticket: "EX-1" })!;
    const directory = join(f.root, "new-deployment"); mkdirSync(directory);
    const root = pinned.materialize(directory);
    assert.equal(readFileSync(join(root, "docs/team.md"), "utf8"), "RETAINED-469");
    const render = (configResourceRoot: string) => generatePrimer({ runtime: "pi", teamConfig: pinned.team,
      mode: "analyze", configResourceRoot, resolveFile: relative => join(configResourceRoot, relative) });
    const text = render(root);
    assert.equal(text.split("RETAINED-469").length, 2);
    assert.doesNotMatch(text, /CURRENT-469/);
    assert.throws(() => render(directory), /instruction.*missing/i);
  } finally { f.close(); }
});
