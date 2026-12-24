import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixtureOwner } from "./tracked-hooks-owner.js";
import { bindingDigest, bindHooks } from "../tracked-hooks/release.js";
import { serveChecks } from "../tracked-hooks/server.js";
import { callback, decisionTime } from "../tracked-hooks/channel.js";

test("handoff consumes a retained binding once and rejects replacement or cancellation", t => {
  const root = mkdtempSync(join(tmpdir(), "pa-transfer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const owner = fixtureOwner(root);
  const { lease, binding } = bindHooks("pi", true, {}, false, owner);
  const digest = bindingDigest(binding!);
  for (const id of ["valid", "changed", "cancel"]) owner.offer(id, lease!, binding!);
  lease!.dispose();
  owner.cancel("cancel");
  assert.throws(() => owner.claim("cancel", digest));
  assert.throws(() => owner.claim("changed", "different"));
  const held = owner.claim("valid", digest);
  assert.deepEqual(held.binding, binding);
  assert.throws(() => owner.claim("valid", digest));
  held.lease.dispose();
});

test("check cleanup preserves replacement sockets, files and directories", async t => {
  const root = mkdtempSync(join(tmpdir(), "pa-cleanup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { lease, binding } = bindHooks("pi", true, {}, false, fixtureOwner(root));
  for (const kind of ["normal", "file", "directory", "socket"]) {
    const launch = () => serveChecks({ lease: lease!, binding: binding! }, "generation", root);
    const service = await launch(), path = service.env.PA_HOOK_SOCKET, dir = dirname(path);
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    if (kind === "directory") {
      renameSync(dir, join(root, "moved"));
      mkdirSync(dir);
    }
    if (kind === "file" || kind === "socket") renameSync(path, join(root, kind));
    if (kind === "file") writeFileSync(path, "sentinel");
    if (kind === "socket") {
      const other = await launch();
      renameSync(other.env.PA_HOOK_SOCKET, path);
      t.after(() => other[Symbol.dispose]());
    }
    service[Symbol.dispose]();
    assert.equal(existsSync(dir), kind !== "normal");
    if (kind === "file") assert.equal(readFileSync(path, "utf8"), "sentinel");
    if (kind === "socket") assert.ok(existsSync(path));
  }
  lease!.dispose();
});

for (const runtime of ["pi", "claudecode", "codex"] as const) for (const headless of [false, true]) {
  test(`private check channel · ${runtime} · ${headless ? "headless" : "interactive"}`, async t => {
    const root = mkdtempSync(join(tmpdir(), "pa-route-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const id = "d-abc123", dir = join(root, "deployments", id);
    mkdirSync(dir, { recursive: true });
    const calls = join(root, "calls");
    const lease = { ...fixtureOwner(root)(), timing: { windowMs: 1500, setupMs: 200, marginMs: 300 } };
    let eligible = true;
    lease.eligible = () => eligible;
    const entry = "hooks/shared/tool-check/index.mjs";
    const trace = join(root, "trace");
    const code = `import { appendFileSync, realpathSync } from "node:fs";
      export const api = "pa-tool-check/v1";
      export function createContext(options) { return options; }
      export function evaluate(req, ctx) {
        appendFileSync(${JSON.stringify(calls)}, ctx.runtime + "." + ctx.mode + "\\n");
        appendFileSync(${JSON.stringify(trace)}, JSON.stringify({pid:process.pid, dispatch:Date.now()})+"\\n");
        if (req.paths.includes("late")) while (true) {}
        if (req.paths.includes("lookup")) {
          const lookup = realpathSync.native;
          realpathSync.native = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
          realpathSync.native(".");
          realpathSync.native = lookup;
        }
        return req.paths.includes("protected") ? { api, decision: "deny", reason: "protected-path" } : { api, decision: "pass" };
      }`;
    writeFileSync(join(lease.root, entry), code);
    lease.pins[entry] = createHash("sha256").update(code).digest("hex");
    const archive = process.env.PAP463_D02_ARCHIVE;
    if (archive) {
      const bytes = readFileSync(archive);
      assert.equal(createHash("sha256").update(bytes).digest("hex"),
        "591eb6604963f4375894851b6b119e9bc1578bae5db9adb90b60c0373dd972ce");
      for (const path of Object.keys(lease.pins)) {
        const file = execFileSync("tar", ["-xOf", "-", path], { input: bytes });
        writeFileSync(join(lease.root, path), file);
        lease.pins[path] = createHash("sha256").update(file).digest("hex");
      }
    }
    const { binding } = bindHooks(runtime, headless, {}, false, () => lease);
    using server = await serveChecks({ binding: binding!, lease }, "L", process.cwd());
    assert.equal(binding!.budget, 1000);
    assert.equal(decisionTime({ ...server.env, PA_HOOK_BUDGET: "2000" }, 0, () => 0).remaining(), 1000);
    const host = runtime === "pi" ? undefined : spawn(process.execPath, ["-e", `
      process.on("message", ({ script, args, env, input }) => {
        const { stdout, stderr, status } = require("node:child_process").spawnSync(process.execPath,
          [script, ...args], { env, input, encoding: "utf8", timeout: 8000 });
        process.send({ stdout, stderr, status });
      });
    `], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    t.after(() => { host?.kill(); });
    server.attach(host?.pid ?? process.pid);
    const env = { ...server.env, PA_TRACK_ONLY: "1", PA_AI_USAGE_HOME: root, PA_DEPLOYMENT_DIR: dir,
      PA_CODEX_LAUNCH: "L", PA_DEPLOYMENT_ID: id };
    writeFileSync(join(dir, "codex-launch.json"), JSON.stringify({ nonce: "L", cwd: process.cwd(), check: true }));
    writeFileSync(join(dir, "session-id-codex.txt"), "thread");
    const request = async (path: string, generation = "L") => {
      const context = { ...env, PA_HOOK_GENERATION: generation };
      const input = { path: ["ordinary", path] };
      if (runtime === "pi") return callback(context)({ name: "Read", input, cwd: process.cwd() });
      const script = fileURLToPath(new URL(`../../../${runtime}-pa/dist/bridge/hook.js`, import.meta.url));
      const result = once(host!, "message");
      host!.send({ script, args: runtime === "claudecode" ? ["PreToolUse", "--track-only"] : [],
        env: context, input: JSON.stringify({ session_id: "thread", hook_event_name: "PreToolUse",
          cwd: process.cwd(), tool_name: "Read", tool_input: input }) });
      const [{ stdout: output, stderr: error, status }] = await result;
      assert.equal(status, 0, error);
      assert.equal(error, "");
      return output ? JSON.parse(output).hookSpecificOutput.permissionDecisionReason : undefined;
    };
    assert.equal(await request("plain"), undefined);
    assert.ok(await request("plain", "M"));
    if (archive) {
      assert.match(await request(".env"), /protected resource/);
      assert.equal(await request("plain"), undefined);
      eligible = false;
      assert.ok(await request("plain"));
      t.diagnostic("Approved D02 · secondary denial, healthy next call and withdrawal");
      return;
    }
    assert.match(await request("protected"), /protected resource/);
    let effects = 0;
    for (const fault of ["late", "lookup"]) {
      const ingress = Date.now();
      const reason = await request(fault);
      const response = Date.now();
      if (!reason) effects++;
      const firstPossibleEffect = Date.now();
      const { pid, dispatch } = JSON.parse(readFileSync(trace, "utf8").trim().split("\n").at(-1)!);
      assert.ok(dispatch >= ingress && dispatch <= response);
      assert.ok(reason);
      assert.equal(effects, 0);
      assert.ok(response - ingress < 1500, "synthetic host window exceeded: " + (response - ingress));
      const gone = () => {
        try { process.kill(pid, 0); return false; }
        catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
      };
      for (let i = 0; i < 100 && !gone(); i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(gone(), "worker still owned or unreaped");
      t.diagnostic(JSON.stringify({ fault, ingress, dispatch, response, firstPossibleEffect, effects, cleanup: Date.now() }));
      let healthy = 0;
      if (!await request("plain")) healthy++;
      assert.equal(healthy, 1);
    }
    eligible = false;
    assert.ok(await request("plain"));
    assert.equal(readFileSync(calls, "utf8"), (runtime + (headless ? ".headless" : ".interactive") + "\n").repeat(6));
  });
}
