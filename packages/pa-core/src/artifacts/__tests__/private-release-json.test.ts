import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { privateReleaseJson, PrivateReleaseError, type PrivateReleaseCause, type PrivateReleaseRequest } from "../private-release-json.js";

const task = "release-prep-fixture";
const ref = "arn:aws:secretsmanager:us-east-1:111111111111:secret:example-only";
const secrets = [{ name: "JWT_SECRET", valueFrom: ref }];
const config = ` { "region": "us-east-1", "label": "préparation", "secrets": ${JSON.stringify(secrets)} }\r\n`;
const create = { task, action: "create", kind: "config-draft", content: config } as const;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const verify = { task, action: "verify", kind: "config-draft", sha256: digest(config) } as const;
function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "pa-private-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "deployments/d-123abc"), artifacts = join(dir, "artifacts"), checks = join(artifacts, "checks");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const folder = join(checks, task), file = join(folder, "config-draft.json");
  return { root, dir, artifacts, checks, folder, file, run: (request: PrivateReleaseRequest) => privateReleaseJson(dir, request) };
}
function rejects(run: () => unknown, code: PrivateReleaseCause) {
  assert.throws(run, err => err instanceof PrivateReleaseError && err.code === code && err.message === code);
}

test("creates only named release JSON at 0600, reopens exact UTF-8 bytes inside owned 0700 task", t => {
  const f = fixture(t);
  const receipt = f.run(create);
  assert.deepEqual(receipt, { path: f.file, bytes: Buffer.byteLength(config), sha256: digest(config) });
  assert.deepEqual(readFileSync(f.file), Buffer.from(config));
  assert.deepEqual(f.run(verify), receipt);
  const taskDefinition = JSON.stringify({ family: "fixture", containerDefinitions: [{ name: "fixture", image: "fixture:sample", secrets, environment: [{ name: "LOG_LEVEL", value: "info" }] }] }) + "\n";
  const outcome = f.run({ ...create, kind: "task-definition", content: taskDefinition });
  assert.deepEqual(outcome, f.run({ ...verify, kind: "task-definition", sha256: digest(taskDefinition) }));
  assert.deepEqual(readFileSync(outcome.path), Buffer.from(taskDefinition));
  for (const [path, mode] of [[f.folder, 0o700], [f.file, 0o600], [outcome.path, 0o600]] as const) {
    const st = statSync(path);
    assert.equal(st.mode & 0o7777, mode);
    assert.equal(st.uid, process.getuid!());
  }
  assert.deepEqual(readdirSync(f.folder).sort(), ["config-draft.json", "task-definition.json"]);
});

test("rejects traversal, absolute and foreign paths, unexpected kinds, malformed and oversized JSON before effects", t => {
  const f = fixture(t);
  for (const slug of ["../foreign", "/absolute", "release-prep-../../d-123bcd", "release-prep-x\n", "release-prep-ümlaut", "release-prep-a\\b", "release-prep-" + "x".repeat(65)]) {
    rejects(() => f.run({ ...create, task: slug }), "input");
  }
  rejects(() => f.run({ ...create, kind: "../foreign" as typeof create.kind }), "input");
  for (const content of ["", "[]", "{}{}", '{"a":1,"\\u0061":2}', '{"value":1e999}', '{"value":"\udc00"}', '{"value":"' + 'é'.repeat(33_000) + '"}']) {
    rejects(() => f.run({ ...create, content }), "input");
  }
  rejects(() => f.run({ ...create, kind: "task-definition" }), "input");
  rejects(() => f.run(verify), "directory");
  assert(!existsSync(f.artifacts));
});

test("rejects credential values and non-reference secret entries with no file or directory creation", t => {
  const f = fixture(t);
  for (const content of [
    '{"environment":{"JWT_SECRET":"short-fixture-literal"}}',
    '{"environment":[{"name":"DB_\\u0050ASSWORD","value":"fixture-literal"}]}',
    '{"secrets":[{"name":"JWT_SECRET","valueFrom":"not-an-arn"}]}',
    JSON.stringify({ secrets: [{ ...secrets[0], value: "fixture-literal" }] }),
    '{"environment":[{"name":"SERVICE_TOKEN","value":"arn:aws:ssm:us-east-1:111111111111:parameter/fixture"}]}',
    '{"repositoryCredentials":{"credentialsParameter":"fixture-literal"}}',
    '{"secretOptions":[{"name":"key","valueFrom":"fixture-literal"}]}',
    '{"authUrl":"https://example:fixture-value@invalid.example/path"}',
    JSON.stringify({ harmlessField: "-----BEGIN " + "PRIVATE KEY-----" }),
  ]) rejects(() => f.run({ ...create, content }), "sensitive");
  assert(!existsSync(f.artifacts));
});

test("applies local sensitive content policy to decoded text before creating directories", t => {
  const f = fixture(t), oldConfig = process.env.PA_PLATFORM_CONFIG;
  t.after(() => { if (oldConfig === undefined) delete process.env.PA_PLATFORM_CONFIG; else process.env.PA_PLATFORM_CONFIG = oldConfig; });
  process.env.PA_PLATFORM_CONFIG = f.root;
  writeFileSync(join(f.root, "sensitive-patterns.yaml"), 'contents: ["LOCAL-PRIVATE-FIXTURE"]\n', { mode: 0o600 });
  rejects(() => f.run({ ...create, content: '{"label":"LOCAL-PRIVATE-\\u0046IXTURE"}' }), "sensitive");
  assert(!existsSync(f.artifacts));
});

test("rejects ownership mismatch on a pinned task directory", t => {
  const f = fixture(t);
  mkdirSync(f.folder, { recursive: true, mode: 0o700 });
  const stat = fs.fstatSync;
  fs.fstatSync = ((fd: number) => {
    const result = stat(fd);
    if (fs.readlinkSync(`/proc/self/fd/${fd}`) === f.folder) result.uid += 1;
    return result;
  }) as typeof stat;
  syncBuiltinESMExports();
  try { rejects(() => f.run(create), "directory"); }
  finally { fs.fstatSync = stat; syncBuiltinESMExports(); }
  assert(!existsSync(f.file));
});

test("rejects symlink ancestors and destinations, unsafe mode, overwrite, hardlink and digest drift", async t => {
  for (const target of ["artifacts", "checks", "folder"] as const) await t.test(`symlink ${target}`, t => {
    const f = fixture(t), external = join(f.root, "external");
    mkdirSync(external, { mode: 0o700 });
    if (target !== "artifacts") mkdirSync(target === "checks" ? f.artifacts : f.checks, { recursive: true, mode: 0o700 });
    symlinkSync(external, f[target]);
    rejects(() => f.run(create), "directory");
    assert.deepEqual(readdirSync(external), []);
  });
  await t.test("unsafe modes and file links", t => {
    const f = fixture(t);
    mkdirSync(f.folder, { recursive: true, mode: 0o700 });
    chmodSync(f.checks, 0o772);
    rejects(() => f.run(create), "directory");
    chmodSync(f.checks, 0o700); chmodSync(f.folder, 0o750);
    rejects(() => f.run(create), "directory");
    chmodSync(f.folder, 0o700);
    const existing = join(f.root, "existing");
    writeFileSync(existing, config, { mode: 0o600 });
    symlinkSync(existing, f.file);
    rejects(() => f.run(create), "conflict");
    rejects(() => f.run(verify), "readback");
    assert.equal(readFileSync(existing, "utf8"), config);
    const hardlink = join(f.folder, "release-config.json");
    linkSync(existing, hardlink);
    rejects(() => f.run({ ...verify, kind: "release-config" }), "readback");
  });
  await t.test("preserve the original on overwrite and recheck digest/mode", t => {
    const f = fixture(t);
    f.run(create);
    rejects(() => f.run({ ...create, content: '{"replacement":true}' }), "conflict");
    assert.equal(readFileSync(f.file, "utf8"), config);
    rejects(() => f.run({ ...verify, sha256: digest("other") }), "readback");
    chmodSync(f.file, 0o640);
    rejects(() => f.run(verify), "readback");
  });
});
