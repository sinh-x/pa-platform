import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { closeDb, emitStartedEvent, emitPidEvent, ensureDeployDir, MODE_CAPABILITY_SESSION, createModeCapabilityBinding, parseModeCapabilityPolicy, TicketStore, emitCompletedEvent } from "@pa-platform/pa-core";
import { recordPiProcessIdentity } from "../process-identity.js";
import { authenticatePiDocumentCaller } from "../document-session.js";
import { createTicketStatusTool } from "../pi-extension/ticket-status-tool.js";
import { runTicketStatusCommand } from "../ticket-status.js";

test("local PPA uses CAS without a deployment owner; retained native and OPA keep their existing preconditions", async () => {
  const env = { ...process.env }, cwd = process.cwd(), root = mkdtempSync(join(tmpdir(), "status-native-")); closeDb();
  const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
  try {
    const repo = join(root, "repo"), usage = join(root, "usage"), config = join(root, "config");
    for (const path of [repo, usage, config]) mkdirSync(path);
    for (const key of Object.keys(process.env)) if (/^(PA_|PI_)/.test(key)) delete process.env[key];
    Object.assign(process.env, { PA_AI_USAGE_HOME: usage, PA_PLATFORM_CONFIG: config, PA_REGISTRY_DB: join(root, "registry.db") });
    execFileSync("git", ["init", "-b", "develop"], { cwd: repo, stdio: "pipe" });
    writeFileSync(join(config, "config.yaml"), `repos:\n example:\n  path: ${repo}\n  prefix: EX\n`);
    process.chdir(repo);
    const context = { cwd: repo, mode: "tui" as const, sessionManager: { getSessionId: () => "source-status-not-human" } };
    const id = "d-292101", directory = ensureDeployDir(id);
    const binding = createModeCapabilityBinding("a".repeat(40), Buffer.from("source fixture"), parseModeCapabilityPolicy({ version: "pa-mode-capabilities/v1", allow: ["ticket.status", "ordinary.bash"] }));
    emitStartedEvent({ deploymentId: id, team: "requirements", mode: "analyze", runtime: "pi", binary: "ppa", repo, repoRoot: repo, worktreeRoot: repo, note: MODE_CAPABILITY_SESSION, modeCapabilityBinding: JSON.stringify(binding) });
    emitPidEvent({ deploymentId: id, team: "requirements", pid: process.pid }); assert.ok(recordPiProcessIdentity(id, directory, process.pid));
    Object.assign(process.env, { PA_DEPLOYMENT_ID: id, PA_DEPLOYMENT_DIR: directory, PA_TEAM: "requirements", PA_MODE: "analyze", PA_REPO: repo, PA_WORKTREE_ROOT: repo, PA_PI_EXECUTION_MODE: "foreground" });
    const store = new TicketStore(), create = () => store.create({ project: "example", title: "Status fixture", summary: "", description: "", type: "feature", priority: "medium", estimate: "M", status: "idea", assignee: "sinh", from: "", to: "", tags: [], blockedBy: [], comments: [], doc_refs: [] });
    const native = createTicketStatusTool(authenticatePiDocumentCaller(context).identitySha256);
    const call = async (request: unknown) => {
      const result = await native.execute("source", { request: JSON.stringify(request) }, undefined, undefined, context);
      return result;
    };
    const cliCall = (request: unknown) => spawnSync(process.execPath, [`--import=${import.meta.resolve("tsx")}`, cli, "ticket-status", "--request", JSON.stringify(request)], { cwd: repo, env: process.env, encoding: "utf8" });
    for (const first of ["native", "cli"] as const) {
      const ticket = create(), inspect = { schemaVersion: "pa-ticket-status/v1", action: "inspect", project: "example", ticket: ticket.id };
      const read = await call(inspect); assert.notEqual(read.isError, true, read.content[0].text);
      const inspected = JSON.parse(read.content[0].text);
      const cancel = create();
      const legacy = spawnSync(process.execPath, [`--import=${import.meta.resolve("tsx")}`, cli, "ticket", "delete", cancel.id], { cwd: repo, env: process.env, encoding: "utf8" });
      assert.equal(legacy.status, 0, legacy.stderr); assert.equal(legacy.stderr, "");
      assert.match(legacy.stdout, /Deleted \(soft\):/); assert.equal(store.get(cancel.id)!.status, "cancelled");
      const administrative = spawnSync(process.execPath, [`--import=${import.meta.resolve("tsx")}`, cli, "ticket", "update", ticket.id, "--status", "idea", "--summary", "Administrative update"], { cwd: repo, env: process.env, encoding: "utf8" });
      assert.equal(administrative.status, 0, administrative.stderr);
      assert.equal(store.get(ticket.id)!.summary, "Administrative update");
      const refreshed = JSON.parse((await call(inspect)).content[0].text);
      assert.notEqual(refreshed.version, inspected.version, "generic administration participates in the native version fence");
      const request = { ...inspect, action: "set", requestId: `${first}-first`, expectedVersion: refreshed.version, status: "requirement-review" };
      const result = first === "native" ? await call(request) : cliCall(request);
      if (first === "native") assert.notEqual((result as any).isError, true, JSON.stringify(result));
      else assert.equal((result as any).status, 0, (result as any).stderr);
      assert.equal(store.get(ticket.id)!.status, "requirement-review");
      const audit = store.readAudit(), replay = cliCall(request); assert.equal(replay.status, 0, replay.stderr);
      assert.equal(JSON.parse(replay.stdout).reusedIntent, true); assert.deepEqual(store.readAudit(), audit);
      const stale = await call({ ...request, requestId: `${first}-stale` }); assert.equal(stale.details.code, "TICKET_STATUS_STALE");
      const changed = cliCall({ ...request, status: "done" }); assert.equal(changed.status, 1); assert.match(changed.stderr, /TICKET_STATUS_CONFLICT/);
      const foreign = await call({ ...inspect, project: "other" }); assert.equal(foreign.details.code, "TICKET_STATUS_INPUT");
      const fake = await call({ ...request, actor: "sinh" }); assert.equal(fake.details.code, "TICKET_STATUS_INPUT");
      // Terminal registry label with a still-live PID is NOT owner release.
      const otherId = first === "native" ? "d-292102" : "d-292103";
      emitStartedEvent({ deploymentId: otherId, team: "builder", mode: "implement", ticketId: ticket.id, runtime: "pi", repo, repoRoot: repo, worktreeRoot: repo });
      emitPidEvent({ deploymentId: otherId, team: "builder", pid: process.pid });
      emitCompletedEvent({ deploymentId: otherId, team: "builder", status: "success" });
      const blockedNative = await call({ ...request, requestId: `${first}-owner-conflict`, expectedVersion: JSON.parse((await call(inspect)).content[0].text).version });
      assert.equal(blockedNative.details.code, "TICKET_STATUS_OWNER");
      assert.equal(blockedNative.isError, true);
      const diagnostic = blockedNative.content[0].text;
      assert.match(diagnostic, /process entry still exists/);
      assert.match(diagnostic, /reused ID; identity and release are unproven/);
      assert.ok(diagnostic.includes(`Registry deployment: ${otherId}`));
      for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(diagnostic.split(`${label}:`).length, 2);
      const beforeDeployment = store.readAudit();
      // OPA was not included in the local PPA change.
      const opaCli = fileURLToPath(new URL("../../../opencode-pa/src/cli.ts", import.meta.url));
      const blockedOpa = spawnSync(process.execPath, [`--import=${import.meta.resolve("tsx")}`, opaCli, "ticket", "update", ticket.id, "--status", "done"], { cwd: repo, env: process.env, encoding: "utf8" });
      assert.equal(blockedOpa.status, 1); assert.equal(blockedOpa.stdout, "");
      assert.equal(blockedOpa.stderr.trim(), diagnostic);
      assert.equal(store.get(ticket.id)!.status, "requirement-review");
      assert.deepEqual(store.readAudit(), beforeDeployment);
      const allowedLocal = spawnSync(process.execPath, [`--import=${import.meta.resolve("tsx")}`, cli, "ticket", "update", ticket.id, "--status", "done"], { cwd: repo, env: process.env, encoding: "utf8" });
      assert.equal(allowedLocal.status, 0, allowedLocal.stderr); assert.equal(allowedLocal.stderr, "");
      assert.equal(allowedLocal.stdout.trim(), `Updated ${ticket.id}: done`);
      assert.equal(store.get(ticket.id)!.status, "done");
      assert.equal(store.get(ticket.id)!.summary, "Administrative update", "unversioned status uses the latest snapshot without overwriting other fields");
    }
    const raceTicket = create();
    const inspectedRace = JSON.parse((await call({ schemaVersion: "pa-ticket-status/v1", action: "inspect", project: "example", ticket: raceTicket.id })).content[0].text);
    const race = (status: string) => new Promise<{ code: number | null; out: string; err: string }>((done, reject) => {
      const child = spawn(process.execPath, [`--import=${import.meta.resolve("tsx")}`, cli, "ticket-status", "--request", JSON.stringify({ schemaVersion: "pa-ticket-status/v1", action: "set", project: "example", ticket: raceTicket.id, requestId: `race-${status}`, expectedVersion: inspectedRace.version, status })], { cwd: repo, env: process.env });
      let out = "", err = ""; child.stdout.on("data", data => { out += data; }); child.stderr.on("data", data => { err += data; });
      child.on("error", reject); child.on("close", code => done({ code, out, err }));
    });
    const contenders = await Promise.all([race("requirement-review"), race("cancelled")]);
    assert.equal(contenders.filter(r => r.code === 0).length, 1, JSON.stringify(contenders));
    assert.match(contenders.find(r => r.code !== 0)!.err, /TICKET_STATUS_STALE/);
    delete process.env.PA_DEPLOYMENT_ID;
    process.env.PA_TEAM = "analyst"; process.env.PA_MODE = "analyze";
    process.env.NO_COLOR = "1";
    const output: string[] = [];
    assert.equal(runTicketStatusCommand(["--request", JSON.stringify({ schemaVersion: "pa-ticket-status/v1", action: "inspect", project: "example", ticket: "EX-001" })], { stdout: s => output.push(s), stderr: () => assert.fail("inspect should be read-only JSON") }), 0);
    assert.equal(JSON.parse(output.join("")).effect, "read-only");
  } finally { closeDb(); process.chdir(cwd); process.env = env; rmSync(root, { recursive: true, force: true }); }
});
