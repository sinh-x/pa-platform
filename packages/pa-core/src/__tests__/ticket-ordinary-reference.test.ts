import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { closeDb } from "../registry/index.js";
import { creationDigest } from "../tickets/create-intent.js";
import { TicketStore } from "../tickets/store.js";
import { statusVersion } from "../tickets/status-intent.js";
import { OrdinaryReferenceError, ordinaryReferenceService, parseOrdinaryReferenceRequest, type OrdinaryReferenceAuthorizer } from "../tickets/ordinary-reference.js";
import { getTicketsDir } from "../paths.js";

function fixture(run: (f: ReturnType<typeof setup>) => void) {
  const root = mkdtempSync(join(tmpdir(), "ticket-ordinary-reference-")), env = { ...process.env };
  closeDb();
  try {
    for (const key of Object.keys(process.env)) if (key.startsWith("PA_")) delete process.env[key];
    run(setup(root));
  } finally { closeDb(); process.env = env; rmSync(root, { recursive: true, force: true }); }
}
function setup(root: string) {
  const config = join(root, "config"); mkdirSync(config);
  writeFileSync(join(config, "config.yaml"), `repos:\n example:\n  path: ${root}\n  prefix: EX\n`);
  Object.assign(process.env, { PA_AI_USAGE_HOME: root, PA_PLATFORM_CONFIG: config, PA_REGISTRY_DB: join(root, "absent.db") });
  const store = new TicketStore(), original = store.create({ project: "example", title: "Ordinary reference fixture", summary: "", description: "", status: "requirement-review", priority: "medium", type: "task", estimate: "M", assignee: "sinh", from: "", to: "", tags: [], blockedBy: [], comments: [],
    doc_refs: [{ path: "retained-primary.md", type: "requirements", primary: true, addedBy: "pa-core", addedAt: "2026-01-01T00:00:00.000Z" },
      { path: "unrelated.txt", type: "attachment", primary: false, addedBy: "pa-core", addedAt: "2026-01-01T00:00:00.000Z" }] });
  const report = { producer: "d-374001", path: "reports/reading.html", kind: "report-html" };
  const pkg = { producer: "d-374002", path: "plans/frozen/analysis-package.json", kind: "analysis-package", sha256: "" };
  const file = ({ producer, path }: { producer: string; path: string }) => join(root, "deployments", producer, "artifacts", path);
  const packageContent = { ticket: "ZZ-001", repository: "other-project", objective: "Cross-producer fixture" };
  const raw = JSON.stringify({ schemaVersion: "pa-analysis-package/v2", artifactType: "analysis-package", id: "test-package", revision: 1, content: packageContent, contentSha256: creationDigest(packageContent) });
  pkg.sha256 = createHash("sha256").update(raw).digest("hex");
  for (const [artifact, text] of [[report, "<p>Private reading content</p>"], [pkg, raw]] as const) {
    mkdirSync(dirname(file(artifact)), { recursive: true }); writeFileSync(file(artifact), text);
  }
  const scope = { schemaVersion: "pa-ticket-reference/v1", project: original.project, ticket: original.id };
  const get = () => store.get(original.id)!;
  const authorize = (actor = "analyst/analyze"): OrdinaryReferenceAuthorizer => ({ project, ticket, artifact }) => {
    if (project === scope.project && ticket === scope.ticket && [report.producer, pkg.producer].includes(artifact.producer)) {
      // Disposable owner permits exactly these two producers, one via delegation.
      return { deploymentId: report.producer, producer: artifact.producer, actor, identitySha256: "a".repeat(64) };
    }
  };
  const call = (request: Record<string, unknown>, actor = "unknown", afterPersist?: (stage: "intent" | "ticket" | "audit") => void,
    authorizeAdd = authorize(actor.includes("/") ? actor : undefined)) => ordinaryReferenceService(JSON.stringify({ ...scope, ...request }), store, { actor, authorizeAdd, afterPersist }) as any;
  const version = () => statusVersion(get());
  const add = { action: "add-if-missing", expectedVersion: version(), requestId: "report-add", artifact: report };
  return { root, store, original, get, call, authorize, version, add, report, pkg, file, scope };
}

test("mixed preflight on an empty ticket has no effects; Add attaches and reuses without restamping", () => fixture(f => {
  const { root, call, store, get, original, version, report, pkg, file } = f;
  store.update(original.id, { doc_refs: [] });
  const baseline = get(), v0 = version(), audits = store.readAudit(), names = readdirSync(getTicketsDir()).sort();
  const saved = [report, pkg].map(a => readFileSync(file(a)));
  const preflight = { action: "preflight", proposedAction: "add" };
  const match = (causeKind: string) => (error: unknown) => error instanceof OrdinaryReferenceError && error.causeKind === causeKind;
  assert.throws(() => call({ action: "resolve", artifact: { ...report, path: "reports/nonexistent.html" } }), match("link-absent"));
  const batch = [report, pkg].map(artifact => call({ ...preflight, artifact }));
  for (const [i, result] of batch.entries()) {
    assert.equal(result.state, "not-linked"); assert.equal(result.version, v0); assert.equal(result.effect, "read-only");
    assert.equal(result.artifact.sha256, createHash("sha256").update(saved[i]!).digest("hex"));
    assert.equal(result.artifact.bytes, saved[i]!.length); assert.equal(result.executionAdmitted, false);
    assert.doesNotMatch(JSON.stringify(result), /Private reading content|Cross-producer fixture|identity/);
  }
  const link = { ...report, path: "reports/alias.html" }; symlinkSync(file(report), file(link));
  const large = { ...report, path: "reports/oversize.html" }; writeFileSync(file(large), Buffer.alloc(8 * 1024 * 1024 + 1));
  for (const artifact of [link, large, { ...pkg, sha256: "b".repeat(64) }]) {
    assert.throws(() => call({ ...preflight, artifact }), match("preflight-artifact-unverified"));
  }
  const sensitive = { ...report, path: "reports/screened.html" }, marker = "PAP377_PRIVATE_FIXTURE_MARKER";
  writeFileSync(join(root, "config", "sensitive-patterns.yaml"), `contents:\n - '${marker}'\n`);
  writeFileSync(file(sensitive), `<p>${marker}</p>`);
  assert.throws(() => call({ ...preflight, artifact: sensitive }), (error: unknown) => match("preflight-artifact-unverified")(error) && !String(error).includes(marker));
  assert.throws(() => call({ ...preflight, artifact: { ...report, path: "reports/../reading.html" } }), /REFERENCE_INPUT/);
  assert.throws(() => call({ ...preflight, proposedAction: "replace", artifact: report }), /REFERENCE_INPUT/);
  for (const action of ["preflight", "add", "add-if-missing"]) {
    const request = action === "preflight" ? { ...preflight, artifact: report } : { action, expectedVersion: v0, requestId: "no-proof", artifact: report };
    assert.throws(() => ordinaryReferenceService(JSON.stringify({ ...f.scope, ...request }), store, { actor: "analyst/analyze" }), /REFERENCE_DENIED/);
  }
  assert.deepEqual(get(), baseline); assert.deepEqual(store.readAudit(), audits); assert.deepEqual(readdirSync(getTicketsDir()).sort(), names);
  const add = { action: "add", artifact: report, requestId: "new-report", expectedVersion: v0 };
  const first = call(add);
  assert.equal(first.state, "verified-changed"); assert.equal(first.attachment.primary, false);
  assert.throws(() => call({ ...add, action: "add-if-missing" }), /REFERENCE_CONFLICT/, "do not rebind original action");
  assert.throws(() => call({ ...add, requestId: "stale-second-item", artifact: pkg }), /REFERENCE_STALE/);
  writeFileSync(file(pkg), "{}");
  assert.throws(() => call({ ...add, requestId: "changed-second-item", artifact: pkg, expectedVersion: first.version }), /REFERENCE_UNRESOLVED/);
  assert.equal(get().doc_refs.length, 1);
  writeFileSync(file(pkg), saved[1]!);
  const addPackage = { ...add, requestId: "new-package", artifact: pkg, expectedVersion: first.version };
  assert.throws(() => call(addPackage, "analyst/analyze", stage => { if (stage === "intent") throw Error("Lost second acknowledgement"); }), /REFERENCE_UNCERTAIN/);
  assert.deepEqual(get().doc_refs.map(ref => ref.path), [first.attachment.path]);
  assert.throws(() => call({ ...addPackage, requestId: "replacement-for-second" }), /REFERENCE_UNCERTAIN/);
  const second = call(addPackage);
  assert.equal(second.replay, true); assert.equal(second.state, "verified-changed"); assert.equal(second.attachment.primary, false);
  const beforeReuse = get();
  assert.equal(call({ ...preflight, artifact: report }).state, "compatible-existing");
  assert.deepEqual(call({ ...add, requestId: "reuse", expectedVersion: second.version }).attachment, first.attachment);
  assert.deepEqual(get(), beforeReuse); assert.equal(get().status, baseline.status);
  for (const [i, artifact] of [report, pkg].entries()) {
    assert.equal(call({ action: "resolve", artifact }).referenceSha256, [first, second][i]!.referenceSha256);
    assert.deepEqual(readFileSync(file(artifact)), saved[i]);
  }
  rmSync(file(report));
  assert.throws(() => call({ action: "resolve", artifact: report }), match("linked-artifact-unverified"));
}));

test("Add rechecks authority at the ticket owner, and a retained legacy intent keeps its original binding", () => fixture(f => {
  const { call, get, original, store, add, report } = f;
  let current = true, reads = 0;
  const authorize = f.authorize("analyst/analyze");
  const grant: OrdinaryReferenceAuthorizer = scope => current ? authorize(scope) : undefined;
  const audits = store.readAudit(), names = readdirSync(getTicketsDir()).sort();
  call({ action: "preflight", proposedAction: "add", artifact: report });
  assert.throws(() => call(add, "unknown", undefined, scope => ++reads === 1 ? authorize(scope) : undefined), /REFERENCE_DENIED/);
  assert.deepEqual(readdirSync(getTicketsDir()).sort(), names);
  assert.throws(() => call(add, "unknown", stage => { if (stage === "intent") current = false; }, grant), /REFERENCE_UNCERTAIN/);
  assert.deepEqual(get(), original); assert.deepEqual(store.readAudit(), audits);
  for (const action of ["add", "add-if-missing"]) assert.throws(() => call({ ...add, action }, "unknown", undefined, grant), /REFERENCE_DENIED/);
  current = true;
  assert.throws(() => call({ ...add, action: "add" }), /REFERENCE_CONFLICT/);
  assert.equal(call(add, "unknown", undefined, grant).replay, true);
  assert.equal(store.readAudit().length, audits.length + 1);
  assert.equal(get().doc_refs.at(-1)!.addedBy, "analyst/analyze");
}));

test("ordinary reports and frozen packages can be linked cross-producer, atomically replaced and unlinked", () => fixture(f => {
  const { call, store, get, original, version, add, report, pkg, file } = f;
  const attached = call(add, "analyst/analyze");
  assert.equal(attached.state, "verified-changed"); assert.equal(attached.executionAdmitted, false);
  assert.equal(attached.attachment.addedBy, "analyst/analyze");
  const beforeReplay = get(), audit = store.readAudit();
  assert.equal(call(add, "other/mode").replay, true);
  assert.deepEqual(get(), beforeReplay); assert.deepEqual(store.readAudit(), audit);
  const reused = call({ ...add, requestId: "compatible-observation", expectedVersion: version() });
  assert.equal(reused.state, "compatible-existing"); assert.deepEqual(get(), beforeReplay);
  assert.equal(get().doc_refs.length, 3);
  const updated = "<p>Updated live view (same locator)</p>";
  writeFileSync(`${file(report)}.new`, updated); renameSync(`${file(report)}.new`, file(report));
  const lookup = call({ action: "resolve", artifact: report });
  assert.equal(lookup.artifact.sha256, createHash("sha256").update(updated).digest("hex"));
  assert.doesNotMatch(JSON.stringify(lookup), /Updated live view/);
  const pkgBytes = readFileSync(file(pkg));
  const replace = { action: "replace", target: { ...report, referenceSha256: attached.referenceSha256 }, artifact: pkg, expectedVersion: version(), requestId: "replace-report" };
  const replaced = call(replace, "builder/orchestrator");
  assert.deepEqual(get().doc_refs.slice(0, 2), original.doc_refs);
  assert.equal(get().doc_refs[2]!.ordinaryArtifact!.sha256, pkg.sha256);
  assert.equal(get().status, original.status);
  assert.equal(call(add).state, "superseded");
  assert.equal(call({ ...add, requestId: "compatible-observation", expectedVersion: attached.version }).state, "superseded");
  assert.throws(() => call({ action: "resolve", artifact: report }), /REFERENCE_UNRESOLVED/);
  assert.equal(call({ action: "list" }).entries[0].referenceSha256, replaced.referenceSha256);
  assert.equal(call({ action: "resolve", artifact: pkg }).artifact.bytes, pkgBytes.length);
  const remove = { action: "remove", target: { ...pkg, referenceSha256: replaced.referenceSha256 }, expectedVersion: version(), requestId: "remove-package" };
  assert.equal(call(remove).state, "verified-changed");
  assert.equal(call(replace).state, "superseded"); assert.equal(call(remove).replay, true);
  assert.deepEqual(get().doc_refs, original.doc_refs);
  assert.equal(readFileSync(file(report), "utf8"), updated); assert.deepEqual(readFileSync(file(pkg)), pkgBytes);
}));

test("reference recovery after each persistence boundary never replaces twice or accepts a renamed intent", () => {
  for (const fault of ["intent", "ticket", "audit"] as const) fixture(({ call, add, version, report, pkg, get, store, original }) => {
    const old = call(add), replace = { action: "replace", target: { ...report, referenceSha256: old.referenceSha256 }, artifact: pkg, expectedVersion: version(), requestId: "interrupted" };
    const auditCount = store.readAudit().length;
    assert.throws(() => call(replace, "analyst/analyze", stage => { if (stage === fault) throw Error("Fixture response loss"); }), /REFERENCE_UNCERTAIN/);
    assert.equal(get().doc_refs[2]!.path, `deployments/${(fault === "intent" ? report : pkg).producer}/artifacts/${(fault === "intent" ? report : pkg).path}`);
    assert.throws(() => call({ ...replace, artifact: report }), /REFERENCE_CONFLICT/);
    if (fault !== "audit") assert.throws(() => store.assertHandoffSettled(original.id), /TICKET_HANDOFF_UNCERTAIN/);
    else store.assertHandoffSettled(original.id);
    assert.equal(call(replace, "unknown").replay, true);
    assert.equal(get().doc_refs.length, 3);
    assert.equal(store.readAudit().length, auditCount + 1);
    assert.equal(store.readAudit().at(-1)!.actor, "analyst/analyze");
    assert.equal(call(add).state, "superseded");
  });
});

test("an interrupted add does not publish different live report bytes on replay", () => fixture(({ call, add, report, file, get, store, original }) => {
  const bytes = readFileSync(file(report));
  const audits = store.readAudit();
  assert.throws(() => call(add, "unknown", stage => {
    if (stage === "intent") writeFileSync(file(report), "<p>Different content after the intent</p>");
  }), /REFERENCE_UNCERTAIN/);
  assert.throws(() => call(add), /REFERENCE_UNCERTAIN/);
  assert.deepEqual(get(), original); assert.deepEqual(store.readAudit(), audits);
  writeFileSync(file(report), bytes);
  assert.equal(call(add).state, "verified-changed");
  assert.equal(store.readAudit().length, audits.length + 1);
}));

test("stale, protected, duplicate aliases, path escapes and bad digest are non-effects", () => fixture(({ root, scope, call, report, pkg, file, version, add, get, original, store }) => {
  const check = (request: Record<string, unknown>, code: RegExp) => {
    const before = get(), audit = store.readAudit();
    assert.throws(() => call(request), code);
    assert.deepEqual(get(), before); assert.deepEqual(store.readAudit(), audit);
  };
  for (const artifact of [{ ...report, path: "reports/../reading.html" }, { ...report, path: "/tmp/reading.html" }, { ...report, kind: "requirements" }, { ...report, path: "checks/protected.html" }]) check({ ...add, artifact }, /REFERENCE_INPUT/);
  check({ ...add, expectedVersion: "f".repeat(64) }, /REFERENCE_STALE/);
  check({ ...add, artifact: { ...pkg, sha256: "b".repeat(64) } }, /REFERENCE_UNRESOLVED/);
  const link = { ...report, path: "reports/link.html" }; symlinkSync(file(report), file(link));
  check({ ...add, artifact: link }, /REFERENCE_UNRESOLVED/);
  check({ ...add, artifact: { ...report, path: "reports/absent.html" } }, /REFERENCE_UNRESOLVED/);
  const artifactPath = `deployments/${report.producer}/artifacts/${report.path}`;
  const row = { type: "attachment", primary: true, path: artifactPath, addedBy: "pa-core", addedAt: original.createdAt };
  store.update(original.id, { doc_refs: [row, ...original.doc_refs] });
  check({ ...add, expectedVersion: version() }, /REFERENCE_CONFLICT/);
  for (const action of ["resolve", "preflight"]) {
    const request = { action, ...(action === "preflight" ? { proposedAction: "add" } : {}), artifact: report };
    assert.throws(() => call(request), (error: unknown) => error instanceof OrdinaryReferenceError && error.code === "REFERENCE_CONFLICT" && error.causeKind === "link-conflict");
  }
  check({ action: "remove", target: { ...report, referenceSha256: creationDigest(row) }, expectedVersion: version(), requestId: "protected" }, /REFERENCE_CONFLICT/);
  store.update(original.id, { doc_refs: [{ ...row, primary: false }, { ...row, primary: false, path: join(root, artifactPath) }] });
  check({ ...add, expectedVersion: version() }, /REFERENCE_CONFLICT/);
  assert.throws(() => parseOrdinaryReferenceRequest(`{"action":"list","action":"list","schemaVersion":"${scope.schemaVersion}","project":"example","ticket":"${scope.ticket}"}`), /REFERENCE_INPUT/);
}));
