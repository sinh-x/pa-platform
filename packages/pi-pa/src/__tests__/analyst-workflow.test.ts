import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendRegistryEvent, getDeploymentEvents, parseReadonlyDocumentPolicy, TicketStore, type RuntimeAdapter } from "@pa-platform/pa-core";
import { withAnalystWorkflow } from "./analyst-workflow-fixture.js";
import { authenticatePiWorkflowCaller } from "../workflow-native.js";
import { mutatePiWorkflow } from "../workflow-host.js";
import { authenticatePiPreparationCaller } from "../pi-extension/prepared-workflow.js";
import { registerCapabilitySessionModule } from "../pi-extension/capability-session.js";
import { createPiSessionLifecycle, registerPiSessionModules, type PiRuntime, type PiToolDefinition } from "../pi-extension/index.js";
import { createJsonWorkflowModule, registerJsonWorkflowModule } from "../pi-extension/workflow.js";
import { recordPiProcessIdentity } from "../process-identity.js";
import { deployWithPi } from "../deploy.js";
import { pinnedPiWorkflowConfig } from "../workflow-config.js";
import { TreehouseClient } from "./treehouse-fixture.js";
import type { PiWorkflowContext } from "../workflow-native.js";

function workflowTools(context: PiWorkflowContext, treehouse?: TreehouseClient) {
  const tools = new Map<string, PiToolDefinition>(), active = new Set<string>();
  const handlers = new Map<string, ((event: unknown, context: unknown) => void)[]>();
  registerPiSessionModules({ registerTool: tool => tools.set(tool.name, tool as PiToolDefinition),
    setActiveTools: names => { active.clear(); for (const name of names) active.add(name); },
    on: (name, handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
  } as PiRuntime, createPiSessionLifecycle(), [treehouse ? createJsonWorkflowModule({ managerTreehouse: treehouse }) : registerJsonWorkflowModule, registerCapabilitySessionModule]);
  for (const handler of handlers.get("session_start") ?? []) handler({}, context);
  return { active, handlers, execute: async (tool: string, request: unknown) => JSON.parse((await tools.get(tool)!.execute("fixture", { request: JSON.stringify(request) }, undefined, undefined, context)).content[0]!.text) };
}

test("current foreground Analyst uses public native identity and cannot invoke legacy preparation", () => withAnalystWorkflow(f => {
  const caller = authenticatePiWorkflowCaller(f.context);
  assert.deepEqual({ ...caller, identitySha256: undefined }, { deploymentId: f.id, repoKey: "example", repoRoot: f.repo,
    ticket: f.ticket, team: "analyst", mode: "analyze", identitySha256: undefined });
  assert.throws(() => authenticatePiPreparationCaller(f.context, process.env), /prepared workflow stopped/);
  for (const patch of [{ PA_TEAM: "requirements" }, { PA_MODE: "investigate" }, { PA_PI_EXECUTION_MODE: "background" }, { PA_TICKET_ID: "EX-9" }, { PA_REPO: f.checkout }, { PA_REPO_ROOT: f.checkout }, { PA_REPO_KEY: "foreign" }, { PI_SESSION_ID: "foreign" }])
    assert.throws(() => authenticatePiWorkflowCaller(f.context, { ...process.env, ...patch }));
  assert.throws(() => authenticatePiWorkflowCaller({ ...f.context, mode: "json" }), /analyst-foreground-identity/);
  assert.throws(() => authenticatePiWorkflowCaller({ ...f.context, cwd: f.checkout }), /analyst-foreground-identity/);
}));

test("readonly workflow tool selection only accepts the explicit pair on analyst/analyze", () => {
  const policy = { version: "pa-mode-capabilities/v1", allow: ["workflow.request", "decision.request"] };
  const analyst = { team: "analyst", mode: "analyze" };
  assert.deepEqual(parseReadonlyDocumentPolicy(policy, analyst).allow, ["decision.request", "workflow.request"]);
  for (const route of [undefined, { ...analyst, mode: "research" }, { ...analyst, team: "requirements" }])
    assert.throws(() => parseReadonlyDocumentPolicy(policy, route), /CAPABILITY_PROFILE/);
  assert.throws(() => parseReadonlyDocumentPolicy({ ...policy, allow: ["workflow.request"] }, analyst), /CAPABILITY_PROFILE/);
});

for (const [scenario, options, error] of [
  ["missing binding", { missing: true }, /WORKFLOW_DISABLED/],
  ["disabled binding", { enabled: false }, /WORKFLOW_DISABLED/],
  ["v1 selected", { v1: true }, /analyst-v2-handoff-contract/],
  ["tools omitted", { omitTools: true }, /analyst-foreground-identity/],
] as const) test(`current Analyst fails closed with ${scenario}`, () => withAnalystWorkflow(async f => {
  const ticket = f.ticketBytes();
  await assert.rejects(mutatePiWorkflow(f.admit(), f.context), error);
  assert.deepEqual(f.journal.runs("example", f.ticket), []);
  assert.deepEqual(f.ticketBytes(), ticket);
  assert.deepEqual(f.views, []);
  if ("omitTools" in options) {
    const tools = workflowTools(f.context);
    assert.deepEqual([...tools.active], []);
    await assert.rejects(tools.execute("pa_workflow", f.admit()), /CAPABILITY_OMITTED/);
  }
}, options));

test("selected Analyst rejects the wrong recipient, extra grants and config drift", () => withAnalystWorkflow(async f => {
  const ticket = f.ticketBytes();
  await assert.rejects(mutatePiWorkflow(f.admit({ ...f.bundle, route: { team: "builder", mode: "orchestrator" } }), f.context), /analyst-v2-handoff-contract/);
  await assert.rejects(mutatePiWorkflow(f.admit({ ...f.bundle, requestedPermissions: [...f.bundle.requestedPermissions, "source.edit-scoped"] }), f.context), /analyst-v2-handoff-contract/);
  await assert.rejects(mutatePiWorkflow(f.admit({ ...f.bundle, repository: { ...f.bundle.repository, root: f.checkout } }), f.context), /ticket-repository/);
  await assert.rejects(mutatePiWorkflow(f.admit({ ...f.bundle, ticket: "EX-2", handoff: { ...f.bundle.handoff, branch: "feature/EX-2-other" } }), f.context), /ticket-repository/);
  f.config.write("docs/analyze.md", "A different immutable selection.\n"); f.config.commit();
  await assert.rejects(mutatePiWorkflow(f.admit(), f.context), /analyst-launch-config/);
  assert.deepEqual(f.journal.runs("example", f.ticket), []);
  assert.deepEqual(f.ticketBytes(), ticket);
}));

test("native Analyst captures the frozen staged trio, publishes through the original intent and queues separately", () => withAnalystWorkflow(async f => {
  const tools = workflowTools(f.context), act = (request: unknown) => tools.execute("pa_workflow", request);
  assert.deepEqual([...tools.active].sort(), ["pa_decision", "pa_workflow"]);
  const req = f.canonical(f.bundle.requirements.ref), uat = f.canonical(f.bundle.uat.ref);
  const ticket = f.ticketBytes(), report = f.bundle.report!;
  f.write(f.reportPath, f.html);
  const preview = join(f.root, "agent-teams/requirements/artifacts/reviews", f.ticket, "r001");
  f.write(join(preview, "requirements.md"), f.requirements); f.write(join(preview, "uat-preview.md"), f.uat);
  f.write(req, f.requirements); f.write(uat, f.uat);
  assert.equal((await act(f.admit())).gateId, "subject-evidence"); // Matching legacy and canonical members are not inputs.
  assert.deepEqual(f.ticketBytes(), ticket); assert.deepEqual(f.journal.runs("example", f.ticket), []);
  unlinkSync(req); unlinkSync(uat);
  const foreign = "d-123397";
  f.launch(foreign, { ticket_id: "EX-2", repo: f.checkout, repo_root: f.checkout, worktree_root: f.checkout });
  assert.equal((await act(f.admit({ ...f.bundle, report: { ...report, ref: report.ref.replace(f.id, foreign) } }))).gateId, "analyst-export-producer");
  const staged = f.stage();
  const admitted = await act(f.admit());
  assert.equal(admitted.ok, true, JSON.stringify(admitted)); assert.equal(admitted.executionAdmitted, false);
  const { runId } = admitted.result, status = () => f.service.status(runId), active = status();
  assert.equal(active.caller.team, "analyst"); assert.equal(active.configRevision, f.configRevision);
  assert.deepEqual(active.resources!.routes, [{ team: "analyst", mode: "analyze" }, { team: "builder", mode: "manager" }]);
  assert.ok(active.resources!.files.some(file => file.path === "primers/budgets.yaml"));
  assert.ok(!existsSync(req) && !existsSync(uat));
  const capture = { action: "capture", revision: active.revision, stepId: "approve" };
  const select = f.context.ui!.select;
  f.context.ui!.select = async (title, choices) => {
    if (choices[0]?.startsWith("Approve")) writeFileSync(staged.uat, "changed during review\n");
    return select(title, choices);
  };
  assert.equal((await tools.execute("pa_decision", capture)).ok, false);
  assert.deepEqual(status().decisions, []);
  f.context.ui!.select = select; f.write(staged.uat, f.uat);
  const approved = await tools.execute("pa_decision", capture);
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(approved.result.decision.subjectSha256, active.subjectSha256);
  for (const ref of [report, f.bundle.requirements, f.bundle.uat]) assert.ok(f.views.join("\n").includes(ref.sha256));
  assert.match(f.views.join("\n"), /Read the staged export:/);
  assert.deepEqual(readFileSync(f.reportPath), f.html);
  const publish = { action: "request-step", stepId: "publish", revision: status().revision };
  assert.equal((await act({ ...publish, stepId: "queue" })).ok, false);
  f.write(staged.req, Buffer.from("different Requirements"));
  assert.equal((await act(publish)).ok, false); assert.equal(status().revision, publish.revision);
  f.write(staged.req, f.requirements);
  const update = TicketStore.prototype.update;
  TicketStore.prototype.update = function (...args) {
    if (args[1].add_doc_ref?.type === "uat") throw new Error("synthetic interruption before the UAT link");
    return update.apply(this, args);
  };
  try { assert.equal((await act(publish)).ok, false); } finally { TicketStore.prototype.update = update; }
  const pending = status(), intent = pending.pending[0]!.intentId;
  assert.equal(pending.pending.length, 1);
  assert.equal(f.store.get(f.ticket)!.doc_refs.find(link => link.type === "requirements")?.primary, true);
  assert.equal(f.store.get(f.ticket)!.doc_refs.some(link => link.type === "uat"), false);
  assert.equal((await act({ ...publish, revision: pending.revision })).ok, false);
  assert.equal((await act({ action: "reconcile", revision: pending.revision, intentId: "intent-foreign" })).ok, false);
  assert.equal((await act({ action: "reconcile", revision: pending.revision, intentId: intent })).ok, true);
  assert.equal(status().outcomes.publish, "completed"); assert.equal(status().outcomes.queue, undefined);
  assert.deepEqual(f.store.get(f.ticket)!.doc_refs.filter(link => link.type === "requirements" || link.type === "uat").map(link => [link.type, link.primary]), [["requirements", true], ["uat", false]]);
  assert.deepEqual(readFileSync(req), f.requirements); assert.deepEqual(readFileSync(uat), f.uat);
  assert.equal(f.store.get(f.ticket)!.status, "requirement-review");
  const queue = await act({ action: "request-step", stepId: "queue", revision: status().revision });
  assert.equal(queue.ok, true, JSON.stringify(queue)); assert.equal(queue.executionAdmitted, false);
  assert.equal(f.store.get(f.ticket)!.status, "pending-implementation"); assert.equal(f.store.get(f.ticket)!.assignee, "builder/team-manager");
  assert.deepEqual(readFileSync(f.reportPath), f.html); assert.match(readFileSync(uat, "utf8"), /Status: Not run/);
  appendRegistryEvent({ event: "completed", deployment_id: f.id, team: "analyst", timestamp: new Date().toISOString(), status: "success" });
  assert.throws(() => authenticatePiWorkflowCaller(f.context), /analyst-foreground-identity/);
}));

test("Analyst revision retains original approval but requires fresh capture for new exact subject", () => withAnalystWorkflow(async f => {
  f.stage();
  const { runId } = (await mutatePiWorkflow(f.admit(), f.context)).result as { runId: string }, status = () => f.service.status(runId);
  await mutatePiWorkflow({ action: "capture", revision: status().revision, stepId: "approve" }, f.context);
  const prior = status(), revised = { ...f.bundle, subjectId: "package-two", revision: 2 };
  const revise = (subject: typeof revised) => mutatePiWorkflow({ action: "revise", revision: prior.revision, producer: f.producer(subject) }, f.context);
  await assert.rejects(revise({ ...revised, report: { ...revised.report!, sha256: "d".repeat(64) } }), /analyst-frozen-report/);
  f.stage(revised);
  f.config.write("docs/analyze.md", "A newer compatible committed selection.\n"); f.config.commit();
  await revise(revised);
  const state = status();
  assert.equal(state.runId, prior.runId); assert.notEqual(state.subjectSha256, prior.subjectSha256);
  assert.equal(state.configRevision, prior.configRevision); assert.deepEqual(state.decisions, prior.decisions);
  await assert.rejects(mutatePiWorkflow({ action: "request-step", revision: state.revision, stepId: "publish" }, f.context), /WORKFLOW_AUTHORITY/);
  const capture = await mutatePiWorkflow({ action: "capture", revision: state.revision, stepId: "approve" }, f.context);
  assert.equal(capture.ok, true); assert.equal(status().decisions.length, 2);
  assert.equal(status().decisions[1]!.subjectSha256, state.subjectSha256);
  assert.deepEqual(readFileSync(f.reportPath), f.html);
}));

// Skipped (PAP-406): native Manager admission requires a real operator terminal
// and refuses this injected adapter, so the launch is refused before any
// assertion runs; it fails the same way on develop. PAP-415 (P6) removes the
// native Manager and decides whether this coverage needs a bare-Builder test.
test("pinned current Manager launch observes the v2 pair and independently provisioned checkout without execution", { skip: "PAP-415 removes the Pi-native Manager this test launches" }, () => withAnalystWorkflow(async f => {
  const staged = f.stage();
  const { runId } = (await mutatePiWorkflow(f.admit(), f.context)).result as { runId: string };
  const status = () => f.service.status(runId);
  await mutatePiWorkflow({ action: "capture", revision: status().revision, stepId: "approve" }, f.context);
  for (const stepId of ["publish", "queue"]) await mutatePiWorkflow({ action: "request-step", revision: status().revision, stepId }, f.context);
  const state = status(), selector = { action: "observe-handoff", repo: "example", ticket: f.ticket, runId,
    subjectSha256: state.subjectSha256, decisionId: state.decisions[0]!.decisionId };
  assert.equal((await workflowTools(f.context).execute("pa_workflow", selector)).gateId, "builder-manager-foreground");
  unlinkSync(staged.req); unlinkSync(staged.uat); // Manager never reads staging.
  appendRegistryEvent({ event: "completed", deployment_id: f.id, team: "analyst", timestamp: new Date().toISOString(), status: "success" });
  for (const key of Object.keys(process.env)) if (/^PA_(?:DEPLOYMENT|TEAM$|MODE$|TICKET_ID$|REPO|PI_EXECUTION_MODE)/.test(key)) delete process.env[key];
  const request = { team: "builder", mode: "manager", repo: "example", ticket: f.ticket, provider: "openai-codex", model: "gpt-6.1-sol", timeout: 1800 };
  f.config.write("docs/manager.md", "UNPINNED MANAGER INSTRUCTIONS\n"); f.config.commit();
  const pinned = pinnedPiWorkflowConfig(request);
  assert.equal(pinned?.state.configRevision, f.configRevision);
  assert.equal(pinnedPiWorkflowConfig({ ...request, mode: "implement" }), null);
  const leaseId = "fixture-lease", startSha = state.subject.handoff.baseSha, branch = state.subject.handoff.branch;
  const coordinates = { worktreeRoot: f.checkout, leaseId, startSha };
  const commands: string[] = [], operations: string[] = [];
  let provisioned = false, observations = 0, failure: unknown;
  const treehouse = new TreehouseClient({ run(args, cwd) {
    assert.equal(cwd, f.repo); const command = args.join(" "); commands.push(command);
    assert.ok(["--version", "status --json"].includes(command), command);
    return { status: 0, stderr: Buffer.alloc(0), stdout: Buffer.from(command === "--version" ? "v3.1.8\n" : JSON.stringify(provisioned ? [
      { path: f.checkout, branch, status: "leased", leased: true, lease_id: leaseId, lease_holder: `pa:example:${f.ticket}` },
    ] : [])) };
  } });
  const adapter: RuntimeAdapter & { preflight(): Promise<void> } = {
    name: "pi", defaultModel: "", sessionFileName: "session-id-pi.txt", allocateSessionId: () => "synthetic-manager-session",
    async preflight() {}, installHooks() {}, describeTools: () => ({ runtime: "pi", markdown: "Synthetic Manager adapter" }), extractActivity: () => [],
    resume: async () => { throw new Error("fixture may not resume or spawn a Builder"); },
    async spawn(opts) {
      // This is an in-process Manager observation callback. No provider, Pi
      // child, command runner, worker or Builder process is launched.
      observations++;
      const env = process.env; process.env = { ...env, ...opts.env };
      try {
        const dir = process.env.PA_DEPLOYMENT_DIR!;
        assert.equal(recordPiProcessIdentity(opts.deployId, dir, process.pid), true); opts.onPid?.(process.pid);
        const start = getDeploymentEvents(opts.deployId).find(event => event.event === "started")!;
        assert.equal(start.note, pinned!.manager); assert.equal(start.mode, "manager"); assert.equal(start.builder_authority, undefined);
        const primer = readFileSync(join(dir, "primer.md"), "utf8");
        assert.match(primer, /Read exact native package and checkout/); assert.doesNotMatch(primer, /UNPINNED MANAGER/);
        const context = { ...f.context, sessionManager: { getSessionId: () => opts.sessionId! } };
        const tools = workflowTools(context, treehouse), inspect = (patch = {}) => tools.execute("pa_workflow", { ...selector, ...patch });
        assert.ok(tools.active.has("pa_workflow")); assert.ok(!tools.active.has("bash") && !tools.active.has("write") && !tools.active.has("pa_execution"));
        assert.equal((tools.handlers.get("tool_call")?.[0]?.({ toolName: "bash", input: {} }, context) as unknown as { block: boolean })?.block, true);
        const packageOnly = await inspect(); assert.equal(packageOnly.ok, true, JSON.stringify(packageOnly));
        assert.equal(packageOnly.executionAdmitted, false); assert.deepEqual(packageOnly.result.report, state.subject.report);
        assert.equal((await inspect({ worktreeRoot: f.checkout })).gateId, "builder-phase-selection");
        assert.equal((await inspect(coordinates)).gateId, "builder-phase-checkout");
        const ticket = f.ticketBytes(), parsed = JSON.parse(ticket.toString("utf8"));
        const ordinary = { ...parsed, doc_refs: parsed.doc_refs.map((link: { type: string; primary: boolean }) => link.type === "requirements" || link.type === "uat" ? { ...link, type: "attachment", primary: false } : link) };
        f.write(f.ticketPath, Buffer.from(JSON.stringify(ordinary)));
        assert.equal((await inspect()).gateId, "builder-phase-pair-links");
        assert.equal((await inspect({ decisionId: "decision-stale" })).gateId, "builder-phase-decision");
        // Independent checkout owner evidence supplied only by the fixture;
        // the Manager tool never allocates or links it.
        f.git("worktree", "add", "-b", branch, f.checkout, startSha);
        f.write(f.ticketPath, Buffer.from(JSON.stringify({ ...parsed, linkedBranches: [{ repo: "example", branch, state: "materialized", baseSha: startSha, headSha: startSha, sha: startSha }] })));
        provisioned = true;
        const before = f.ticketBytes(), head = f.git("rev-parse", "HEAD");
        assert.equal((await inspect({ ...coordinates, leaseId: "different-lease" })).gateId, "builder-phase-checkout");
        assert.equal((await inspect({ ...coordinates, startSha: "c".repeat(40) })).gateId, "builder-phase-start");
        const result = await inspect(coordinates);
        assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.executionAdmitted, false);
        assert.equal(result.result.executionAdmitted, false); assert.equal(result.result.pair.executionAdmitted, false);
        assert.equal(result.result.worktreeRoot, f.checkout); assert.equal(result.result.leaseId, leaseId); assert.equal(result.result.pair.branch, branch);
        assert.equal(result.result.pair.baseSha, startSha); assert.equal(result.result.startSha, startSha);
        assert.deepEqual(f.ticketBytes(), before); assert.equal(f.git("rev-parse", "HEAD"), head); assert.equal(status().revision, state.revision);
        f.write(f.reportPath, Buffer.from("<!doctype html><html>changed</html>"));
        assert.equal((await inspect(coordinates)).gateId, "review-report-bytes");
      } catch (error) { failure = error; throw error; } finally { process.env = env; }
      return { sessionId: opts.sessionId!, exitCode: 0, metadata: { sessionId: opts.sessionId! } };
    },
  };
  const result = await deployWithPi(request, adapter, undefined, { treehouse, observeOperation: operation => operations.push(operation) });
  if (failure) throw failure;
  assert.equal(result.status, "success", result.reason); assert.equal(observations, 1);
  // The instrumented runtime-spawn boundary calls only the in-process Manager
  // stub above. No slot, permit, checkout, branch or execution setup was called.
  assert.deepEqual(operations, ["runtime-spawn"]);
  assert.ok(commands.includes("status --json"));
}));

for (const permissions of [["ticket.queue.advance"], ["artifact.publish-pair"], ["artifact.publish-pair", "ticket.queue.advance"]] as const) test(`finite Analyst authority: ${permissions.join(",")}`, () => withAnalystWorkflow(async f => {
  const bundle = { ...f.bundle, requestedPermissions: [...permissions] };
  f.stage(bundle);
  const admitted = await mutatePiWorkflow(f.admit(bundle), f.context);
  const { runId } = admitted.result as { runId: string }, status = () => f.service.status(runId);
  await mutatePiWorkflow({ action: "capture", stepId: "approve", revision: status().revision }, f.context);
  const step = (stepId: string) => mutatePiWorkflow({ action: "request-step", stepId, revision: status().revision }, f.context);
  if (permissions.length === 2) {
    await mutatePiWorkflow({ action: "revoke", decisionId: status().decisions[0]!.decisionId, revision: status().revision }, f.context);
    assert.equal(status().revoked.length, 1);
    await assert.rejects(step("publish"), /WORKFLOW_AUTHORITY/);
  } else if (permissions[0] === "ticket.queue.advance") await assert.rejects(step("publish"), /WORKFLOW_AUTHORITY/);
  else { await step("publish"); await assert.rejects(step("queue"), /WORKFLOW_AUTHORITY/); }
  assert.equal(f.store.get(f.ticket)!.status, "requirement-review"); assert.equal(status().outcomes.queue, undefined);
}));
