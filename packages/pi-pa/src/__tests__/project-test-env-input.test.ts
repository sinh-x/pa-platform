import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { decodeProjectTestEnvInput } from "../project-test-env-input.js";

const encode = (text: string) => new TextEncoder().encode(text);
const allowed = ["TEST_FIXTURE", "TEST_EMPTY"];
const decode = (text: string) => decodeProjectTestEnvInput(encode(text), allowed);

test("literal assignments produce a frozen, prototype-free environment without ambient variables", () => {
  const result = decode("\r\nTEST_FIXTURE=fixture:synthetic=value\r\nTEST_EMPTY=\n");
  assert.equal(result.kind, "decoded");
  assert.deepEqual(Object.keys(result.variables), allowed);
  assert.equal(result.variables.TEST_FIXTURE, "fixture:synthetic=value");
  assert.equal(result.variables.TEST_EMPTY, "");
  assert.equal(Object.getPrototypeOf(result.variables), null);
  assert.equal(Object.isFrozen(result.variables), true);
});

test("unregistered and runtime-controlled keys deny the entire input, without returning partial values", () => {
  for (const key of ["TEST_OTHER", "NODE_OPTIONS", "LD_PRELOAD", "PATH", "HOME", "PA_REPO", "__proto__"]) {
    assert.deepEqual(decode(`TEST_FIXTURE=synthetic\n${key}=synthetic`), { kind: "unsupported", reason: "key" });
  }
  for (const keys of [[], ["PATH"], ["TEST_FIXTURE", "TEST_FIXTURE"], Array<string>(1), Array.from({ length: 33 }, (_, i) => `TEST_KEY_${i}`)]) {
    assert.deepEqual(decodeProjectTestEnvInput(encode(""), keys), { kind: "unsupported", reason: "contract" });
  }
});

test("reject duplicates, ambiguous dotenv syntax and bounded-size violations", () => {
  assert.deepEqual(decode("TEST_FIXTURE=first\nTEST_FIXTURE=second"), { kind: "unsupported", reason: "duplicate" });
  for (const value of ["a\u0000b", "á", "$(false)", "${OTHER}", "a\\b", "a b", "a#b", "'a'", '"a"', "a\r", "a\rb"]) {
    assert.deepEqual(decode(`TEST_FIXTURE=${value}`), { kind: "unsupported", reason: "syntax" });
  }
  for (const text of ["\ufeffTEST_FIXTURE=abc", "TEST_FIXTURE", "# test comment"]) {
    assert.deepEqual(decode(text), { kind: "unsupported", reason: "syntax" });
  }
  assert.equal(decode("TEST_FIXTURE=" + "x".repeat(1024)).kind, "decoded");
  assert.deepEqual(decode("TEST_FIXTURE=" + "x".repeat(1025)), { kind: "unsupported", reason: "size" });
  assert.equal(decode("\n".repeat(16 * 1024)).kind, "decoded");
  assert.deepEqual(decode("\n".repeat(16 * 1024 + 1)), { kind: "unsupported", reason: "size" });
});

test("synthetic Node child observes only decoded input and reports status", () => {
  const result = decode("TEST_FIXTURE=fixture-only\nTEST_EMPTY=\n");
  assert.equal(result.kind, "decoded");
  const check = "process.exitCode = process.env.TEST_FIXTURE === 'fixture-only' && process.env.TEST_EMPTY === '' && process.env.NODE_OPTIONS === undefined && process.env.PA_REPO === undefined ? 0 : 1;";
  const child = spawnSync(process.execPath, ["-e", check], { env: result.variables, stdio: "ignore", timeout: 5000 });
  assert.equal(child.status, 0);
});
