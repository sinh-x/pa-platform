import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { acquireLocalSourceFile, closeDb, emitPidEvent, emitStartedEvent, ensureDeployDir, observeWorkspaceConfig,
  resolveRepoExecutionPath, type TicketWorktreeSelectionEvidence } from "@pa-platform/pa-core";
import { verifyNativeEvidenceWorkspace } from "../evidence-workspace.js";
import { recordPiReadonlyRoleProcessIdentity } from "../process-identity.js";
import { authenticatePiEvidenceWorkspaceCaller } from "../ticket-session.js";
import { createEvidenceWorkspaceModule, EVIDENCE_WORKSPACE_TOOL, registerEvidenceWorkspaceModule } from "../pi-extension/evidence-workspace-tool.js";
import { createPiSessionLifecycle, registerPiSessionModules, type PiExtensionModule, type PiToolDefinition } from "../pi-extension/index.js";
import { workspaceFixture } from "./evidence-workspace-fixture.js";

const unavailable = { content: [{ type: "text", text: '{"status":"unavailable"}' }], details: {} };
const available = (path: string) => ({ content: [{ type: "text", text: JSON.stringify({ status: "available", path }) }], details: {} });

function isolated(t: TestContext, form: "absolute" | "locator" = "absolute") {
  const original = process.env, cwd = process.cwd();
  closeDb();
  const f = workspaceFixture(t, form);
  process.env = { ...Object.fromEntries(Object.entries(original).filter(([k]) => !/^(PA_|PI_)/.test(k))),
    ...f.env, PA_REGISTRY_DB: join(f.dir, "registry.db") };
  t.after(() => { closeDb(); process.chdir(cwd); process.env = original; });
  function launch(key: "alpha" | "beta" | "delta", id: string, linked?: ReturnType<typeof f.linked>, rogue = false) {
    const repoRoot = f.roots[key], cwd = linked?.worktree ?? repoRoot;
    const ticket = linked?.doc.id;
    process.chdir(cwd);
    const { gitDir, gitCommonDir } = resolveRepoExecutionPath(undefined, cwd, { allowLinkedWorktreeCwd: true });
    const selection: TicketWorktreeSelectionEvidence | undefined = linked && {
      repoKey: key, repoRoot, ticket: linked.doc.id, worktreeRoot: cwd, gitDir, gitCommonDir, leaseId: linked.lease.leaseId,
      leaseHolder: linked.lease.leaseHolder, branch: linked.doc.linkedBranches[0]!.branch,
      baseSha: linked.doc.linkedBranches[0]!.baseSha, headSha: linked.doc.linkedBranches[0]!.headSha,
    };
    const directory = ensureDeployDir(id), team = rogue ? "rogue-one" : "builder", mode = rogue ? team : "implement";
    emitStartedEvent({ deploymentId: id, runtime: "pi", binary: "ppa", team, mode, repo: cwd, worktreeRoot: cwd, repoRoot,
      ticketId: ticket, ...(rogue ? { rogueOne: true, invocationChannel: "cli" } : {}),
      ...(selection ? { ticketWorktreeSelection: JSON.stringify(selection) } : {}) });
    emitPidEvent({ deploymentId: id, team, pid: process.pid });
    Object.assign(process.env, { PA_DEPLOYMENT_ID: id, PA_DEPLOYMENT_DIR: directory, PA_REPO_KEY: key, PA_REPO_ROOT: repoRoot,
      PA_REPO: cwd, PA_WORKTREE_ROOT: cwd, PA_TEAM: team, PA_MODE: mode, PA_TICKET_ID: ticket ?? "",
      PA_ROGUE_ONE: rogue ? "1" : "", PA_PI_EXECUTION_MODE: "foreground", PI_SESSION_ID: id });
    recordPiReadonlyRoleProcessIdentity(process.env, id, directory, process.pid);
    const context = { mode: "tui", cwd, sessionManager: { getCwd: () => cwd, getSessionId: () => id } };
    return { context, selection };
  }
  return { ...f, launch };
}

function register(module: PiExtensionModule, context: unknown, reason = "startup") {
  const lifecycle = createPiSessionLifecycle(() => {});
  const tools = new Map<string, PiToolDefinition>();
  const handlers: ((event: unknown, raw: unknown) => unknown)[] = [];
  registerPiSessionModules({ registerTool(tool) { tools.set(tool.name, tool); }, setActiveTools() { assert.fail("must never force activation"); },
    on(event: string, handler: (event: unknown, raw: unknown) => unknown) { if (event === "session_start") handlers.push(handler); },
  }, lifecycle, [module]);
  for (const handler of handlers) handler({ reason }, context);
  const execute = (input = {}, raw = context, signal?: AbortSignal) => tools.get(EVIDENCE_WORKSPACE_TOOL)!.execute("fixture-call", input, signal,
    () => assert.fail("must not stream a partial result"), raw);
  return { execute, lifecycle, tools };
}

// Fixture-only delivery witness; production intentionally never supplies one.
const qualifiedFixture = createEvidenceWorkspaceModule({ disclosureCurrent: () => true });

test("separately authenticated Movement-like primaries share the assigned path; file policy is independent", async t => {
  const f = isolated(t);
  for (const [key, id] of [["alpha", "d-396001"], ["beta", "d-396002"]] as const) {
    const { context } = f.launch(key, id);
    const host = register(qualifiedFixture, context);
    assert.equal(authenticatePiEvidenceWorkspaceCaller(context).repoKey, key);
    assert.deepEqual(await host.execute(), available(f.shared));
    for (const input of [{ repo: f.roots.beta }, { path: f.shared }, { ticket: "ALP-1" }, { id: "shared" }, { revision: "latest" }])
      assert.deepEqual(await host.execute(input), unavailable);
    assert.deepEqual(await host.execute({}, { ...context, mode: "json" }), unavailable);
    assert.deepEqual(await host.execute({}, { ...context, cwd: f.dir }), unavailable);
    assert.deepEqual(await host.execute({}, { ...context, sessionManager: { ...context.sessionManager, getSessionId: () => "copied" } }), unavailable);
    assert.deepEqual(await host.execute({}, context, AbortSignal.abort()), unavailable);
    process.env.PA_REPO_ROOT = f.roots.gamma;
    assert.deepEqual(await host.execute(), unavailable);
    process.env.PA_REPO_ROOT = f.roots[key];
    await host.lifecycle.shutdown();
    assert.deepEqual(await host.execute(), unavailable);
  }
  fs.writeFileSync(join(f.shared, "index.md"), "inert fixture", { mode: 0o600 });
  fs.writeFileSync(join(f.shared, ".env"), "INERT=fixture", { mode: 0o600 });
  const source = acquireLocalSourceFile(join(f.shared, "index.md"));
  try { assert.equal(source.bytes.toString(), "inert fixture"); } finally { source.close(); }
  assert.throws(() => acquireLocalSourceFile(join(f.shared, ".env")), /LOCAL_SOURCE_BLOCKED/);
});

test("linked Rogue-One selection rechecks branch HEAD and live lease, never observes the legacy marker", async t => {
  const f = isolated(t);
  const linked = f.linked("alpha", "ALP-1");
  const { context, selection } = f.launch("alpha", "d-396003", linked, true);
  assert.deepEqual({ ...authenticatePiEvidenceWorkspaceCaller(context).selection }, selection);
  let lease = linked.lease;
  const module = createEvidenceWorkspaceModule({ disclosureCurrent: () => true, verify: (scope, deps) =>
    verifyNativeEvidenceWorkspace(scope, { ...deps, treehouse: { selectExisting(root, key, ticket) {
      assert.deepEqual([root, key, ticket], [f.roots.alpha, "alpha", "ALP-1"]);
      return lease;
    } } }) });
  const host = register(module, context), ticketBytes = fs.readFileSync(linked.ticketPath);
  const parent = join(linked.worktree, ".local"), marker = join(parent, "project-workspace.json");
  let probes = 0;
  const ops = ["lstatSync", "statSync", "realpathSync", "openSync", "readFileSync"] as const;
  const original = { ...fs };
  for (const op of ops) (fs as any)[op] = (path: unknown, ...args: unknown[]) => {
    if (typeof path === "string" && path.split("/").some(p => p === ".local" || p === "project-workspace.json")) probes++;
    return (original[op] as (...args: unknown[]) => unknown)(path, ...args);
  };
  syncBuiltinESMExports();
  const verifyNoMarkerAccess = async () => {
    const before = probes;
    assert.deepEqual(await host.execute(), available(f.shared));
    assert.equal(probes, before);
  };
  try {
    await verifyNoMarkerAccess();
    fs.mkdirSync(parent, { mode: 0o700 });
    fs.writeFileSync(marker, "invalid fixture", { mode: 0o000 });
    await verifyNoMarkerAccess();
    fs.chmodSync(parent, 0o600);
    await verifyNoMarkerAccess();
    fs.chmodSync(parent, 0o700);
  } finally {
    for (const op of ops) (fs as any)[op] = original[op];
    syncBuiltinESMExports();
  }
  assert.deepEqual(fs.readFileSync(linked.ticketPath), ticketBytes);
  lease = { ...lease, leaseId: "reissued-lease" };
  assert.deepEqual(await host.execute(), unavailable);
  lease = linked.lease;
  assert.deepEqual(await host.execute(), available(f.shared));
  f.git(linked.worktree, "commit", "--allow-empty", "-m", "move HEAD");
  assert.deepEqual(await host.execute(), unavailable);
});

test("production capture gate, explicit omission, unassigned checkout and changed config fail closed", async t => {
  const f = isolated(t);
  const { context } = f.launch("alpha", "d-396004");
  assert.deepEqual(await register(registerEvidenceWorkspaceModule, context).execute(), unavailable);
  const host = register(qualifiedFixture, context);
  assert.deepEqual(await host.execute(), available(f.shared));
  assert.deepEqual(await register(qualifiedFixture, context, "reload").execute(), unavailable);
  let checks = 0;
  const revoked = register(createEvidenceWorkspaceModule({ disclosureCurrent: () => ++checks === 1 }), context);
  assert.deepEqual(await revoked.execute(), unavailable);
  const denied = createEvidenceWorkspaceModule({ disclosureCurrent: () => { throw new Error(f.shared); }, verify: () => assert.fail("not admitted") });
  assert.deepEqual(await register(denied, context).execute(), unavailable);
  f.git(f.central, "commit", "--allow-empty", "-m", "change committed config selection");
  assert.deepEqual(await host.execute(), unavailable);
  const unassigned = f.launch("delta", "d-396005");
  assert.deepEqual(await register(qualifiedFixture, unassigned.context).execute(), unavailable);
  process.env.PA_PI_EXECUTION_MODE = "background";
  assert.equal(register(registerEvidenceWorkspaceModule, unassigned.context).tools.size, 0);
});

test("same native lookup does not fall back to a configured and usable locator", async t => {
  const f = isolated(t, "locator");
  const { context } = f.launch("alpha", "d-396006");
  assert.equal(observeWorkspaceConfig().workspaces.get("shared"), "private-canary");
  assert.deepEqual(await register(qualifiedFixture, context).execute(), unavailable);
});
