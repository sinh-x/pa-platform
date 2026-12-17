import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeDb, getDeploymentEvents, queryDeploymentStatus, writePiForegroundCompletion } from "@pa-platform/pa-core";
import { handle } from "../bridge/hook.js";
import { runTrackedCodex } from "../run.js";

test("Codex supervisor verifies the handoff, consumes it once and reconciles contradictory evidence", async () => {
  const original = process.env;
  const root = mkdtempSync(join(tmpdir(), "pa-cx-background-"));
  const binary = join(root, "codex");
  const log: string[] = [];
  const io = { stdout: (s: string) => log.push(s), stderr: (s: string) => log.push(s) };
  try {
    process.env = { PATH: original.PATH, HOME: root, PA_PLATFORM_HOME: root, PA_PLATFORM_CONFIG: root,
      PA_AI_USAGE_HOME: root, PA_REGISTRY_DB: join(root, "registry.db"), PA_CXPA_CODEX_BIN: binary };
    writeFileSync(binary, '#!/bin/sh\nprintf "%s\\n" --approve-for-me --json\n', { mode: 0o700 });
    const args = ["--headless", "--model", "fixture", "--ticket", "PAP-1", "--objective", "private"];
    assert.equal(await runTrackedCodex([...args, "--dry-run"], { cwd: root, io, run: assert.fail }), 0);
    assert.match(log.join(" "), /codex exec --approve-for-me --json --model fixture/);
    assert.equal(await runTrackedCodex([], { cwd: root, io, env: { ...process.env, PA_RUN_HEADLESS_SUPERVISOR: "private-marker" }, run: assert.fail }), 1);
    assert.doesNotMatch(log.at(-1)!, /private-marker/);
    assert.match(log.at(-1)!, /pa status --running/);
    const key = createHash("sha256").update(JSON.stringify([root, "general", null])).digest("hex");
    const claim = join(root, "deployments", ".start-" + key);
    for (const content of ["d-123abc", "private-marker", "d-1234\n!"]) {
      writeFileSync(claim, content);
      assert.equal(await runTrackedCodex(args, { cwd: root, io, detach: assert.fail }), 1);
      const message = log.at(-1)!;
      assert.ok(message.length <= 2000);
      assert.match(message, /existing start claim/);
      assert.doesNotMatch(message, /private-marker|\x1b/);
      assert.equal(message.includes("pa status d-123abc"), content === "d-123abc");
      for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(message.split(label + ":").length, 2);
      assert.equal(readFileSync(claim, "utf8"), content);
    }
    rmSync(claim);
    assert.equal(await runTrackedCodex(args, { cwd: root, io, detach: assert.fail, runningSessions: () => { throw Error("private-marker"); } }), 1);
    assert.match(log.at(-1)!, /could not read the registry/);
    assert.doesNotMatch(log.at(-1)!, /private-marker|cxpa status|interactive/);
    const changes = [{ runtime: "pi" }, { version: 3 }, { binary: "/other" }, { cwd: "/" }, { ticket: "PAP-2" },
      { deploymentId: "d-000000" }, { args: ["exec", "--extra"] }];
    for (const scenario of [...changes, "normal", "unfinished", "in_progress", "malformed", "interrupt", "nonzero", "missing", "success", "denied", "receipt", "lost"]) {
      let env: NodeJS.ProcessEnv = {};
      assert.equal(await runTrackedCodex(args, { cwd: root, io, run: assert.fail, detach: async opts => {
        env = { ...opts.env, PA_RUN_HEADLESS_SUPERVISOR: opts.deploymentId };
        if (scenario === "lost") throw Error("reply lost");
        return true;
      } }), scenario === "lost" ? 1 : 0, log.join("\n"));
      const id = env.PA_DEPLOYMENT_ID!;
      const dir = env.PA_DEPLOYMENT_DIR!;
      const file = join(dir, "headless-launch.json");
      const raw = readFileSync(file, "utf8");
      const data = JSON.parse(raw);
      if (scenario === "lost") {
        assert.equal(queryDeploymentStatus(id)?.status, "running");
        assert.equal(await runTrackedCodex(args, { cwd: root, io, detach: assert.fail }), 1);
      } else if (scenario === "normal") {
        assert.equal(await runTrackedCodex(args, { cwd: root, io, detach: assert.fail }), 1);
        const message = log.at(-1)!;
        assert.ok(message.length <= 2000 && message.includes("pa status " + id));
        assert.doesNotMatch(message, /cxpa status|without --headless|interactive/);
        for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(message.split(label + ":").length, 2);
      } else if (typeof scenario === "object") {
        writeFileSync(file, JSON.stringify({ ...data, ...scenario }));
        assert.equal(await runTrackedCodex([], { cwd: root, io, env, run: assert.fail }), 1);
        assert.equal(queryDeploymentStatus(id)?.status, "crashed");
        continue;
      } else if (scenario === "receipt") {
        // Simulate an unavailable denial marker, then remove the obstruction
        // before staging. The independently invalidated receipt must suffice.
        const marker = join(dir, "codex-denied");
        mkdirSync(marker);
        const reply = handle("{", env);
        assert.equal(reply?.hookSpecificOutput.permissionDecision, "deny");
        rmSync(marker, { recursive: true });
        writePiForegroundCompletion(dir, { type: "registry_complete", deploymentId: id,
          timestamp: new Date().toISOString(), status: "success" });
      } else writePiForegroundCompletion(dir, { type: "registry_complete", deploymentId: id,
        timestamp: new Date().toISOString(), status: "success" });
      let runs = 0;
      await runTrackedCodex([], { cwd: root, io, env, run: async (path, argv, opts) => {
        runs++;
        assert.equal(path, binary);
        assert.deepEqual(argv, data.args);
        assert.equal(argv.includes("-c"), false);
        assert.equal(opts.env.PA_HEADLESS_DIGEST, undefined);
        if (scenario === "denied") writeFileSync(join(dir, "codex-denied"), "1");
        const unfinished = scenario === "unfinished" || scenario === "in_progress";
        const events = [{ type: "thread.started", thread_id: id }, { type: "turn.started" },
          unfinished ? { type: scenario === "unfinished" ? "item.started" : "item.completed",
            item: { type: "command_execution", id: "cmd", status: "in_progress", command: "private", exit_code: null } } :
          { type: "item.completed", item: { type: "command_execution", id: "cmd", status: "failed",
            command: "grep private fixture", exit_code: 1 } }, { type: "turn.completed" }];
        if (scenario !== "missing") opts.onData!(Buffer.from(events.map(e => JSON.stringify(e) + "\n").join("")));
        if (scenario === "malformed") opts.onData!(Buffer.from("{"));
        return { exitCode: scenario === "nonzero" ? 2 : 0, signal: scenario === "interrupt" ? "SIGTERM" : null };
      } });
      if (scenario === "nonzero") {
        assert.match(log.at(-1)!, /Codex exited with code 2/);
        assert.doesNotMatch(log.at(-1)!, /private/);
      }
      assert.equal(runs, 1, log.join("\n"));
      assert.equal(await runTrackedCodex([], { cwd: root, io, env, run: assert.fail }), 1);
      const expected = ["normal", "missing", "lost"].includes(scenario) ? "partial" : ["interrupt", "nonzero"].includes(scenario) ? "crashed" : scenario === "success" ? "success" : "failed";
      assert.equal(queryDeploymentStatus(id)?.status, expected, scenario);
      assert.equal(getDeploymentEvents(id).filter(e => ["crashed", "completed"].includes(e.event)).length, 1);
    }
    assert.doesNotMatch(log.join(" "), /private objective|--extra/);
  } finally { closeDb(); process.env = original; rmSync(root, { recursive: true, force: true }); }
});
