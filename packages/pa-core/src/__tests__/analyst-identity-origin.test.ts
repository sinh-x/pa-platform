import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { documentRuntimeFixture } from "./document-runtime-fixture.js";
import { appendRegistryEvent, closeDb } from "../registry/index.js";
import { MODE_CAPABILITY_SESSION, READONLY_DOCUMENT_SESSION, parseHistoricalHandoffBinding, parseModeCapabilityBinding, parseModeCapabilityPolicy, selectedCapabilityTools } from "../mode-capabilities.js";
import { nativeHandoffPlanIdentity, nativeHandoffTicketVersion } from "../documents/handoff-planning.js";
import { verifyLocalReviewOrigin } from "../documents/handoff-origin.js";
import { assertLocalHandoffCaller } from "../documents/handoff-preflight.js";
import { handoffBranchIntentSha, type HandoffBranchIntent, type LocalHandoffReviewSubject } from "../documents/handoff-contract.js";
import { digest } from "../workflows/contracts.js";

for (const generic of [false, true]) test(`${generic ? "PAP-318 v3" : "PAP-316 v2"}: saved public origin remains readable without admitting retired tooling`, () => {
  const publicTeam = generic ? "evidence-lab" : "analyst", publicMode = generic ? "report" : "analyze";
  closeDb();
  const f = documentRuntimeFixture();
  try {
    process.env.PA_REGISTRY_DB = f.db.name;
    process.env.PA_AI_USAGE_HOME = f.root;
    execFileSync("git", ["init", "-b", "develop"], { cwd: f.repo, stdio: "pipe" });
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "Disposable local develop"], { cwd: f.repo, stdio: "pipe" });
    const policy = { version: "pa-mode-capabilities/v1", allow: ["document.handoff", "document.local-review", "document.package"] };
    assert.throws(() => parseModeCapabilityPolicy(policy), /CAPABILITY_UNKNOWN/);
    const binding = parseHistoricalHandoffBinding({ schemaVersion: generic ? "pa-mode-capability-binding/v3" : "pa-mode-capability-binding/v2", configRoot: f.config, configRevision: "a".repeat(40), resourcePath: `teams/${publicTeam}.yaml`, resourceSha256: "b".repeat(64),
      profile: generic ? "pa-readonly-document/v1" : "pa-document-policy/v1", policy, repoKey: "example", identity: { publicTeam, publicMode, effectiveTeam: "requirements", effectiveMode: "analyze", actor: "requirements/analyze" },
      resources: [{ path: `teams/${publicTeam}.yaml`, sha256: "b".repeat(64) }] });
    assert.throws(() => parseModeCapabilityBinding(binding), /CAPABILITY_UNKNOWN/);
    assert.throws(() => selectedCapabilityTools(binding.policy), /CAPABILITY_UNKNOWN/);
    const raw = JSON.stringify(binding), started = { deployment_id: "d-316201", event: "started" as const, team: publicTeam, mode: publicMode, runtime: "pi" as const, binary: "ppa" as const,
      timestamp: "2026-11-17T00:00:00.000Z", repo_root: f.repo, repo: f.repo, worktree_root: f.repo, ticket_id: "EX-1", note: generic ? READONLY_DOCUMENT_SESSION : MODE_CAPABILITY_SESSION, mode_capability_binding: raw };
    appendRegistryEvent(started);
    f.store.update("EX-1", { title: "Stable disposable identity fixture" });
    const caller = { deploymentId: started.deployment_id, sessionId: "disposable-origin", repoKey: "example", repoRoot: f.repo, ticket: "EX-1", selectionSha256: digest(raw), identitySha256: "a".repeat(64) };
    const version = nativeHandoffTicketVersion(f.store.get("EX-1")!);
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: f.repo, encoding: "utf8" }).trim();
    const intent: HandoffBranchIntent = { schemaVersion: "pa-handoff-branch-intent/v1", requestId: "identity-plan", callerIdentitySha256: caller.identitySha256,
      expectedTicketVersion: version, repository: { key: "example", root: f.repo, physicalIdentitySha256: "d".repeat(64) }, ticket: "EX-1", branch: "feature/EX-1-identity", action: "create",
      base: { ref: "refs/heads/develop", sha: base, observedDevelopSha: base, observedAt: started.timestamp, provenance: "local-develop-ref", remoteFreshness: "not-established" }, plannedLinkSha256: digest("null"), lineage: null };
    const identity = nativeHandoffPlanIdentity(caller, intent.requestId);
    f.store.applyHandoffWithIntent("EX-1", version, { kind: "plan", intent }, "requirements/analyze", identity, { assertCurrent() {}, assertSnapshot() {} });
    const planned = { intent, identity };
    const subject: LocalHandoffReviewSubject = { schemaVersion: "pa-handoff-review/v2", documentSubjectSha256: f.sha256, branchIntentSha256: handoffBranchIntentSha(planned.intent), deliverySha256: "c".repeat(64),
      callerIdentitySha256: caller.identitySha256, selectionSha256: caller.selectionSha256, effects: { publish: true, branchRef: true, queue: true },
      origin: { deploymentId: caller.deploymentId, sessionId: caller.sessionId, planIdentity: planned.identity } };
    verifyLocalReviewOrigin(f.db, f.store, subject, planned.intent);
    assert.equal(f.store.inspectHandoffWithIntent(planned.identity)!.record.actor, "requirements/analyze");
    // Only disposable fixture rows are corrupted to prove crossed identities fail.
    f.db.prepare("UPDATE registry_events SET team='requirements' WHERE deployment_id=? AND event='started'").run(caller.deploymentId);
    assert.throws(() => verifyLocalReviewOrigin(f.db, f.store, subject, planned.intent), /DOCUMENT_AUTHORITY/);
    f.db.prepare("UPDATE registry_events SET team=? WHERE deployment_id=? AND event='started'").run(publicTeam, caller.deploymentId);
    assert.throws(() => assertLocalHandoffCaller(f.db, subject, planned.intent, { ...caller, deploymentId: "d-316202", sessionId: "continuation" }), /DOCUMENT_/);
    // Linux PIDs are bounded well below this value. The owner independently
    // verifies ESRCH; completion prose alone is not proof of process death.
    appendRegistryEvent({ deployment_id: caller.deploymentId, event: "pid", timestamp: "2026-11-17T00:01:00Z", team: publicTeam, pid: 2147483000 });
    appendRegistryEvent({ deployment_id: caller.deploymentId, event: "completed", timestamp: "2026-11-17T00:02:00Z", team: publicTeam, status: "success", summary: "Disposable source origin ended" });
    appendRegistryEvent({ ...started, deployment_id: "d-316202" });
    const continuation = { ...caller, deploymentId: "d-316202", sessionId: "continuation", identitySha256: "d".repeat(64) };
    assert.throws(() => assertLocalHandoffCaller(f.db, subject, planned.intent, continuation), /CAPABILITY_UNKNOWN/);
    verifyLocalReviewOrigin(f.db, f.store, subject, planned.intent);
  } finally { closeDb(); f.close(); }
});
