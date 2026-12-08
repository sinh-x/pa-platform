import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compileSensitivePattern, evaluateSensitiveMembership, parseSensitiveRules, ProjectSensitivePolicyAuthority, SensitivePolicyError, type SensitiveProject } from "../project-sensitive-policy.js";
import { runCoreCommand } from "../cli/core-command.js";
import { sensitivePolicyDiagnostic } from "../cli/commands/sensitive-policy.js";
import type { OperatorTerminal } from "../operator-terminal.js";
import { ProtectedWorkflowStore } from "../deploy/prepared-workflow.js";
import { classifyShellCommand } from "../safety-policy.js";

const rules = [{ id: "test-env", pattern: "**/test.env", permissions: ["read", "write"] }];
function fixture<T>(run: (f: { root: string; project: SensitiveProject; authority: ProjectSensitivePolicyAuthority; fresh: () => ProjectSensitivePolicyAuthority }) => T): T {
  const root = fs.mkdtempSync(join(tmpdir(), "pap335-policy-")), project = { key: "fixture-a", root: join(root, "project") };
  fs.mkdirSync(project.root);
  const fresh = () => new ProjectSensitivePolicyAuthority({ root: join(root, "authority"), assertOperator: () => {}, resolveProject: key => {
    assert.equal(key, project.key); return project;
  } });
  try {
    const result = run({ root, project, authority: fresh(), fresh });
    if (result && typeof (result as { then?: unknown }).then === "function") return Promise.resolve(result).finally(() => fs.rmSync(root, { recursive: true, force: true })) as T;
    fs.rmSync(root, { recursive: true, force: true }); return result;
  } catch (error) { fs.rmSync(root, { recursive: true, force: true }); throw error; }
}
const code = (expected: string) => (error: unknown) => error instanceof SensitivePolicyError && error.code === expected;

test("anchored globstar includes zero and multiple directories; literals remain narrow", () => {
  const generic = compileSensitivePattern("**/test.env"), literal = compileSensitivePattern("backend/test.env");
  for (const path of ["test.env", "backend/test.env", "frontend/test.env", "one/two/test.env"]) assert.equal(generic.test(path), true);
  for (const path of [".env.production", "test.env.production", "backend/other.env", "a/test.env/extra", "TEST.env", "/test.env"]) assert.equal(generic.test(path), false, path);
  assert.equal(literal.test("backend/test.env"), true); assert.equal(literal.test("test.env"), false);
  assert.equal(compileSensitivePattern("a/?est*.env").test("a/test-fixture.env"), true);
  for (const invalid of ["", "/test.env", "../test.env", "a/../test.env", "./test.env", "a//test.env", "a/**", "a**/test.env", "!test.env", "{a,b}/test.env", "[ab]/test.env", "a\\test.env", ".git/test.env", ".pa/test.env", "x\ntest.env"]) assert.throws(() => compileSensitivePattern(invalid), code("POLICY_REQUEST"));
});

test("rules reject unsupported permissions, duplicate IDs/keys and malformed shapes", () => {
  assert.deepEqual(parseSensitiveRules([]), []);
  for (const invalid of [null, {}, [null], Array(1), [{ ...rules[0], permissions: Array(1) }], [{ ...rules[0], permissions: [] }], [{ ...rules[0], permissions: ["delete"] }],
    [{ ...rules[0], permissions: ["read", "read"] }], [rules[0], rules[0]], [{ ...rules[0], approved: true }], Array(65).fill(rules[0])]) assert.throws(() => parseSensitiveRules(invalid), code("POLICY_REQUEST"));
  assert.equal(Object.isFrozen(parseSensitiveRules(rules)[0]!.permissions), true);
});

test("native policy persists across instances, removes immediately and reconciles original request without regrant", () => fixture(({ authority, fresh }) => {
  const empty = authority.inspect("fixture-a"); assert.equal(empty.policy, null);
  const added = authority.replace("fixture-a", empty.version, "add-r1", rules);
  assert.deepEqual(fresh().inspect("fixture-a"), added);
  const removed = fresh().replace("fixture-a", added.version, "remove-r1", []);
  assert.deepEqual(authority.inspect("fixture-a"), removed);
  assert.deepEqual(authority.replace("fixture-a", empty.version, "add-r1", rules), added);
  assert.deepEqual(authority.inspectRequest("fixture-a", "add-r1"), added);
  assert.equal(authority.inspectRequest("fixture-a", "absent"), null);
  assert.deepEqual(authority.inspect("fixture-a"), removed, "historical replay must never restore rules");
  assert.throws(() => authority.replace("fixture-a", empty.version, "add-r1", []), code("POLICY_REPLAY"));
  assert.throws(() => authority.replace("fixture-a", added.version, "stale", rules), code("POLICY_STALE"));
}));

test("two sessions use fresh versions; stale writers cannot overwrite a winner", () => fixture(({ authority, fresh }) => {
  const other = fresh(), empty = authority.inspect("fixture-a");
  const winner = other.replace("fixture-a", empty.version, "winner", rules);
  assert.throws(() => authority.replace("fixture-a", empty.version, "loser", []), code("POLICY_STALE"));
  assert.deepEqual(authority.inspect("fixture-a"), winner);
}));

test("membership has an explicit permission matrix and is not execution authority", () => fixture(({ authority, project }) => {
  const context = { ...project, worktreeRoot: project.root }, target = join(project.root, "backend/test.env");
  for (const permissions of [["read"], ["write"], ["read", "write"]]) {
    const state = authority.replace(project.key, authority.inspect(project.key).version, `set-${permissions.join("-")}`, [{ ...rules[0], permissions }]);
    for (const operation of ["metadata", "read", "consume-env", "write", "edit"]) {
      const expected = operation === "consume-env" ? false
        : operation === "edit" ? permissions.length === 2 : permissions.includes(operation === "write" ? "write" : "read");
      const result = evaluateSensitiveMembership(state, context, target, operation);
      assert.equal(result.eligible, expected, `${permissions}:${operation}`);
      assert.equal("allowed" in result, false, "membership cannot be mistaken for a bound effect allow");
    }
    for (const operation of ["delete", "rename", "stage", "execute"]) assert.equal(evaluateSensitiveMembership(state, context, target, operation).reason, "unsupported-operation");
    assert.equal(evaluateSensitiveMembership(state, { ...context, key: "foreign" }, target, "read").reason, "context");
    assert.equal(evaluateSensitiveMembership(state, context, join(project.root, "../test.env"), "read").reason, "context");
    assert.equal(evaluateSensitiveMembership(state, context, join(project.root, ".git/test.env"), "read").reason, "context");
    assert.equal(evaluateSensitiveMembership(state, context, join(project.root, ".env.production"), "read").reason, "no-rule");
  }
}));

test("consume-only rule rejects missing, invalid or mixed profile bindings", () => {
  const proposed = { id: "consume-fixture", pattern: "**/test.env", permissions: ["consume"] };
  for (const rule of [proposed, { ...proposed, profileSha256: "a".repeat(63) },
    { ...proposed, profileSha256: "a".repeat(64), permissions: ["consume", "read"] },
    { ...proposed, profileSha256: "a".repeat(64), permissions: ["write"] }]) {
    assert.throws(() => parseSensitiveRules([rule]), code("POLICY_REQUEST"));
  }
});

test("consumption requires the exact trusted profile and a current matching rule", () => fixture(({ authority, fresh, project }) => {
  const profileSha256 = "a".repeat(64);
  const rule = { id: "consume-fixture", pattern: "**/test.env", permissions: ["consume"], profileSha256 };
  const empty = authority.inspect(project.key);
  const added = authority.replace(project.key, empty.version, "consume", [rule]);
  const context = { ...project, worktreeRoot: project.root, profileSha256 };
  const target = join(project.root, "backend/test.env");
  const member = (current: typeof added, operation: string, subject = context, path = target) => evaluateSensitiveMembership(current, subject, path, operation);
  assert.deepEqual(fresh().inspect(project.key), added);
  assert.deepEqual(member(added, "consume-env").ruleIds, [rule.id]);
  assert.equal(member(added, "consume-env", { ...context, profileSha256: "b".repeat(64) }).eligible, false);
  assert.equal(evaluateSensitiveMembership(added, { ...project, worktreeRoot: project.root }, target, "consume-env").eligible, false);
  assert.equal(member(added, "consume-env", { ...context, key: "foreign" }).reason, "context");
  assert.equal(member(added, "consume-env", context, join(project.root, "other.env")).reason, "no-rule");
  for (const operation of ["metadata", "read", "write", "edit"]) assert.equal(member(added, operation).eligible, false);
  const removed = fresh().replace(project.key, added.version, "remove-consume", []);
  assert.equal(member(authority.inspect(project.key), "consume-env").eligible, false);
  assert.deepEqual(authority.replace(project.key, empty.version, "consume", [rule]), added);
  assert.deepEqual(fresh().inspect(project.key), removed);
}));

test("unsafe, corrupt, missing-successor and linked authority records fail closed", () => {
  for (const change of ["corrupt", "mode", "symlink", "gap"] as const) fixture(({ root, authority }) => {
    const empty = authority.inspect("fixture-a"); authority.replace("fixture-a", empty.version, "first", rules);
    const parent = join(root, "authority"), store = join(parent, fs.readdirSync(parent)[0]!);
    const name = fs.readdirSync(store).find(name => name.endsWith(".json"))!, path = join(store, name);
    if (change === "corrupt") fs.writeFileSync(path, "{broken");
    if (change === "mode") fs.chmodSync(path, 0o644);
    if (change === "symlink") { fs.renameSync(path, join(root, "old.json")); fs.symlinkSync(join(root, "old.json"), path); }
    if (change === "gap") fs.renameSync(path, join(store, name.replace(".intent.json", ".transaction-1.json")));
    assert.throws(() => authority.inspect("fixture-a"), code("POLICY_UNAVAILABLE"));
  });
});

test("managed native mutation rejects before creating state; policy path remains protected", () => fixture(({ root, project }) => {
  const authority = new ProjectSensitivePolicyAuthority({ root: join(root, "denied"), assertOperator: () => { throw new Error("managed"); }, resolveProject: () => project });
  assert.throws(() => authority.replace(project.key, "0".repeat(64), "forged", rules), code("POLICY_OPERATOR"));
  assert.equal(fs.existsSync(join(root, "denied")), false);
  const production = new ProjectSensitivePolicyAuthority(), previousDeployment = process.env.PA_DEPLOYMENT_ID;
  process.env.PA_DEPLOYMENT_ID = "d-fixture";
  try { assert.throws(() => production.replace(project.key, "0".repeat(64), "forged", rules), code("POLICY_OPERATOR")); }
  finally { if (previousDeployment === undefined) delete process.env.PA_DEPLOYMENT_ID; else process.env.PA_DEPLOYMENT_ID = previousDeployment; }
  const protectedPath = "/home/operator/.local/share/pa-platform/prepared-autonomy/project-sensitive-policy/file.json";
  assert.equal(classifyShellCommand(`cat ${protectedPath}`).allowed, false);
}));

test("foreground CLI cancel preserves state; confirm shows canonical root and future-match scope", () => fixture(async ({ authority, project }) => {
  const stdout: string[] = [], stderr: string[] = [], displayed: string[] = [];
  const io = { stdout: (text: string) => stdout.push(text), stderr: (text: string) => stderr.push(text) };
  let confirm = false;
  const terminal: OperatorTerminal = { assertAvailable() {}, display(text) { displayed.push(text); }, async confirm() { return confirm; }, async secret() { throw new Error("no password transport required"); } };
  const opts = { binaryName: "ppa", io, sensitivePolicyHost: { authority, terminal, assertOperator() {} } };
  const profileSha256 = "a".repeat(64);
  const proposal = [{ id: "consume-fixture", pattern: "**/test.env", permissions: ["consume"], profileSha256 }];
  const empty = authority.inspect(project.key), args = ["sensitive-policy", "replace", project.key, empty.version, "foreground", JSON.stringify(proposal)];
  assert.equal(await runCoreCommand(args, opts), 1);
  assert.deepEqual(authority.inspect(project.key), empty);
  assert.equal(displayed.length, 1, stderr.join("\n")); assert.ok(displayed[0]!.includes(project.root)); assert.ok(displayed[0]!.includes("future matching files"));
  assert.ok(displayed[0]!.includes("no file or command effect consumer is enabled"));
  assert.ok(displayed[0]!.includes("Read covers metadata and filtered content, not env consumption"));
  assert.ok(displayed[0]!.includes(profileSha256));
  assert.ok(displayed[0]!.includes("they do not grant direct reads or writes, register a profile"));
  confirm = true;
  assert.equal(await runCoreCommand(args, opts), 0); assert.equal(stderr.length, 0);
  assert.equal(JSON.parse(stdout.at(-1)!).effectsEnabled, false);
  const displaysBeforeReplay = displayed.length;
  assert.equal(await runCoreCommand(args, opts), 0);
  assert.equal(displayed.length, displaysBeforeReplay, "successful replay must not prompt again");
  assert.equal(JSON.parse(stdout.at(-1)!).replayed, true);
  assert.equal(JSON.parse(stdout.at(-1)!).originalRequest.policy.sequence, 1);
  assert.equal(await runCoreCommand(["sensitive-policy", "status", project.key, "foreground"], opts), 0);
  assert.equal(JSON.parse(stdout.at(-1)!).originalRequest.policy.requestId, "foreground");
  const removed = authority.replace(project.key, authority.inspect(project.key).version, "remove-cli", []);
  assert.equal(await runCoreCommand(args, opts), 0);
  assert.equal(JSON.parse(stdout.at(-1)!).current.version, removed.version);
  assert.deepEqual(JSON.parse(stdout.at(-1)!).current.policy.rules, []);
  assert.equal(displayed.length, displaysBeforeReplay, "historical replay after removal must not prompt or regrant");
  const duplicateJson = '[{"id":"one","id":"two","pattern":"**/test.env","permissions":["read"]}]';
  assert.equal(await runCoreCommand(["sensitive-policy", "replace", project.key, removed.version, "duplicate-json", duplicateJson], opts), 1);
  assert.deepEqual(authority.inspect(project.key), removed);
  assert.equal(await runCoreCommand(["sensitive-policy", "replace", "--yes"], opts), 1);
  assert.equal(await runCoreCommand(args, { ...opts, binaryName: "ppa" }), 1);
}));

test("lost publication acknowledgement retains one original effect and inspects before replay", t => fixture(({ authority }) => {
  const empty = authority.inspect("fixture-a"), publish = ProtectedWorkflowStore.prototype.publish;
  t.mock.method(ProtectedWorkflowStore.prototype, "publish", function (this: ProtectedWorkflowStore, ...args: Parameters<typeof publish>) {
    publish.apply(this, args); throw new Error("inert acknowledgement loss after durable publication");
  });
  assert.throws(() => authority.replace("fixture-a", empty.version, "lost-ack", rules), code("POLICY_UNAVAILABLE"));
  t.mock.restoreAll();
  const original = authority.inspectRequest("fixture-a", "lost-ack"); assert.ok(original);
  assert.deepEqual(authority.replace("fixture-a", empty.version, "lost-ack", rules), original);
  assert.equal(authority.inspect("fixture-a").policy!.sequence, 1);
}));

test("post-confirm project-root drift does not publish authority to a different project", () => fixture(({ authority, project }) => {
  const empty = authority.inspect(project.key);
  assert.throws(() => authority.replace(project.key, empty.version, "wrong-root", rules, { ...project, root: join(project.root, "different") }), code("POLICY_CONTEXT"));
  assert.deepEqual(authority.inspect(project.key), empty);
}));

test("per-project stores do not share the primitive's global record-count ceiling", () => fixture(({ root, authority }) => {
  const empty = authority.inspect("fixture-a"), parent = join(root, "authority");
  fs.mkdirSync(parent, { mode: 0o700 });
  // More foreign project buckets than the immutable primitive's record bound.
  for (let index = 0; index < 4097; index++) fs.mkdirSync(join(parent, String(index).padStart(64, "0")), { mode: 0o700 });
  const saved = authority.replace("fixture-a", empty.version, "independent-bucket", rules);
  assert.deepEqual(authority.inspect("fixture-a"), saved);
}));

test("capacity reserves full human removal instead of stranding active rules", () => fixture(async ({ authority, project, root }) => {
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  let snapshot = authority.replace(project.key, authority.inspect(project.key).version, "first", rules);
  const parent = join(root, "authority"), bucket = join(parent, fs.readdirSync(parent)[0]!);
  const firstName = fs.readdirSync(bucket)[0]!, id = firstName.split(".")[0]!;
  // Synthetic valid historical fixture, not 998 live human decisions.
  for (let sequence = 2; sequence <= 999; sequence++) {
    const requestId = `fixture-${sequence}`, previous = snapshot.policy!;
    const next = { ...previous, sequence, previousVersion: snapshot.version, requestId,
      intentSha256: hash([project, snapshot.version, requestId, previous.rules]) };
    fs.writeFileSync(join(bucket, `${id}.transaction-${sequence - 1}.json`), JSON.stringify(next), { mode: 0o600 });
    snapshot = { version: hash(next), policy: next };
  }
  assert.throws(() => authority.replace(project.key, snapshot.version, "cannot-strand", rules), code("POLICY_LIMIT"));
  let terminalCalls = 0; const errors: string[] = [];
  const terminal: OperatorTerminal = { assertAvailable() { terminalCalls++; }, display() { terminalCalls++; }, async confirm() { terminalCalls++; return true; }, async secret() { throw new Error("unreachable"); } };
  assert.equal(await runCoreCommand(["sensitive-policy", "replace", project.key, snapshot.version, "preflight-limit", JSON.stringify(rules)], {
    binaryName: "ppa", io: { stdout() {}, stderr(text) { errors.push(text); } }, sensitivePolicyHost: { authority, terminal, assertOperator() {} },
  }), 1);
  assert.equal(terminalCalls, 0, "known capacity failure must not ask for another unchanged approval");
  assert.ok(errors[0]!.includes("POLICY_LIMIT"));
  const removed = authority.replace(project.key, snapshot.version, "final-removal", []);
  assert.equal(removed.policy!.sequence, 1000); assert.deepEqual(removed.policy!.rules, []);
  assert.deepEqual(authority.inspect(project.key), removed);
  assert.deepEqual(authority.replace(project.key, snapshot.version, "final-removal", []), removed);
  assert.throws(() => authority.replace(project.key, removed.version, "retired", rules), code("POLICY_LIMIT"));
}));

test("replay reaffirms directory durability and bootstrap syncs new ancestor entries", t => fixture(({ authority, project }) => {
  const synced: string[] = [], original = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", (fd: number) => { synced.push(fs.realpathSync(`/proc/self/fd/${fd}`)); original(fd); });
  const empty = authority.inspect(project.key), added = authority.replace(project.key, empty.version, "durable", rules);
  assert.ok(synced.some(path => path.endsWith("/authority")), "new project bucket parent entry is synchronized");
  assert.ok(synced.some(path => path === project.root.slice(0, project.root.lastIndexOf("/"))), "authority parent entry is synchronized");
  let reaffirmed = 0;
  const reaffirm = ProtectedWorkflowStore.prototype.reaffirm;
  t.mock.method(ProtectedWorkflowStore.prototype, "reaffirm", function (this: ProtectedWorkflowStore, ...args: Parameters<typeof reaffirm>) { reaffirmed++; return reaffirm.apply(this, args); });
  assert.deepEqual(authority.replace(project.key, empty.version, "durable", rules), added);
  assert.equal(reaffirmed, 1);
  t.mock.method(ProtectedWorkflowStore.prototype, "reaffirm", () => { throw new Error("inert directory fsync failure"); });
  assert.throws(() => authority.replace(project.key, empty.version, "durable", rules), code("POLICY_UNAVAILABLE"));
  assert.deepEqual(authority.inspectRequest(project.key, "durable"), added);
  t.mock.restoreAll();
}));

test("CLI terminal failures are pre-publication causes, not uncertain policy effects", () => fixture(async ({ authority, project }) => {
  const errors: string[] = [], empty = authority.inspect(project.key);
  const terminal: OperatorTerminal = { assertAvailable() { throw new Error("no terminal"); }, display() { throw new Error("unreachable"); }, async confirm() { throw new Error("unreachable"); }, async secret() { throw new Error("unreachable"); } };
  const result = await runCoreCommand(["sensitive-policy", "replace", project.key, empty.version, "no-terminal", JSON.stringify(rules)], {
    binaryName: "ppa", io: { stdout() {}, stderr(text) { errors.push(text); } }, sensitivePolicyHost: { authority, terminal, assertOperator() {} },
  });
  assert.equal(result, 1); assert.ok(errors[0]!.includes("POLICY_TERMINAL"));
  assert.ok(errors[0]!.includes("did not begin publication")); assert.ok(!errors[0]!.includes("publication is uncertain"));
  assert.deepEqual(authority.inspect(project.key), empty);
}));

test("CLI status failures describe read-only inspection, not policy replacement", () => fixture(async ({ authority }) => {
  const errors: string[] = [];
  assert.equal(await runCoreCommand(["sensitive-policy", "status", "foreign-project"], {
    binaryName: "ppa", io: { stdout() {}, stderr(text) { errors.push(text); } }, sensitivePolicyHost: { authority },
  }), 1);
  assert.ok(errors[0]!.startsWith("Sensitive-file policy inspection did not complete."));
  assert.ok(errors[0]!.includes("POLICY_CONTEXT"));
  assert.ok(!errors[0]!.includes("replacement was not published"));
  assert.ok(errors[0]!.includes("repeat read-only policy inspection"));
}));

test("CLI cancellation does not claim concurrent operator updates retained the displayed prior state", () => fixture(async ({ authority, project }) => {
  const stdout: string[] = [], empty = authority.inspect(project.key);
  const terminal: OperatorTerminal = {
    assertAvailable() {}, display() {}, async secret() { throw new Error("unreachable"); },
    async confirm() { authority.replace(project.key, empty.version, "concurrent", rules); return false; },
  };
  assert.equal(await runCoreCommand(["sensitive-policy", "replace", project.key, empty.version, "cancelled", "[]"], {
    binaryName: "ppa", io: { stdout(text) { stdout.push(text); }, stderr() {} }, sensitivePolicyHost: { authority, terminal, assertOperator() {} },
  }), 1);
  assert.equal(stdout.at(-1), "This replacement was cancelled; it did not publish a policy.");
  assert.equal(authority.inspect(project.key).policy!.requestId, "concurrent");
  assert.equal(authority.inspectRequest(project.key, "cancelled"), null);
}));

test("public diagnostics are bounded, safe, pure text and retain typed causes", () => {
  for (const cause of ["POLICY_OPERATOR", "POLICY_STALE", "POLICY_UNAVAILABLE"] as const) {
    for (const operation of ["status", "replace"] as const) {
      const output = sensitivePolicyDiagnostic(new SensitivePolicyError(cause), operation);
      assert.ok(output.length <= 2000); assert.ok(output.includes(cause));
      for (const label of ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"]) assert.equal(output.split(label).length - 1, 1);
    }
  }
  assert.ok(!sensitivePolicyDiagnostic(new Error("unsafe exception text")).includes("unsafe exception text"));
  const hostile = new Proxy({}, { getPrototypeOf() { throw new Error("hostile exception"); } });
  assert.ok(sensitivePolicyDiagnostic(hostile).includes("POLICY_UNAVAILABLE"));
  const accessor = new SensitivePolicyError("POLICY_REQUEST");
  Object.defineProperty(accessor, "code", { get() { throw new Error("getter must not execute"); } });
  assert.ok(sensitivePolicyDiagnostic(accessor).includes("POLICY_UNAVAILABLE"));
});
