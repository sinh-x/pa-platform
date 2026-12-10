import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { closeDb, emitPidEvent, emitStartedEvent, ensureDeployDir, executeOperation, operationExitCode, TicketStore } from "@pa-platform/pa-core";
import { recordPiProcessIdentity } from "../process-identity.js";
import { Check } from "typebox/value";
import registerPiPaExtension, {
  PI_EXAMPLE_SOURCES,
  PI_EXAMPLE_VERSION,
  PI_PA_MODULES,
  createPaTools,
  interceptToolCall,
  boundJson,
  persistTerminalStatus,
} from "../pi-extension/index.js";
import { readPiTerminalStatus } from "../terminal-status.js";
import { BUNDLED_EDITOR_FACTORIES } from "../pi-extension/bundled-editors.js";
import { registerRepoSetupModule } from "../pi-extension/repo-setup.js";
import { registerLocalSourceToolsModule } from "../pi-extension/local-source-tools.js";
import { registerLocalContentResultModule } from "../pi-extension/local-content-security.js";
import { registerCapabilitySessionModule } from "../pi-extension/capability-session.js";
import { registerOrdinaryReportModule } from "../pi-extension/ordinary-report-tool.js";
import { registerPrivateReleaseModule } from "../pi-extension/private-release-tool.js";
import { registerHerdrLifecycleModule } from "../pi-extension/herdr-lifecycle.js";
import { removePi, setupPi, statusPi } from "../setup.js";

test("Pi setup is confirmation-gated and idempotent for local settings", async () => {
  const root = mkdtempSync(join(tmpdir(), "ppa-setup-"));
  const extension = join(root, "extension");
  const config = join(root, "config");
  const unrelated = join(root, "existing-package");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(extension); mkdirSync(config); mkdirSync(unrelated); mkdirSync(join(root, ".pi"));
  writeFileSync(join(root, ".pi", "settings.json"), `${JSON.stringify({ packages: [unrelated], theme: "dark" }, null, 2)}\n`);
  const first = await setupPi({ local: true, cwd: root, extensionPath: extension, configDir: config, piVersion: "0.84.4", confirm: async () => true });
  const second = await setupPi({ local: true, cwd: root, extensionPath: extension, configDir: config, piVersion: "0.84.4", confirm: async () => { throw new Error("should not confirm"); } });
  assert.equal(first.changed, true);
  assert.equal(second.changed, false);
  assert.deepEqual(JSON.parse(readFileSync(first.settingsPath, "utf8")).packages, [unrelated, extension, config]);
  assert.deepEqual(first.packages.filter((entry) => entry === extension || entry === config), [extension, config]);
  assert.equal(statusPi({ local: true, cwd: root, extensionPath: extension, configDir: config }).configured, true);
  const removed = await removePi({ local: true, cwd: root, extensionPath: extension, configDir: config, confirm: async () => true });
  assert.equal(removed.changed, true);
  const afterRemove = JSON.parse(readFileSync(first.settingsPath, "utf8")) as { packages: string[]; theme: string };
  assert.deepEqual(afterRemove.packages, [unrelated]);
  assert.equal(afterRemove.theme, "dark");
});

test("Pi extension writes an unfiltered structured terminal status side channel", () => {
  const dir = mkdtempSync(join(tmpdir(), "ppa-terminal-status-"));
  const value = "synthetic-side-channel-value";
  const prefix = ["Bea", "rer"].join("");
  persistTerminalStatus([{ role: "assistant", stopReason: "error", errorMessage: `${prefix} ${value}` }], dir, { PA_DEPLOYMENT_ID: "d-extension-audit", PA_DEPLOYMENT_DIR: dir });
  const statusPath = join(dir, "pi-terminal-status.json");
  const status = readPiTerminalStatus(dir);
  assert.equal(status?.stopReason, "error");
  assert.equal(status?.error, `${prefix} ${value}`);
  assert.match(readFileSync(statusPath, "utf8"), new RegExp(value));
  assert.equal(statSync(statusPath).mode & 0o777, 0o600);
  const auditPath = join(dir, "pi-redaction-audit.jsonl");
  const audit = readFileSync(auditPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { surfaceId: string; ruleId: string });
  assert.ok(audit.some((record) => record.surfaceId === "terminal-status" && record.ruleId === "bearer"));
  assert.ok(audit.some((record) => record.surfaceId === "extension-diagnostic" && record.ruleId === "bearer"));
  assert.equal(statSync(auditPath).mode & 0o777, 0o600);
});

test("trusted entrypoint registers only selected editors while preserving attributed PA modules", () => {
  const registered: string[] = [];
  const commands: string[] = [];
  const shortcuts: string[] = [];
  // Registration is mode-scoped. Verify the legacy baseline independently of
  // the deployment running this test; dedicated suites cover the new modes.
  const originalEnvironment = process.env;
  process.env = { ...originalEnvironment, PA_TEAM: "fixture", PA_MODE: "fixture" };
  try {
    registerPiPaExtension({
      registerTool: (tool) => registered.push(tool.name),
      registerCommand: (name) => { commands.push(name); },
      registerShortcut: (shortcut) => { shortcuts.push(shortcut); },
    });
  } finally { process.env = originalEnvironment; }
  assert.equal(PI_EXAMPLE_VERSION, "0.80.8");
  assert.deepEqual(PI_EXAMPLE_SOURCES, [
    "examples/extensions/question.ts",
    "examples/extensions/todo.ts",
    "examples/extensions/status-line.ts",
    "examples/extensions/overlay-qa-tests.ts",
  ]);
  assert.equal(PI_PA_MODULES.length, 16);
  assert.ok(PI_PA_MODULES.includes(registerOrdinaryReportModule), "ordinary report registration is composed without exposing the tool in this unbound fixture");
  assert.ok(PI_PA_MODULES.includes(registerPrivateReleaseModule), "private release registration is composed but not exposed without the selected route");
  assert.ok(PI_PA_MODULES.includes(registerHerdrLifecycleModule), "default-off lifecycle is composed without adding a peer tool");
  assert.ok(PI_PA_MODULES.includes(registerLocalSourceToolsModule), "secured built-in overrides retain shared admission");
  assert.ok(PI_PA_MODULES.includes(registerLocalContentResultModule), "local result protection is a separate module, not a role grant");
  assert.ok(PI_PA_MODULES.includes(registerCapabilitySessionModule), "selected tools register lazily only after native session authentication");
  assert.ok(PI_PA_MODULES.includes(registerRepoSetupModule), "the bounded setup module is registered, but inactive for the ordinary fixture role");
  const expectedEditorCommands = BUNDLED_EDITOR_FACTORIES.flatMap((factory) => {
    if (factory.startsWith("pi-vimmode@")) return ["vimmode"];
    if (factory.startsWith("proper-base@")) return ["fast-global", "__proper-restore-model", "clear", "__proper-cancel-prompt"];
    return [];
  });
  assert.deepEqual(registered, ["read", "bash", "pa_ticket", "pa_bulletin", "pa_registry", "pa_status", "pa_template", "pa_workflow", "pa_decision", "question", "todo"]);
  assert.deepEqual(commands, [...expectedEditorCommands, "pa-context", "pa-git-context"]);
  assert.deepEqual(shortcuts, ["alt+i", "alt+g"]);
});

test("Pi extension exposes additive bounded native ticket schemas, read aliases and truthful comment attribution", async t => {
  const env = process.env, cwd = process.cwd(), root = mkdtempSync(join(tmpdir(), "ppa-native-tool-schema-"));
  closeDb();
  t.after(() => { closeDb(); process.chdir(cwd); process.env = env; rmSync(root, { recursive: true, force: true }); });
  process.env = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(PA_|PI_)/.test(key)));
  const repo = join(root, "repo"), config = join(root, "config");
  mkdirSync(repo); mkdirSync(config);
  Object.assign(process.env, { PA_PLATFORM_CONFIG: config, PA_AI_USAGE_HOME: join(root, "usage"), PA_REGISTRY_DB: join(root, "registry.db") });
  execFileSync("git", ["init", "-b", "develop"], { cwd: repo, stdio: "pipe" }); process.chdir(repo);
  writeFileSync(join(config, "config.yaml"), `repos:\n example:\n  path: ${repo}\n  prefix: EX\n`);
  const store = new TicketStore();
  const primary = store.create({ project: "example", title: "Native schema fixture", summary: "", description: "", status: "idea", type: "feature", priority: "medium", estimate: "M", assignee: "sinh", from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] });
  const deploymentId = "d-318abc", directory = ensureDeployDir(deploymentId);
  emitStartedEvent({ deploymentId, team: "coordinator", mode: "coordinate", runtime: "pi", binary: "ppa", repo, repoRoot: repo, worktreeRoot: repo });
  emitPidEvent({ deploymentId, team: "coordinator", pid: process.pid });
  assert.equal(recordPiProcessIdentity(deploymentId, directory, process.pid), true);
  Object.assign(process.env, { PA_DEPLOYMENT_ID: deploymentId, PA_DEPLOYMENT_DIR: directory, PA_TEAM: "coordinator", PA_MODE: "coordinate", PA_REPO: repo, PA_REPO_ROOT: repo, PA_WORKTREE_ROOT: repo, PA_PI_EXECUTION_MODE: "foreground" });
  const context = { cwd: repo, mode: "tui", sessionManager: { getSessionId: () => "native-schema-fixture", getCwd: () => repo } };
  const tools = new Map(createPaTools().map((tool) => [tool.name, tool]));
  assert.deepEqual([...tools.keys()], ["pa_ticket", "pa_bulletin", "pa_registry", "pa_status"]);
  for (const [name, input] of [
    ["pa_ticket", { action: "list" }],
    ["pa_bulletin", { action: "list" }],
    ["pa_registry", { action: "list" }],
    ["pa_status", { id: "d-not-found" }],
  ] as const) {
    const tool = tools.get(name)!;
    assert.equal(Check(tool.parameters, input), true);
    const result = await tool.execute(`tool-call-${name}`, input, undefined, undefined, undefined);
    assert.deepEqual(result.details, {});
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0]?.type, "text");
    assert.equal(typeof result.content[0]?.text, "string");
  }

  const ticket = tools.get("pa_ticket")!;
  for (const action of ["read", "show", "list"]) assert.equal(Check(ticket.parameters, { action }), true, action);
  for (const input of [
    { action: "inspect", project: "example", id: primary.id },
    { action: "create", project: "example", requestId: "original-create", fields: { title: "New idea" } },
    { action: "update", project: "example", id: primary.id, expectedVersion: "a".repeat(64), fields: { summary: "New summary" } },
    { action: "set-status", project: "example", id: primary.id, requestId: "original-status", expectedVersion: "a".repeat(64), status: "review-uat" },
    { action: "comment", project: "example", id: primary.id, content: "Native comment" },
    { action: "comment", id: primary.id, author: "coordinator/coordinate", content: "Compatibility comment" },
    { action: "archive", project: "example", id: primary.id, expectedVersion: "a".repeat(64) },
    { action: "unarchive", project: "example", id: primary.id, expectedVersion: "a".repeat(64) },
    { action: "move", project: "example", id: primary.id, expectedVersion: "a".repeat(64), destinationProject: "other" },
    { action: "document", request: JSON.stringify({ schemaVersion: "pa-ticket-reference/v1", action: "list", project: "example", ticket: primary.id }) },
  ]) assert.equal(Check(ticket.parameters, input), true, input.action);
  for (const action of ["inspect", "create", "update", "set-status", "comment", "archive", "unarchive", "move", "document", "delete", "other"]) assert.equal(Check(ticket.parameters, { action }), false, action);
  const read = await ticket.execute("tool-call-read", { action: "read", id: primary.id }, undefined, undefined, undefined);
  const show = await ticket.execute("tool-call-show", { action: "show", id: primary.id }, undefined, undefined, undefined);
  assert.equal(read.content[0]?.text, show.content[0]?.text);
  assert.equal(JSON.parse(read.content[0]!.text).id, primary.id);
  const compatible = await ticket.execute("compatibility-comment", { action: "comment", id: primary.id, author: "coordinator/coordinate", content: "Compatibility comment" }, undefined, undefined, context);
  assert.notEqual(compatible.isError, true, compatible.content[0]!.text);
  assert.equal(store.get(primary.id)!.comments.at(-1)!.author, "coordinator/coordinate");
  assert.equal(store.readAudit().at(-1)!.actor, "coordinator/coordinate");
  const foreignLabel = await ticket.execute("foreign-label", { action: "comment", id: primary.id, author: "foreign/agent", content: "Label is not identity" }, undefined, undefined, context);
  assert.notEqual(foreignLabel.isError, true, foreignLabel.content[0]!.text);
  assert.equal(store.get(primary.id)!.comments.at(-1)!.author, "coordinator/coordinate");
  assert.equal(store.readAudit().at(-1)!.actor, "coordinator/coordinate");
  const before = store.get(primary.id), audit = store.readAudit(), tickets = store.list();
  for (const [input, schemaValid] of [
    [{ action: "update" }, false], // Former unknown-action assertion: now a typed action with invalid fields.
    [{ action: "create", project: "example", requestId: "invalid-create", fields: { title: "No status grant", status: "done" } }, false],
    [{ action: "comment", project: "example", id: primary.id, author: "coordinator/coordinate", content: "No mixed grammar" }, false],
  ] as const) {
    assert.equal(Check(ticket.parameters, input), schemaValid);
    const failure = await ticket.execute("invalid-native-request", input, undefined, undefined, context);
    assert.equal(failure.isError, true); assert.equal(failure.details.code, "TICKET_ADMIN_INPUT");
    assert.ok(Buffer.byteLength(failure.content[0]!.text) <= 2000);
    assert.doesNotMatch(failure.content[0]!.text, /No status grant|No mixed grammar/);
    assert.deepEqual(store.get(primary.id), before); assert.deepEqual(store.readAudit(), audit); assert.deepEqual(store.list(), tickets);
  }
  const unauthenticated = await ticket.execute("unbound-compatibility", { action: "comment", id: primary.id, author: "coordinator/coordinate", content: "No caller" }, undefined, undefined, undefined);
  assert.notEqual(unauthenticated.isError, true, unauthenticated.content[0]!.text);
  assert.equal(store.get(primary.id)!.comments.length, before!.comments.length + 1);
  assert.equal(store.get(primary.id)!.comments.at(-1)!.author, "unknown");
  assert.equal(store.readAudit().length, audit.length + 1);
  assert.equal(store.readAudit().at(-1)!.actor, "unknown");
  await assert.rejects(tools.get("pa_bulletin")!.execute("tool-call-error", { action: "other" }, undefined, undefined, undefined), /Only bulletin list is available/);
  assert.match(boundJson({ output: "x".repeat(60_000) }), /truncated/);
});

test("Pi safety interception uses declared path and bounded shell contexts", (t) => {
  const redirect = String.fromCharCode(62);
  const protectedRoot = mkdtempSync(join(tmpdir(), "ppa-protected-alias-"));
  t.after(() => rmSync(protectedRoot, { recursive: true, force: true }));
  const sshDirectory = join(protectedRoot, "." + "ssh");
  const keyName = ["id", "_rsa"].join("");
  const keyPath = join(sshDirectory, keyName);
  const aliasPath = join(protectedRoot, "key-alias");
  mkdirSync(sshDirectory);
  writeFileSync(keyPath, "test fixture\n");
  symlinkSync(keyPath, aliasPath);
  for (const call of [
    { name: "question", input: { question: "Does credentials.json belong in this prose?", options: [] } },
    { name: "todo", input: { action: "add", text: "Document ~/.ssh/id_ed25519 without opening it" } },
    { name: "bash", input: { command: `ppa ticket list --project pa-platform --json ${redirect} /tmp/pap218-tickets.json` } },
    { name: "bash", input: { command: "ppa ticket list --json | python -c 'import json,sys; print(len(json.load(sys.stdin)))'" } },
    { name: "bash", input: { command: "for c in HEAD develop; do git cat-file -e $c && git merge-base HEAD $c && git log -1 $c; done" } },
    { name: "bash", input: { command: `printf ok 2${redirect}&1; exec 3${redirect}&-` } },
    { name: "question", input: { question: "Discuss " + ["cred", "entials"].join("") + " as ordinary prose", options: [] } },
    { name: "question", input: { question: "Explain env cat " + ["cred", "entials"].join("") + " as prose", options: [] } },
    { name: "bash", input: { command: "command printf '%s\\n' " + ["cred", "entials"].join("") } },
    { name: "bash", input: { command: "LABEL=" + ["cred", "entials"].join("") + " sudo printf '%s\\n' ordinary" } },
    { name: "bash", input: { command: "cat README.md || command printf '%s\\n' " + ["cred", "entials"].join("") } },
    { name: "bash", input: { command: "cat README.md & sudo printf '%s\\n' " + ["cred", "entials"].join("") } },
    { name: "bash", input: { command: "cat README.md\ncommand printf '%s\\n' " + ["cred", "entials"].join("") } },
    { name: "bash", input: { command: "cat README.md || env LABEL=ok printf '%s\\n' " + ["cred", "entials"].join("") } },
    { name: "bash", input: { command: "cat README.md & nohup printf '%s\\n' " + ["cred", "entials"].join("") } },
    { name: "bash", input: { command: "cat README.md\nnice -n 5 printf '%s\\n' " + ["cred", "entials"].join("") } },
    { name: "bash", input: { command: "time -p printf '%s\\n' " + ["cred", "entials"].join("") } },
    { name: "bash", input: { command: "/usr/bin/time printf '%s\\n' " + ["cred", "entials"].join("") } },
    { name: "bash", input: { command: "env -S 'sh -c \"printf %s " + ["cred", "entials"].join("") + "\"'" } },
    { name: "bash", input: { command: "curl -o/tmp/pap218-pi-attached.json https://example.test/report.json" } },
    { name: "bash", input: { command: "curl -so /tmp/pap218-pi-cluster.json https://example.test/report.json" } },
    { name: "bash", input: { command: "printf ok | tee /tmp/pap218-pi-tee.log" } },
  ]) assert.equal(interceptToolCall(call).allowed, true, JSON.stringify(call));

  for (const call of [
    { name: "read", input: { path: ".env" } },
    { name: "read", input: { path: `${protectedRoot}/.${"s" + "sh"}/nested/../${keyName}` } },
    { name: "read", input: { path: `${protectedRoot}/.${"s" + "sh"}//${keyName}` } },
    { name: "read", input: { path: aliasPath } },
    { name: "bash", input: { command: "cat ~/.ssh/id_ed25519" } },
    { name: "bash", input: { command: "cat " + ["cred", "entials"].join("") } },
    { name: "bash", input: { command: "curl -o/var/log/report.json https://example.test/report.json" } },
    { name: "bash", input: { command: "curl -so /var/log/report.json https://example.test/report.json" } },
    { name: "bash", input: { command: "curl -so" } },
    { name: "bash", input: { command: "curl -O https://example.test/report.json" } },
    { name: "bash", input: { command: "curl -OJ https://example.test/report.json" } },
    { name: "bash", input: { command: "curl --remote-name https://example.test/report.json" } },
    { name: "bash", input: { command: "curl --remote-header-name https://example.test/report.json" } },
    { name: "bash", input: { command: "printf unsafe | tee ./report.json" } },
    { name: "bash", input: { command: `printf unsafe ${redirect} ./report.json` } },
    { name: "bash", input: { command: "/bin/" + "r" + "m /tmp/pap218-qualified-delete" } },
    { name: "bash", input: { command: "/usr/bin/sudo ./git cle" + "an -fd" } },
    { name: "bash", input: { command: "/bin/bash -lc '/usr/bin/git pu" + "sh origin main --for" + "ce'" } },
    { name: "bash", input: { command: `printf unsafe 2${redirect}1` } },
    { name: "bash", input: { command: `printf unsafe 1${redirect}2` } },
  ]) assert.equal(interceptToolCall(call).allowed, false, JSON.stringify(call));

  for (const command of [
    "command cat " + ["cred", "entials"].join(""),
    "sudo tac " + ["cred", "entials"].join(""),
    "false || command cat " + ["cred", "entials"].join(""),
    "true & sudo tac " + ["cred", "entials"].join(""),
    "printf done\ncommand cat " + ["cred", "entials"].join(""),
  ]) {
    const wrapped = interceptToolCall({ name: "bash", input: { command } });
    assert.equal(wrapped.allowed, false, command);
    assert.match(wrapped.reason ?? "", /Protected path access/, command);
  }
  for (const prefix of ["env", "nohup", "nice", "time"]) {
    for (const boundary of ["false || ", "true & ", "printf done\n"]) {
      const command = `${boundary}${prefix} cat -n ${["cred", "entials"].join("")}`;
      const wrapped = interceptToolCall({ name: "bash", input: { command } });
      assert.equal(wrapped.allowed, false, command);
      assert.match(wrapped.reason ?? "", /Protected path access/, command);
    }
  }
  for (const command of [
    "/usr/bin/time cat " + ["cred", "entials"].join(""),
    "command /run/current-system/sw/bin/time tac " + ["cred", "entials"].join(""),
    "false || /usr/bin/time -p command cat " + ["cred", "entials"].join(""),
    "env -S 'env -S \"cat " + ["cred", "entials"].join("") + "\"'",
    "env --split-string='env --split-string=\"tac " + ["cred", "entials"].join("") + "\"'",
    "env -S 'sh -c \"cat " + ["cred", "entials"].join("") + "\"'",
    "env --split-string='bash -c \"tac " + ["cred", "entials"].join("") + "\"'",
  ]) {
    const wrapped = interceptToolCall({ name: "bash", input: { command } });
    assert.equal(wrapped.allowed, false, command);
    assert.match(wrapped.reason ?? "", /Protected path access/, command);
  }

  const deletion = interceptToolCall({ name: "bash", input: { command: "rm -rf /tmp/pap218-cleanup" } });
  assert.equal(deletion.allowed, false);
  assert.match(deletion.reason ?? "", /ppa trash move '\/tmp\/pap218-cleanup'/);
  assert.match(deletion.reason ?? "", /--reason '[^']+'/);
  assert.match(deletion.reason ?? "", /--yes/);
  assert.equal(interceptToolCall({ name: "read", input: { path: "README.md" } }).allowed, true);
});

test("PAP-364 unavailable native operation is independent of ordinary write admission", async () => {
  const root = mkdtempSync(join(tmpdir(), "rogue-evidence-"));
  try {
    const operation = await executeOperation('{"action":"run","command":"printf fixture"}', "pi", null);
    assert.equal(operationExitCode(operation), 2);
    assert.equal(operation.findings[0]?.code, "OPERATION_SESSION_UNAVAILABLE");
    assert.equal(operation.process, null);
    assert.deepEqual(operation.evidence, []);

    const path = join(root, "ordinary.json"), denied = join(root, ".env");
    const decision = (path: string) => interceptToolCall({ name: "write", input: { path } });
    assert.equal(decision(path).allowed, true);
    const original = Buffer.from('{"probe":"ordinary"}\n');
    writeFileSync(path, original, { flag: "wx" });
    assert.throws(() => writeFileSync(path, "conflict", { flag: "wx" }), { code: "EEXIST" });
    assert.deepEqual(readFileSync(path), original);
    assert.equal(decision(denied).allowed, false);
    assert.equal(existsSync(denied), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("PA JSON output is valid and bounded for ASCII, lines, and multibyte UTF-8", () => {
  for (const value of ["x".repeat(60_000), "é".repeat(30_000), "漢".repeat(30_000), "🔥".repeat(20_000), Array.from({ length: 2_500 }, (_, index) => `line-${index}`)]) {
    const output = boundJson({ output: value });
    assert.ok(Buffer.byteLength(output, "utf8") <= 50 * 1024);
    assert.ok(output.split("\n").length <= 2_000);
    const parsed = JSON.parse(output) as { truncated?: boolean; preview?: string };
    assert.equal(parsed.truncated, true);
    assert.equal(parsed.preview?.includes("�"), false);
  }
});
