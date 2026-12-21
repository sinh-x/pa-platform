import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getBulletinsDir, serializeBulletin, workflowDigest } from "@pa-platform/pa-core";
import { createManagerReportOwner, ManagerReportError } from "../builder-manager-report.js";
import { inspectManagerBulletins, readManagerSource } from "../builder-manager-ordinary.js";
import { ManagerShellError, runManagerShell } from "../builder-manager-shell.js";
import type { ManagerCaller } from "../builder-manager.js";
import registerBuilderManager from "../pi-extension/builder-manager.js";
import type { PiRuntime, PiToolDefinition } from "../pi-extension/index.js";
import { createBuilderCoordinationReads } from "../pi-extension/builder-coordination-reads.js";
import type { DeploymentStatus } from "@pa-platform/pa-core";

async function fixture(run: (f: { home: string; dir: string; caller: ManagerCaller; revoke(): void }) => unknown) {
  const env = { ...process.env }, home = realpathSync(mkdtempSync(join(tmpdir(), "pa-manager-ordinary-")));
  const id = "d-aaaaaa", dir = join(home, "deployments", id), repo = join(home, "repo");
  mkdirSync(dir, { recursive: true, mode: 0o700 }); mkdirSync(repo, { mode: 0o700 });
  Object.assign(process.env, { PA_AI_USAGE_HOME: home, PA_DEPLOYMENT_ID: id, PA_DEPLOYMENT_DIR: dir });
  let live = true;
  const caller = { actor: { deploymentId: id }, key: { repoRoot: repo }, generation: "current", owner: { assertCurrent() { if (!live) throw new Error(); } } } as unknown as ManagerCaller;
  try { await run({ home, dir, caller, revoke() { live = false; } }); }
  finally { process.env = env; rmSync(home, { recursive: true, force: true }); }
}
const html = "<!doctype html><html><head><title>Fixture</title></head><body><p>Initial report</p></body></html>";
const reportError = (outcome: ManagerReportError["outcome"]) => (error: unknown) => error instanceof ManagerReportError && error.outcome === outcome;

test("one physical report is created, read, edited and verified; conflicts preserve bytes", () => fixture(({ dir, caller, revoke }) => {
  const owner = createManagerReportOwner(), path = join(dir, "artifacts/reports/builder-manager-session.html");
  try {
    assert.throws(() => owner.access(caller, { kind: "create", content: html.replace("<p>", "<p data-x='unsafe'>") }), reportError("unavailable"));
    const original = owner.access(caller, { kind: "create", content: html });
    assert.equal(original.executionAdmitted, false);
    assert.equal(original.sha256, workflowDigest(html));
    assert.equal(readFileSync(path, "utf8"), html);
    assert.equal(owner.access(caller, { kind: "read" }).content, html);
    assert.throws(() => createManagerReportOwner().access(caller, { kind: "create", content: html }), reportError("conflict"));
    assert.throws(() => owner.access(caller, { kind: "edit", expectedSha256: original.sha256, oldText: "missing", newText: "changed" }), reportError("conflict"));
    const edit = { kind: "edit" as const, expectedSha256: original.sha256, oldText: "Initial", newText: "Updated" };
    owner.access(caller, edit); // simulate a lost response: exact readback, not another write
    const current = owner.access(caller, { kind: "read" });
    assert.equal(current.content, html.replace("Initial", "Updated"));
    assert.equal(current.sha256, workflowDigest(readFileSync(path)));
    assert.throws(() => owner.access(caller, edit), reportError("conflict"));
    assert.equal(workflowDigest(readFileSync(path)), current.sha256);
    revoke();
    assert.throws(() => owner.access(caller, { kind: "read" }), reportError("unavailable"));
  } finally { owner.close(); }
}));

test("wrong producer, redirected report directory and same-byte replacement cannot redirect edits", () => fixture(({ home, dir, caller }) => {
  const owner = createManagerReportOwner(), path = join(dir, "artifacts/reports/builder-manager-session.html"), outside = join(home, "outside");
  try {
    mkdirSync(outside, { mode: 0o700 });
    mkdirSync(join(dir, "artifacts"), { mode: 0o700 });
    symlinkSync(outside, join(dir, "artifacts/reports"));
    assert.throws(() => owner.access(caller, { kind: "create", content: html }), reportError("unavailable"));
    unlinkSync(join(dir, "artifacts/reports"));
    const saved = owner.access(caller, { kind: "create", content: html });
    const other = { ...caller, actor: { ...caller.actor, deploymentId: "d-bbbbbb" } };
    assert.throws(() => owner.access(other, { kind: "read" }), reportError("unavailable"));
    const edit = { kind: "edit" as const, expectedSha256: saved.sha256, oldText: "Initial", newText: "Updated" };
    const substitute = join(outside, "substitute.html");
    linkSync(path, substitute);
    assert.throws(() => owner.access(caller, edit), reportError("unavailable"));
    assert.equal(readFileSync(substitute, "utf8"), html);
    unlinkSync(substitute);
    renameSync(path, substitute);
    writeFileSync(path, html, { mode: 0o600 });
    assert.throws(() => owner.access(caller, edit), reportError("unavailable"));
    assert.equal(readFileSync(substitute, "utf8"), html);
    assert.equal(readFileSync(path, "utf8"), html);
  } finally { owner.close(); }
}));

test("selected factory guards actual calls and distinguishes a clear, blocked and unverified bulletin", () => fixture(async ({ caller, home }) => {
  const handlers = new Map<string, Function>(), tools = new Map<string, PiToolDefinition>();
  let active: string[] = [], trusted = false, omitted = "question", ambientBash = false;
  registerBuilderManager({ on: (event: string, handler: Function) => handlers.set(event, handler),
    registerTool: (tool: PiToolDefinition) => tools.set(tool.name, tool), getAllTools: () => [...tools.values()].filter(tool => tool.name !== omitted)
      .map(tool => ambientBash && tool.name === "bash" ? { name: "bash", description: "ambient Pi shell" } : tool),
    setActiveTools: names => { active = names; }, getActiveTools: () => active,
  } as PiRuntime, () => { if (!trusted) throw new Error(); return caller; });
  let answer: unknown = null;
  const context = { mode: "tui", ui: { async custom() { return answer; } } };
  const call = (name: string, input: Record<string, unknown>) => tools.get(name)!.execute("fixture", input, undefined, undefined, context);
  const list = { action: "list" }, ask = { question: "Continue planning?", options: [{ label: "Draft only" }] };
  handlers.get("session_start")!({}, context);
  assert.deepEqual(active, []);
  assert.equal((await call("todo", list)).isError, true);
  trusted = true;
  handlers.get("session_start")!({}, context);
  assert.deepEqual(active, ["pa_builder_manager", "pa_bulletin", "todo", "pa_ticket", "pa_ticket_report", "read", "write", "edit", "bash", "pa_registry", "pa_status", "pa_template"]);
  assert.equal((await call("question", ask)).isError, true);
  assert.match((await call("pa_bulletin", list)).content[0]!.text, /not a clear result/);
  const activeDir = join(getBulletinsDir(), "active"), record = join(activeDir, "fixture.md");
  mkdirSync(activeDir, { recursive: true });
  assert.equal(JSON.parse((await call("pa_bulletin", list)).content[0]!.text).outcome, "clear");
  const delegate = { action: "delegate", decisionId: "decision", phaseId: "phase", requestId: "original", runId: "run", subjectSha256: "a".repeat(64) };
  const refused = await call("pa_builder_manager", delegate);
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]!.text, /^Delegated Builder phase not started.*No new writer hold[\s\S]*unavailable on system Pi/);
  writeFileSync(record, serializeBulletin({ id: "B-001", status: "active", title: "Wait for owner", block: "all", except: [], created: "2026-12-09", body: "Pending verification" }));
  assert.deepEqual(JSON.parse((await call("pa_bulletin", list)).content[0]!.text).blockers, ["B-001"]);
  assert.match((await call("pa_builder_manager", delegate)).content[0]!.text, /B-001/);
  assert.match((await call("pa_builder_manager", { action: "commit" })).content[0]!.text, /B-001/);
  assert.equal((await call("pa_builder_manager", { action: "report-create", content: html })).isError, undefined);
  writeFileSync(record, "malformed");
  assert.equal(inspectManagerBulletins().outcome, "unavailable");
  writeFileSync(join(caller.key.repoRoot, "README.md"), "bounded fixture\n");
  writeFileSync(join(home, "outside.md"), "not in scope\n");
  symlinkSync(join(home, "outside.md"), join(caller.key.repoRoot, "alias.md"));
  assert.equal(readManagerSource(caller, "README.md").content, "bounded fixture\n");
  assert.throws(() => readManagerSource(caller, "alias.md"));
  assert.throws(() => readManagerSource(caller, "../outside.md"));
  const location = "artifacts/ordinary/notes/coordination.md";
  const created = await call("write", { path: location, content: "Phase is blocked.\n" });
  const expectedSha256 = JSON.parse(created.content[0]!.text).sha256;
  assert.equal(expectedSha256, workflowDigest("Phase is blocked.\n"));
  assert.equal((await call("edit", { path: location, expectedSha256, oldText: "blocked", newText: "not admitted" })).isError, undefined);
  assert.equal(JSON.parse((await call("read", { path: location })).content[0]!.text).content, "Phase is not admitted.\n");
  assert.equal((await call("write", { path: location, content: "collision" })).isError, true);
  assert.equal((await call("write", { path: "README.md", content: "must not write" })).isError, true);
  assert.equal((await call("write", { path: "artifacts/reports/../plans/native.md", content: "must not write" })).isError, true);
  assert.equal((await call("write", { path: "artifacts/reports/builder-manager-session.html", content: html })).isError, true);
  assert.equal(readFileSync(join(caller.key.repoRoot, "README.md"), "utf8"), "bounded fixture\n");
  assert.equal(readFileSync(join(home, "outside.md"), "utf8"), "not in scope\n");
  omitted = ""; ambientBash = true;
  handlers.get("session_start")!({}, context);
  assert.equal(active.includes("bash"), false, "a same-name ambient tool is not the scoped replacement");
  assert.equal((await call("bash", { command: "printf not-admitted" })).isError, true);
  assert.equal((await call("question", ask)).details.outcome, "cancelled");
  answer = { selectedOptions: ["Draft only"], answers: ["Draft only"], customInput: null };
  assert.equal((await call("question", ask)).details.outcome, "answered");
  await call("todo", { action: "add", text: "Read before drafting" });
  await call("todo", { action: "start", id: 1 });
  assert.equal(((await call("todo", list)).details.tasks as { status: string }[])[0]!.status, "in_progress");
  handlers.get("session_shutdown")!({}, context);
  assert.equal((await call("todo", list)).isError, true);
}));

test("foreground Manager keeps the ordinary Pi profile without changing native admission", () => fixture(async ({ caller }) => {
  const handlers = new Map<string, Function>(), tools = new Map<string, PiToolDefinition>();
  const selected = ["bash", "read", "herdr_pane", "web_enable", "codex_generate_image", "pa_bulletin", "pa_builder_manager"];
  let active = [...selected], trusted = false;
  const pi = { on: (event: string, handler: Function) => handlers.set(event, handler), registerTool: (tool: PiToolDefinition) => tools.set(tool.name, tool),
    getActiveTools: () => active, getAllTools: () => [...tools.values()], setActiveTools: (names: string[]) => { active = names; } } as PiRuntime;
  registerBuilderManager(pi, () => { if (!trusted) throw new Error(); return caller; }, undefined, true);
  assert.deepEqual([...tools], [["pa_builder_manager", tools.get("pa_builder_manager")]], "native layer must not replace ordinary/profile definitions");
  handlers.get("session_start")!({}, {});
  assert.deepEqual(active, []);
  assert.equal(handlers.get("tool_call")!({ toolName: "herdr_pane" }).block, true);
  trusted = true; active = selected.filter(name => name !== "web_enable");
  handlers.get("session_start")!({}, {});
  assert.deepEqual(active, selected.filter(name => name !== "web_enable"), "Pi settings keep their explicit omissions");
  assert.equal(handlers.get("tool_call")!({ toolName: "bash" }), undefined);
  assert.equal(handlers.get("user_bash")!(), undefined);
  assert.deepEqual(handlers.get("session_before_switch")!(), { cancel: true });
  const commit = await tools.get("pa_builder_manager")!.execute("fixture", { action: "commit" }, undefined, undefined, {});
  assert.equal(commit.isError, true, "ordinary profile does not admit native phase effects");
  handlers.get("session_shutdown")!({}, {});
  assert.equal(handlers.get("tool_call")!({ toolName: "herdr_pane" }).block, true);
}));

test("Manager's PA registry projection returns only current-project metadata", () => fixture(async ({ caller, revoke }) => {
  const own = { deploy_id: "d-aaaaaa", repo_root: caller.key.repoRoot, status: "running", team: "builder", mode: "manager", objective: "Not part of the projection" } as DeploymentStatus;
  const foreign = { ...own, deploy_id: "d-bbbbbb", repo_root: "/foreign" };
  const [registry, status, template] = createBuilderCoordinationReads(() => caller, {
    list: existingOnly => { assert.equal(existingOnly, true); return [foreign, own]; },
    status: (id, existingOnly) => { assert.equal(existingOnly, true); return id === own.deploy_id ? own : foreign; },
  });
  assert.equal(template?.name, "pa_template");
  const result = await registry!.execute("fixture", { action: "list" }, undefined, undefined, {});
  assert.deepEqual(JSON.parse(result.content[0]!.text).deployments.map((row: { deploymentId: string }) => row.deploymentId), [own.deploy_id]);
  assert.doesNotMatch(result.content[0]!.text, /objective|repo_root|projection/);
  assert.equal((await status!.execute("fixture", { id: foreign.deploy_id }, undefined, undefined, {})).isError, true);
  revoke();
  assert.equal((await status!.execute("fixture", { id: own.deploy_id }, undefined, undefined, {})).isError, true);
}));

test("Manager Bash uses real namespace scratch and admits only screened, readonly source copies", t => fixture(async ({ caller, home }) => {
  const source = join(caller.key.repoRoot, "README.md");
  writeFileSync(source, "canonical sentinel\n");
  writeFileSync(join(home, "outside.md"), "outside sentinel\n");
  symlinkSync(join(home, "outside.md"), join(caller.key.repoRoot, "alias.md"));
  await assert.rejects(runManagerShell(caller, { command: "printf denied", paths: ["alias.md"] }), error => error instanceof ManagerShellError && error.causeKind === "scope");
  let initial;
  try { initial = await runManagerShell(caller, { command: "cat README.md", paths: ["README.md"] }); }
  catch (error) {
    if (!(error instanceof ManagerShellError) || error.causeKind !== "runtime" || process.env.PAP402_REQUIRE_SHELL === "1") throw error;
    t.skip("Packaged Linux bubblewrap or namespace support is unavailable; no ambient fallback"); return;
  }
  assert.equal(initial.output, "canonical sentinel\n");
  assert.equal(initial.executionAdmitted, false);
  await assert.rejects(runManagerShell(caller, { command: "printf changed > README.md", paths: ["README.md"] }),
    error => error instanceof ManagerShellError && error.causeKind === "scope");
  const copiedReadOnly = await runManagerShell(caller, { command: "test ! -w README.md", paths: ["README.md"] });
  assert.equal(copiedReadOnly.exitCode, 0);
  assert.equal(readFileSync(source, "utf8"), "canonical sentinel\n");
  const scratch = await runManagerShell(caller, { command: "printf scratch > /tmp/pa-local-note; cat /tmp/pa-local-note" });
  assert.equal(scratch.output, "scratch");
  const fresh = await runManagerShell(caller, { command: "test ! -e /tmp/pa-local-note" });
  assert.equal(fresh.exitCode, 0);
}));
