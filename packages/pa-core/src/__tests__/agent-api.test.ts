import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { serve } from "@hono/node-server";
import { appendActivityEvent, appendEvaluatorResult, appendRegistryEvent, BulletinStore, closeDb, createActivityEvent, createAgentApiApp, getDeploymentEvents, hub, queryDeploymentStatus, startWatchers, TicketStore, WsHub } from "../index.js";
import type { DeployRequest, WsClient, WsEvent } from "../index.js";
import { PA_OPENCODE_BINARY_ENV } from "../agent-api/ws/session-hub.js";
import { getDeployPaths } from "../deploy/paths.js";
import { getDb } from "../registry/index.js";

// Keep synthetic authorization inputs out of literal stored-secret patterns.
function fixtureBearer(credential: string): string {
  return ["Bearer", credential].join(" ");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 1500): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = fn();
    if (value !== undefined) return value;
    await sleep(20);
  }
  throw new Error("Timed out waiting for condition");
}

class FakeWsClient implements WsClient {
  readyState = 1;
  readonly messages: string[] = [];
  closed = false;

  send(message: string): void {
    this.messages.push(message);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
}

async function withApiEnv(fn: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "pa-core-agent-api-"));
  const config = join(root, "config");
  const teams = join(root, "teams");
  const repo = join(root, "repo");
  mkdirSync(config, { recursive: true });
  mkdirSync(teams, { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(config, "config.yaml"), `defaults:\n  runtime: opencode\n  opencode:\n    provider: openai\n    model: gpt-5.5\nprovider_defaults:\n  providers:\n    minimax:\n      models:\n        opus: minimax-coding-plan/MiniMax-M2.7\n    openai:\n      models:\n        opus: openai/gpt-5.5\n`);
  writeFileSync(join(config, "repos.yaml"), `repos:\n  pa-platform:\n    path: ${repo}\n    description: Test repo\n    prefix: PAP\n`);
  writeFileSync(join(teams, "builder.yaml"), `name: builder\ndescription: Builder\ndefault_mode: plan\ntimeout: 600\nobjective: Build\nagents:\n  - name: implementer\n    role: Writes code\n    model: opus\ndeploy_modes:\n  - id: plan\n    label: Plan\n    mode_type: work\n    provider: minimax\n    model: opus\n    timeout: 900\n  - id: hidden\n    label: Hidden\n    mode_type: work\n    phone_visible: false\n  - id: chat\n    label: Chat\n    mode_type: interactive\n`);
  const previous = process.env;
  closeDb();
  process.env = {
    ...previous,
    PA_PLATFORM_CONFIG: config,
    PA_PLATFORM_TEAMS: teams,
    PA_PLATFORM_DATA: join(root, "data"),
    PA_REGISTRY_DB: join(root, "registry.db"),
    PA_AI_USAGE_HOME: root,
  };
  // Independent fixture callers must not inherit the runner's live principal.
  // Protected-env tests deliberately install their own identity after this reset.
  delete process.env.PA_DEPLOYMENT_ID;
  delete process.env.PA_TEAM;
  delete process.env.PA_MODE;
  try { await fn(root); }
  finally {
    try { closeDb(); }
    finally {
      process.env = previous;
      rmSync(root, { recursive: true, force: true });
    }
  }
}

function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[index] ?? 0;
}

test("withApiEnv isolates inherited principals and restores env, closes DB and removes only its root on success or failure", async () => {
  const previous = process.env;
  const inherited = { ...previous, PA_DEPLOYMENT_ID: "d-334abc", PA_TEAM: "analyst", PA_MODE: "implement" };
  const saved = { ...inherited };
  process.env = inherited;
  try {
    for (const outcome of ["success", "sync failure", "async failure"] as const) {
      let root: string | undefined;
      let db: ReturnType<typeof getDb> | undefined;
      const failure = new Error(outcome);
      const result = withApiEnv((fixtureRoot) => {
        root = fixtureRoot;
        assert.equal(process.env.PA_DEPLOYMENT_ID, undefined);
        assert.equal(process.env.PA_TEAM, undefined);
        assert.equal(process.env.PA_MODE, undefined);
        assert.equal(process.env.PA_PLATFORM_CONFIG, join(root, "config"));
        assert.equal(process.env.PA_PLATFORM_DATA, join(root, "data"));
        assert.equal(process.env.PA_AI_USAGE_HOME, root);
        assert.equal(process.env.PA_REGISTRY_DB, join(root, "registry.db"));
        assert.ok(process.env.PA_SQLITE_NATIVE_BINDING === inherited.PA_SQLITE_NATIVE_BINDING, "retain the native binding");
        db = getDb();
        assert.ok(db.open);
        process.env.PA_TEAM = "fixture-only";
        process.env.PA_API_FIXTURE_ONLY = "temporary";
        if (outcome === "sync failure") throw failure;
        return outcome === "async failure" ? Promise.reject(failure) : Promise.resolve();
      });
      if (outcome === "success") await result;
      else await assert.rejects(result, error => error === failure);
      assert.ok(root);
      assert.equal(existsSync(root), false, "remove the fixture-owned root");
      assert.ok(db);
      assert.equal(db.open, false, "close the fixture database before restoring env");
      assert.ok(process.env === inherited, "restore the complete parent environment object");
      assert.deepEqual(Object.keys(process.env).sort(), Object.keys(saved).sort(), "restore environment keys");
      assert.ok(Object.keys(saved).every(key => process.env[key] === saved[key]), "restore environment values");
    }
  } finally { process.env = previous; }
});

test("agent API exposes health, tickets, bulletins, teams, and documents", async () => {
  await withApiEnv(async (root) => {
    const { app } = createAgentApiApp();
    const health = await app.request("/api/health");
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });

    const created = await app.request("/api/tickets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project: "pa-platform", title: "API ticket", summary: "Summary", description: "", status: "idea", priority: "medium", type: "task", assignee: "builder/team-manager", estimate: "S", from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }),
    });
    assert.equal(created.status, 201);
    const createdBody = await created.json() as { ticket: { id: string } };
    assert.match(createdBody.ticket.id, /^PAP-/);
    const listed = await app.request("/api/tickets?project=pa-platform");
    assert.equal((await listed.json() as { count: number }).count, 1);

    const bulletin = await app.request("/api/bulletin", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Stop", block: "all", message: "Pause" }) });
    assert.equal(bulletin.status, 201);
    assert.equal((await app.request("/api/bulletin")).status, 200);

    mkdirSync(join(root, "agent-teams", "builder", "inbox"), { recursive: true });
    mkdirSync(join(root, "agent-teams", "builder", "waiting-for-response"), { recursive: true });
    writeFileSync(join(root, "agent-teams", "builder", "inbox", "request.md"), "request");

    const workspaces = await app.request("/api/teams");
    const workspaceBody = await workspaces.json() as { teams: Array<{ name: string; inbox_count: number; wfr_count: number; waiting_for_response_count: number; path: string }> };
    assert.equal(workspaceBody.teams[0]?.name, "builder");
    assert.equal(workspaceBody.teams[0]?.inbox_count, 1);
    assert.equal(workspaceBody.teams[0]?.wfr_count, 0);
    assert.equal(workspaceBody.teams[0]?.waiting_for_response_count, 0);

    const teams = await app.request("/api/pa-teams");
    const teamsBody = await teams.json() as { teams: Array<{ name: string; default_mode: string; timeout: number; agents: Array<{ name: string; role: string; model: string }>; deploy_modes: Array<{ id: string; mode_type?: string; provider?: string; model?: string; timeout?: number }> }> };
    assert.equal(teamsBody.teams[0]?.name, "builder");
    assert.equal(teamsBody.teams[0]?.default_mode, "plan");
    assert.equal(teamsBody.teams[0]?.timeout, 600);
    assert.deepEqual(teamsBody.teams[0]?.agents, [{ name: "implementer", role: "Writes code", model: "opus" }]);
    assert.deepEqual(teamsBody.teams[0]?.deploy_modes.map((mode) => mode.id), ["plan", "chat"]);
    assert.equal(teamsBody.teams[0]?.deploy_modes[0]?.provider, "minimax");

    const skills = await app.request("/api/skills");
    assert.equal(skills.status, 200);
    const skillsBody = await skills.json() as { inventory: Array<{ name: string }>; hermesDecisionMatrix: Array<{ decision: string }> };
    assert.ok(skillsBody.inventory.length >= 0);
    assert.ok(skillsBody.hermesDecisionMatrix.length >= 6);

    mkdirSync(join(root, "sessions", "2026", "05", "agent-team"), { recursive: true });
    writeFileSync(join(root, "sessions", "2026", "05", "agent-team", "2026-05-21-d-test-builder--team-manager--PAP-078--phase-2.md"), [
      "# AI Session Log",
      "> Agent: builder/team-manager",
      "",
      "## Self-Improvement",
      "### What could be improved?",
      "- tighten candidate extraction coverage",
      "",
      "## Follow-up Tasks",
      "- [ ] PAP-321 add more tests",
    ].join("\n"));
    appendRegistryEvent({ deployment_id: "d-api-1", team: "builder", event: "started", timestamp: "2026-05-21T00:00:00.000Z" });
    appendRegistryEvent({ deployment_id: "d-api-eval-1", team: "evaluator", event: "started", timestamp: "2026-05-21T00:00:30.000Z" });
    appendEvaluatorResult({
      target_deployment_id: "d-api-1",
      evaluator_deployment_id: "d-api-eval-1",
      summary: "Evaluator finding",
      findings: "missing doc refs\nPAP-654 follow-up needed",
      evidence_refs: ["deployments/d-api-1/primer.md"],
      rating: { source: "system", overall: 3, metrics: { quality: 3 } },
    });

    const boundaries = await app.request("/api/knowledge-boundaries");
    assert.equal(boundaries.status, 200);
    const boundariesBody = await boundaries.json() as { boundaries: Array<{ itemType: string; storageLocation: string }> };
    assert.equal(boundariesBody.boundaries.length, 8);
    assert.equal(boundariesBody.boundaries.some((item) => item.itemType === "session-log"), true);

    const candidates = await app.request("/api/improvement-candidates");
    assert.equal(candidates.status, 200);
    const candidatesBody = await candidates.json() as { candidates: Array<{ sourceType: string; sourceLink: string; owner: string; status: string; decision: string; followUpReference: string | null }> };
    assert.equal(candidatesBody.candidates.some((candidate) => candidate.sourceType === "session-log" && candidate.owner === "builder/team-manager"), true);
    assert.equal(candidatesBody.candidates.some((candidate) => candidate.sourceType === "evaluator-artifact"), true);
    assert.equal(candidatesBody.candidates.every((candidate) => candidate.status === "new" && candidate.decision === "pending"), true);

    const mutateCandidates = await app.request("/api/improvement-candidates", { method: "POST" });
    assert.equal(mutateCandidates.status, 404);

    const routing = await app.request("/api/deploy-routing");
    assert.deepEqual(await routing.json(), {
      teams: [{ name: "builder", description: "Builder", default_provider: "openai", default_model: "gpt-5.5", modes: [{ id: "plan", label: "Plan", modeType: "work" }] }],
      repos: [{ name: "pa-platform", path: join(root, "repo"), description: "Test repo" }],
    });

    const agentTeams = await app.request("/api/agent-teams");
    assert.deepEqual((await agentTeams.json() as { teams: Array<{ name: string; inbox_exists: boolean; inbox_count: number }> }).teams.map((team) => ({ name: team.name, inbox_exists: team.inbox_exists, inbox_count: team.inbox_count })), [{ name: "builder", inbox_exists: true, inbox_count: 1 }]);

    mkdirSync(join(root, "agent-teams", "builder", "artifacts"), { recursive: true });
    writeFileSync(join(root, "agent-teams", "builder", "artifacts", "note.md"), "# Note\n\nBody");
    const doc = await app.request("/api/documents?path=agent-teams/builder/artifacts/note.md");
    assert.equal(doc.status, 200);
    assert.equal((await doc.json() as { metadata: { title: string } }).metadata.title, "Note");
  });
});

test("persistent API requires trusted caller identity for status mutation", async () => {
  await withApiEnv(async () => {
    // Identity/authentication fixtures are independent callers, not competing
    // native owners of the administration target.
    appendRegistryEvent({ deployment_id: "d-api-implement", team: "builder", mode: "implement", event: "started", timestamp: "2026-04-26T00:00:00.000Z" });
    appendRegistryEvent({ deployment_id: "d-api-parent", team: "builder", mode: "orchestrator", event: "started", timestamp: "2026-04-26T00:00:01.000Z" });
    appendRegistryEvent({ deployment_id: "d-api-stale", team: "builder", mode: "orchestrator", event: "started", timestamp: "2026-04-26T00:00:02.000Z" });
    appendRegistryEvent({ deployment_id: "d-api-stale", team: "builder", mode: "orchestrator", event: "completed", timestamp: "2026-04-26T00:00:03.000Z", status: "success" });
    const implementApp = createAgentApiApp({ ticketMutationAuth: { deploymentId: "d-api-implement", credential: "implement-credential", operatorCredential: "operator-credential" } });
    const staleApp = createAgentApiApp({ ticketMutationAuth: { deploymentId: "d-api-stale", credential: "stale-credential" } });
    const unknownApp = createAgentApiApp({ ticketMutationAuth: { deploymentId: "d-api-unknown", credential: "unknown-deployment-credential" } });
    const created = await implementApp.app.request("/api/tickets", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: "pa-platform", title: "Protected API ticket", summary: "Summary", description: "", status: "idea", priority: "medium", type: "task", assignee: "builder/team-manager", estimate: "S", from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }) });
    const id = (await created.json() as { ticket: { id: string } }).ticket.id;
    const store = new TicketStore();
    const rejectedRequests: Array<{ app: ReturnType<typeof createAgentApiApp>["app"]; headers: Record<string, string> }> = [
      { app: implementApp.app, headers: { "content-type": "application/json" } },
      { app: implementApp.app, headers: { "content-type": "application/json", Authorization: fixtureBearer("implement-credential"), "X-PA-Deployment-ID": "d-api-parent" } },
      { app: implementApp.app, headers: { "content-type": "application/json", Authorization: "Bearer unknown-credential" } },
      { app: implementApp.app, headers: { "content-type": "application/json", Authorization: fixtureBearer("wrong-implement-credential") } },
      { app: staleApp.app, headers: { "content-type": "application/json", Authorization: "Bearer stale-credential", "X-PA-Deployment-ID": "d-api-stale" } },
      { app: unknownApp.app, headers: { "content-type": "application/json", Authorization: fixtureBearer("unknown-deployment-credential"), "X-PA-Deployment-ID": "d-api-unknown" } },
    ];
    for (const { app, headers } of rejectedRequests) {
      const beforeTicket = store.get(id);
      const beforeAudit = store.readAudit();
      const rejected = await app.request(`/api/tickets/${id}`, { method: "PATCH", headers, body: JSON.stringify({ status: "review-uat" }) });
      assert.equal(rejected.status, 400);
      assert.deepEqual(store.get(id), beforeTicket);
      assert.deepEqual(store.readAudit(), beforeAudit);
    }
    const implementAccepted = await implementApp.app.request(`/api/tickets/${id}`, { method: "PATCH", headers: { "content-type": "application/json", Authorization: fixtureBearer("implement-credential"), "X-PA-Deployment-ID": "d-api-implement" }, body: JSON.stringify({ status: "implementing" }) });
    assert.equal(implementAccepted.status, 200);
    assert.equal(store.get(id)?.status, "implementing");
    const parentApp = createAgentApiApp({ ticketMutationAuth: { deploymentId: "d-api-parent", credential: "parent-credential" } });
    const accepted = await parentApp.app.request(`/api/tickets/${id}`, { method: "PATCH", headers: { "content-type": "application/json", Authorization: "Bearer parent-credential", "X-PA-Deployment-ID": "d-api-parent" }, body: JSON.stringify({ status: "review-uat" }) });
    assert.equal(accepted.status, 200);
    assert.equal(store.get(id)?.status, "review-uat");
    assert.equal(store.readAudit().at(-1)?.action, "updated");
    const operatorApp = createAgentApiApp({ ticketMutationAuth: { operatorCredential: "operator-credential" } });
    const beforeOperatorMismatchTicket = store.get(id);
    const beforeOperatorMismatchAudit = store.readAudit();
    const operatorMismatch = await operatorApp.app.request(`/api/tickets/${id}`, { method: "PATCH", headers: { "content-type": "application/json", Authorization: fixtureBearer("wrong-operator-credential") }, body: JSON.stringify({ status: "cancelled" }) });
    assert.equal(operatorMismatch.status, 400);
    assert.deepEqual(store.get(id), beforeOperatorMismatchTicket);
    assert.deepEqual(store.readAudit(), beforeOperatorMismatchAudit);
    const operatorAccepted = await operatorApp.app.request(`/api/tickets/${id}`, { method: "PATCH", headers: { "content-type": "application/json", Authorization: "Bearer operator-credential" }, body: JSON.stringify({ status: "done" }) });
    assert.equal(operatorAccepted.status, 200);
    parentApp.cleanup();
    operatorApp.cleanup();
    implementApp.cleanup();
    staleApp.cleanup();
    unknownApp.cleanup();
  });
});

test("dashboard shell endpoints are read-only, include empty states, and stay fast with local fixture sizes", async () => {
  await withApiEnv(async (root) => {
    const { app } = createAgentApiApp();

    const emptyDeployments = await app.request("/api/dashboard/views/deployments");
    assert.equal(emptyDeployments.status, 200);
    assert.equal((await emptyDeployments.json() as { count: number }).count, 0);

    const emptyImprovements = await app.request("/api/dashboard/views/improvement-candidates");
    assert.equal(emptyImprovements.status, 200);
    assert.equal((await emptyImprovements.json() as { count: number }).count, 0);

    for (let i = 0; i < 500; i++) {
      appendRegistryEvent({
        deployment_id: `d-phase1-${String(i).padStart(3, "0")}`,
        team: "builder",
        event: "started",
        timestamp: `2026-05-21T00:${String(i % 60).padStart(2, "0")}:00.000Z`,
        ticket_id: `PAP-${i + 100}`,
      });
    }
    appendRegistryEvent({
      deployment_id: "d-opencode-view-001",
      team: "builder",
      event: "started",
      timestamp: "2026-05-21T02:00:00.000Z",
      ticket_id: "PAP-078",
      runtime: "opencode",
      binary: "opa",
    });
    mkdirSync(join(root, "deployments", "d-opencode-view-001"), { recursive: true });
    writeFileSync(join(root, "deployments", "d-opencode-view-001", "primer.md"), [
      "# PA Deployment Primer",
      "## Memory Docs",
      '<memory-doc path="/tmp/repo/CLAUDE.md">',
      "Repo memory",
      "</memory-doc>",
      '<memory-doc path="/tmp/repo/OPENCODE.md">',
      "Runtime memory",
      "</memory-doc>",
    ].join("\n"));

    const store = new TicketStore();
    for (let i = 0; i < 500; i++) {
      store.create({ project: "pa-platform", title: `Ticket ${i}`, summary: "Summary", description: "", status: "idea", priority: "medium", type: "task", assignee: "builder/team-manager", estimate: "S", from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }, "test");
    }
    const dashboardApp = createAgentApiApp();

    const html = await dashboardApp.app.request("/dashboard");
    assert.equal(html.status, 200);
    assert.match(await html.text(), /PA Local Dashboard/);

    const overview = await dashboardApp.app.request("/api/dashboard/overview");
    assert.equal(overview.status, 200);
    const overviewBody = await overview.json() as { readOnly: boolean; mutationRoutes: unknown[]; counts: { tickets: number } };
    assert.equal(overviewBody.readOnly, true);
    assert.deepEqual(overviewBody.mutationRoutes, []);
    assert.equal(overviewBody.counts.tickets, 500);

    const nonGetStatuses = await Promise.all([
      dashboardApp.app.request("/api/dashboard/overview", { method: "POST" }),
      dashboardApp.app.request("/api/dashboard/views/tickets", { method: "PATCH" }),
      dashboardApp.app.request("/api/dashboard/views/skills", { method: "DELETE" }),
    ]);
    for (const response of nonGetStatuses) assert.equal(response.status, 404);

    const paths = [
      "/api/dashboard/overview",
      "/api/dashboard/views/deployments",
      "/api/dashboard/views/tickets",
      "/api/dashboard/views/skills",
      "/api/dashboard/views/knowledge-memory",
      "/api/dashboard/views/improvement-candidates",
      "/api/dashboard/views/opencode-integration",
    ];
    const durations: number[] = [];
    for (const path of paths) {
      for (let i = 0; i < 8; i++) {
        const startedAt = performance.now();
        const response = await dashboardApp.app.request(path);
        durations.push(performance.now() - startedAt);
        assert.equal(response.status, 200);
      }
    }
    const dashboardP95 = p95(durations);
    assert.ok(dashboardP95 < 500, `dashboard p95 ${dashboardP95.toFixed(1)}ms must remain below 500ms`);

    const opencodeView = await dashboardApp.app.request("/api/dashboard/views/opencode-integration");
    assert.equal(opencodeView.status, 200);
    const opencodeBody = await opencodeView.json() as {
      readOnly: boolean;
      runtimeOwner: string;
      deploymentContexts: Array<{ runtime: string; binary: string }>;
      memoryDocSources: string[];
      skillInjection: { source: string; primerSummaryBudgetChars: number; primerSkillSummary: string };
      opencodeSafeValidationWarnings: string[];
    };
    assert.equal(opencodeBody.readOnly, true);
    assert.match(opencodeBody.runtimeOwner, /OPA is authoritative/);
    assert.match(opencodeBody.skillInjection.source, /packaged pa-platform skills/);
    assert.ok(opencodeBody.skillInjection.primerSummaryBudgetChars <= 5000);
    assert.ok(opencodeBody.skillInjection.primerSkillSummary.length <= opencodeBody.skillInjection.primerSummaryBudgetChars);
    assert.ok(Array.isArray(opencodeBody.memoryDocSources));
    assert.ok(opencodeBody.memoryDocSources.includes("/tmp/repo/CLAUDE.md"));
    assert.ok(opencodeBody.memoryDocSources.includes("/tmp/repo/OPENCODE.md"));
    assert.ok(Array.isArray(opencodeBody.deploymentContexts));
    assert.ok(opencodeBody.deploymentContexts.some((deployment) => deployment.runtime === "opencode" && deployment.binary === "opa"));
    assert.ok(Array.isArray(opencodeBody.opencodeSafeValidationWarnings));

    const blockedControl = await dashboardApp.app.request("/api/dashboard/views/opencode-integration", { method: "POST" });
    assert.equal(blockedControl.status, 404);
  });
});

test("agent API CORS matches Avodah phone proxy contract", async () => {
  await withApiEnv(async () => {
    const { app, cleanup } = createAgentApiApp({ enableCors: true });
    try {
      const preflight = await app.request("/api/projects", {
        method: "OPTIONS",
        headers: {
          origin: "https://drgnfly.tail10c2c6.ts.net",
          "access-control-request-method": "GET",
          "access-control-request-headers": "content-type,x-av-pair-token,x-av-node-id",
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
      assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /OPTIONS/);
      assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /X-Av-Pair-Token/);
      assert.equal(preflight.headers.get("access-control-max-age"), "600");

      const get = await app.request("/api/health", { headers: { origin: "https://drgnfly.tail10c2c6.ts.net" } });
      assert.equal(get.headers.get("access-control-allow-origin"), "*");
      assert.match(get.headers.get("access-control-expose-headers") ?? "", /Content-Length/);
    } finally { cleanup(); }
  });
});

test("agent API board resolves projects, applies legacy filters, and includes doc ref titles", async () => {
  await withApiEnv(async (root) => {
    const personalRepo = join(root, "personal-assistant");
    mkdirSync(personalRepo, { recursive: true });
    writeFileSync(join(root, "config", "repos.yaml"), `repos:\n  pa-platform:\n    path: ${join(root, "repo")}\n    description: Test repo\n    prefix: PAP\n  personal:\n    path: ${personalRepo}\n    description: Personal repo\n    prefix: PA\n`);
    const store = new TicketStore();
    const apiVisible = store.create({ project: "pa-platform", title: "API visible", summary: "Summary", description: "", status: "implementing", priority: "high", type: "task", assignee: "builder/team-manager", estimate: "S", from: "", to: "", tags: [], blockedBy: [], doc_refs: [{ type: "requirements", path: "agent-teams/requirements/artifacts/2026-04-27-api-visible.md", primary: true, addedAt: "2026-04-27T00:00:00.000Z", addedBy: "test" }], comments: [] }, "test");
    store.create({ project: "pa-platform", title: "API backlog", summary: "Summary", description: "", status: "idea", priority: "medium", type: "task", assignee: "builder/team-manager", estimate: "S", from: "", to: "", tags: ["backlog"], blockedBy: [], doc_refs: [], comments: [] }, "test");
    store.create({ project: "pa-platform", title: "API FYI", summary: "Summary", description: "", status: "idea", priority: "medium", type: "fyi", assignee: "builder/team-manager", estimate: "S", from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }, "test");
    store.create({ project: "personal", title: "API personal", summary: "Summary", description: "", status: "idea", priority: "low", type: "task", assignee: "sinh", estimate: "S", from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }, "test");
    writeFileSync(join(root, "tickets", "PAP-2.json"), JSON.stringify({ ...apiVisible, id: "PAP-2", title: "API natural two", priority: "low", doc_refs: [] }));
    writeFileSync(join(root, "tickets", "PAP-10.json"), JSON.stringify({ ...apiVisible, id: "PAP-10", title: "API natural ten", priority: "critical", doc_refs: [] }));

    const { app } = createAgentApiApp();
    const allResponse = await app.request("/api/board");
    assert.equal(allResponse.status, 200);
    const allBoard = await allResponse.json() as { board: { project: string; total: number; columns: Array<{ tickets: Array<{ id: string; title: string; priority: string; doc_refs: Array<{ title?: string }> }> }> } };
    const allTitles = allBoard.board.columns.flatMap((column) => column.tickets.map((ticket) => ticket.title));
    assert.equal(allBoard.board.project, "all");
    assert.match(allTitles.join("\n"), /API visible/);
    assert.match(allTitles.join("\n"), /API personal/);
    assert.doesNotMatch(allTitles.join("\n"), /API backlog|API FYI/);
    assert.equal(allBoard.board.columns.flatMap((column) => column.tickets.flatMap((ticket) => ticket.doc_refs))[0]?.title, "api-visible");

    const prefixResponse = await app.request("/api/board?project=PAP");
    assert.equal(prefixResponse.status, 200);
    const prefixBoard = await prefixResponse.json() as typeof allBoard;
    assert.equal(prefixBoard.board.project, "pa-platform");
    assert.deepEqual(prefixBoard.board.columns.flatMap((column) => column.tickets.map((ticket) => ticket.id)), ["PAP-001", "PAP-2", "PAP-10"]);
    assert.deepEqual(prefixBoard.board.columns.flatMap((column) => column.tickets.map((ticket) => ticket.priority)), ["high", "low", "critical"]);

    const canonicalResponse = await app.request("/api/board?project=pa-platform");
    assert.equal(canonicalResponse.status, 200);
    assert.deepEqual(await canonicalResponse.json(), prefixBoard);

    const projectsResponse = await app.request("/api/projects");
    assert.equal(projectsResponse.status, 200);
    const projectsBody = await projectsResponse.json() as { projects: Array<{ key: string; activeTicketCount: number; active_ticket_count?: number }> };
    const paPlatformProject = projectsBody.projects.find((project) => project.key === "pa-platform");
    assert.equal(paPlatformProject?.activeTicketCount, 4);
    assert.equal(paPlatformProject?.active_ticket_count, undefined);

    const assigneeResponse = await app.request("/api/board?project=PAP&assignee=builder");
    assert.equal(assigneeResponse.status, 200);
    const assigneeBoard = await assigneeResponse.json() as typeof allBoard;
    assert.deepEqual(assigneeBoard.board.columns.flatMap((column) => column.tickets.map((ticket) => ticket.id)), ["PAP-001", "PAP-2", "PAP-10"]);

    const emptyExclusionsResponse = await app.request("/api/board?excludeTags=&excludeTypes=");
    assert.equal(emptyExclusionsResponse.status, 200);
    const emptyExclusionsBoard = await emptyExclusionsResponse.json() as typeof allBoard;
    const emptyExclusionTitles = emptyExclusionsBoard.board.columns.flatMap((column) => column.tickets.map((ticket) => ticket.title));
    assert.match(emptyExclusionTitles.join("\n"), /API backlog/);
    assert.match(emptyExclusionTitles.join("\n"), /API FYI/);

    const unknownResponse = await app.request("/api/board?project=unknown");
    assert.equal(unknownResponse.status, 400);
    const unknownBody = await unknownResponse.json() as { error: string; code: string };
    assert.equal(unknownBody.code, "BOARD_FAILED");
    assert.match(unknownBody.error, /Unknown project "unknown"/);
    assert.match(unknownBody.error, /Valid project keys: pa-platform, personal/);
  });
});

test("agent API board stays below the 500-ticket p95 response budget", async () => {
  await withApiEnv(async (root) => {
    const ticketsDir = join(root, "tickets");
    mkdirSync(ticketsDir, { recursive: true });
    for (let index = 1; index <= 500; index++) {
      writeFileSync(join(ticketsDir, `PAP-${index}.json`), JSON.stringify({
        id: `PAP-${index}`,
        project: "pa-platform",
        title: `Performance ticket ${index}`,
        status: "implementing",
        priority: index % 2 === 0 ? "low" : "critical",
        type: "task",
        assignee: "builder/team-manager",
        tags: [],
        createdAt: "2026-09-17T00:00:00.000Z",
        updatedAt: "2026-09-17T00:00:00.000Z",
      }));
    }

    const { app } = createAgentApiApp();
    assert.equal((await app.request("/api/board?project=PAP")).status, 200, "warm-up request succeeds");
    const durations: number[] = [];
    for (let request = 0; request < 20; request++) {
      const startedAt = performance.now();
      const response = await app.request("/api/board?project=PAP");
      durations.push(performance.now() - startedAt);
      assert.equal(response.status, 200);
      const body = await response.json() as { board: { total: number; columns: Array<{ tickets: Array<{ id: string }> }> } };
      assert.equal(body.board.total, 500);
      if (request === 0) {
        const ids = body.board.columns.find((column) => column.tickets.length > 0)!.tickets.map((ticket) => ticket.id);
        assert.deepEqual(ids.slice(0, 3), ["PAP-1", "PAP-2", "PAP-3"]);
        assert.deepEqual(ids.slice(8, 11), ["PAP-9", "PAP-10", "PAP-11"]);
      }
    }
    assert.ok(p95(durations) < 500, `expected p95 below 500 ms, received ${p95(durations).toFixed(2)} ms`);
  });
});

test("agent API document, image, and folder routes reject outside-root paths with sandbox violations", async () => {
  await withApiEnv(async () => {
    const { app } = createAgentApiApp();
    const documentResponse = await app.request("/api/documents?path=/tmp/outside.md");
    assert.equal(documentResponse.status, 403);
    assert.equal((await documentResponse.json() as { code: string }).code, "SANDBOX_VIOLATION");

    const imageResponse = await app.request("/api/images?path=/tmp/outside.png");
    assert.equal(imageResponse.status, 403);
    assert.equal((await imageResponse.json() as { code: string }).code, "SANDBOX_VIOLATION");

    const folderResponse = await app.request("/api/folders/teams/builder/inbox%2Foutside");
    assert.equal(folderResponse.status, 403);
    assert.equal((await folderResponse.json() as { code: string }).code, "SANDBOX_VIOLATION");
  });
});

test("agent API exposes deployment lists, detail, and activity", async () => {
  await withApiEnv(async () => {
    appendRegistryEvent({ deployment_id: "d-api-1", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", ticket_id: "PAP-001", agents: ["team-manager"], provider: "openai", models: { team: "openai/gpt-5.5" }, runtime: "opencode", binary: "opa", effective_timeout_seconds: 1200 });
    appendRegistryEvent({ deployment_id: "d-api-1", team: "builder", event: "completed", timestamp: "2026-04-26T00:01:00.000Z", status: "success", summary: "done" });
    appendRegistryEvent({ deployment_id: "d-api-eval-1", team: "builder", event: "started", timestamp: "2026-04-26T00:02:00.000Z" });
    appendEvaluatorResult({
      target_deployment_id: "d-api-1",
      evaluator_deployment_id: "d-api-eval-1",
      summary: "Evaluator row",
      evidence_refs: ["deployments/d-api-1/primer.md"],
      rating: { source: "system", overall: 4, metrics: { human_agency: 5, quality: 4 } },
    });
    appendActivityEvent(createActivityEvent({ deployId: "d-api-1", timestamp: "2026-04-26T00:00:30.000Z", kind: "text", source: "opencode", body: "hello" }));
    const { app } = createAgentApiApp();
    const list = await app.request("/api/deployments?all=true&ticket_id=PAP-001");
    assert.equal(list.status, 200);
    const listBody = await list.json() as { deployments: Array<{ deploy_id: string; provider?: string; runtime?: string; binary?: string; effective_timeout_seconds?: number; models?: Record<string, string> }>; total: number; filter: { ticket_id: string | null } };
    assert.equal(listBody.total, 1);
    assert.equal(listBody.deployments[0]?.deploy_id, "d-api-1");
    assert.equal(listBody.deployments[0]?.provider, "openai");
    assert.equal(listBody.deployments[0]?.runtime, "opencode");
    assert.equal(listBody.deployments[0]?.binary, "opa");
    assert.equal(listBody.deployments[0]?.effective_timeout_seconds, 1200);
    assert.deepEqual(listBody.deployments[0]?.models, { team: "openai/gpt-5.5" });
    assert.equal(listBody.filter.ticket_id, "PAP-001");
    const detail = await app.request("/api/deployments/d-api-1");
    assert.equal(detail.status, 200);
    const detailBody = await detail.json() as { status: string; provider?: string; runtime?: string; binary?: string; effective_timeout_seconds?: number; deployment?: unknown; activity_events?: unknown[]; evaluator_results?: Array<{ evaluator_deployment_id: string; rating: { metrics: { human_agency?: number } } }> };
    assert.equal(detailBody.status, "success");
    assert.equal(detailBody.provider, "openai");
    assert.equal(detailBody.runtime, "opencode");
    assert.equal(detailBody.binary, "opa");
    assert.equal(detailBody.effective_timeout_seconds, 1200);
    assert.equal(detailBody.evaluator_results?.[0]?.evaluator_deployment_id, "d-api-eval-1");
    assert.equal(detailBody.evaluator_results?.[0]?.rating.metrics.human_agency, 5);
    assert.equal(detailBody.deployment, undefined);
    assert.equal(detailBody.activity_events, undefined);
    const activity = await app.request("/api/deployments/d-api-1/activity");
    const activityBody = await activity.json() as { events?: unknown[]; activity_events: Array<{ ts: string; deploy_id: string; agent: string; event: string; data: { body?: string } }> };
    assert.equal(activityBody.events, undefined);
    assert.equal(activityBody.activity_events[0]?.ts, "2026-04-26T00:00:30.000Z");
    assert.equal(activityBody.activity_events[0]?.deploy_id, "d-api-1");
    assert.equal(activityBody.activity_events[0]?.agent, "opencode");
    assert.equal(activityBody.activity_events[0]?.event, "text");
    assert.equal(activityBody.activity_events[0]?.data.body, "hello");
    const filteredActivity = await app.request("/api/deployments/d-api-1/activity?since=2026-04-26T00:00:00.000Z");
    assert.equal((await filteredActivity.json() as { activity_events: unknown[] }).activity_events.length, 1);

    assert.equal((await app.request("/api/deployments?since=not-a-date")).status, 400);
    assert.equal((await app.request("/api/deployments/d_bad")).status, 400);
  });
});

test("agent API associates deployment tickets for self agents and named operator targets", async () => {
  await withApiEnv(async (root) => {
    const store = new TicketStore();
    const first = store.create({ project: "pa-platform", title: "First association", summary: "Summary", description: "", status: "idea", priority: "medium", type: "task", assignee: "requirements/team-manager", estimate: "S", from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }, "test");
    const second = store.create({ project: "pa-platform", title: "Corrected association", summary: "Summary", description: "", status: "idea", priority: "medium", type: "task", assignee: "requirements/team-manager", estimate: "S", from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }, "test");
    const deploymentId = "d-api-associate";
    const primerDir = join(root, "deployments", deploymentId);
    const primerPath = join(primerDir, "primer.md");
    mkdirSync(primerDir, { recursive: true });
    writeFileSync(primerPath, "immutable primer bytes\n");
    appendRegistryEvent({ deployment_id: deploymentId, team: "requirements", mode: "analyze", event: "started", timestamp: "2026-09-24T00:00:00.000Z", repo_root: join(root, "repo"), primer: `deployments/${deploymentId}/primer.md` });
    const immutableStart = getDeploymentEvents(deploymentId)[0];
    const immutablePrimer = readFileSync(primerPath, "utf8");
    const api = createAgentApiApp({ ticketMutationAuth: { deploymentId, credential: "agent-credential", operatorCredential: "operator-credential" } });

    const attached = await api.app.request(`/api/deployments/${deploymentId}/ticket`, {
      method: "PATCH",
      headers: { "content-type": "application/json", Authorization: "Bearer agent-credential", "X-PA-Deployment-ID": deploymentId },
      body: JSON.stringify({ ticketId: first.id, expectedTicketId: null, reason: "  ticket established  " }),
    });
    assert.equal(attached.status, 200);
    assert.deepEqual(await attached.json(), {
      deploymentId,
      previousTicketId: null,
      requestedTicketId: first.id,
      currentTicketId: first.id,
      actor: deploymentId,
      reason: "ticket established",
      writeOccurred: true,
    });
    assert.deepEqual(getDeploymentEvents(deploymentId)[0], immutableStart);
    assert.equal(readFileSync(primerPath, "utf8"), immutablePrimer);
    assert.equal(getDeploymentEvents(deploymentId).filter((event) => event.event === "ticket-associated").length, 1);
    assert.equal(queryDeploymentStatus(deploymentId)?.ticket_id, first.id);

    const detail = await api.app.request(`/api/deployments/${deploymentId}`);
    assert.equal((await detail.json() as { ticket_id?: string }).ticket_id, first.id);
    const firstList = await api.app.request(`/api/deployments?all=true&ticket_id=${first.id}`);
    assert.deepEqual((await firstList.json() as { deployments: Array<{ deploy_id: string }> }).deployments.map((deployment) => deployment.deploy_id), [deploymentId]);

    const replaced = await api.app.request(`/api/deployments/${deploymentId}/ticket`, {
      method: "PATCH",
      headers: { "content-type": "application/json", Authorization: "Bearer operator-credential" },
      body: JSON.stringify({ ticketId: second.id, expectedTicketId: first.id, reason: "correct association" }),
    });
    assert.equal(replaced.status, 200);
    assert.deepEqual(await replaced.json(), {
      deploymentId,
      previousTicketId: first.id,
      requestedTicketId: second.id,
      currentTicketId: second.id,
      actor: "operator",
      reason: "correct association",
      writeOccurred: true,
    });
    assert.equal(getDeploymentEvents(deploymentId).filter((event) => event.event === "ticket-associated").length, 2);
    assert.equal(queryDeploymentStatus(deploymentId)?.ticket_id, second.id);
    assert.equal((await (await api.app.request(`/api/deployments?all=true&ticket_id=${first.id}`)).json() as { total: number }).total, 0);
    assert.equal((await (await api.app.request(`/api/deployments?all=true&ticket_id=${second.id}`)).json() as { total: number }).total, 1);
    assert.deepEqual(getDeploymentEvents(deploymentId)[0], immutableStart);
    assert.equal(readFileSync(primerPath, "utf8"), immutablePrimer);
    api.cleanup();
  });
});

test("agent API deployment ticket association rejects malformed, unauthorized, and invalid domain mutations without writes", async () => {
  await withApiEnv(async (root) => {
    const otherRepo = join(root, "other-repo");
    mkdirSync(otherRepo, { recursive: true });
    writeFileSync(join(root, "config", "repos.yaml"), `repos:\n  pa-platform:\n    path: ${join(root, "repo")}\n    description: Test repo\n    prefix: PAP\n  other:\n    path: ${otherRepo}\n    description: Other repo\n    prefix: OTH\n`);
    const store = new TicketStore();
    const current = store.create({ project: "pa-platform", title: "Current ticket", summary: "Summary", description: "", status: "idea", priority: "medium", type: "task", assignee: "requirements/team-manager", estimate: "S", from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }, "test");
    const replacement = store.create({ project: "pa-platform", title: "Replacement ticket", summary: "Summary", description: "", status: "idea", priority: "medium", type: "task", assignee: "requirements/team-manager", estimate: "S", from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }, "test");
    const crossProject = store.create({ project: "other", title: "Cross-project ticket", summary: "Summary", description: "", status: "idea", priority: "medium", type: "task", assignee: "requirements/team-manager", estimate: "S", from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }, "test");
    writeFileSync(join(root, "outside.json"), "{outside-malformed-json");
    writeFileSync(join(root, "tickets", "PAP-900.json"), JSON.stringify({ _alias: true, movedTo: "../outside" }));
    const canonicalRoot = join(root, "repo");
    const started = (deploymentId: string, fields: { team?: string; mode?: string; ticket_id?: string } = {}) => appendRegistryEvent({ deployment_id: deploymentId, team: fields.team ?? "requirements", mode: fields.mode ?? "analyze", event: "started", timestamp: "2026-09-24T00:00:00.000Z", repo_root: canonicalRoot, ...(fields.ticket_id ? { ticket_id: fields.ticket_id } : {}) });
    started("d-api-self");
    started("d-api-other");
    started("d-api-terminal");
    appendRegistryEvent({ deployment_id: "d-api-terminal", team: "requirements", event: "completed", timestamp: "2026-09-24T00:01:00.000Z", status: "success" });
    started("d-api-unknown-ticket");
    started("d-api-cross-project");
    started("d-api-invalid-ticket");
    started("d-api-stale", { ticket_id: current.id });
    started("d-api-protected", { team: "builder", mode: "implement", ticket_id: current.id });
    const api = createAgentApiApp({ ticketMutationAuth: { deploymentId: "d-api-self", credential: "agent-credential", operatorCredential: "operator-credential" } });
    const agentHeaders = { "content-type": "application/json", Authorization: "Bearer agent-credential", "X-PA-Deployment-ID": "d-api-self" };
    const operatorHeaders = { "content-type": "application/json", Authorization: "Bearer operator-credential" };
    const validAttach = { ticketId: current.id, expectedTicketId: null, reason: "attach" };
    const cases: Array<{ name: string; target: string; headers: Record<string, string>; body: string; status: number; reason?: string }> = [
      { name: "missing authentication", target: "d-api-self", headers: { "content-type": "application/json" }, body: JSON.stringify(validAttach), status: 401 },
      { name: "invalid authentication", target: "d-api-self", headers: { "content-type": "application/json", Authorization: "Bearer wrong-credential" }, body: JSON.stringify(validAttach), status: 401 },
      { name: "self mismatch", target: "d-api-other", headers: agentHeaders, body: JSON.stringify(validAttach), status: 403 },
      { name: "invalid JSON", target: "d-api-self", headers: agentHeaders, body: "{", status: 400 },
      { name: "caller supplied actor", target: "d-api-self", headers: agentHeaders, body: JSON.stringify({ ...validAttach, actor: "spoofed" }), status: 400 },
      { name: "unknown deployment", target: "d-api-missing", headers: operatorHeaders, body: JSON.stringify(validAttach), status: 404, reason: "deployment-not-found" },
      { name: "terminal deployment", target: "d-api-terminal", headers: operatorHeaders, body: JSON.stringify(validAttach), status: 409, reason: "deployment-not-running" },
      { name: "unknown ticket", target: "d-api-unknown-ticket", headers: operatorHeaders, body: JSON.stringify({ ...validAttach, ticketId: "PAP-9999" }), status: 404, reason: "ticket-not-found" },
      { name: "traversal ticket", target: "d-api-invalid-ticket", headers: operatorHeaders, body: JSON.stringify({ ...validAttach, ticketId: "../outside" }), status: 400, reason: "invalid-ticket-id" },
      { name: "absolute ticket", target: "d-api-invalid-ticket", headers: operatorHeaders, body: JSON.stringify({ ...validAttach, ticketId: "/absolute/outside" }), status: 400, reason: "invalid-ticket-id" },
      { name: "separator ticket", target: "d-api-invalid-ticket", headers: operatorHeaders, body: JSON.stringify({ ...validAttach, ticketId: "PAP/001" }), status: 400, reason: "invalid-ticket-id" },
      { name: "encoded traversal ticket", target: "d-api-invalid-ticket", headers: operatorHeaders, body: JSON.stringify({ ...validAttach, ticketId: "%2e%2e%2foutside" }), status: 400, reason: "invalid-ticket-id" },
      { name: "decoded traversal expectation", target: "d-api-invalid-ticket", headers: operatorHeaders, body: JSON.stringify({ ...validAttach, expectedTicketId: "../outside" }), status: 400, reason: "invalid-ticket-id" },
      { name: "alias escape ticket", target: "d-api-invalid-ticket", headers: operatorHeaders, body: JSON.stringify({ ...validAttach, ticketId: "PAP-900" }), status: 404, reason: "ticket-not-found" },
      { name: "cross-project ticket", target: "d-api-cross-project", headers: operatorHeaders, body: JSON.stringify({ ...validAttach, ticketId: crossProject.id }), status: 409, reason: "ticket-project-mismatch" },
      { name: "stale expectation", target: "d-api-stale", headers: operatorHeaders, body: JSON.stringify({ ticketId: replacement.id, expectedTicketId: null, reason: "stale" }), status: 409, reason: "stale-expectation" },
      { name: "protected builder replacement", target: "d-api-protected", headers: operatorHeaders, body: JSON.stringify({ ticketId: replacement.id, expectedTicketId: current.id, reason: "replace" }), status: 409, reason: "protected-builder-replacement" },
    ];

    let unauthorizedBody: unknown;
    for (const entry of cases) {
      const beforeEvents = getDeploymentEvents(entry.target);
      const beforeTicket = queryDeploymentStatus(entry.target)?.ticket_id;
      const response = await api.app.request(`/api/deployments/${entry.target}/ticket`, { method: "PATCH", headers: entry.headers, body: entry.body });
      assert.equal(response.status, entry.status, entry.name);
      const responseBody = await response.json() as { error: string; code: string; reason?: string };
      assert.ok(responseBody.error.length <= 2_000, entry.name);
      if (entry.reason) {
        assert.equal(responseBody.code, "ASSOCIATION_REJECTED", entry.name);
        assert.equal(responseBody.reason, entry.reason, entry.name);
      }
      if (entry.name === "missing authentication") unauthorizedBody = responseBody;
      if (entry.name === "invalid authentication") assert.deepEqual(responseBody, unauthorizedBody);
      if (entry.status === 401 || entry.status === 403) assert.equal(responseBody.error.includes(entry.target), false, entry.name);
      if (entry.reason === "invalid-ticket-id" || entry.name === "alias escape ticket") {
        assert.doesNotMatch(responseBody.error, /outside-malformed-json|Unexpected token|absolute\/outside/, entry.name);
      }
      assert.deepEqual(getDeploymentEvents(entry.target), beforeEvents, entry.name);
      assert.equal(queryDeploymentStatus(entry.target)?.ticket_id, beforeTicket, entry.name);
    }
    api.cleanup();
  });
});

test("agent API exposes deploy control hooks and deployment status events", async () => {
  await withApiEnv(async () => {
    const missingHooks = createAgentApiApp();
    const missingDeploy = await missingHooks.app.request("/api/deploy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ team: "builder" }) });
    assert.equal(missingDeploy.status, 501);
    assert.equal((await missingDeploy.json() as { code: string }).code, "NOT_IMPLEMENTED");
    assert.equal((await missingHooks.app.request("/api/self-update", { method: "POST" })).status, 501);
    assert.equal((await missingHooks.app.request("/api/self-update/status")).status, 501);

    const { app } = createAgentApiApp({
      hooks: {
        deploy: (request) => ({ status: "pending", team: request.team, mode: request.mode ?? null, deploymentId: "d-hook" }),
        selfUpdate: () => ({ status: "building", startedAt: "2026-04-26T00:00:00.000Z", completedAt: null, log: [] }),
        getSelfUpdateStatus: () => ({ status: "building", startedAt: "2026-04-26T00:00:00.000Z", completedAt: null, log: ["running"] }),
      },
      ticketMutationAuth: { operatorCredential: "operator-credential" },
    });
    const deploy = await app.request("/api/deploy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ team: "builder", mode: "plan", objective: "Ship route", repo: "pa-platform", ticket: "PAP-001", timeout: 120 }) });
    assert.equal(deploy.status, 202);
    assert.deepEqual(await deploy.json(), { team: "builder", mode: "plan", status: "pending", deployment_id: "d-hook" });
    assert.equal((await app.request("/api/self-update", { method: "POST" })).status, 202);
    assert.deepEqual(await (await app.request("/api/self-update/status")).json(), { status: "building", startedAt: "2026-04-26T00:00:00.000Z", completedAt: null, log: ["running"] });

    const failing = createAgentApiApp({ hooks: { deploy: () => { throw new Error("adapter unavailable"); } } });
    const failedDeploy = await failing.app.request("/api/deploy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ team: "builder", mode: "plan" }) });
    assert.equal(failedDeploy.status, 202);
    assert.deepEqual(await failedDeploy.json(), { status: "failed", reason: "adapter unavailable", team: "builder", mode: "plan" });

    const started = await app.request("/api/deploy/start", { method: "POST", headers: { "content-type": "application/json", Authorization: "Bearer operator-credential" }, body: JSON.stringify({ deploymentId: "d-57a705", team: "builder", runtime: "opencode" }) });
    assert.equal(started.status, 200);
    const status = await app.request("/api/deploy/status/d-57a705");
    assert.equal(status.status, 200);
    assert.equal((await status.json() as { status: { deploy_id: string; status: string } }).status.deploy_id, "d-57a705");
    assert.equal((await app.request("/api/deploy/events/d-57a705")).status, 200);
  });
});

test("agent API deploy validates requests and routes through deploy hook without serve hook", async () => {
  await withApiEnv(async () => {
    const received: unknown[] = [];
    const { app } = createAgentApiApp({ hooks: {
      deploy: (request) => {
        received.push(request);
        return { status: "pending", deploymentId: "d-default-adapter" };
      },
    } });

    const valid = await app.request("/api/deploy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ team: "builder", mode: "plan", objective: "Ship route", repo: "pa-platform", ticket: "PAP-001", provider: "openai", teamModel: "gpt-5.5", timeout: 120 }),
    });
    assert.equal(valid.status, 202);
    assert.deepEqual(await valid.json(), { team: "builder", mode: "plan", status: "pending", deployment_id: "d-default-adapter" });
    assert.deepEqual(received, [{
      team: "builder",
      mode: "plan",
      objective: "Ship route",
      repo: "pa-platform",
      ticket: "PAP-001",
      timeout: 120,
      provider: "openai",
      teamModel: "gpt-5.5",
      background: true,
    }]);

    const invalid = await app.request("/api/deploy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ team: "../builder" }),
    });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { error: "Invalid team name", code: "BAD_REQUEST" });
    assert.equal(received.length, 1);
  });
});

test("agent API deploy forwards exact planning overrides and leaves config fallback to the selected adapter", async () => {
  await withApiEnv(async () => {
    const received: (number | undefined)[] = [];
    const { app } = createAgentApiApp({ hooks: { deploy(request) {
      received.push(request.timeout);
      return { status: "pending", deploymentId: "d-default-adapter" };
    } } });
    for (const input of [{}, { timeout: 1 }, { timeout: 86400 }, { timeout: Number.MAX_SAFE_INTEGER }]) {
      const result = await app.request("/api/deploy", { method: "POST", body: JSON.stringify({ team: "builder", ...input }) });
      assert.equal(result.status, 202);
    }
    for (const timeout of [null, "86400", 0, -1, 1.2, 9007199254740992]) {
      const result = await app.request("/api/deploy", { method: "POST", body: JSON.stringify({ team: "builder", timeout }) });
      assert.equal(result.status, 400);
      assert.equal((await result.json()).code, "BAD_REQUEST");
    }
    assert.deepEqual(received, [undefined, 1, 86400, Number.MAX_SAFE_INTEGER]);
  });
});

test("agent API deploy accepts and propagates boolean force and rejects non-boolean force", async () => {
  await withApiEnv(async () => {
    const received: DeployRequest[] = [];
    const { app } = createAgentApiApp({ hooks: {
      deploy: (request) => {
        received.push(request);
        return { status: "pending", deploymentId: "d-force-api" };
      },
    } });

    for (const force of [true, false]) {
      const response = await app.request("/api/deploy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ team: "builder", mode: "plan", timeout: 120, force }),
      });
      assert.equal(response.status, 202);
    }
    assert.deepEqual(received, [
      { team: "builder", mode: "plan", timeout: 120, background: true, force: true },
      { team: "builder", mode: "plan", timeout: 120, background: true, force: false },
    ]);

    for (const force of ["true", 1, null, {}]) {
      const response = await app.request("/api/deploy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ team: "builder", force }),
      });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "force must be a boolean", code: "BAD_REQUEST" });
    }
    assert.equal(received.length, 2);
  });
});

test("agent API listModes and validate are control-only for both runtimes and force variants", async () => {
  await withApiEnv(async () => {
    let deployHookCalls = 0;
    const deploy = () => {
      deployHookCalls += 1;
      return { status: "pending" as const, deploymentId: "d-must-not-run" };
    };
    const api = createAgentApiApp({ hooks: {
      runtimeHooks: {
        opencode: { deploy },
        pi: { deploy },
      },
    } });

    for (const runtime of ["opencode", "pi"] as const) {
      for (const force of [false, true]) {
        for (const flag of ["listModes", "validate"] as const) {
          const response = await api.app.request("/api/deploy", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ team: "builder", mode: "plan", runtime, force, [flag]: true }),
          });
          assert.equal(response.status, 202);
          const body = await response.json() as { status: string; modes?: unknown[]; validation?: unknown };
          assert.equal(body.status, "success");
          if (flag === "listModes") assert.equal(body.modes?.length, 3);
          else assert.ok(body.validation);
        }
      }
    }
    const both = await api.app.request("/api/deploy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ team: "builder", runtime: "pi", listModes: true, validate: true }),
    });
    assert.equal(both.status, 202);
    assert.equal((await both.json() as { status: string }).status, "success");
    assert.deepEqual(await (await api.app.request("/api/sessions")).json(), []);
    assert.equal(deployHookCalls, 0, "control-only REST requests must not enter any runtime or ownership lifecycle hook");
    api.cleanup();
  });
});

test("agent API rejects malformed control fields before runtime hooks and session registration", async () => {
  await withApiEnv(async () => {
    let deployHookCalls = 0;
    const deploy = () => {
      deployHookCalls += 1;
      return { status: "pending" as const, deploymentId: "d-malformed-control" };
    };
    const api = createAgentApiApp({ hooks: {
      runtimeHooks: {
        opencode: { deploy },
        pi: { deploy },
      },
    } });
    const malformedValues: readonly unknown[] = ["true", 1, null, [], {}];

    for (const runtime of ["opencode", "pi"] as const) {
      for (const force of [false, true]) {
        for (const flag of ["listModes", "validate"] as const) {
          for (const value of malformedValues) {
            const response = await api.app.request("/api/deploy", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ team: "builder", mode: "plan", runtime, force, [flag]: value }),
            });
            assert.equal(response.status, 400);
            const body = await response.json() as { error: string; code: string };
            assert.deepEqual(body, { error: `${flag} must be a boolean`, code: "BAD_REQUEST" });
            assert.ok(body.error.length <= 2_000);
            assert.equal(body.error.includes(JSON.stringify(value)), false, "type diagnostics must not expose input values");
          }
        }
      }
    }

    assert.equal(deployHookCalls, 0, "malformed controls must reject before runtime hook lookup or execution");
    assert.deepEqual(await (await api.app.request("/api/sessions")).json(), []);
    api.cleanup();
  });
});

test("rogue-one Agent API deploy requires configured operator identity for OpenCode and Pi", async () => {
  await withApiEnv(async (root) => {
    writeFileSync(join(root, "teams", "rogue-one.yaml"), "name: rogue-one\ndescription: Fixture\nobjective: Fixture\nagents: []\n");
    const received: DeployRequest[] = [];
    const deploy = (request: DeployRequest) => {
      received.push(request);
      return { status: "pending" as const, team: request.team, mode: "rogue-one", deploymentId: `d-rogue-${received.length}` };
    };
    const api = createAgentApiApp({
      ticketMutationAuth: { operatorCredential: "operator-credential" },
      hooks: { runtimeHooks: { opencode: { deploy }, pi: { deploy } } },
    });

    for (const runtime of ["opencode", "pi"] as const) {
      for (const authorization of [undefined, "Bearer wrong-credential"]) {
        const rejected = await api.app.request("/api/deploy", {
          method: "POST",
          headers: { "content-type": "application/json", ...(authorization ? { Authorization: authorization } : {}) },
          body: JSON.stringify({ team: "rogue-one", runtime }),
        });
        assert.equal(rejected.status, 403);
        assert.deepEqual(await rejected.json(), { error: "Rogue-one deployment requires configured operator identity", code: "FORBIDDEN" });
      }
      const accepted = await api.app.request("/api/deploy", {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer operator-credential" },
        body: JSON.stringify({ team: "rogue-one", runtime }),
      });
      assert.equal(accepted.status, 202);
      const unsupported = await accepted.json() as { status: string; reason: string };
      assert.equal(unsupported.status, "failed");
      assert.match(unsupported.reason, /Only foreground PPA CLI is supported/);
    }

    assert.equal(received.length, 0, "authentication cannot substitute for a qualified full-retention consumer");
    assert.equal(JSON.stringify(received).includes("operator-credential"), false);
    api.cleanup();
  });
});

test("agent API blocks sensitive objective content before hooks with force false or true", async () => {
  await withApiEnv(async () => {
    let calls = 0;
    const { app } = createAgentApiApp({ hooks: { deploy: () => { calls += 1; return { status: "pending", deploymentId: "d-sensitive-hook" }; } } });
    const secret = ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ");
    for (const force of [false, true]) {
      const response = await app.request("/api/deploy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ team: "builder", mode: "implement", objective: secret, force }),
      });
      assert.equal(response.status, 400);
      const body = JSON.stringify(await response.json());
      assert.match(body, /Blocked sensitive content input by built-in sensitive defaults/);
      assert.equal(body.includes(secret), false);
      assert.equal(body.includes("PRIVATE KEY"), false);
    }
    assert.equal(calls, 0);
  });
});

test("agent API force cannot bypass runtime validation", async () => {
  await withApiEnv(async () => {
    let calls = 0;
    const { app } = createAgentApiApp({ hooks: { deploy: () => { calls += 1; return { status: "pending", deploymentId: "d-invalid-runtime" }; } } });
    const response = await app.request("/api/deploy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ team: "builder", runtime: "unsupported-synthetic", force: true }),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "runtime must be opencode or pi", code: "BAD_REQUEST" });
    assert.equal(calls, 0);
  });
});

test("agent API deploy accepts dotted repository keys and exact paths containing spaces", async () => {
  await withApiEnv(async () => {
    const received: string[] = [];
    const { app } = createAgentApiApp({ hooks: {
      deploy: (request) => {
        received.push(request.repo ?? "");
        return { status: "pending", deploymentId: "d-repo-spec" };
      },
    } });
    for (const repo of ["registered.repo", "/tmp/registered repo"]) {
      const response = await app.request("/api/deploy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ team: "builder", repo }),
      });
      assert.equal(response.status, 202);
    }
    assert.deepEqual(received, ["registered.repo", "/tmp/registered repo"]);
  });
});

test("agent API deploy routes deepseek provider and model through deploy hook", async () => {
  await withApiEnv(async () => {
    const received: unknown[] = [];
    const { app } = createAgentApiApp({ hooks: {
      deploy: (request) => {
        received.push(request);
        return { status: "pending", deploymentId: "d-deepseek-test" };
      },
    } });

    const deepseek = await app.request("/api/deploy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ team: "builder", mode: "plan", objective: "Ship route", repo: "pa-platform", ticket: "PAP-001", provider: "deepseek", teamModel: "deepseek/deepseek-v4-pro", timeout: 120 }),
    });
    assert.equal(deepseek.status, 202);
    assert.deepEqual(await deepseek.json(), { team: "builder", mode: "plan", status: "pending", deployment_id: "d-deepseek-test" });
    assert.deepEqual(received, [{
      team: "builder",
      mode: "plan",
      objective: "Ship route",
      repo: "pa-platform",
      ticket: "PAP-001",
      timeout: 120,
      provider: "deepseek",
      teamModel: "deepseek/deepseek-v4-pro",
      background: true,
    }]);
  });
});

test("agent API defaults deploy requests to background mode when omitted", async () => {
  await withApiEnv(async () => {
    const received: unknown[] = [];
    const { app } = createAgentApiApp({ hooks: {
      deploy: (request) => {
        received.push(request);
        return { status: "pending", deploymentId: "d-fg-fallback" };
      },
    } });

    const response = await app.request("/api/deploy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ team: "builder", mode: "plan", timeout: 120 }),
    });

    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { team: "builder", mode: "plan", status: "pending", deployment_id: "d-fg-fallback" });
    assert.deepEqual(received, [{ team: "builder", mode: "plan", timeout: 120, background: true }]);
  });
});

test("agent API /api/deploy registers deploy session with SessionManager on success (PAP-131 FR2/AC1)", async () => {
  await withApiEnv(async () => {
    const { app } = createAgentApiApp({ hooks: {
      deploy: () => ({ status: "pending", deploymentId: "d-deploy-register" }),
    } });

    const deploy = await app.request("/api/deploy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ team: "builder", mode: "plan", objective: "Ship route", repo: "pa-platform", ticket: "PAP-001", teamModel: "ollama-cloud/glm-5.2", timeout: 120 }),
    });
    assert.equal(deploy.status, 202);
    assert.deepEqual(await deploy.json(), { team: "builder", mode: "plan", status: "pending", deployment_id: "d-deploy-register" });

    const sessions = await app.request("/api/sessions");
    assert.equal(sessions.status, 200);
    const list = await sessions.json() as { id: string; deploymentId: string; model: string; status: string }[];
    const deploySession = list.find((s) => s.deploymentId === "d-deploy-register");
    assert.ok(deploySession, "deploy session must appear in GET /api/sessions");
    assert.equal(deploySession?.model, "ollama-cloud/glm-5.2");
    assert.equal(deploySession?.status, "running");
  });
});

test("agent API /api/deploy does not register session on failed deploy (PAP-131 FR2)", async () => {
  await withApiEnv(async () => {
    const failing = createAgentApiApp({ hooks: { deploy: () => { throw new Error("adapter unavailable"); } } });
    const failedDeploy = await failing.app.request("/api/deploy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ team: "builder", mode: "plan" }) });
    assert.equal(failedDeploy.status, 202);

    const sessions = await failing.app.request("/api/sessions");
    const list = await sessions.json() as unknown[];
    assert.equal(list.length, 0, "no session should be registered for a failed deploy");
  });
});

test("agent API exposes /ws and broadcasts typed events to connected clients", async () => {
  await withApiEnv(async () => {
    const api = createAgentApiApp({ enableLiveUpdates: true });
    let server: Server | undefined;
    try {
      server = await new Promise<Server>((resolveListen) => {
        const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
        api.injectWebSocket(listening);
      });
      const address = server.address();
      assert.equal(typeof address, "object");
      assert.ok(address);
      const port = address.port;
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws.addEventListener("open", () => resolveOpen(), { once: true });
        ws.addEventListener("error", () => rejectOpen(new Error("websocket connection failed")), { once: true });
      });
      const received = new Promise<WsEvent>((resolveMessage) => {
        ws.addEventListener("message", (event) => resolveMessage(JSON.parse(String(event.data)) as WsEvent), { once: true });
      });
      hub.broadcast({ type: "ticket-changed", data: { ticketId: "PAP-005" }, timestamp: "2026-04-30T00:00:00.000Z" });
      assert.deepEqual(await received, { type: "ticket-changed", data: { ticketId: "PAP-005" }, timestamp: "2026-04-30T00:00:00.000Z" });
      ws.close();
    } finally {
      api.cleanup();
      if (server) await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});

test("WebSocket hub sends ping heartbeats and honors pong compatibility", async () => {
  const ws = new FakeWsClient();
  const hubForTest = new WsHub({ pingIntervalMs: 5, pongTimeoutMs: 50 });
  hubForTest.addClient(ws);
  hubForTest.startPing();
  await waitFor(() => ws.messages.some((message) => (JSON.parse(message) as WsEvent).type === "ping") ? true : undefined);
  hubForTest.recordPong(ws);
  assert.equal(hubForTest.size, 1);
  hubForTest.cleanup();
  assert.equal(ws.closed, true);
});

test("WebSocket hub closes clients that miss pong timeout", async () => {
  let now = 0;
  const ws = new FakeWsClient();
  const hubForTest = new WsHub({ pingIntervalMs: 5, pongTimeoutMs: 10, now: () => now });
  hubForTest.addClient(ws);
  now = 20;
  hubForTest.startPing();
  await waitFor(() => ws.closed ? true : undefined);
  assert.equal(hubForTest.size, 0);
  hubForTest.cleanup();
});

test("agent API watchers emit deployment, ticket, bulletin, and inbox events and clean up", async () => {
  await withApiEnv(async (root) => {
    mkdirSync(join(root, "sinh-inputs", "inbox"), { recursive: true });
    const events: WsEvent[] = [];
    const watchers = startWatchers({ broadcast: (event) => events.push(event) }, { debounceMs: 5, pollIntervalMs: 10, ensureDirs: true });
    try {
      writeFileSync(join(root, "sinh-inputs", "inbox", "hello.md"), "# Hello\n");
      await waitFor(() => events.find((event) => event.type === "new-inbox-item"));

      new TicketStore().create({ project: "pa-platform", title: "Watcher ticket", summary: "Summary", description: "", status: "idea", priority: "medium", type: "task", assignee: "builder/team-manager", estimate: "S", from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }, "test");
      await waitFor(() => events.find((event) => event.type === "ticket-changed"));

      new BulletinStore().create({ title: "Watcher bulletin", block: "all", body: "Pause" });
      await waitFor(() => events.find((event) => event.type === "bulletin-update"));

      appendRegistryEvent({ deployment_id: "d-watch", team: "builder", event: "started", timestamp: "2026-04-30T00:00:00.000Z" });
      await waitFor(() => events.find((event) => event.type === "deployment-status-change"));
    } finally {
      watchers.cleanup();
    }

    const countAfterCleanup = events.length;
    writeFileSync(join(root, "sinh-inputs", "inbox", "after-cleanup.md"), "# After\n");
    await sleep(50);
    assert.equal(events.length, countAfterCleanup);
  });
});

test("agent API action routes mutate inbox, sinh-inputs, ideas, tickets, and attachments safely", async () => {
  await withApiEnv(async (root) => {
    const personalRepo = join(root, "personal-assistant");
    mkdirSync(personalRepo, { recursive: true });
    writeFileSync(join(root, "config", "repos.yaml"), `repos:\n  pa-platform:\n    path: ${join(root, "repo")}\n    description: Test repo\n    prefix: PAP\n  personal:\n    path: ${personalRepo}\n    description: Personal repo\n    prefix: PA\n`);
    mkdirSync(join(root, "sinh-inputs", "inbox"), { recursive: true });
    mkdirSync(join(root, "sinh-inputs", "approved"), { recursive: true });
    writeFileSync(join(root, "sinh-inputs", "inbox", "request.md"), "# Request\n");
    writeFileSync(join(root, "sinh-inputs", "approved", "approved.md"), "# Approved\n");

    const events: WsEvent[] = [];
    const watchers = startWatchers({ broadcast: (event) => events.push(event) }, { debounceMs: 5, pollIntervalMs: 10, ensureDirs: true });
    try {
      const { app } = createAgentApiApp();
      const inboxList = await app.request("/api/inbox");
      assert.equal(inboxList.status, 200);
      assert.equal((await inboxList.json() as { items: unknown[]; count_by_type: Record<string, number> }).items.length, 1);

      const append = await app.request("/api/inbox/request.md/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "append-section", title: "Decision", content: "Approved" }) });
      assert.equal(append.status, 200);
      assert.match(readFileSync(join(root, "sinh-inputs", "inbox", "request.md"), "utf-8"), /### Decision/);

      const approve = await app.request("/api/inbox/request.md/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "approve", note: "ok" }) });
      assert.equal(approve.status, 200);
      assert.equal(existsSync(join(root, "sinh-inputs", "approved", "request.md")), true);
      await waitFor(() => events.find((event) => event.type === "inbox-item-moved"));

      const requeue = await app.request("/api/sinh-inputs/approved/approved.md/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "requeue" }) });
      assert.equal(requeue.status, 200);
      assert.match(readFileSync(join(root, "sinh-inputs", "inbox", "approved.md"), "utf-8"), /requeued_from: approved/);

      const idea = await app.request("/api/ideas", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Phone idea", what: "Build it", tags: ["mobile"] }) });
      assert.equal(idea.status, 201);
      const ideaBody = await idea.json() as { ticket: { id: string; type: string; status: string; assignee: string; tags: string[] } };
      assert.match(ideaBody.ticket.id, /^PAP-/);
      assert.equal(ideaBody.ticket.type, "idea");
      assert.equal(ideaBody.ticket.status, "idea");
      assert.equal(ideaBody.ticket.assignee, "requirements");
      assert.deepEqual(ideaBody.ticket.tags, ["mobile"]);

      const store = new TicketStore();
      const ticket = store.create({ project: "pa-platform", title: "Action ticket", summary: "Summary", description: "", status: "idea", priority: "medium", type: "task", assignee: "builder/team-manager", estimate: "S", from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }, "test");
      const addedComment = await app.request(`/api/tickets/${ticket.id}/comments`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ author: "builder/team-manager", content: "Original" }) });
      assert.equal(addedComment.status, 201);
      const commentId = (await addedComment.json() as { comment: { id: string } }).comment.id;
      const edited = await app.request(`/api/tickets/${ticket.id}/comments/${commentId}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: "Edited" }) });
      assert.equal(edited.status, 200);
      assert.equal((await edited.json() as { comment: { content: string; editedAt?: string } }).comment.content, "Edited");
      const deleted = await app.request(`/api/tickets/${ticket.id}/comments/${commentId}`, { method: "DELETE" });
      assert.equal(deleted.status, 204);

      const attached = await app.request(`/api/tickets/${ticket.id}/attachments`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "attachments/existing.png" }) });
      assert.equal(attached.status, 200);
      assert.equal((await attached.json() as { ticket: { doc_refs: Array<{ type: string; path: string }> } }).ticket.doc_refs[0]?.type, "attachment");

      const data = new FormData();
      data.set("file", new File([new Uint8Array([1, 2, 3])], "screen shot.png", { type: "image/png" }));
      const uploaded = await app.request(`/api/tickets/${ticket.id}/attachments/upload`, { method: "POST", body: data });
      assert.equal(uploaded.status, 201);
      const uploadBody = await uploaded.json() as { docRef: string };
      assert.match(uploadBody.docRef, new RegExp(`^attachments/${ticket.id}/\\d+-screen_shot\\.png$`));
      assert.equal(existsSync(join(root, uploadBody.docRef)), true);

      const moved = await app.request(`/api/tickets/${ticket.id}/move`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: "personal" }) });
      assert.equal(moved.status, 200);
      assert.match((await moved.json() as { ticket: { id: string; project: string } }).ticket.id, /^PA-/);
    } finally {
      watchers.cleanup();
    }
  });
});

test("agent API action routes reject traversal, unsafe filenames, invalid actions, identifiers, and bodies", async () => {
  await withApiEnv(async (root) => {
    mkdirSync(join(root, "sinh-inputs", "inbox"), { recursive: true });
    mkdirSync(join(root, "sinh-inputs", "approved"), { recursive: true });
    writeFileSync(join(root, "sinh-inputs", "inbox", "request.md"), "# Request\n");
    writeFileSync(join(root, "sinh-inputs", "approved", "approved.md"), "# Approved\n");
    const { app } = createAgentApiApp();

    assert.equal((await app.request("/api/inbox/.hidden.md/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "approve" }) })).status, 403);
    assert.equal((await app.request("/api/inbox/request.md/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "unknown" }) })).status, 400);
    assert.equal((await app.request("/api/inbox/request.md/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "reject" }) })).status, 400);
    assert.equal((await app.request("/api/sinh-inputs/approved/.hidden.md/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "archive" }) })).status, 403);
    assert.equal((await app.request("/api/sinh-inputs/done/approved.md/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "save-for-later" }) })).status, 404);
    assert.equal((await app.request("/api/ideas", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: "Missing title" }) })).status, 400);

    const store = new TicketStore();
    const ticket = store.create({ project: "pa-platform", title: "Negative ticket", summary: "Summary", description: "", status: "idea", priority: "medium", type: "task", assignee: "builder/team-manager", estimate: "S", from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }, "test");
    assert.equal((await app.request(`/api/tickets/${ticket.id}/comments/nope`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: "Edited" }) })).status, 404);
    assert.equal((await app.request(`/api/tickets/${ticket.id}/comments/nope`, { method: "DELETE" })).status, 404);
    assert.equal((await app.request(`/api/tickets/${ticket.id}/attachments`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "../secret.png" }) })).status, 403);
    assert.equal((await app.request(`/api/tickets/${ticket.id}/attachments/upload`, { method: "POST", body: new FormData() })).status, 400);
    const badUpload = new FormData();
    badUpload.set("file", new File(["<svg />"], "vector.svg", { type: "image/svg+xml" }));
    assert.equal((await app.request(`/api/tickets/${ticket.id}/attachments/upload`, { method: "POST", body: badUpload })).status, 400);
    assert.equal((await app.request(`/api/tickets/${ticket.id}/move`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: "unknown" }) })).status, 400);
  });
});

test("agent API exposes repo commits and repo deployment filters", async () => {
  await withApiEnv(async (root) => {
    const repo = join(root, "repo");
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    writeFileSync(join(repo, "README.md"), "# Test\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["-c", "user.name=Test User", "-c", "user.email=test@example.com", "commit", "-m", "initial"], { cwd: repo, stdio: "ignore" });
    appendRegistryEvent({ deployment_id: "d-repo-1", team: "builder", event: "started", timestamp: "2026-04-26T00:00:00.000Z", repo: "pa-platform" });
    appendRegistryEvent({ deployment_id: "d-repo-1", team: "builder", event: "completed", timestamp: "2026-04-26T00:01:00.000Z", status: "success" });
    const { app } = createAgentApiApp();
    const gitInfo = await app.request("/api/repos/pa-platform/git-info");
    assert.equal(gitInfo.status, 200);
    const gitInfoBody = await gitInfo.json() as { repo: { key: string; description: string; prefix: string }; main_branch: { name: string }; develop_branch: { exists: boolean }; main_vs_develop: { diverged: boolean }; feature_branches: unknown[] };
    assert.equal(gitInfoBody.repo.key, "pa-platform");
    assert.equal(gitInfoBody.repo.description, "Test repo");
    assert.equal(gitInfoBody.repo.prefix, "PAP");
    assert.equal(gitInfoBody.main_branch.name, "main");
    assert.equal(gitInfoBody.develop_branch.exists, false);
    assert.equal(gitInfoBody.main_vs_develop.diverged, false);
    assert.ok(Array.isArray(gitInfoBody.feature_branches));
    const branches = await app.request("/api/repos/pa-platform/branches");
    assert.equal(branches.status, 200);
    assert.equal((await branches.json() as { branches: unknown[] }).branches.length, 1);
    const commits = await app.request("/api/repos/pa-platform/commits?limit=5");
    const commitsBody = await commits.json() as { commits: Array<{ message: string }>; meta: { limit: number; offset: number; total: number }; pagination?: unknown };
    assert.equal(commitsBody.commits[0]?.message, "initial");
    assert.equal(commitsBody.pagination, undefined);
    const deployments = await app.request("/api/repos/pa-platform/deployments?all=true");
    assert.equal((await deployments.json() as { total: number }).total, 1);
  });
});

test("agent API honors snake-case custom repository base branches", async () => {
  await withApiEnv(async (root) => {
    const repo = join(root, "repo");
    execFileSync("git", ["init", "-b", "trunk"], { cwd: repo, stdio: "ignore" });
    writeFileSync(join(repo, "README.md"), "# Test\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["-c", "user.name=Test User", "-c", "user.email=test@example.com", "commit", "-m", "initial"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["branch", "integration"], { cwd: repo, stdio: "ignore" });
    writeFileSync(join(root, "config", "repos.yaml"), `repos:\n  pa-platform:\n    path: ${repo}\n    description: Test repo\n    prefix: PAP\n    main_branch: trunk\n    develop_branch: integration\n`);

    const { app } = createAgentApiApp();
    const response = await app.request("/api/repos/pa-platform/git-info");
    assert.equal(response.status, 200);
    const body = await response.json() as { main_branch: { name: string; exists: boolean }; develop_branch: { name: string; exists: boolean } };
    assert.equal(body.main_branch.name, "trunk");
    assert.equal(body.main_branch.exists, true);
    assert.equal(body.develop_branch.name, "integration");
    assert.equal(body.develop_branch.exists, true);
  });
});

test("agent API exposes repo diff and compare routes", async () => {
  await withApiEnv(async (root) => {
    const repo = join(root, "repo");
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    writeFileSync(join(repo, "README.md"), "# Test\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["-c", "user.name=Test User", "-c", "user.email=test@example.com", "commit", "-m", "initial"], { cwd: repo, stdio: "ignore" });
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf-8" }).trim();
    execFileSync("git", ["checkout", "-b", "feature"], { cwd: repo, stdio: "ignore" });
    writeFileSync(join(repo, "README.md"), "# Test\n\nChange\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["-c", "user.name=Test User", "-c", "user.email=test@example.com", "commit", "-m", "change"], { cwd: repo, stdio: "ignore" });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf-8" }).trim();
    const { app } = createAgentApiApp();
    const diff = await app.request(`/api/repos/pa-platform/diff?commit=${head}`);
    assert.equal(diff.status, 200);
    const diffBody = await diff.json() as { filesChanged?: number; diff_entries: unknown[]; meta: { commit: string; files_changed: number } };
    assert.equal(diffBody.filesChanged, undefined);
    assert.equal(diffBody.diff_entries.length, 1);
    assert.equal(diffBody.meta.commit, head);
    assert.equal(diffBody.meta.files_changed, 1);
    const compare = await app.request(`/api/repos/pa-platform/compare?from=${base}&to=${head}`);
    assert.equal((await compare.json() as { count: number }).count, 1);
    const remote = await app.request("/api/repos/pa-platform/branches/remote");
    assert.equal(remote.status, 200);
  });
});

test("agent API exposes timer parsing helpers", async () => {
  await withApiEnv(async () => {
    const { parseTimersOutput } = await import("../index.js");
    assert.deepEqual(parseTimersOutput("NEXT LEFT LAST PASSED UNIT ACTIVATES\nMon 2026-03-16 05:00:00 +07 6h - - pa-daily-plan.timer pa.service"), [{ unit: "pa-daily-plan.timer", team: "daily-plan", next_in: "6h" }]);
  });
});

test("agent API PATCH ticket validates and projects planned/materialized linked-branch evidence", async () => {
  await withApiEnv(async (root) => {
    const repo = join(root, "repo");
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    writeFileSync(join(repo, "README.md"), "# Test\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["-c", "user.name=Test User", "-c", "user.email=test@example.com", "commit", "-m", "initial"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["branch", "develop"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["checkout", "-b", "my-random-name"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["checkout", "-b", "feature/PAP-001-fix-login"], { cwd: repo, stdio: "ignore" });

    writeFileSync(join(root, "config", "repos.yaml"), `repos:\n  pa-platform:\n    path: ${repo}\n    description: Test repo\n    prefix: PAP\n    feature_branch_pattern: "feature/<ticket>-<topic>"\n`);

    const { app } = createAgentApiApp();

    const created = await app.request("/api/tickets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project: "pa-platform", title: "Branch link test", summary: "Summary", description: "", status: "idea", priority: "medium", type: "task", assignee: "builder/team-manager", estimate: "S", from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }),
    });
    assert.equal(created.status, 201);
    const createdBody = await created.json() as { ticket: { id: string } };
    const ticketId = createdBody.ticket.id;

    const nonConforming = await app.request(`/api/tickets/${ticketId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ add_linked_branch: { repo: "pa-platform", branch: "my-random-name" } }),
    });
    assert.equal(nonConforming.status, 400);
    const nonConformingBody = await nonConforming.json() as { error: string };
    assert.match(nonConformingBody.error, /Invalid ticket branch/);

    const conforming = await app.request(`/api/tickets/${ticketId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ add_linked_branch: { repo: "pa-platform", branch: "feature/PAP-001-fix-login" } }),
    });
    assert.equal(conforming.status, 200);
    const conformingBody = await conforming.json() as { ticket: { linkedBranches: Array<{ state: string; baseSha?: string; headSha?: string }> } };
    assert.equal(conformingBody.ticket.linkedBranches[0]?.state, "materialized");
    assert.match(conformingBody.ticket.linkedBranches[0]?.baseSha ?? "", /^[0-9a-f]{40}$/);
    assert.match(conformingBody.ticket.linkedBranches[0]?.headSha ?? "", /^[0-9a-f]{40}$/);

    const exactRemoval = await app.request(`/api/tickets/${ticketId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ remove_linked_branch: "pa-platform:feature/PAP-001-fix-login" }),
    });
    assert.equal(exactRemoval.status, 200);
    assert.deepEqual((await exactRemoval.json() as { ticket: { linkedBranches: unknown[] } }).ticket.linkedBranches, []);
    assert.deepEqual(new TicketStore().get(ticketId)?.linkedBranches, []);

    const secondCreated = await app.request("/api/tickets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project: "pa-platform", title: "Planned branch API test", summary: "Summary", description: "", status: "idea", priority: "medium", type: "task", assignee: "builder/team-manager", estimate: "S", from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }),
    });
    const secondId = (await secondCreated.json() as { ticket: { id: string } }).ticket.id;
    const planned = await app.request(`/api/tickets/${secondId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ add_linked_branch: { repo: "pa-platform", branch: "feature/PAP-002-planned" } }),
    });
    assert.equal(planned.status, 200);
    const plannedBody = await planned.json() as { ticket: { linkedBranches: Array<{ repo: string; branch: string; state: string; baseSha?: string; headSha?: string }> } };
    assert.equal(plannedBody.ticket.linkedBranches[0]?.repo, "pa-platform");
    assert.equal(plannedBody.ticket.linkedBranches[0]?.branch, "feature/PAP-002-planned");
    assert.equal(plannedBody.ticket.linkedBranches[0]?.state, "planned");
    assert.equal(plannedBody.ticket.linkedBranches[0]?.baseSha, undefined);
    assert.equal(plannedBody.ticket.linkedBranches[0]?.headSha, undefined);

    const bareRemoval = await app.request(`/api/tickets/${secondId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ remove_linked_branch: "pa-platform" }),
    });
    assert.equal(bareRemoval.status, 200);
    assert.deepEqual((await bareRemoval.json() as { ticket: { linkedBranches: unknown[] } }).ticket.linkedBranches, []);
    const removalAuditCount = new TicketStore().readAudit().filter((entry) => entry.action === "branch_link_removed").length;
    assert.equal(removalAuditCount, 2);

    const absentRemoval = await app.request(`/api/tickets/${secondId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ remove_linked_branch: "pa-platform" }),
    });
    assert.equal(absentRemoval.status, 200);
    assert.deepEqual((await absentRemoval.json() as { ticket: { linkedBranches: unknown[] } }).ticket.linkedBranches, []);
    assert.equal(new TicketStore().readAudit().filter((entry) => entry.action === "branch_link_removed").length, removalAuditCount);
  });
});

// ---- Phase 2: /ws/session integration tests ----

class FakeOpencodeChild extends EventEmitter {
  readonly pid = 43001;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  killed = false;
  exitCode: number | null = null;
  killSignal?: string;
  kill(signal?: string): boolean {
    this.killed = true;
    this.killSignal = signal;
    return true;
  }
}

function createSessionSpawnSpy(): { fn: typeof import("node:child_process").spawn; children: FakeOpencodeChild[]; commands: string[]; args: string[][] } {
  const list: FakeOpencodeChild[] = [];
  const commands: string[] = [];
  const args: string[][] = [];
  const fn = ((cmd: string, commandArgs: string[], _opts: unknown): FakeOpencodeChild => {
    commands.push(cmd);
    args.push(commandArgs);
    const child = new FakeOpencodeChild();
    list.push(child);
    return child as unknown as import("node:child_process").ChildProcess;
  }) as unknown as typeof import("node:child_process").spawn;
  return { fn, children: list, commands, args };
}

interface SessionWsMessage {
  type: string;
  data?: Record<string, unknown>;
  message?: string;
  sessionId?: string;
  timestamp: string;
}

function openSessionWs(port: number): WebSocket {
  return new WebSocket(`ws://127.0.0.1:${port}/ws/session`);
}

async function recvSessionMessages(ws: WebSocket, count: number, timeoutMs = 1500): Promise<SessionWsMessage[]> {
  const out: SessionWsMessage[] = [];
  return new Promise<SessionWsMessage[]>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMessage);
      if (out.length >= count) resolve(out);
      else reject(new Error(`Timed out waiting for ${count} messages, got ${out.length}`));
    }, timeoutMs);
    const onMessage = (event: MessageEvent): void => {
      out.push(JSON.parse(String(event.data)) as SessionWsMessage);
      if (out.length >= count) {
        clearTimeout(timer);
        ws.removeEventListener("message", onMessage);
        resolve(out);
      }
    };
    ws.addEventListener("message", onMessage);
    ws.addEventListener("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`ws error: ${String(e)}`));
    }, { once: true });
  });
}

for (const runtime of ["opencode", "pi"] as const) for (const protectedRole of [true, false]) test(`/ws/session ${runtime} checks isolation before preflight, with writer twin: ${protectedRole}`, async () => {
  await withApiEnv(async () => {
    const originalTeam = process.env.PA_TEAM, originalMode = process.env.PA_MODE;
    process.env.PA_TEAM = protectedRole ? "analyst" : "builder"; process.env.PA_MODE = "implement";
    const { fn, children } = createSessionSpawnSpy(); let probes = 0;
    const api = createAgentApiApp({ sessionSpawnFn: fn, hooks: { runtimeHooks: { [runtime]: { sessionPreflight: () => { probes++; } } } } });
    let server: Server | undefined, ws: WebSocket | undefined;
    try {
      server = await new Promise<Server>(resolveListen => { const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening)); api.injectWebSocket(listening); });
      ws = openSessionWs((server.address() as { port: number }).port);
      await new Promise<void>((resolveOpen, rejectOpen) => { ws!.addEventListener("open", () => resolveOpen(), { once: true }); ws!.addEventListener("error", () => rejectOpen(Error("ws connect failed")), { once: true }); });
      ws.send(JSON.stringify({ type: "start", runtime, prompt: "fixture" }));
      const response = (await recvSessionMessages(ws, 1))[0]!;
      if (protectedRole) { assert.equal(response.type, "error"); assert.match(response.message!, /REPOSITORY_ISOLATION_UNAVAILABLE/); assert.equal(probes, 0); assert.equal(children.length, 0); }
      else { assert.equal(response.type, "session-id"); assert.equal(probes, 1); assert.equal(children.length, 1); const ended = recvSessionMessages(ws, 1); children[0]!.emit("close", 0); await ended; }
      const before = probes;
      if (!protectedRole) {
        appendRegistryEvent({ deployment_id: "d-334abc", team: "analyst", runtime, event: "started", timestamp: new Date().toISOString() });
        ws.send(JSON.stringify({ type: "start", runtime, deploymentId: "d-334abc", prompt: "fixture" }));
        assert.match((await recvSessionMessages(ws, 1))[0]?.message ?? "", /REPOSITORY_ISOLATION_UNAVAILABLE/);
        assert.equal(probes, before, "supplied protected native identity must not reach preflight");
      }
      ws.send(JSON.stringify({ type: "resume", runtime, sessionId: "unknown-native-origin", prompt: "continue" }));
      assert.match((await recvSessionMessages(ws, 1))[0]?.message ?? "", /REPOSITORY_ISOLATION_UNAVAILABLE/);
      assert.equal(probes, before, "unknown native origin must not reach preflight");
    } finally {
      ws?.close(); api.cleanup();
      if (server) await new Promise<void>(resolveClose => server!.close(() => resolveClose()));
      if (originalTeam === undefined) delete process.env.PA_TEAM; else process.env.PA_TEAM = originalTeam;
      if (originalMode === undefined) delete process.env.PA_MODE; else process.env.PA_MODE = originalMode;
    }
  });
});

test("/ws/session accepts start message and streams JSONL events back over the WebSocket", async () => {
  await withApiEnv(async () => {
    const { fn, children } = createSessionSpawnSpy();
    const api = createAgentApiApp({ sessionSpawnFn: fn });
    let server: Server | undefined;
    try {
      server = await new Promise<Server>((resolveListen) => {
        const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
        api.injectWebSocket(listening);
      });
      const port = (server.address() as { port: number }).port;
      const ws = await openSessionWs(port);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws.addEventListener("open", () => resolveOpen(), { once: true });
        ws.addEventListener("error", (e) => rejectOpen(new Error(`ws connect failed: ${String(e)}`)), { once: true });
      });

      ws.send(JSON.stringify({ type: "start", prompt: "Hello", model: "openai/gpt-5.5" }));
      const messages = await recvSessionMessages(ws, 1);
      assert.equal(messages[0]?.type, "session-id");
      const sessionId = messages[0]?.sessionId;
      assert.ok(typeof sessionId === "string" && sessionId.length > 0);

      // Emit JSONL lines from the spawned opencode process.
      const child = children[0]!;
      child.stdout.emit("data", Buffer.from(JSON.stringify({ type: "text", text: "Hi there" }) + "\n"));
      child.stdout.emit("data", Buffer.from(JSON.stringify({ type: "thinking", thinking: "reasoning" }) + "\n"));
      child.emit("close", 0);

      const streamed = await recvSessionMessages(ws, 3);
      const types = streamed.map((m) => m.type);
      assert.equal(types[0], "event");
      assert.equal(types[1], "event");
      assert.equal(types[2], "end");
      const firstData = streamed[0]?.data as Record<string, unknown>;
      assert.equal(firstData?.kind, "text");
      assert.equal(firstData?.deployId, `session-${sessionId}`);
      const endData = streamed[2]?.data as Record<string, unknown>;
      assert.equal(endData?.exitCode, 0);
      ws.close();
    } finally {
      api.cleanup();
      if (server) await new Promise<void>((r) => server!.close(() => r()));
    }
    assert.equal(children.length, 1);
  });
});

for (const runtime of ["opencode", "pi"] as const) test(`/ws/session resumes ${runtime} from a proven launch-bound or recorded managed origin`, async () => {
  await withApiEnv(async () => {
    const deploymentId = "d-334abc";
    let sessionId = "managed-opencode-session", probes = 0;
    if (runtime === "opencode") {
      appendRegistryEvent({ deployment_id: deploymentId, team: "builder", runtime, event: "started", timestamp: new Date().toISOString() });
      const dir = getDeployPaths(deploymentId).deployDir;
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "session-id-opencode.txt"), sessionId, { mode: 0o600 });
    }
    const { fn, children, args } = createSessionSpawnSpy();
    const api = createAgentApiApp({ sessionSpawnFn: fn, hooks: { runtimeHooks: { [runtime]: { sessionPreflight: () => { probes++; } } } } });
    let server: Server | undefined;
    try {
      server = await new Promise<Server>((resolveListen) => {
        const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
        api.injectWebSocket(listening);
      });
      const port = (server.address() as { port: number }).port;
      const ws = await openSessionWs(port);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws.addEventListener("open", () => resolveOpen(), { once: true });
        ws.addEventListener("error", () => rejectOpen(new Error("ws connect failed")), { once: true });
      });

      ws.send(JSON.stringify(runtime === "pi" ? { type: "start", runtime, prompt: "original" } : { type: "resume", runtime, deploymentId, sessionId, prompt: "original" }));
      const initial = (await recvSessionMessages(ws, 1))[0]!;
      assert.equal(initial.type, "session-id");
      if (runtime === "pi") sessionId = initial.sessionId!;
      const completed = recvSessionMessages(ws, 1);
      children[0]!.emit("close", 0);
      await completed;
      ws.send(JSON.stringify({ type: "resume", runtime, sessionId, prompt: "continue" }));
      const messages = await recvSessionMessages(ws, 1);
      assert.equal(messages[0]?.type, "session-id");
      assert.ok(typeof messages[0]?.sessionId === "string");

      const child = children[1]!;
      child.stdout.emit("data", Buffer.from(JSON.stringify({ type: "text", text: "resumed" }) + "\n"));
      child.emit("close", 0);
      await recvSessionMessages(ws, 2);
      ws.close();
    } finally {
      api.cleanup();
      if (server) await new Promise<void>((r) => server!.close(() => r()));
    }
    assert.equal(children.length, 2);
    assert.equal(probes, 2);
    assert.equal(args[1]![args[1]!.indexOf(runtime === "pi" ? "--session-id" : "--session") + 1], sessionId);
  });
});

for (const runtime of ["opencode", "pi"] as const) for (const output of ["id", "regex"] as const) {
  test(`/ws/session ${runtime} rejects stdout ${output} replay before preflight, allocation, spawn or lifecycle logging`, async () => {
    await withApiEnv(async root => {
      const deploymentId = "d-334abc", sessionId = "old-protected-session";
      appendRegistryEvent({ deployment_id: deploymentId, team: "analyst", runtime, event: "started", timestamp: new Date().toISOString() });
      const dir = getDeployPaths(deploymentId).deployDir;
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `session-id-${runtime}.txt`), sessionId, { mode: 0o600 });
      closeDb();
      const { fn, children } = createSessionSpawnSpy();
      let probes = 0, commands = 0;
      const api = createAgentApiApp({ sessionSpawnFn: fn, hooks: { runtimeHooks: { [runtime]: {
        sessionPreflight: () => { probes++; },
        sessionCommand: ({ session, prompt }) => { commands++; return { binary: runtime, args: runtime === "pi" ? ["--session-id", session.id, prompt] : ["run", prompt] }; },
        sessionNormalizer: (raw, deployId) => createActivityEvent({ deployId, kind: "text", source: runtime, body: JSON.stringify(raw) }),
      } } } });
      const snapshot = () => readdirSync(root, { recursive: true, withFileTypes: true }).map(entry => {
        const path = join(entry.parentPath, entry.name);
        return { path, content: entry.isFile() ? readFileSync(path) : null };
      });
      let server: Server | undefined, ws: WebSocket | undefined;
      try {
        server = await new Promise<Server>(resolveListen => { const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening)); api.injectWebSocket(listening); });
        ws = openSessionWs((server.address() as { port: number }).port);
        await new Promise<void>((resolveOpen, rejectOpen) => { ws!.addEventListener("open", () => resolveOpen(), { once: true }); ws!.addEventListener("error", () => rejectOpen(Error("ws connect failed")), { once: true }); });
        ws.send(JSON.stringify({ type: "start", runtime, prompt: "ordinary fresh session" }));
        assert.equal((await recvSessionMessages(ws, 1))[0]?.type, "session-id");
        const text = output === "id" ? JSON.stringify({ id: sessionId }) + "\n" : JSON.stringify({ text: `session: ${sessionId}` }) + '\n{"text":"tail"}\n';
        const streamed = recvSessionMessages(ws, output === "id" ? 2 : 3);
        children[0]!.stdout.emit("data", Buffer.from(text));
        children[0]!.emit("close", 0);
        assert.ok(JSON.stringify(await streamed).includes(sessionId), "native hints remain observable, not authoritative");
        const before = snapshot();
        ws.send(JSON.stringify({ type: "resume", runtime, sessionId, prompt: "continue" }));
        const rejected = (await recvSessionMessages(ws, 1))[0]!;
        assert.equal(rejected.type, "error");
        assert.match(rejected.message!, /^Execution not started: repository-isolation scope is unavailable\./);
        assert.match(rejected.message!, /REPOSITORY_ISOLATION_UNAVAILABLE/);
        assert.equal(probes, 1);
        assert.equal(commands, 1);
        assert.equal(children.length, 1);
        assert.deepEqual(await (await api.app.request("/api/sessions")).json(), []);
        assert.deepEqual(snapshot(), before, "no lifecycle writes or deployment allocation on replay rejection");
        ws.send(JSON.stringify({ type: "start", runtime, prompt: "ordinary fresh session" }));
        const next = (await recvSessionMessages(ws, 1))[0]!;
        assert.equal(next.type, "session-id");
        assert.equal(next.sessionId?.split("-").at(-1), "2", "replay rejection must not allocate a session id");
      } finally {
        ws?.close(); api.cleanup();
        if (server) await new Promise<void>(resolveClose => server!.close(() => resolveClose()));
      }
    });
  });
}

test("/ws/session auto-terminates the opencode process when the WebSocket disconnects", async () => {
  await withApiEnv(async () => {
    const { fn, children } = createSessionSpawnSpy();
    const api = createAgentApiApp({ sessionSpawnFn: fn });
    let server: Server | undefined;
    try {
      server = await new Promise<Server>((resolveListen) => {
        const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
        api.injectWebSocket(listening);
      });
      const port = (server.address() as { port: number }).port;
      const ws = await openSessionWs(port);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws.addEventListener("open", () => resolveOpen(), { once: true });
        ws.addEventListener("error", () => rejectOpen(new Error("ws connect failed")), { once: true });
      });

      ws.send(JSON.stringify({ type: "start", prompt: "Hello" }));
      await recvSessionMessages(ws, 1);

      ws.close();
      await waitFor(() => (children[0]?.killed ? true : undefined), 1500);
      assert.equal(children[0]?.killed, true);
      assert.equal(children[0]?.killSignal, "SIGTERM");
    } finally {
      api.cleanup();
      if (server) await new Promise<void>((r) => server!.close(() => r()));
    }
  });
});

test("/ws/session stop message terminates the session and emits an end event", async () => {
  await withApiEnv(async () => {
    const { fn, children } = createSessionSpawnSpy();
    const api = createAgentApiApp({ sessionSpawnFn: fn });
    let server: Server | undefined;
    try {
      server = await new Promise<Server>((resolveListen) => {
        const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
        api.injectWebSocket(listening);
      });
      const port = (server.address() as { port: number }).port;
      const ws = await openSessionWs(port);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws.addEventListener("open", () => resolveOpen(), { once: true });
        ws.addEventListener("error", () => rejectOpen(new Error("ws connect failed")), { once: true });
      });

      ws.send(JSON.stringify({ type: "start", prompt: "Hello" }));
      await recvSessionMessages(ws, 1);
      ws.send(JSON.stringify({ type: "stop" }));
      const messages = await recvSessionMessages(ws, 1);
      assert.equal(messages[0]?.type, "end");
      const data = messages[0]?.data as Record<string, unknown>;
      assert.equal(data?.reason, "stopped");
      assert.equal(children[0]?.killed, true);
      ws.close();
    } finally {
      api.cleanup();
      if (server) await new Promise<void>((r) => server!.close(() => r()));
    }
  });
});

test("/ws/session rejects invalid JSON and unknown message types with error events", async () => {
  await withApiEnv(async () => {
    const { fn } = createSessionSpawnSpy();
    const api = createAgentApiApp({ sessionSpawnFn: fn });
    let server: Server | undefined;
    try {
      server = await new Promise<Server>((resolveListen) => {
        const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
        api.injectWebSocket(listening);
      });
      const port = (server.address() as { port: number }).port;
      const ws = await openSessionWs(port);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws.addEventListener("open", () => resolveOpen(), { once: true });
        ws.addEventListener("error", () => rejectOpen(new Error("ws connect failed")), { once: true });
      });

      ws.send("not-json");
      const error1 = await recvSessionMessages(ws, 1);
      assert.equal(error1[0]?.type, "error");
      assert.match(error1[0]?.message ?? "", /Invalid JSON/);

      ws.send(JSON.stringify({ type: "bogus" }));
      const error2 = await recvSessionMessages(ws, 1);
      assert.equal(error2[0]?.type, "error");
      assert.match(error2[0]?.message ?? "", /Unknown message type/);
      ws.close();
    } finally {
      api.cleanup();
      if (server) await new Promise<void>((r) => server!.close(() => r()));
    }
  });
});

test("/ws/session rejects start with missing prompt and resume with missing fields", async () => {
  await withApiEnv(async () => {
    const { fn } = createSessionSpawnSpy();
    const api = createAgentApiApp({ sessionSpawnFn: fn });
    let server: Server | undefined;
    try {
      server = await new Promise<Server>((resolveListen) => {
        const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
        api.injectWebSocket(listening);
      });
      const port = (server.address() as { port: number }).port;
      const ws = await openSessionWs(port);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws.addEventListener("open", () => resolveOpen(), { once: true });
        ws.addEventListener("error", () => rejectOpen(new Error("ws connect failed")), { once: true });
      });

      ws.send(JSON.stringify({ type: "start" }));
      const error1 = await recvSessionMessages(ws, 1);
      assert.match(error1[0]?.message ?? "", /Missing prompt/);

      ws.send(JSON.stringify({ type: "resume", prompt: "continue" }));
      const error2 = await recvSessionMessages(ws, 1);
      assert.match(error2[0]?.message ?? "", /Missing sessionId or prompt/);
      ws.close();
    } finally {
      api.cleanup();
      if (server) await new Promise<void>((r) => server!.close(() => r()));
    }
  });
});

test("/ws/session respects PA_MAX_SESSIONS and emits a max-sessions error event when full", async () => {
  await withApiEnv(async () => {
    const previous = process.env["PA_MAX_SESSIONS"];
    process.env["PA_MAX_SESSIONS"] = "1";
    const { fn } = createSessionSpawnSpy();
    const api = createAgentApiApp({ sessionSpawnFn: fn });
    let server: Server | undefined;
    try {
      server = await new Promise<Server>((resolveListen) => {
        const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
        api.injectWebSocket(listening);
      });
      const port = (server.address() as { port: number }).port;
      const ws1 = await openSessionWs(port);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws1.addEventListener("open", () => resolveOpen(), { once: true });
        ws1.addEventListener("error", () => rejectOpen(new Error("ws1 connect failed")), { once: true });
      });
      ws1.send(JSON.stringify({ type: "start", prompt: "first" }));
      await recvSessionMessages(ws1, 1);

      const ws2 = await openSessionWs(port);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws2.addEventListener("open", () => resolveOpen(), { once: true });
        ws2.addEventListener("error", () => rejectOpen(new Error("ws2 connect failed")), { once: true });
      });
      ws2.send(JSON.stringify({ type: "start", prompt: "second" }));
      const messages = await recvSessionMessages(ws2, 1);
      assert.equal(messages[0]?.type, "error");
      assert.match(messages[0]?.message ?? "", /Max sessions reached/);
      ws1.close();
      ws2.close();
    } finally {
      api.cleanup();
      if (server) await new Promise<void>((r) => server!.close(() => r()));
      if (previous === undefined) delete process.env["PA_MAX_SESSIONS"];
      else process.env["PA_MAX_SESSIONS"] = previous;
    }
  });
});

test("existing /ws endpoint is unaffected by /ws/session addition", async () => {
  await withApiEnv(async () => {
    const { fn } = createSessionSpawnSpy();
    const api = createAgentApiApp({ enableLiveUpdates: true, sessionSpawnFn: fn });
    let server: Server | undefined;
    try {
      server = await new Promise<Server>((resolveListen) => {
        const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
        api.injectWebSocket(listening);
      });
      const port = (server.address() as { port: number }).port;
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws.addEventListener("open", () => resolveOpen(), { once: true });
        ws.addEventListener("error", () => rejectOpen(new Error("ws connect failed")), { once: true });
      });
      const received = new Promise<WsEvent>((resolveMessage) => {
        ws.addEventListener("message", (event) => resolveMessage(JSON.parse(String(event.data)) as WsEvent), { once: true });
      });
      hub.broadcast({ type: "ticket-changed", data: { ticketId: "PAP-009" }, timestamp: "2026-08-05T00:00:00.000Z" });
      assert.deepEqual(await received, { type: "ticket-changed", data: { ticketId: "PAP-009" }, timestamp: "2026-08-05T00:00:00.000Z" });
      ws.close();
    } finally {
      api.cleanup();
      if (server) await new Promise<void>((r) => server!.close(() => r()));
    }
  });
});

// ---- Phase 3: /api/sessions REST integration tests ----

async function startSessionViaWs(port: number, prompt = "Hello"): Promise<{ ws: WebSocket; sessionId: string }> {
  const ws = openSessionWs(port);
  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.addEventListener("open", () => resolveOpen(), { once: true });
    ws.addEventListener("error", () => rejectOpen(new Error("ws connect failed")), { once: true });
  });
  ws.send(JSON.stringify({ type: "start", prompt }));
  const messages = await recvSessionMessages(ws, 1);
  assert.equal(messages[0]?.type, "session-id");
  const sessionId = messages[0]?.sessionId;
  assert.ok(typeof sessionId === "string" && sessionId.length > 0);
  return { ws, sessionId: sessionId as string };
}

function readSseStream(response: Response): Promise<string[]> {
  // Returns collected SSE event payload strings. Resolves as soon as an "end"
  // event is observed, or after a short timeout if the stream never ends.
  return new Promise<string[]>(async (resolve, reject) => {
    if (!response.body) {
      reject(new Error("No response body"));
      return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const events: string[] = [];
    let sawEnd = false;
    const timeout = setTimeout(() => {
      reader.cancel().catch(() => undefined);
      resolve(events);
    }, 1500);
    const finish = (): void => {
      clearTimeout(timeout);
      reader.cancel().catch(() => undefined);
      resolve(events);
    };
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of block.split("\n")) {
            if (line.startsWith("data: ")) {
              const payload = line.slice(6);
              events.push(payload);
              try {
                const msg = JSON.parse(payload) as { type?: string };
                if (msg.type === "end") sawEnd = true;
              } catch {
                // ignore non-JSON
              }
            }
          }
        }
        if (sawEnd) {
          finish();
          return;
        }
      }
      clearTimeout(timeout);
      resolve(events);
    } catch (e) {
      clearTimeout(timeout);
      reject(e);
    }
  });
}

test("GET /api/sessions returns an empty array when no sessions are active", async () => {
  await withApiEnv(async () => {
    const { fn } = createSessionSpawnSpy();
    const api = createAgentApiApp({ sessionSpawnFn: fn });
    try {
      const res = await api.app.request("/api/sessions");
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), []);
    } finally {
      api.cleanup();
    }
  });
});

test("GET /api/sessions returns active session after WebSocket start", async () => {
  await withApiEnv(async () => {
    const { fn } = createSessionSpawnSpy();
    const api = createAgentApiApp({ sessionSpawnFn: fn });
    let server: Server | undefined;
    try {
      server = await new Promise<Server>((resolveListen) => {
        const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
        api.injectWebSocket(listening);
      });
      const port = (server.address() as { port: number }).port;
      const { ws, sessionId } = await startSessionViaWs(port);

      const res = await api.app.request("/api/sessions");
      assert.equal(res.status, 200);
      const sessions = (await res.json()) as Array<Record<string, unknown>>;
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0]?.id, sessionId);
      assert.equal(sessions[0]?.status, "running");
      assert.ok(typeof sessions[0]?.model === "string");
      assert.ok(typeof sessions[0]?.startedAt === "string");
      assert.ok(typeof sessions[0]?.deploymentId === "string");
      ws.close();
    } finally {
      api.cleanup();
      if (server) await new Promise<void>((r) => server!.close(() => r()));
    }
  });
});

test("POST /api/sessions/:id/stop terminates and removes the session", async () => {
  await withApiEnv(async () => {
    const { fn, children } = createSessionSpawnSpy();
    const api = createAgentApiApp({ sessionSpawnFn: fn });
    let server: Server | undefined;
    try {
      server = await new Promise<Server>((resolveListen) => {
        const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
        api.injectWebSocket(listening);
      });
      const port = (server.address() as { port: number }).port;
      const { ws, sessionId } = await startSessionViaWs(port);

      const stopRes = await api.app.request(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, { method: "POST" });
      assert.equal(stopRes.status, 200);
      assert.deepEqual(await stopRes.json(), { status: "stopped" });
      assert.equal(children[0]?.killed, true);

      const listRes = await api.app.request("/api/sessions");
      assert.deepEqual(await listRes.json(), []);
      ws.close();
    } finally {
      api.cleanup();
      if (server) await new Promise<void>((r) => server!.close(() => r()));
    }
  });
});

test("POST /api/sessions/:id/stop returns 404 for unknown session", async () => {
  await withApiEnv(async () => {
    const api = createAgentApiApp();
    try {
      const res = await api.app.request("/api/sessions/no-such-session/stop", { method: "POST" });
      assert.equal(res.status, 404);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body["error"], "Session not found");
      assert.equal(body["code"], "NOT_FOUND");
    } finally {
      api.cleanup();
    }
  });
});

test("GET /api/sessions/:id/stream serves SSE with session events", async () => {
  await withApiEnv(async () => {
    const { fn, children } = createSessionSpawnSpy();
    const api = createAgentApiApp({ sessionSpawnFn: fn });
    let server: Server | undefined;
    try {
      server = await new Promise<Server>((resolveListen) => {
        const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
        api.injectWebSocket(listening);
      });
      const port = (server.address() as { port: number }).port;
      const { ws, sessionId } = await startSessionViaWs(port);

      // Start consuming the SSE stream before emitting events.
      const abortController = new AbortController();
      const streamRes = await fetch(`http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(sessionId)}/stream`, {
        headers: { Accept: "text/event-stream" },
        signal: abortController.signal,
      });
      assert.equal(streamRes.status, 200);
      assert.equal(streamRes.headers.get("content-type"), "text/event-stream");

      const eventsPromise = readSseStream(streamRes);

      // Emit JSONL lines from the spawned opencode process.
      const child = children[0]!;
      child.stdout.emit("data", Buffer.from(JSON.stringify({ type: "text", text: "streamed via SSE" }) + "\n"));
      child.emit("close", 0);

      const events = await eventsPromise;
      // Expect at least a "ready" event and an "event" event.
      const parsed = events.map((e) => JSON.parse(e) as SessionWsMessage);
      assert.ok(parsed.some((m) => m.type === "ready" && m.sessionId === sessionId), "missing ready event");
      assert.ok(parsed.some((m) => m.type === "event"), "missing event");
      assert.ok(parsed.some((m) => m.type === "end"), "missing end event");
      // Ensure the SSE connection is closed so server.close() can complete.
      abortController.abort();
      ws.close();
    } finally {
      api.cleanup();
      if (server) {
        // Force-close lingering SSE/HTTP connections before closing the server,
        // otherwise server.close() waits forever for the open SSE stream.
        server.closeAllConnections?.();
        await new Promise<void>((r) => server!.close(() => r()));
      }
    }
  });
});

test("GET /api/sessions/:id/stream returns 404 for unknown session", async () => {
  await withApiEnv(async () => {
    const api = createAgentApiApp();
    let server: Server | undefined;
    try {
      server = await new Promise<Server>((resolveListen) => {
        const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
        api.injectWebSocket(listening);
      });
      const port = (server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/api/sessions/missing/stream`, {
        headers: { Accept: "text/event-stream" },
      });
      assert.equal(res.status, 404);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body["error"], "Session not found");
    } finally {
      api.cleanup();
      if (server) await new Promise<void>((r) => server!.close(() => r()));
    }
  });
});

// ---- Phase 2 & 4: POST /api/sessions and deploy session stream behavior ----

test("POST /api/sessions registers a deploy session that appears in GET /api/sessions (PAP-131 FR3/AC2)", async () => {
  await withApiEnv(async () => {
    const api = createAgentApiApp();
    let server: Server | undefined;
    try {
      server = await new Promise<Server>((resolveListen) => {
        const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
        api.injectWebSocket(listening);
      });
      const port = (server.address() as { port: number }).port;

      const res = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deploymentId: "d-abc123", model: "ollama-cloud/deepseek-v4-pro" }),
      });
      assert.equal(res.status, 201);
      const body = (await res.json()) as { sessionId: string; deploymentId: string; model: string; status: string };
      assert.ok(typeof body.sessionId === "string" && body.sessionId.length > 0);
      assert.equal(body.deploymentId, "d-abc123");
      assert.equal(body.model, "ollama-cloud/deepseek-v4-pro");
      assert.equal(body.status, "running");

      const listRes = await api.app.request("/api/sessions");
      assert.equal(listRes.status, 200);
      const list = (await listRes.json()) as Array<Record<string, unknown>>;
      const deploySession = list.find((s) => s["deploymentId"] === "d-abc123");
      assert.ok(deploySession, "deploy session must appear in GET /api/sessions");
      assert.equal(deploySession?.["model"], "ollama-cloud/deepseek-v4-pro");
      assert.equal(deploySession?.["status"], "running");
    } finally {
      api.cleanup();
      if (server) await new Promise<void>((r) => server!.close(() => r()));
    }
  });
});

test("POST /api/sessions defaults model when omitted (PAP-131 FR3)", async () => {
  await withApiEnv(async () => {
    const api = createAgentApiApp();
    let server: Server | undefined;
    try {
      server = await new Promise<Server>((resolveListen) => {
        const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
        api.injectWebSocket(listening);
      });
      const port = (server.address() as { port: number }).port;

      const res = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deploymentId: "d-default-model" }),
      });
      assert.equal(res.status, 201);
      const body = (await res.json()) as { model: string };
      assert.ok(typeof body.model === "string" && body.model.length > 0);
    } finally {
      api.cleanup();
      if (server) await new Promise<void>((r) => server!.close(() => r()));
    }
  });
});

test("POST /api/sessions rejects missing deploymentId with 400 (PAP-131 FR3)", async () => {
  await withApiEnv(async () => {
    const api = createAgentApiApp();
    try {
      const res = await api.app.request("/api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "some-model" }),
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { error: string; code: string };
      assert.equal(body.code, "BAD_REQUEST");
      assert.match(body.error, /Missing deploymentId/);
    } finally {
      api.cleanup();
    }
  });
});

test("POST /api/sessions rejects invalid JSON with 400 (PAP-131 FR3)", async () => {
  await withApiEnv(async () => {
    const api = createAgentApiApp();
    try {
      const res = await api.app.request("/api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "not-json",
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { code: string };
      assert.equal(body.code, "BAD_REQUEST");
    } finally {
      api.cleanup();
    }
  });
});

test("POST /api/sessions returns 503 when at capacity (PAP-131 NFR4)", async () => {
  await withApiEnv(async () => {
    const previous = process.env["PA_MAX_SESSIONS"];
    process.env["PA_MAX_SESSIONS"] = "1";
    try {
      const api = createAgentApiApp();
      let server: Server | undefined;
      try {
        server = await new Promise<Server>((resolveListen) => {
          const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
          api.injectWebSocket(listening);
        });
        const port = (server.address() as { port: number }).port;

        const first = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ deploymentId: "d-cap-1" }),
        });
        assert.equal(first.status, 201);

        const second = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ deploymentId: "d-cap-2" }),
        });
        assert.equal(second.status, 503);
        const body = (await second.json()) as { error: string; code: string; limit: number };
        assert.equal(body.code, "CAPACITY_REACHED");
        assert.equal(body.limit, 1);
      } finally {
        api.cleanup();
        if (server) await new Promise<void>((r) => server!.close(() => r()));
      }
    } finally {
      if (previous === undefined) delete process.env["PA_MAX_SESSIONS"];
      else process.env["PA_MAX_SESSIONS"] = previous;
    }
  });
});

test("POST /api/sessions/:id/stop removes a deploy session (PAP-131 AC3)", async () => {
  await withApiEnv(async () => {
    const api = createAgentApiApp();
    let server: Server | undefined;
    try {
      server = await new Promise<Server>((resolveListen) => {
        const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
        api.injectWebSocket(listening);
      });
      const port = (server.address() as { port: number }).port;

      const registerRes = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deploymentId: "d-stop-test" }),
      });
      assert.equal(registerRes.status, 201);
      const { sessionId } = (await registerRes.json()) as { sessionId: string };

      const stopRes = await api.app.request(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, { method: "POST" });
      assert.equal(stopRes.status, 200);
      assert.deepEqual(await stopRes.json(), { status: "stopped" });

      const listRes = await api.app.request("/api/sessions");
      assert.deepEqual(await listRes.json(), []);
    } finally {
      api.cleanup();
      if (server) await new Promise<void>((r) => server!.close(() => r()));
    }
  });
});

test("GET /api/sessions/:id/stream returns 404 with distinct message for deploy sessions (PAP-131 FR6/AC4)", async () => {
  await withApiEnv(async () => {
    const api = createAgentApiApp();
    let server: Server | undefined;
    try {
      server = await new Promise<Server>((resolveListen) => {
        const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
        api.injectWebSocket(listening);
      });
      const port = (server.address() as { port: number }).port;

      const registerRes = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deploymentId: "d-stream-test" }),
      });
      assert.equal(registerRes.status, 201);
      const { sessionId } = (await registerRes.json()) as { sessionId: string };

      const streamRes = await fetch(`http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(sessionId)}/stream`, {
        headers: { Accept: "text/event-stream" },
      });
      assert.equal(streamRes.status, 404);
      const body = (await streamRes.json()) as { error: string; code: string };
      assert.equal(body.error, "Deploy sessions do not support streaming");
      assert.equal(body.code, "NOT_FOUND");
    } finally {
      api.cleanup();
      if (server) await new Promise<void>((r) => server!.close(() => r()));
    }
  });
});

// ---- Phase 3: dev mode propagation through agent-api → SessionManager (FR6) ----
//
// These tests verify that `devMode` on `AgentApiOptions` threads through to the
// `SessionManager` so that binary resolution consults `PA_OPENCODE_BINARY` only
// in dev mode (FR3) and falls back to `"opencode"` in production (FR4/NFR1).
// The /ws/session WebSocket endpoint is the observable seam: the spawn command
// captured by the injected `sessionSpawnFn` reflects the resolved binary path.

test("createAgentApiApp devMode:true propagates to SessionManager — /ws/session start spawns PA_OPENCODE_BINARY (FR3/FR6/AC1)", async () => {
  await withApiEnv(async () => {
    const previous = process.env[PA_OPENCODE_BINARY_ENV];
    process.env[PA_OPENCODE_BINARY_ENV] = "/dev/bin/opencode";
    try {
      const { fn, commands } = createSessionSpawnSpy();
      const api = createAgentApiApp({ devMode: true, sessionSpawnFn: fn });
      let server: Server | undefined;
      try {
        server = await new Promise<Server>((resolveListen) => {
          const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
          api.injectWebSocket(listening);
        });
        const port = (server.address() as { port: number }).port;
        const ws = await openSessionWs(port);
        await new Promise<void>((resolveOpen, rejectOpen) => {
          ws.addEventListener("open", () => resolveOpen(), { once: true });
          ws.addEventListener("error", (e) => rejectOpen(new Error(`ws connect failed: ${String(e)}`)), { once: true });
        });
        ws.send(JSON.stringify({ type: "start", prompt: "Hello" }));
        await recvSessionMessages(ws, 1);
        ws.close();
      } finally {
        api.cleanup();
        if (server) await new Promise<void>((r) => server!.close(() => r()));
      }
      // The spawn spy captures the resolved binary path as the first arg.
      assert.equal(commands[0], "/dev/bin/opencode");
    } finally {
      if (previous === undefined) delete process.env[PA_OPENCODE_BINARY_ENV];
      else process.env[PA_OPENCODE_BINARY_ENV] = previous;
    }
  });
});

test("createAgentApiApp devMode:false ignores PA_OPENCODE_BINARY — /ws/session start spawns 'opencode' (FR4/NFR1 production no-regression)", async () => {
  await withApiEnv(async () => {
    const previous = process.env[PA_OPENCODE_BINARY_ENV];
    process.env[PA_OPENCODE_BINARY_ENV] = "/should/be/ignored/opencode";
    try {
      const { fn, commands } = createSessionSpawnSpy();
      const api = createAgentApiApp({ devMode: false, sessionSpawnFn: fn });
      let server: Server | undefined;
      try {
        server = await new Promise<Server>((resolveListen) => {
          const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
          api.injectWebSocket(listening);
        });
        const port = (server.address() as { port: number }).port;
        const ws = await openSessionWs(port);
        await new Promise<void>((resolveOpen, rejectOpen) => {
          ws.addEventListener("open", () => resolveOpen(), { once: true });
          ws.addEventListener("error", (e) => rejectOpen(new Error(`ws connect failed: ${String(e)}`)), { once: true });
        });
        ws.send(JSON.stringify({ type: "start", prompt: "Hello" }));
        await recvSessionMessages(ws, 1);
        ws.close();
      } finally {
        api.cleanup();
        if (server) await new Promise<void>((r) => server!.close(() => r()));
      }
      assert.equal(commands[0], "opencode");
    } finally {
      if (previous === undefined) delete process.env[PA_OPENCODE_BINARY_ENV];
      else process.env[PA_OPENCODE_BINARY_ENV] = previous;
    }
  });
});

test("createAgentApiApp without devMode defaults to production — /ws/session start spawns 'opencode' (FR4 default)", async () => {
  await withApiEnv(async () => {
    const previous = process.env[PA_OPENCODE_BINARY_ENV];
    process.env[PA_OPENCODE_BINARY_ENV] = "/should/be/ignored/opencode";
    try {
      const { fn, commands } = createSessionSpawnSpy();
      const api = createAgentApiApp({ sessionSpawnFn: fn });
      let server: Server | undefined;
      try {
        server = await new Promise<Server>((resolveListen) => {
          const listening = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolveListen(listening));
          api.injectWebSocket(listening);
        });
        const port = (server.address() as { port: number }).port;
        const ws = await openSessionWs(port);
        await new Promise<void>((resolveOpen, rejectOpen) => {
          ws.addEventListener("open", () => resolveOpen(), { once: true });
          ws.addEventListener("error", (e) => rejectOpen(new Error(`ws connect failed: ${String(e)}`)), { once: true });
        });
        ws.send(JSON.stringify({ type: "start", prompt: "Hello" }));
        await recvSessionMessages(ws, 1);
        ws.close();
      } finally {
        api.cleanup();
        if (server) await new Promise<void>((r) => server!.close(() => r()));
      }
      assert.equal(commands[0], "opencode");
    } finally {
      if (previous === undefined) delete process.env[PA_OPENCODE_BINARY_ENV];
      else process.env[PA_OPENCODE_BINARY_ENV] = previous;
    }
  });
});
