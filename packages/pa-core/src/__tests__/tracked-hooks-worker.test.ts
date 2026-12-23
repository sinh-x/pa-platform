import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { fork } from "node:child_process";
import test from "node:test";
import { bindHooks } from "../tracked-hooks/release.js";
import { decisionBudget, evaluator } from "../tracked-hooks/supervisor.js";
import { mapRequest } from "../tracked-hooks/request.js";
import { fixtureOwner } from "./tracked-hooks-owner.js";

const call = { name: "Bash", cwd: process.cwd(), input: { command: "pwd" } };

test("supervisor counts startup and rejects expiry, revocation, invalid and stale replies without retry", async t => {
  const root = mkdtempSync(join(tmpdir(), "pa-clock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { binding } = bindHooks("pi", false, {}, false, fixtureOwner(root));
  const budget = decisionBudget(1500, 200, 300);
  assert.equal(budget, 1000);
  assert.equal(decisionBudget(250, 0, 0), 0);
  for (const outcome of ["pass", "revoked", "stale", "invalid", "exact", "late", "spawn", "lost", "deny"]) {
    let now = 0, calls = 0, eligible = true, effects = 0;
    const service = evaluator(binding!, "L", () => eligible, () => {
      if (outcome === "spawn") now = budget;
      const child = Object.assign(new EventEmitter(), {
        send(message: { id: string; generation: string }) {
          calls++;
          now = outcome === "exact" ? budget : outcome === "late" ? budget + 1 : budget - 1;
          eligible = outcome !== "revoked";
          const reply = { api: "pa-tool-check/v1", decision: outcome === "deny" ? "deny" : "pass",
            ...(["invalid", "deny"].includes(outcome) ? { reason: "protected-path" } : {}) };
          if (outcome === "lost") child.emit("disconnect");
          child.emit("message", { id: message.id, generation: outcome === "stale" ? "M" : "L", reply });
        },
        kill() { child.emit("close"); },
      });
      return child as unknown as ChildProcess;
    }, () => now);
    if (!await service.check(call, budget)) effects++;
    assert.equal(calls, outcome === "spawn" ? 0 : 1);
    assert.equal(effects, outcome === "pass" ? 1 : 0, outcome);
    service.dispose();
  }
});

test("a real synchronous worker hang blocks the effect and is reaped before recovery", async t => {
  const root = mkdtempSync(join(tmpdir(), "pa-sync-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lease = fixtureOwner(root)();
  const entry = "hooks/shared/tool-check/index.mjs";
  const code = `import { realpathSync } from 'node:fs';
const original = realpathSync.native;
realpathSync.native = path => {
  if (path.endsWith('/blocked-lookup')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  return original(path);
};
export const api = 'pa-tool-check/v1';
export function createContext() { return {}; }
export function evaluate(request) {
  if (request.command === 'hang') while (true) {}
  return { api, decision: 'pass' };
}`;
  writeFileSync(join(lease.root, entry), code);
  lease.pins[entry] = createHash("sha256").update(code).digest("hex");
  const { binding } = bindHooks("pi", false, {}, false, () => lease);
  let running = 0, peak = 0;
  const service = evaluator(binding!, "L", lease.eligible, () => {
    const worker = fork(new URL("../../dist/tracked-hooks/worker.js", import.meta.url), [], { execArgv: [], env: {}, silent: true });
    peak = Math.max(peak, ++running);
    worker.once("close", () => { running--; });
    return worker;
  });
  t.after(() => service.dispose());
  assert.equal(await service.check(call), undefined);
  let effects = 0;
  if (!await service.check({ ...call, input: { command: "hang" } }, 80)) effects++;
  assert.equal(effects, 0);
  assert.equal(await service.check(call), undefined);
  if (!await service.check({ ...call, cwd: root + "/blocked-lookup" }, 80)) effects++;
  assert.equal(effects, 0);
  assert.equal(await service.check(call), undefined);
  assert.ok(await service.check({ ...call, input: { command: "pwd", cmd: "other" } }));
  assert.equal(await service.check(call), undefined);
  assert.equal(peak, 1);
  assert.equal(running, 1);
});

test("a missing worker close consumes only the next call's budget and never starts a replacement", async t => {
  const root = mkdtempSync(join(tmpdir(), "pa-stop-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { binding } = bindHooks("pi", false, {}, false, fixtureOwner(root));
  let starts = 0;
  const child = Object.assign(new EventEmitter(), { send() { child.emit("disconnect"); }, kill() {} });
  const service = evaluator(binding!, "L", () => true, () => { starts++; return child as unknown as ChildProcess; });
  t.after(() => service.dispose());
  assert.ok(await service.check(call));
  assert.ok(await service.check(call, 30));
  assert.equal(starts, 1);
  child.emit("close");
  assert.ok(service.drained);
});

test("one normalized request contains shell patch and all secondary operands", () => {
  const patch = "*** Begin Patch\n*** Update File: a\n*** Move to: b\n@@\n-old\n+new\n*** End Patch";
  const cmd = "apply_patch <<'PATCH'\n" + patch + "\nPATCH";
  const route = { runtime: "codex", mode: "interactive" } as const;
  const req = mapRequest(route, { name: "functions.exec_command", input: { cmd, path: ["a", "b"], file_path: "c" }, cwd: process.cwd() });
  assert.deepEqual(req.paths, ["a", "b", "c"]);
  assert.equal("patch" in req && req.patch, patch);
  assert.equal("command" in req && req.command, cmd);
  assert.throws(() => mapRequest(route, { ...call, input: { cmd, command: cmd } }));
  assert.throws(() => mapRequest(route, { ...call, input: { cmd, path: ["a", null] } }));
});
