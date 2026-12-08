import assert from "node:assert/strict";
import { test } from "node:test";
import { parseReadonlyDocumentPolicy } from "@pa-platform/pa-core";
import { withAnalystWorkflow } from "./analyst-workflow-fixture.js";
import { authenticatePiWorkflowCaller } from "../workflow-native.js";
import { mutatePiWorkflow } from "../workflow-host.js";
import { authenticatePiPreparationCaller } from "../pi-extension/prepared-workflow.js";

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
}, options));

test("selected Analyst rejects the wrong recipient, extra grants and config drift", () => withAnalystWorkflow(async f => {
  const ticket = f.ticketBytes();
  await assert.rejects(mutatePiWorkflow(f.admit({ ...f.bundle, route: { team: "builder", mode: "orchestrator" } }), f.context), /analyst-v2-handoff-contract/);
  await assert.rejects(mutatePiWorkflow(f.admit({ ...f.bundle, requestedPermissions: [...f.bundle.requestedPermissions, "source.edit-scoped"] }), f.context), /analyst-v2-handoff-contract/);
  f.config.write("docs/analyze.md", "A different immutable selection.\n"); f.config.commit();
  await assert.rejects(mutatePiWorkflow(f.admit(), f.context), /analyst-launch-config/);
  assert.deepEqual(f.journal.runs("example", f.ticket), []);
  assert.deepEqual(f.ticketBytes(), ticket);
}));
