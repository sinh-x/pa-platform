import assert from "node:assert/strict";
import test from "node:test";
import { parseProjectTestInvocation, type ProjectTestInvocationProfile } from "../project-test-invocation.js";

const root = "/synthetic/pap335-worktree";
const profile: ProjectTestInvocationProfile = {
  worktreeRoot: root,
  allowedCwds: [".", "backend"],
  testEntry: "backend/test/pap335-smoke.test.mjs",
};
const rootEntry = profile.testEntry;
const backendEntry = "test/pap335-smoke.test.mjs";
const rootCall = (operand: string) => ["node", `--env-file=${operand}`, "--test", rootEntry];

test("equals and space forms select the same backend path with different trusted cwd", () => {
  const fromRoot = parseProjectTestInvocation(profile, root, rootCall("backend/test.env"));
  const fromBackend = parseProjectTestInvocation(profile, `${root}/backend`, ["node", "--env-file", "test.env", "--test", backendEntry]);
  assert.deepEqual(fromRoot, { kind: "candidate", cwd: ".", envPath: "backend/test.env", testEntry: rootEntry });
  assert.deepEqual(fromBackend, { ...fromRoot, cwd: "backend" });
});

test("root and deeper files remain distinct; lexical candidates are not policy grants", () => {
  for (const envPath of ["test.env", "backend/deep/test.env", "backend/other.env"]) {
    assert.deepEqual(parseProjectTestInvocation(profile, root, rootCall(envPath)), { kind: "candidate", cwd: ".", envPath, testEntry: rootEntry });
  }
});

test("foreign, ambiguous, and unregistered working directories fail closed", () => {
  for (const cwd of ["backend", "/", `${root}-foreign/backend`, `${root}/frontend`, `${root}/backend/`, `${root}/backend/..`, `${root}//backend`]) {
    assert.deepEqual(parseProjectTestInvocation(profile, cwd, rootCall("test.env")), { kind: "unsupported", reason: "cwd" });
  }
});

test("unsafe env operands yield bounded reasons only", () => {
  for (const value of ["", "/tmp/test.env", "../test.env", "backend/../test.env", "./test.env", "backend//test.env", "test.env/", ".git/test.env", ".pa/test.env", "--test", "test.env\n", "test.env\r", "test.env\0", "test.env;echo", "$ENV", "test*.env", "backend\\test.env", "x".repeat(4097)]) {
    assert.deepEqual(parseProjectTestInvocation(profile, root, rootCall(value)), { kind: "unsupported", reason: "operand" });
  }
  assert.deepEqual(parseProjectTestInvocation(profile, root, ["node", "--env-file", 42, "--test", rootEntry]), { kind: "unsupported", reason: "operand" });
});

test("only one literal env operand and one pinned test entry are recognized", () => {
  const wrongCalls = [
    ["/usr/bin/node", "--env-file=test.env", "--test", rootEntry],
    ["node", "--env-file-if-exists=test.env", "--test", rootEntry],
    ["node", "--env-file=test.env", "--env-file=other.env", "--test", rootEntry],
    ["node", "--env-file=test.env", "--import", "tsx", "--test", rootEntry],
    ["node", "--env-file=test.env", "--test", "other.test.mjs"],
    ["node", "--env-file=test.env", "--test", "./" + rootEntry],
    ["node", "--env-file=test.env", "--test", rootEntry, "--", "extra"],
    ["node", "--env-file=test.env", "--test", rootEntry, "|", "other"],
    ["cd", "backend", "&&", ...rootCall("test.env")],
    ["NODE_OPTIONS=anything", ...rootCall("test.env")],
    ["npm", "test"],
  ];
  for (const argv of wrongCalls) {
    assert.deepEqual(parseProjectTestInvocation(profile, root, argv), { kind: "unsupported", reason: "invocation" });
  }
  assert.deepEqual(parseProjectTestInvocation(profile, `${root}/backend`, rootCall("test.env")), { kind: "unsupported", reason: "invocation" });
});

test("invalid native profile shapes do not produce an invocation candidate", () => {
  for (const patch of [{ worktreeRoot: "/" }, { worktreeRoot: `${root}/..` }, { testEntry: "../smoke.test.mjs" }, { allowedCwds: [] }, { allowedCwds: ["../backend"] }, { allowedCwds: Array(33).fill(".") }]) {
    assert.deepEqual(parseProjectTestInvocation({ ...profile, ...patch }, root, rootCall("test.env")), { kind: "unsupported", reason: "profile" });
  }
});
