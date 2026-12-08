import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { analystExportPaths, appendRegistryEvent, closeDb, loadSelectedWorkflows, loadTeamConfig, READONLY_DOCUMENT_SESSION, selectModeCapabilities, workflowDigest, type ReviewBundle, type WorkflowDefinition } from "@pa-platform/pa-core";
import { committedConfigFixture } from "../../../pa-core/src/__tests__/committed-config-fixture.js";
import { ticketOwnerFixture } from "../../../pa-core/src/__tests__/workflow-ticket-owner-fixture.js";
import { bytes, fixtureEvidence } from "../../../pa-core/src/__tests__/workflow-fixtures.js";
import { recordPiProcessIdentity } from "../process-identity.js";
import type { PiWorkflowContext } from "../workflow-native.js";

/** Isolated committed config, registry/process anchor, Git and ticket. The
 * provider and select UI are not invoked; select answers are synthetic. */
export async function withAnalystWorkflow<T>(run: (f: ReturnType<typeof configure>) => T | Promise<T>, options: { enabled?: boolean; v1?: boolean; missing?: boolean; omitTools?: boolean } = {}) {
  const env = process.env, cwd = process.cwd();
  process.env = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(PA_|PI_|GIT_)/.test(key) || key === "PA_SQLITE_NATIVE_BINDING"));
  const f = ticketOwnerFixture();
  const workflow = structuredClone(f.selection.definitions[0]!.definition);
  if (!options.v1) for (const step of workflow.steps) step.inputs = step.inputs.map(input => input.source === "context" && input.field === "bundle"
    ? { ...input, field: "bundleWithReport", schemaVersion: "pa-review-bundle/v2" } : input);
  const config = committedConfigFixture(workflow);
  try { return await run(configure(f, config, workflow, options)); }
  finally { process.chdir(cwd); closeDb(); config.close(); f.close(); process.env = env; }
}

function configure(f: ReturnType<typeof ticketOwnerFixture>, config: ReturnType<typeof committedConfigFixture>, workflow: WorkflowDefinition, options: { enabled?: boolean; v1?: boolean; missing?: boolean; omitTools?: boolean }) {
  const ticket = f.bundle.ticket, repo = join(f.root, "repo"), checkout = join(f.root, "checkout"), id = "d-abc397", dir = join(f.root, "deployments", id);
  const policy = { version: "pa-mode-capabilities/v1" as const, allow: options.omitTools ? [] : ["decision.request", "workflow.request"] };
  config.write("teams/analyst.yaml", JSON.stringify({ name: "analyst", agents: [], default_mode: "analyze", deploy_modes: [
    { id: "analyze", label: "Analyze", objective: "docs/analyze.md", document_profile: "pa-readonly-document/v1", capability_policy: policy },
  ] }));
  config.write("docs/analyze.md", "Synthetic current Analyst workflow objective.\n");
  config.write("primers/budgets.yaml", JSON.stringify({ $schema: "contracts/schemas/primer-budgets.schema.json", kind: "pa-primer-budgets", contractVersion: "1.0.0", unit: "lines", defaultMax: 1200, modes: [{ team: "analyst", mode: "analyze", max: 1200 }] }));
  config.write("teams/builder.yaml", JSON.stringify({ name: "builder", agents: [], objective: "Synthetic Manager observation", default_mode: "manager", deploy_modes: [
    { id: "manager", label: "Manager", objective: "docs/manager.md" }, { id: "implement", label: "Manual implement", objective: "docs/example.md" },
  ] }));
  config.write("docs/manager.md", "Read exact native package and checkout; do not launch.\n");
  config.write("operator-config/config.yaml", JSON.stringify({ repos: { example: { path: repo, prefix: "EX", developBranch: "develop" } } }));
  const raw = bytes(workflow);
  config.write("workflows/manifest.json", JSON.stringify({ schemaVersion: "pa-workflow-manifest/v1", definitions: [{ workflowId: workflow.workflowId, version: workflow.version, file: "workflows/definitions/software.json", sha256: workflowDigest(raw) }], bindings: options.missing ? [] : [{ schemaVersion: "pa-workflow-binding/v1", team: "analyst", mode: "analyze", enabled: options.enabled ?? true, workflowId: workflow.workflowId, workflowVersion: workflow.version }] }));
  const configRevision = config.commit(), team = loadTeamConfig("analyst");
  const binding = selectModeCapabilities(policy, undefined, { team, repoKey: "example", mode: "analyze" }).binding;
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Disposable workflow fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-C", repo, ...args], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }).trim();
  mkdirSync(repo); git("init", "-q", "-b", "develop"); git("commit", "--allow-empty", "-qm", "Disposable baseline"); process.chdir(repo);
  mkdirSync(dir, { recursive: true });
  Object.assign(process.env, { PA_AI_USAGE_HOME: f.root, PA_REGISTRY_DB: join(f.root, "registry.db"), PA_TEAM: "analyst", PA_MODE: "analyze", PA_TICKET_ID: ticket,
    PA_PI_EXECUTION_MODE: "foreground", PA_DEPLOYMENT_ID: id, PA_DEPLOYMENT_DIR: dir, PA_REPO: repo, PA_WORKTREE_ROOT: repo, PA_REPO_ROOT: repo, PA_REPO_KEY: "example" });
  const started = { event: "started" as const, runtime: "pi" as const, binary: "ppa" as const, invocation_channel: "cli" as const,
    pid: process.pid, repo, repo_root: repo, worktree_root: repo, team: "analyst", mode: "analyze", ticket_id: ticket,
    note: READONLY_DOCUMENT_SESSION, mode_capability_binding: JSON.stringify(binding) };
  const launch = (deploymentId: string, override: Partial<typeof started> = {}) => appendRegistryEvent({ ...started, ...override, deployment_id: deploymentId, timestamp: new Date().toISOString() });
  launch(id); assert.equal(recordPiProcessIdentity(id, dir, process.pid), true);
  const html = Buffer.from('<!doctype html><html lang="en"><title>EX-1</title><p>FR-01 / AC-01. UAT: Not run.</p></html>');
  const reportPath = join(dir, "artifacts/reports/final.html");
  const bundle = structuredClone(f.bundle); bundle.repository.root = repo; bundle.handoff.baseSha = git("rev-parse", "HEAD");
  bundle.workflow.sha256 = loadSelectedWorkflows().definitions[0]!.sha256; bundle.route.mode = "manager";
  bundle.requestedPermissions = ["artifact.publish-pair", "ticket.queue.advance"];
  if (!options.v1) { bundle.schemaVersion = "pa-review-bundle/v2"; bundle.report = { schemaVersion: "pa-workflow-evidence-ref/v1", ref: `report-html:deployments/${id}/artifacts/reports/final.html`, sha256: workflowDigest(html), version: "r001" }; }
  const evidence = fixtureEvidence(bundle);
  const requirements = Buffer.concat([Buffer.from("# EX-1 Requirements\n\nTrace: FR-01 / AC-01\n"), evidence.get(bundle.requirements.ref)!]);
  const uat = Buffer.from("# EX-1 UAT Plan\n\nTrace: FR-01 / AC-01\n\nStatus: Not run\n");
  bundle.requirements.sha256 = workflowDigest(requirements); bundle.uat.sha256 = workflowDigest(uat);
  const write = (path: string, raw: Uint8Array) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, raw); };
  const views: string[] = [];
  const context: PiWorkflowContext = { mode: "tui", cwd: repo, sessionManager: { getSessionId: () => "analyst-handoff" }, ui: { select: async (title, choices) => { views.push(title); return choices[0]; } } };
  const producer = (subject: ReviewBundle = bundle) => JSON.stringify({ action: "render", id: subject.report ? "review-bundle-v2" : "review-bundle", version: "1", bindings: { bundle: subject } });
  const admit = (subject?: ReviewBundle) => ({ action: "admit" as const, producer: producer(subject) });
  const ticketPath = join(f.root, "tickets", `${ticket}.json`);
  const canonical = (ref: string) => join(f.root, ref.slice(ref.indexOf(":") + 1));
  mkdirSync(dirname(canonical(bundle.requirements.ref)), { recursive: true });
  const stage = (subject = bundle) => {
    const paths = analystExportPaths(subject), req = join(f.root, paths.requirements), uatPath = join(f.root, paths.uat);
    write(reportPath, html); write(req, requirements); write(uatPath, uat);
    return { req, uat: uatPath };
  };
  return { ...f, bundle, config, configRevision, binding, repo, checkout, git, id, dir, ticket, ticketPath, launch, context, views, admit, producer, reportPath, html, write, canonical, requirements, uat, stage, ticketBytes: () => readFileSync(ticketPath) };
}
