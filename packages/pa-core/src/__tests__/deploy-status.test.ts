import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { MAX_DEPLOYMENT_EVENT_BODY_BYTES, appendRegistryEvent, closeDb, createAgentApiApp, getDeploymentEvents, queryDeploymentStatus, runCoreCommand, sanitizeTextInput } from "../index.js";

import type { ReviewCheckoutCorrelationEvidence } from "../deploy/correlation.js";

const DEPLOYMENT_CREDENTIAL = "deployment-credential";
const OPERATOR_CREDENTIAL = "operator-credential";

function withApiEnv(fn: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "pa-core-deploy-status-"));
  const previousRegistry = process.env["PA_REGISTRY_DB"];
  const previousAiUsage = process.env["PA_AI_USAGE_HOME"];
  closeDb();
  process.env["PA_REGISTRY_DB"] = join(root, "registry.db");
  process.env["PA_AI_USAGE_HOME"] = root;
  return fn(root).finally(() => {
    closeDb();
    if (previousRegistry === undefined) delete process.env["PA_REGISTRY_DB"];
    else process.env["PA_REGISTRY_DB"] = previousRegistry;
    if (previousAiUsage === undefined) delete process.env["PA_AI_USAGE_HOME"];
    else process.env["PA_AI_USAGE_HOME"] = previousAiUsage;
    rmSync(root, { recursive: true, force: true });
  });
}

function securedApi(deploymentId = "d-a1b2c3") {
  return createAgentApiApp({ ticketMutationAuth: { deploymentId, credential: DEPLOYMENT_CREDENTIAL, operatorCredential: OPERATOR_CREDENTIAL } }).app;
}

function headers(credential = DEPLOYMENT_CREDENTIAL): Record<string, string> {
  return { "content-type": "application/json", Authorization: `Bearer ${credential}` };
}

function correlatedStart(deploymentId: string): Record<string, unknown> {
  return {
    deploymentId,
    team: "builder",
    ticketId: "PAP-001",
    repo: "/treehouse/PAP-001",
    repoRoot: "/repo",
    worktreeRoot: "/treehouse/PAP-001",
    repositorySlot: "implement",
    parentDeploymentId: "d-abcdef",
    builderAuthority: "parented-implement",
    treehousePath: "/treehouse/PAP-001",
    treehouseLeaseId: "lease-1",
    treehouseLeaseHolder: "pa:repo:PAP-001",
    branchState: "materialized",
    branchBaseSha: "a".repeat(40),
    branchHeadSha: "b".repeat(40),
    ticketSlotId: "pa:repo:PAP-001",
    repositoryPermit: 1,
    mode: "implement",
    runtime: "pi",
    binary: "ppa",
  };
}

async function post(app: ReturnType<typeof securedApi>, path: string, body: Record<string, unknown>, credential = DEPLOYMENT_CREDENTIAL): Promise<Response> {
  return app.request(path, { method: "POST", headers: headers(credential), body: JSON.stringify(body) });
}

test("deploy status API accepts authenticated lifecycle events and bounded correlation projections", async () => {
  await withApiEnv(async () => {
    const app = securedApi();
    const deployId = "d-a1b2c3";
    assert.equal((await post(app, "/api/deploy/start", correlatedStart(deployId))).status, 200);
    assert.equal((await post(app, "/api/deploy/pid", { deploymentId: deployId, team: "builder", pid: 12345 })).status, 200);

    let response = await app.request(`/api/deploy/status/${deployId}`);
    let body = await response.json() as { status?: Record<string, unknown> };
    assert.equal(response.status, 200);
    assert.equal(body.status?.["pid"], 12345);
    assert.deepEqual({
      parent: body.status?.["parent_deployment_id"], authority: body.status?.["builder_authority"], path: body.status?.["treehouse_path"],
      lease: body.status?.["treehouse_lease_id"], holder: body.status?.["treehouse_lease_holder"], branch: body.status?.["branch_state"],
      base: body.status?.["branch_base_sha"], head: body.status?.["branch_head_sha"], slot: body.status?.["ticket_slot_id"], permit: body.status?.["repository_permit"],
    }, { parent: "d-abcdef", authority: "parented-implement", path: "/treehouse/PAP-001", lease: "lease-1", holder: "pa:repo:PAP-001", branch: "materialized", base: "a".repeat(40), head: "b".repeat(40), slot: "pa:repo:PAP-001", permit: 1 });

    assert.equal((await post(app, "/api/deploy/complete", { deploymentId: deployId, team: "builder", status: "success", summary: "done", branchState: "materialized", branchBaseSha: "a".repeat(40), branchHeadSha: "c".repeat(40) })).status, 200);
    response = await app.request(`/api/deploy/status/${deployId}`);
    body = await response.json() as { status?: Record<string, unknown> };
    assert.equal(body.status?.["status"], "success");
    assert.equal(body.status?.["branch_head_sha"], "c".repeat(40));
  });
});

test("shared readers keep historical launch status, ticket, activity and report evidence without a launch hook", async () => {
  await withApiEnv(async root => {
    const id = "d-a1b2c3", team = "analyst", ticket = "TST-1", log = "sessions/old-session.md";
    const startedAt = "2026-09-01T12:00:00.000Z", completedAt = "2026-09-01T13:00:00.000Z";
    const report = `agent-teams/${team}/artifacts/${id}-report.md`;
    const activity = `deployments/${id}/activity.jsonl`;
    const docRefs = [{ type: "attachment", path: report, addedAt: completedAt, addedBy: team }];
    const files = {
      [`tickets/${ticket}.json`]: `${JSON.stringify({ id: ticket, project: "example", title: "Legacy fixture", status: "done", doc_refs: docRefs })}\n`,
      [report]: `# Archived report for ${id}\n`,
      [log]: "# Archived session log\n",
      [activity]: `${JSON.stringify({ deployId: id, timestamp: startedAt, kind: "text", source: "claudecode", body: "Original activity" })}\n`,
    };
    for (const [relativePath, contents] of Object.entries(files)) {
      const path = join(root, relativePath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents);
    }
    appendRegistryEvent({ deployment_id: id, team, mode: "analyze", event: "started", timestamp: startedAt,
      runtime: "claudecode", binary: "cpa", ticket_id: ticket, note: "runtime-profile:claudecode/v2" });
    appendRegistryEvent({ deployment_id: id, team, event: "completed", timestamp: completedAt, status: "success", summary: "Original outcome", log_file: log, exit_code: 0 });
    const originalEvents = getDeploymentEvents(id);

    const read = async (binaryName: string, ...args: string[]) => {
      const stdout: string[] = [], stderr: string[] = [];
      const io = { stdout: (line: string) => stdout.push(line), stderr: (line: string) => stderr.push(line) };
      assert.equal(await runCoreCommand(args, { binaryName, io }), 0, stderr.join("\n"));
      assert.deepEqual(stderr, []);
      return stdout.join("\n");
    };
    for (const binary of ["ppa", "cpa"]) {
      const registry = JSON.parse(await read(binary, "registry", "show", id, "--json"));
      assert.deepEqual([registry.runtime, registry.binary, registry.status, registry.launch_ticket_id, registry.current_ticket_id, registry.log_file],
        ["claudecode", "cpa", "success", ticket, ticket, log]);
      assert.match(await read(binary, "status", id), /analyst\/analyze[\s\S]*Status:\s+success[\s\S]*Original outcome/);
      assert.match(await read(binary, "status", id, "--activity"), /Original activity/);
      assert.equal(await read(binary, "status", id, "--report"), files[report]);
      assert.deepEqual(JSON.parse(await read(binary, "ticket", "show", ticket, "--json")).doc_refs, docRefs);
    }
    const response = await securedApi().request(`/api/deploy/status/${id}`);
    assert.equal(response.status, 200);
    const body = await response.json() as { status: { status: string; ticket_id: string; summary: string; log_file: string } };
    assert.deepEqual([body.status.status, body.status.ticket_id, body.status.summary, body.status.log_file], ["success", ticket, "Original outcome", log]);
    assert.deepEqual(getDeploymentEvents(id), originalEvents);
    assert.deepEqual(readdirSync(join(root, "deployments")), [id]);
    for (const [path, contents] of Object.entries(files)) assert.equal(readFileSync(join(root, path), "utf8"), contents);
  });
});

test("public deploy status preserves trusted review checkout identity without REST admission authority", async () => {
  await withApiEnv(async () => {
    const review: ReviewCheckoutCorrelationEvidence = {
      kind: "existing-review-checkout", repoKey: "pa-platform", repoRoot: "/canonical/pa-platform",
      worktreeRoot: "/treehouse/PAP-232", ticket: "PAP-232", leaseId: "lease-review-232",
      leaseHolder: "pa:pa-platform:PAP-232", branch: "feature/PAP-232-review-auto-candidate-binding",
      branchState: "materialized", baseSha: "a".repeat(40), headSha: "b".repeat(40), featureSha: "b".repeat(40),
      approvedReference: { sha: "c".repeat(40), matrixSource: "agent-teams/requirements/artifacts/approved.md",
        matrixAuthoritySha256: "d".repeat(64), matrixApprovalEvidence: "PAP-232 comment c-20261005184853466 by sinh" },
    };
    for (const [index, outcome] of ["success", "failed", "crashed"].entries()) {
      const deploymentId = `d-23200${index}`;
      const app = securedApi(deploymentId);
      // The REST start schema intentionally does not grant review-checkout authority.
      for (const field of ["reviewCheckout", "review_checkout"]) {
        assert.equal((await post(app, "/api/deploy/start", { deploymentId, team: "requirements", mode: "review-auto", runtime: "pi", [field]: review })).status, 400);
        assert.deepEqual(getDeploymentEvents(deploymentId), []);
        assert.equal(queryDeploymentStatus(deploymentId), null);
      }
      appendRegistryEvent({ deployment_id: deploymentId, team: "requirements", mode: "review-auto", runtime: "pi", binary: "ppa", event: "started", timestamp: "2026-10-05T00:00:00Z", ticket_id: review.ticket, repo: review.worktreeRoot, repo_root: review.repoRoot, worktree_root: review.worktreeRoot, review_checkout: review });
      const assertPublicStatus = async (expectedStatus: string): Promise<void> => {
        const response = await app.request(`/api/deploy/status/${deploymentId}`);
        assert.equal(response.status, 200);
        const body = await response.json() as { status: Record<string, unknown> };
        assert.equal(body.status["status"], expectedStatus);
        assert.deepEqual(body.status["review_checkout"], review);
        assert.deepEqual(body.status, JSON.parse(JSON.stringify(queryDeploymentStatus(deploymentId))), "public GET exposes the existing registry projection");
        assert.deepEqual({ repo: body.status["repo"], repoRoot: body.status["repo_root"], worktreeRoot: body.status["worktree_root"], ticket: body.status["ticket_id"] }, { repo: review.worktreeRoot, repoRoot: review.repoRoot, worktreeRoot: review.worktreeRoot, ticket: review.ticket });
        for (const field of ["repository_slot", "ticket_slot_id", "repository_permit", "builder_authority", "parent_deployment_id", "treehouse_path", "treehouse_lease_id", "treehouse_lease_holder"]) assert.equal(Object.hasOwn(body.status, field), false, field);
      };
      await assertPublicStatus("running");
      const path = outcome === "crashed" ? "/api/deploy/crash" : "/api/deploy/complete";
      const terminal = { deploymentId, team: "requirements", ...(outcome === "crashed" ? { error: "fixture crash", exitCode: 1 } : { status: outcome, summary: "fixture complete" }) };
      assert.equal((await post(app, path, terminal, "wrong-credential")).status, 401);
      await assertPublicStatus("running");
      assert.equal((await post(app, path, terminal)).status, 200);
      await assertPublicStatus(outcome);
      assert.deepEqual(getDeploymentEvents(deploymentId)[0]?.review_checkout, review);
    }
  });
});

test("all deployment mutation routes reject missing, wrong, and mismatched principals before persistence", async () => {
  await withApiEnv(async () => {
    const app = securedApi();
    const deployId = "d-a1b2c3";
    const startBody = correlatedStart(deployId);
    for (const credential of [undefined, "wrong-credential"]) {
      const response = await app.request("/api/deploy/start", { method: "POST", headers: { "content-type": "application/json", ...(credential ? { Authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(startBody) });
      assert.equal(response.status, 401);
    }
    assert.equal(queryDeploymentStatus(deployId), null);

    const mismatch = await post(app, "/api/deploy/start", correlatedStart("d-b2c3d4"));
    assert.equal(mismatch.status, 403);
    assert.equal(queryDeploymentStatus("d-b2c3d4"), null);

    assert.equal((await post(app, "/api/deploy/start", startBody)).status, 200);
    const cases = [
      ["/api/deploy/pid", { deploymentId: deployId, team: "builder", pid: 42 }],
      ["/api/deploy/complete", { deploymentId: deployId, team: "builder", status: "success" }],
      ["/api/deploy/crash", { deploymentId: deployId, team: "builder", error: "nope" }],
      ["/api/deploy/amend", { deploymentId: deployId, team: "builder", note: "nope" }],
    ] as const;
    for (const [path, body] of cases) {
      for (const credential of [undefined, "wrong-credential"]) {
        const response = await app.request(path, { method: "POST", headers: { "content-type": "application/json", ...(credential ? { Authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body) });
        assert.equal(response.status, 401, `${path} ${credential ?? "missing"}`);
      }
    }
    assert.equal(getDeploymentEvents(deployId).length, 1);
  });
});

test("deployment mutation authentication precedes body reads and chunked bodies stop at the streaming limit", async () => {
  await withApiEnv(async () => {
    const app = securedApi();
    let unauthenticatedPulls = 0;
    const unauthenticatedBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        unauthenticatedPulls += 1;
        controller.enqueue(new Uint8Array([0x20]));
      },
    });
    const unauthenticatedRequest = new Request("http://localhost/api/deploy/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: unauthenticatedBody,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    assert.equal((await app.fetch(unauthenticatedRequest)).status, 401);
    assert.ok(unauthenticatedPulls <= 1, `unauthenticated request body was consumed (${unauthenticatedPulls} pulls)`);

    let cancelled = false;
    const chunks = [new Uint8Array(700_000), new Uint8Array(400_000), new Uint8Array(1)];
    const chunkedBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() { cancelled = true; },
    });
    const chunkedRequest = new Request("http://localhost/api/deploy/start", {
      method: "POST",
      headers: headers(OPERATOR_CREDENTIAL),
      body: chunkedBody,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    const response = await app.fetch(chunkedRequest);
    assert.equal(response.status, 413);
    assert.equal(cancelled, true, "oversized lengthless body is cancelled at the streaming limit");
    assert.equal(queryDeploymentStatus("d-a1b2c3"), null);
  });
});

test("deployment correlation validator rejects malformed, oversized, noncanonical, and contradictory evidence", async () => {
  await withApiEnv(async () => {
    const app = createAgentApiApp({ ticketMutationAuth: { operatorCredential: OPERATOR_CREDENTIAL } }).app;
    const invalid: Array<{ name: string; patch: Record<string, unknown> }> = [
      { name: "relative path", patch: { treehousePath: "relative/worktree" } },
      { name: "nonnormal path", patch: { treehousePath: "/treehouse/../forged" } },
      { name: "oversized lease", patch: { treehouseLeaseId: "x".repeat(257) } },
      { name: "uppercase SHA", patch: { branchHeadSha: "A".repeat(40) } },
      { name: "invalid authority", patch: { builderAuthority: "borrowed" } },
      { name: "invalid permit", patch: { repositoryPermit: 5 } },
      { name: "planned SHA contradiction", patch: { branchState: "planned", branchBaseSha: "a".repeat(40), branchHeadSha: undefined } },
      { name: "incomplete binding", patch: { treehouseLeaseId: undefined } },
      { name: "parent contradiction", patch: { builderAuthority: "orchestrator" } },
      { name: "holder mismatch", patch: { ticketSlotId: "pa:other:PAP-001" } },
      { name: "worktree mismatch", patch: { worktreeRoot: "/treehouse/other" } },
    ];
    for (const [index, scenario] of invalid.entries()) {
      const deploymentId = `d-${(index + 1).toString(16).padStart(6, "0")}`;
      const response = await post(app, "/api/deploy/start", { ...correlatedStart(deploymentId), ...scenario.patch }, OPERATOR_CREDENTIAL);
      assert.equal(response.status, 400, scenario.name);
      const error = await response.json() as { error: string };
      assert.ok(error.error.length <= 2_000, scenario.name);
      assert.equal(queryDeploymentStatus(deploymentId), null, scenario.name);
    }

    const deploymentId = "d-fffffe";
    const oversized = await post(app, "/api/deploy/start", { deploymentId, team: "builder", objective: "x".repeat(MAX_DEPLOYMENT_EVENT_BODY_BYTES) }, OPERATOR_CREDENTIAL);
    assert.equal(oversized.status, 413);
    assert.equal(queryDeploymentStatus(deploymentId), null);
  });
});

test("exact start replay is idempotent while conflicting identity or correlation cannot overwrite", async () => {
  await withApiEnv(async () => {
    const app = securedApi();
    const deploymentId = "d-a1b2c3";
    const start = correlatedStart(deploymentId);
    assert.equal((await post(app, "/api/deploy/start", start)).status, 200);
    assert.equal((await post(app, "/api/deploy/start", start)).status, 200);
    assert.equal(getDeploymentEvents(deploymentId).length, 1);

    for (const patch of [{ objective: "replacement" }, { branchHeadSha: "c".repeat(40) }, { team: "requirements" }]) {
      const response = await post(app, "/api/deploy/start", { ...start, ...patch });
      assert.equal(response.status, 409);
      assert.ok(((await response.json()) as { error: string }).error.length <= 2_000);
    }
    assert.equal(getDeploymentEvents(deploymentId).length, 1);
    assert.equal(queryDeploymentStatus(deploymentId)?.branch_head_sha, "b".repeat(40));

    const conflictingTerminal = await post(app, "/api/deploy/complete", { deploymentId, team: "builder", status: "success", branchState: "materialized", branchBaseSha: "d".repeat(40), branchHeadSha: "c".repeat(40) });
    assert.equal(conflictingTerminal.status, 409);
    assert.equal(queryDeploymentStatus(deploymentId)?.status, "running");
  });
});

test("authenticated Pi lifecycle rows may omit optional correlation fields", async () => {
  await withApiEnv(async () => {
    const app = securedApi("d-123abc");
    assert.equal((await post(app, "/api/deploy/start", { deploymentId: "d-123abc", team: "builder", runtime: "opencode" })).status, 400);
    assert.equal((await post(app, "/api/deploy/start", { deploymentId: "d-123abc", team: "builder", runtime: "pi" })).status, 200);
    assert.equal((await post(app, "/api/deploy/crash", { deploymentId: "d-123abc", team: "builder", error: "SIGSEGV", exitCode: 139 })).status, 200);
    const status = queryDeploymentStatus("d-123abc");
    assert.equal(status?.status, "crashed");
    assert.equal(status?.treehouse_path, undefined);
    assert.equal(status?.branch_head_sha, undefined);
    const response = await app.request("/api/deploy/status/d-123abc");
    assert.equal(response.status, 200);
    const body = await response.json() as { status: Record<string, unknown> };
    assert.equal(body.status["status"], "crashed");
    for (const field of ["review_checkout", "treehouse_path", "treehouse_lease_id", "branch_head_sha", "ticket_slot_id", "repository_permit"]) assert.equal(Object.hasOwn(body.status, field), false, field);
  });
});

test("deploy status API rejects bad requests without weakening read routes", async () => {
  await withApiEnv(async () => {
    const app = securedApi();
    const missingId = await app.request("/api/deploy/start", { method: "POST", headers: headers(), body: JSON.stringify({ team: "builder" }) });
    assert.equal(missingId.status, 400);
    assert.equal((await post(app, "/api/deploy/start", { deploymentId: "d-a1b2c3", team: "builder" })).status, 200);
    const missingPid = await post(app, "/api/deploy/pid", { deploymentId: "d-a1b2c3", team: "builder" });
    assert.equal(missingPid.status, 400);
    assert.equal((await app.request("/api/deploy/status/d-000000")).status, 404);
  });
});

test("deploy paths helpers manage primer and deploy directories", async () => {
  await withApiEnv(async () => {
    const { ensureDeployDir, getDeployPaths, writePrimerFile, readPrimerFile } = await import("../index.js");
    const deployId = "d-paths-test";
    const dir = ensureDeployDir(deployId);
    assert.ok(dir.includes("d-paths-test"));
    const paths = getDeployPaths(deployId);
    assert.ok(paths.deployDir.includes("d-paths-test"));
    assert.ok(paths.primerPath.endsWith(`${deployId}-primer.md`));
    assert.ok(paths.sessionPath.includes("sessions"));
    assert.ok(paths.activityLogPath.includes("activity.jsonl"));
    const content = "# Primer\n\nTest content";
    writePrimerFile(deployId, content);
    assert.equal(readPrimerFile(deployId), content);
  });
});

test("sanitizeTextInput removes invalid characters and reports count", () => {
  assert.deepEqual(sanitizeTextInput(""), { sanitized: "", removed: 0 });
  assert.deepEqual(sanitizeTextInput("\x00\x08\x0b\x0c\x0e\x1f\x7f$\\;&"), { sanitized: "", removed: 11 });
  assert.deepEqual(sanitizeTextInput("Hello, world! 123"), { sanitized: "Hello, world! 123", removed: 0 });
  assert.deepEqual(sanitizeTextInput("Hello\x00 world\x1f with $special\\chars & more; text"), { sanitized: "Hello world with specialchars  more text", removed: 6 });
  assert.deepEqual(sanitizeTextInput("café 汉字 ñ"), { sanitized: "café 汉字 ñ", removed: 0 });
  assert.deepEqual(sanitizeTextInput("\t\n\r"), { sanitized: "\t\n\r", removed: 0 });
});
