import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { closeDb, getTicketsDir, TicketStore } from "../index.js";
import { parseReportAttachment, reportAttachmentService, ReportAttachmentError, type ReportAdd } from "../tickets/report-attachment.js";

const producer = "d-123abc", project = "fixture", path = "reports/session.html";
const ref = `deployments/${producer}/artifacts/${path}`;
const actor = "requirements/analyze";
async function fixture(run: (f: ReturnType<typeof setup>) => void | Promise<void>) {
  const old = process.env, root = mkdtempSync(join(tmpdir(), "pap362-reports-")); closeDb();
  try { await run(setup(root)); }
  finally { closeDb(); process.env = old; rmSync(root, { recursive: true, force: true }); }
}
function setup(root: string) {
  const config = join(root, "config"), usage = join(root, "usage");
  process.env = { ...process.env, PA_PLATFORM_CONFIG: config, PA_AI_USAGE_HOME: usage, PA_REGISTRY_DB: join(root, "registry.db") };
  mkdirSync(config);
  writeFileSync(join(config, "config.yaml"), `repos:\n  fixture:\n    path: ${root}\n    prefix: FIX\n`);
  const absolute = join(usage, ref);
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, "<h1>Ordinary report</h1>");
  const store = new TicketStore();
  const primary = { type: "req", primary: true, path: "unrelated.md", addedAt: new Date().toISOString(), addedBy: "operator" };
  const before = store.create({ title: "Fixture", project, status: "pending-implementation", doc_refs: [primary] } as Parameters<TicketStore["create"]>[0]);
  const caller = { deploymentId: producer, project, ticket: before.id, actor, identitySha256: "a".repeat(64), canAdd: true };
  const request: ReportAdd = { schemaVersion: "pa-ticket-report/v1", action: "add-if-missing", producer, project, ticket: before.id, path, requestId: "stable", expectedVersion: store.inspectReportSnapshot(before.id, project).version };
  const call = (params: Record<string, unknown> = {}, principal = caller) => reportAttachmentService(JSON.stringify({ ...request, ...params }), { store, authenticate: () => principal });
  const list = () => reportAttachmentService(JSON.stringify({ schemaVersion: request.schemaVersion, action: "list", producer, project, ticket: before.id }), { store, authenticate: () => caller });
  const resolve = () => reportAttachmentService(JSON.stringify({ schemaVersion: request.schemaVersion, action: "resolve", producer, project, ticket: before.id, path }), { store, authenticate: () => caller });
  const code = (want: string) => (error: unknown) => error instanceof ReportAttachmentError && error.code === want;
  return { absolute, before, caller, config, request, store, call, list, resolve, code };
}

test("report add preserves existing primary and unrelated/raw fields; duplicate and replay keep the first row", () => fixture(f => {
  const filename = join(getTicketsDir(), `${f.before.id}.json`);
  writeFileSync(filename, JSON.stringify({ ...JSON.parse(readFileSync(filename, "utf8")), retainedField: ["retained"] }));
  assert.throws(() => f.call(), f.code("REPORT_STALE"));
  f.request.expectedVersion = f.store.inspectReportSnapshot(f.before.id, project).version;
  assert.equal(f.list().version, f.request.expectedVersion);
  const added = f.call();
  assert.equal(added.state, "verified-added");
  assert.equal(f.call().replay, true);
  const duplicate = f.call({ requestId: "parallel" });
  assert.equal(duplicate.state, "compatible-existing");
  assert.deepEqual(duplicate.attachment, added.attachment);
  assert.equal(f.call({ requestId: "parallel" }).replay, true);
  const { updatedAt, doc_refs, ...other } = f.store.get(f.before.id)!;
  const { updatedAt: _old, doc_refs: prior, ...priorOther } = f.before;
  assert.deepEqual(other, priorOther);
  assert.deepEqual(doc_refs, [...prior, added.attachment]);
  assert.deepEqual(JSON.parse(readFileSync(filename, "utf8")).retainedField, ["retained"]);
  assert.equal(f.store.readAudit().filter(row => row.action === "attached").length, 1);
  const observed = f.resolve();
  assert.equal(observed.state, "verified-native");
  writeFileSync(f.absolute, "<h1>Report refreshed</h1>");
  assert.notDeepEqual(f.resolve().artifact, observed.artifact);
  assert.deepEqual(f.call().attachment, added.attachment);
  assert.throws(() => f.call({ expectedVersion: "f".repeat(64) }), f.code("REPORT_CONFLICT"));
}));

test("rejects unsafe, foreign, stale, unavailable and reader-equivalent legacy references without replacement", () => fixture(f => {
  assert.throws(() => parseReportAttachment('{"schemaVersion":"pa-ticket-report/v1","action":"capabilities","action":"capabilities"}'), f.code("REPORT_INPUT"));
  assert.throws(() => f.call({ type: "req" }), f.code("REPORT_INPUT"));
  assert.throws(() => f.call({ path: "reports/../session.html" }), f.code("REPORT_INPUT"));
  for (const args of [{ producer: "d-123abd" }, { project: "other" }, { ticket: "FIX-999" }]) assert.throws(() => f.call(args), f.code("REPORT_DENIED"));
  assert.throws(() => f.call({}, { ...f.caller, canAdd: false }), f.code("REPORT_DENIED"));
  assert.throws(() => f.call({ expectedVersion: "b".repeat(64) }), f.code("REPORT_STALE"));
  assert.throws(() => f.call({ path: "reports/missing.html" }), f.code("REPORT_UNRESOLVED"));
  symlinkSync(f.absolute, join(f.absolute, "../link.html"));
  assert.throws(() => f.call({ path: "reports/link.html" }), f.code("REPORT_UNRESOLVED"));
  writeFileSync(f.absolute, Buffer.from([0xff, 0xfe]));
  assert.throws(() => f.call(), f.code("REPORT_UNRESOLVED"));
  assert.deepEqual(f.store.get(f.before.id), f.before);
  writeFileSync(f.absolute, "Plain report");
  f.store.update(f.before.id, { add_doc_ref: { type: "req", path: f.absolute, primary: false } });
  assert.throws(() => f.call(), f.code("REPORT_CONFLICT"));
  assert.equal(f.store.get(f.before.id)!.doc_refs.length, 2);
}));

test("list and resolve agree when a settled report gains a reader-equivalent legacy reference", () => fixture(f => {
  const added = f.call();
  assert.deepEqual(f.list().entries.map(row => row.state), ["verified-native"]);
  const alias = join(f.absolute, "../alias.html");
  symlinkSync(f.absolute, alias);
  f.store.update(f.before.id, { add_doc_ref: { type: "req", path: alias, primary: false } });
  const list = f.list();
  assert.equal(list.conflicts, 1);
  assert.deepEqual(list.entries, []);
  assert.throws(f.resolve, f.code("REPORT_CONFLICT"));
  assert.throws(f.call, f.code("REPORT_CONFLICT"));
  assert.deepEqual(f.store.get(f.before.id)!.doc_refs[1], added.attachment);
}));

test("post-write artifact loss reports uncertainty and preserves original ticket effect", () => fixture(f => {
  const original = f.store.addReportWithIntent.bind(f.store);
  f.store.addReportWithIntent = (...args) => {
    const result = original(...args);
    rmSync(f.absolute);
    return result;
  };
  try { assert.throws(f.call, f.code("REPORT_UNCERTAIN")); }
  finally { f.store.addReportWithIntent = original; }
  const persisted = f.store.get(f.before.id)!.doc_refs[1];
  assert.ok(persisted);
  assert.throws(f.resolve, f.code("REPORT_UNRESOLVED"));
  writeFileSync(f.absolute, "Report restored at the original path");
  const replay = f.call();
  assert.equal(replay.replay, true);
  assert.deepEqual(replay.attachment, persisted);
  assert.equal(f.store.readAudit().filter(row => row.action === "attached").length, 1);
}));

test("sensitive report refresh becomes unresolved without changing the settled attachment or disclosing bytes", () => fixture(f => {
  const marker = "PAP362_PRIVATE_FIXTURE_MARKER";
  writeFileSync(join(f.config, "sensitive-patterns.yaml"), `contents:\n - '${marker}'\n`);
  const added = f.call(), before = f.store.get(f.before.id), audit = f.store.readAudit();
  writeFileSync(f.absolute, `<p>${marker}</p>`);
  for (const invoke of [f.resolve, f.call]) assert.throws(invoke, (error: unknown) => f.code("REPORT_UNRESOLVED")(error) && !String(error).includes(marker));
  assert.equal(JSON.stringify(f.list()).includes(marker), false);
  assert.deepEqual(f.store.get(f.before.id), before);
  assert.deepEqual(f.store.readAudit(), audit);
  writeFileSync(f.absolute, "Ordinary text again");
  assert.deepEqual(f.call().attachment, added.attachment);
}));

for (const boundary of ["intent", "ticket", "audit"] as const) test(`reconciles the same native intent after response loss at ${boundary}`, () => fixture(f => {
  assert.throws(() => f.store.addReportWithIntent(f.request, ref, actor, () => {}, stage => { if (stage === boundary) throw new Error("interrupt"); }), /interrupt/);
  if (boundary === "ticket") assert.equal(f.resolve().state, "visible-unproven");
  if (boundary !== "audit") assert.throws(() => f.call({ requestId: "replacement" }), f.code("REPORT_UNCERTAIN"));
  const added = f.call();
  assert.equal(added.replay, true);
  assert.equal(f.resolve().state, "verified-native");
  assert.equal(f.store.get(f.before.id)!.doc_refs.length, 2);
  assert.equal(f.store.readAudit().filter(row => row.action === "attached").length, 1);
}));

test("real process death with a visible attachment cannot bypass recovery or current authority", () => fixture(async f => {
  const script = `import { TicketStore } from './src/tickets/store.ts';
    const [raw, path, actor] = process.argv.slice(1);
    new TicketStore(undefined, {}, false).addReportWithIntent(JSON.parse(raw), path, actor, () => {}, stage => {
      if (stage === 'ticket') process.kill(process.pid, 'SIGKILL');
    });`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, JSON.stringify(f.request), ref, actor],
    { cwd: new URL("../../", import.meta.url), env: process.env, stdio: "ignore", timeout: 15000, killSignal: "SIGTERM" });
  assert.deepEqual(await once(child, "exit"), [null, "SIGKILL"]);
  const partial = f.store.get(f.before.id)!;
  assert.equal(partial.doc_refs.length, 2);
  assert.equal(f.resolve().state, "visible-unproven");
  assert.throws(() => f.call({}, { ...f.caller, canAdd: false }), f.code("REPORT_DENIED"));
  assert.throws(() => f.call({ requestId: "replacement" }), f.code("REPORT_UNCERTAIN"));
  assert.equal(f.store.readAudit().filter(row => row.action === "attached").length, 0);
  assert.deepEqual(f.store.get(f.before.id), partial);
  const result = f.call();
  assert.deepEqual(result.attachment, partial.doc_refs[1]);
  assert.equal(f.resolve().state, "verified-native");
  assert.equal(f.store.readAudit().filter(row => row.action === "attached").length, 1);
}));

test("two real source processes serialize compatible adds under ticket and registry custody", () => fixture(async f => {
  const script = `import { reportAttachmentService } from './src/tickets/report-attachment.ts'; import { TicketStore } from './src/tickets/store.ts';
  const [raw, caller] = process.argv.slice(1); process.stdout.write(JSON.stringify(reportAttachmentService(raw, { store: new TicketStore(undefined, {}, false), authenticate: () => JSON.parse(caller) })));`;
  const run = promisify(execFile);
  const results = await Promise.all(["first", "second"].map(requestId => run(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, JSON.stringify({ ...f.request, requestId }), JSON.stringify(f.caller)], { cwd: new URL("../../", import.meta.url), env: process.env })));
  const data = results.map(r => JSON.parse(r.stdout));
  assert.deepEqual(data.map(row => row.state).sort(), ["compatible-existing", "verified-added"]);
  assert.deepEqual(data[0].attachment, data[1].attachment);
  assert.equal(f.store.get(f.before.id)!.doc_refs.length, 2);
  assert.equal(f.store.readAudit().filter(row => row.action === "attached").length, 1);
}));
