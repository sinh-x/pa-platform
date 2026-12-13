import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { observeTrackedCheckout } from "../deploy/tracked-checkout.js";
import { runTrackedSession, type TrackedRuntime } from "../deploy/tracked-run.js";
import { builderFixture, clearPaEnvironment } from "./builder-session-fixture.js";

clearPaEnvironment();

test("launch observations distinguish checkout types; a missing or stalled Git returns unknown", () => {
  const f = builderFixture();
  try {
    assert.deepEqual(observeTrackedCheckout(f.repo, process.env), { kind: "primary checkout", checkoutRoot: f.repo, primaryRoot: f.repo, branch: "develop" });
    assert.deepEqual(observeTrackedCheckout(f.checkout, process.env), { kind: "linked worktree", checkoutRoot: f.checkout, primaryRoot: f.repo, branch: "detached HEAD" });
    assert.equal(observeTrackedCheckout(f.dir, process.env).kind, "not a Git repository");
    assert.equal(observeTrackedCheckout(f.repo, { PATH: f.dir }).kind, "unknown");
    writeFileSync(join(f.dir, "git"), "#!/bin/sh\nexec sleep 20\n", { mode: 0o755 });
    const started = Date.now();
    assert.equal(observeTrackedCheckout(f.repo, { PATH: `${f.dir}:${process.env.PATH}` }).kind, "unknown");
    assert.ok(Date.now() - started < 3000);
  } finally { f.cleanup(); }
});

test("the selected mode's ticket rule runs before worktree selection, registry, primer or child", async () => {
  const f = builderFixture();
  const teams = join(f.dir, "teams");
  process.env.PA_PLATFORM_TEAMS = teams;
  try {
    mkdirSync(teams);
    writeFileSync(join(teams, "sample.yaml"), JSON.stringify({ name: "sample", objective: "Sample", agents: [], default_mode: "needs-id", deploy_modes: [{ id: "needs-id", require_ticket: true }, { id: "open" }] }));
    const errors: string[] = [];
    let children = 0;
    const deps = { cwd: f.repo, env: {}, run: async () => { children++; return { exitCode: 0 }; }, io: { stdout() {}, stderr(s: string) { errors.push(s); } } };
    for (const [runtime, cli] of [["pi", "ppa"], ["claudecode", "cpa"]] as const) {
      const adapter: TrackedRuntime = { runtime, cli, label: cli, defaultModel: "fixture", sessionFileName: "id", command: () => ({ binary: cli, args: [] }) };
      for (const extra of [[], ["--dry-run"], ["--ticket-worktree"], ["--dry-run", "--ticket-worktree"]]) {
        assert.equal(await runTrackedSession(["--team", "sample", ...extra], adapter, deps), 1);
        const error = errors.pop()!;
        assert.match(error, /mode needs-id needs a ticket/);
        assert.match(error, /Add --ticket <ID>/);
        assert.ok(error.length <= 2000);
        for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(error.split(`${label}:`).length, 2);
      }
      if (runtime === "pi") {
        assert.equal(children, 0);
        assert.equal(existsSync(join(f.dir, "ai-usage", "deployments")), false);
        assert.equal(existsSync(process.env.PA_REGISTRY_DB!), false);
      }
      const start = children;
      for (const [args, env] of [[[], { PA_TICKET_ID: "ABSENT-1" }], [["--ticket", "ABSENT-2"], {}], [["--mode", "open"], {}]] as const) {
        assert.equal(await runTrackedSession(["--team", "sample", ...args], adapter, { ...deps, env }), 0);
      }
      assert.equal(children, start + 3);
    }
  } finally { delete process.env.PA_PLATFORM_TEAMS; f.cleanup(); }
});
