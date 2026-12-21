import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { TREEHOUSE_TIMEOUT_MS } from "../deploy/treehouse.js";
import { runObserver } from "../worktree-return/observer-transport.js";

function fixture(t: TestContext, body: string) {
  const cwd = mkdtempSync(join(tmpdir(), "observer test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const executable = join(cwd, "observer ; private.cjs");
  writeFileSync(executable, `#!${process.execPath}
    const fs = require("node:fs");
    fs.appendFileSync("calls", "1");
    ${body}
  `, { mode: 0o700 });
  return { executable, cwd, env: { TREEHOUSE_ROOT: cwd } };
}

for (const exitCode of [0, 2]) {
  test(`one fixed invocation with closed input and private exit ${exitCode}`, async (t) => {
    assert.equal(TREEHOUSE_TIMEOUT_MS, 15_000);
    const input = fixture(t, `
      process.exitCode = ${exitCode};
      console.log(JSON.stringify({
        args: process.argv.slice(2), cwd: process.cwd(), env: process.env,
        stdin: fs.readFileSync(0, "utf8"), status: ${exitCode} ? "refusal" : "success"
      }));
    `);
    assert.deepEqual(JSON.parse(JSON.stringify(await runObserver(input))), {
      ok: true, exitCode,
      payload: {
        args: ["--json"], cwd: input.cwd, env: input.env, stdin: "",
        status: exitCode ? "refusal" : "success",
      },
    });
    assert.equal(readFileSync(join(input.cwd, "calls"), "utf8"), "1");
  });
}

test("exact byte limit and chunked overflow, including multibyte text", async (t) => {
  const body = `process.stdout.write(JSON.stringify({a:"é"}) + " ".repeat(1048576 - 10));`;
  assert.equal((await runObserver(fixture(t, body))).ok, true);
  assert.deepEqual(await runObserver(fixture(t, body + 'setImmediate(() => process.stdout.write(" "));')), { ok: false });
});

const failures = {
  stderr: 'console.log("{}"); console.error("private")',
  flood: 'process.stderr.write("x".repeat(1048577))',
  empty: "",
  malformed: 'console.log("private")',
  multiple: 'console.log("{} {}")',
  encoding: "process.stdout.write(Buffer.from([34, 255, 34]))",
  unexpected: 'console.log("{}"); process.exitCode = 1',
  signal: 'console.log("{}"); process.kill(process.pid, "SIGTERM")',
};
for (const [name, body] of Object.entries(failures)) {
  test(`rejects ${name} without disclosing any response`, async (t) => {
    const input = fixture(t, body);
    assert.deepEqual(await runObserver(input), { ok: false });
    assert.equal(readFileSync(join(input.cwd, "calls"), "utf8"), "1");
  });
}

test("no lookup or fallback for invalid invocation", async (t) => {
  const input = fixture(t, 'console.log("{}")');
  for (const change of [{ executable: "node" }, { executable: join(input.cwd, "absent") },
    { cwd: "." }, { env: undefined as never }]) {
    assert.deepEqual(await runObserver({ ...input, ...change }), { ok: false });
  }
});

function active(pid: number): boolean {
  try {
    return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

for (const earlyExit of [false, true]) {
  test(`deadline cleans only the observer group, early leader exit = ${earlyExit}`, { timeout: 6000 }, async (t) => {
    const unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { stdio: "ignore" });
    t.after(() => { unrelated.kill(); });
    const worker = `
      process.on("SIGTERM", () => {});
      require("node:fs").writeFileSync("ready", String(process.pid));
      setTimeout(() => {}, 8000);
    `;
    const input = fixture(t, `
      process.on("SIGTERM", () => {});
      require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(worker)}], { stdio: "inherit" });
      fs.writeFileSync("leader", String(process.pid));
      console.log("{}");
      if (${earlyExit}) process.exit(0);
    `);
    const start = performance.now();
    assert.deepEqual(await runObserver(input, 1000), { ok: false });
    assert.ok(performance.now() - start >= 950 && performance.now() - start < 4000);
    const pids = ["leader", "ready"].map(file => Number(readFileSync(join(input.cwd, file), "utf8")));
    for (let i = 0; i < 50 && pids.some(active); i++) await delay(20);
    assert.equal(pids.some(active), false);
    assert.ok(active(unrelated.pid!));
    assert.equal(readFileSync(join(input.cwd, "calls"), "utf8"), "1");
  });
}

test("refusal limit counts padding and duplicate keys are decoded before comparison", async (t) => {
  for (const size of [4096, 4097]) {
    const input = fixture(t, `process.stdout.write("{}".padEnd(${size})); process.exitCode = 2;`);
    assert.equal((await runObserver(input)).ok, size === 4096);
  }
  for (const text of ['{"code":1,"code":2}', '{"slots":[{"name":1,"\\u006eame":1}]}',
    '{"count":1e-400}', '{"count":1.00000000000000001}', '{"id":"\\ud800"}']) {
    assert.deepEqual(await runObserver(fixture(t, `process.stdout.write(${JSON.stringify(text)})`)), { ok: false });
  }
});
