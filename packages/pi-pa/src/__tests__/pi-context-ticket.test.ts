import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, symlinkSync, linkSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TicketStore, appendRegistryEvent, closeDb, associateDeploymentTicket, queryReadonlyDeploymentEvents } from "@pa-platform/pa-core";
import { ContextTicketReader } from "../pi-extension/context-ticket.js";
import { initialContextSnapshot, collectContext } from "../pi-extension/context-state.js";
import { contextText } from "../pi-extension/context-text.js";
import { ContextNativeReader, type ContextTicketSummary } from "../pi-extension/context-reader.js";

const summary = (id: string): ContextTicketSummary => ({ id, project: "example", title: id, status: "idea", priority: "medium", assignee: "", summary: "", description: "" });
const tick = () => new Promise(resolve => setImmediate(resolve));
function snapshot(id?: string) {
  const s = initialContextSnapshot({ cwd: "/repo" }, { env: { PA_DEPLOYMENT_ID: "d-test" } });
  s.deployment = { ...s.deployment, project: "example", ticket: id, projectionAvailable: true };
  return s;
}

test("exact summary reads are bounded, no-follow, no-alias and do not initialize or mutate storage", () => {
  const root = mkdtempSync(join(tmpdir(), "context-summary-"));
  try {
    const missing = join(root, "absent");
    assert.throws(() => TicketStore.readSummary("example", "EX-001", missing));
    assert.equal(existsSync(missing), false);
    const ticket = { ...summary("EX-001"), comments: [{ content: "never projected" }], doc_refs: [{ path: "never opened" }] };
    const file = join(root, "EX-001.json");
    const bytes = JSON.stringify(ticket);
    writeFileSync(file, bytes);
    assert.deepEqual(TicketStore.readSummary("example", "EX-001", root), summary("EX-001"));
    assert.equal(TicketStore.readSummary("other", "EX-001", root), undefined);
    writeFileSync(join(root, "EX-002.json"), JSON.stringify({ _alias: true, movedTo: "EX-001" }));
    assert.equal(TicketStore.readSummary("example", "EX-002", root), undefined);
    symlinkSync(file, join(root, "EX-003.json"));
    assert.throws(() => TicketStore.readSummary("example", "EX-003", root));
    linkSync(file, join(root, "EX-004.json"));
    assert.throws(() => TicketStore.readSummary("example", "EX-004", root));
    writeFileSync(join(root, "EX-005.json"), "x".repeat(1024 * 1024 + 1));
    assert.throws(() => TicketStore.readSummary("example", "EX-005", root));
    assert.deepEqual(readdirSync(root).sort(), ["EX-001.json", "EX-002.json", "EX-003.json", "EX-004.json", "EX-005.json"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("projection distinguishes verified none and unavailable; never falls back to launch", async () => {
  const env = { PA_DEPLOYMENT_ID: "d-test", PA_TICKET_ID: "EX-001" };
  const initial = initialContextSnapshot({ cwd: "/repo" }, { env });
  assert.equal(initial.deployment.ticket, undefined);
  const observed = await collectContext(initial, { cwd: "/repo" }, { env, gitLookup: async () => ({ available: false }), deploymentLookup: async () => ({ ticket: "EX-002", objective: "effective\nobjective" }) });
  const lost = await collectContext(observed, { cwd: "/repo" }, { env, gitLookup: async () => ({ available: false }), deploymentLookup: async () => { throw new Error("private"); } });
  assert.equal(lost.deployment.ticket, undefined);
  assert.equal(lost.deployment.projectionAvailable, false);
  assert.equal(lost.deployment.lastVerifiedTicket, "EX-002");
  assert.equal(lost.deployment.launchTicket, "EX-001");
  assert.equal(lost.deployment.objective, "effective\nobjective");
  const none = await collectContext(lost, { cwd: "/repo" }, { env, gitLookup: async () => ({ available: false }), deploymentLookup: async () => ({}) });
  assert.equal(none.deployment.projectionAvailable, true);
  assert.equal(none.deployment.ticket, undefined);
});

test("A→B→A and overlapping same-ID retries reject obsolete bodies with one in-flight read", async () => {
  const releases: Array<(value: ContextTicketSummary) => void> = [];
  let calls = 0;
  const reader = new ContextTicketReader(async () => { calls++; return await new Promise(resolve => releases.push(resolve)); }, () => {});
  reader.observe(snapshot("EX-001")); reader.setOpen(true); await tick();
  reader.observe(snapshot("EX-002")); reader.observe(snapshot("EX-001"));
  reader.retry(); reader.retry();
  assert.equal(calls, 1);
  releases[0]!(summary("EX-001")); await tick(); await tick();
  assert.equal(reader.state.status, "loading");
  assert.equal(calls, 2);
  releases[1]!(summary("EX-001")); await tick();
  assert.equal(reader.state.status, "ready");
  reader.retry(); await tick(); reader.setOpen(false);
  releases[2]!(summary("EX-001")); await tick();
  assert.notEqual(reader.state.status, "ready");
});

test("verification loss withholds bodies; same-ticket retry recovers after timeout without reassociation", async () => {
  let slow = true;
  const reader = new ContextTicketReader(async () => { if (slow) await new Promise(resolve => setTimeout(resolve, 15)); return summary("EX-001"); }, () => {}, () => 42, 3);
  reader.observe(snapshot("EX-001")); reader.setOpen(true);
  await new Promise(resolve => setTimeout(resolve, 6));
  assert.equal(reader.state.status, "unavailable");
  slow = false; reader.retry();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(reader.state.status, "ready");
  const lost = snapshot("EX-001"); lost.deployment.projectionAvailable = false;
  reader.observe(lost);
  assert.deepEqual(reader.state, { status: "withheld" });
  reader.observe(snapshot()); assert.deepEqual(reader.state, { status: "none" });
});

test("literal text disables terminal/bidi controls and explicitly truncates over-budget content", () => {
  assert.equal(contextText("a\r\nb\t\x1b]8;\x07\u202ec"), "a\nb    ?]8;??c");
  assert.equal(contextText("abcdTAIL", 4), "abcd\n[truncated]");
});

const fixtureModule = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;

test("native diagnostics distinguish startup, registry deadline, worker exit and unusable protocol", async () => {
  const request = { kind: "deployment", deploymentId: "d-test", cwd: "/repo" } as const;
  const stall = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);";
  for (const [stage, source] of [
    ["startup", stall],
    ["registry", `export function observeContextDeployment(_request, enter) { enter("registry"); ${stall} }`],
  ] as const) {
    const reader = new ContextNativeReader({ moduleUrl: fixtureModule(source), deadlineMs: 500 });
    const pending = reader.readResult(request);
    assert.deepEqual(await reader.readResult(request), { ok: false, reason: "busy", elapsedMs: 0 });
    const result = await pending;
    assert.equal(result.ok, false);
    if (!result.ok && result.reason === "deadline") {
      assert.equal(result.stage, stage);
      assert.ok(result.elapsedMs >= 490);
    } else assert.fail(JSON.stringify(result));
    assert.deepEqual(await reader.readResult(request), { ok: false, reason: "busy", elapsedMs: 0 }, "keep slot until the child closes");
  }
  const cancelled = new ContextNativeReader({ moduleUrl: fixtureModule(stall) });
  const pending = cancelled.readResult(request);
  cancelled.abort();
  assert.match(JSON.stringify(await pending), /"reason":"cancelled"/);
  assert.deepEqual(await cancelled.readResult(request), { ok: false, reason: "busy", elapsedMs: 0 });

  for (const [source, reason] of [
    ['throw new Error("private startup failure")', "worker"],
    ['process.stdout.write(\'{"ok":false,"reason":"private protocol text"}\'); process.exit(0);', "worker-output"],
    ['process.stdout.write(\'{"ok":true,"value":{}}\'); process.exit(0);', "worker-output"],
  ]) {
    const result = await new ContextNativeReader({ moduleUrl: fixtureModule(source!) }).readResult(request);
    assert.equal(!result.ok && result.reason, reason);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

async function withNativeFixture(run: (root: string, request: { deploymentId: string; cwd: string }) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "context-native-"));
  const keys = ["PA_REGISTRY_DB", "PA_PLATFORM_CONFIG", "PA_AI_USAGE_HOME"] as const;
  const prior = keys.map(key => process.env[key]);
  closeDb();
  try {
    process.env.PA_REGISTRY_DB = join(root, "registry.db");
    process.env.PA_PLATFORM_CONFIG = join(root, "config");
    process.env.PA_AI_USAGE_HOME = join(root, "usage");
    mkdirSync(join(root, "config")); mkdirSync(join(root, "usage", "tickets"), { recursive: true });
    writeFileSync(join(root, "config", "config.yaml"), `repos:\n  example:\n    path: ${root}\n    prefix: EX\n`);
    for (const id of ["EX-001", "EX-002"]) writeFileSync(join(root, "usage", "tickets", `${id}.json`), JSON.stringify(summary(id)));
    const request = { deploymentId: "d-context-native", cwd: root };
    appendRegistryEvent({ deployment_id: request.deploymentId, team: "requirements", mode: "analyze", event: "started", timestamp: "2026-11-28T00:00:00Z", repo_root: root, repo: root, worktree_root: root, ticket_id: "EX-001", objective: "launch\nOBJECTIVE-TAIL" });
    await run(root, request);
  } finally {
    closeDb();
    keys.forEach((key, i) => { if (prior[i] === undefined) delete process.env[key]; else process.env[key] = prior[i]; });
    rmSync(root, { recursive: true, force: true });
  }
}

test("actual isolated native reader: immutable launch, exact live association and zero viewing writes", async () => {
  await withNativeFixture(async (root, request) => {
    const start = queryReadonlyDeploymentEvents(request.deploymentId, true)[0];
    const reader = new ContextNativeReader();
    let projection = await reader.readResult({ ...request, kind: "deployment" });
    assert.ok(projection.ok);
    assert.equal(projection.value.ticket, "EX-001"); assert.equal(projection.value.objective, "launch\nOBJECTIVE-TAIL");
    associateDeploymentTicket({ deploymentId: request.deploymentId, ticketId: "EX-002", expectedTicketId: "EX-001", actor: "operator", reason: "synthetic test association" });
    const before = queryReadonlyDeploymentEvents(request.deploymentId, true);
    const identityFailure = await reader.readResult({ ...request, cwd: join(root, "other"), kind: "deployment" });
    assert.equal(!identityFailure.ok && identityFailure.reason, "identity");
    const registryPath = process.env.PA_REGISTRY_DB;
    process.env.PA_REGISTRY_DB = join(root, "missing.db");
    const registryFailure = await reader.readResult({ ...request, kind: "deployment" });
    process.env.PA_REGISTRY_DB = registryPath;
    assert.equal(!registryFailure.ok && registryFailure.reason, "registry");
    assert.equal(existsSync(join(root, "missing.db")), false);
    const ticketBefore = readFileSync(join(root, "usage", "tickets", "EX-002.json"), "utf8");
    projection = await reader.readResult({ ...request, kind: "deployment" });
    assert.ok(projection.ok);
    assert.equal(projection.value.ticket, "EX-002");
    for (const binding of [{ project: "example", ticket: "EX-001" }, { project: "foreign", ticket: "EX-002" }]) {
      const result = await reader.readResult({ ...request, ...binding, kind: "ticket" });
      assert.equal(!result.ok && result.reason, "identity");
    }
    const ticket = await reader.readResult({ ...request, kind: "ticket", project: "example", ticket: "EX-002" });
    assert.ok(ticket.ok);
    assert.equal(ticket.value.id, "EX-002");
    assert.deepEqual(queryReadonlyDeploymentEvents(request.deploymentId, true), before);
    assert.deepEqual(before[0], start);
    assert.equal(readFileSync(join(root, "usage", "tickets", "EX-002.json"), "utf8"), ticketBefore);
  });
});

test("isolated description save: timestamp both native read lanes before, across and after the save", async t => {
  await withNativeFixture(async (root, request) => {
    const deploymentReader = new ContextNativeReader(), ticketReader = new ContextNativeReader();
    const registryBefore = queryReadonlyDeploymentEvents(request.deploymentId, true);
    const sample = async () => {
      const observe = async <T>(read: () => Promise<T>) => {
        const startedAt = Date.now();
        const result = await read();
        return { startedAt, completedAt: Date.now(), result };
      };
      const [deployment, ticket] = await Promise.all([
        observe(() => deploymentReader.readResult({ ...request, kind: "deployment" })),
        observe(() => ticketReader.readResult({ ...request, kind: "ticket", project: "example", ticket: "EX-001" })),
      ]);
      return { deployment, ticket };
    };

    const before = await sample();
    const writer = spawn(process.execPath, ["--input-type=module", "-e", `
      const { TicketStore } = await import(process.argv[1]);
      const store = new TicketStore(process.argv[2]);
      process.once("message", () => {
        const startedAt = Date.now();
        const ticket = store.update("EX-001", { description: "saved fixture description" }, "fixture-writer");
        process.send({ startedAt, completedAt: Date.now(), description: ticket.description }, () => process.disconnect());
      });
      process.send("ready");
    `, import.meta.resolve("@pa-platform/pa-core"), join(root, "usage", "tickets")], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const closed = once(writer, "close");
    try {
      const [ready] = await once(writer, "message", { signal: AbortSignal.timeout(5_000) });
      assert.equal(ready, "ready");
      const saveDone = once(writer, "message", { signal: AbortSignal.timeout(5_000) });
      const sampling = sample();
      writer.send("save");
      const [across, [saved]] = await Promise.all([sampling, saveDone]);
      assert.equal(saved.description, "saved fixture description");
      assert.equal((await closed)[0], 0);
      const after = await sample();
      assert.ok(before.deployment.completedAt <= saved.startedAt && before.ticket.completedAt <= saved.startedAt);
      assert.ok(after.deployment.startedAt >= saved.completedAt && after.ticket.startedAt >= saved.completedAt);
      assert.ok(Object.values(across).some(read => read.startedAt <= saved.completedAt && read.completedAt >= saved.startedAt),
        "an actual native read request window must overlap the save");
      const outcomes = [before, across, after].map(sample => Object.fromEntries(Object.entries(sample).map(([lane, read]) => {
        const { startedAt, completedAt, result } = read;
        return [lane, { startedAt, completedAt, ...(result.ok ? { outcome: "verified", elapsedMs: result.elapsedMs } : result) }];
      })));
      t.diagnostic(JSON.stringify({ save: { startedAt: saved.startedAt, completedAt: saved.completedAt }, before: outcomes[0], across: outcomes[1], after: outcomes[2] }));
      for (const { result } of [before.deployment, across.deployment, after.deployment]) {
        assert.ok(result.ok, JSON.stringify(result));
        assert.equal(result.value.ticket, "EX-001");
      }
      assert.ok(before.ticket.result.ok);
      assert.equal(before.ticket.result.value.description, "");
      if (across.ticket.result.ok) assert.ok(["", "saved fixture description"].includes(across.ticket.result.value.description));
      assert.ok(after.ticket.result.ok);
      assert.equal(after.ticket.result.value.description, "saved fixture description");
      assert.deepEqual(queryReadonlyDeploymentEvents(request.deploymentId, true), registryBefore);
    } finally {
      if (writer.exitCode === null && writer.signalCode === null) writer.kill("SIGKILL");
      await closed;
      deploymentReader.abort();
      ticketReader.abort();
    }
  });
});
