import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generatePrimer } from "../primer/index.js";
import { resolveExecutionPlan } from "../deploy/plan.js";
import type { RepositoryAdmissionOperation } from "../deploy/repository-admission.js";
import type { TeamConfig } from "../types.js";

const generalTeam: TeamConfig = {
  name: "helper", description: "General task team", objective: "Configured objective", agents: [], default_mode: "direct",
  deploy_modes: [{ id: "direct", label: "Direct", mode_type: "interactive", session_kind: "general", requires: ["RC-HEADLESS"] }],
};

function withRegisteredRepo<T>(fn: (root: string, repo: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "general-session-core-"));
  const config = join(root, "config"), repo = join(root, "repo");
  mkdirSync(config); mkdirSync(repo);
  execFileSync("git", ["init", "-b", "develop"], { cwd: repo, stdio: "ignore" });
  writeFileSync(join(config, "config.yaml"), `repos:\n  registered:\n    path: ${repo}\n`);
  const previous = process.env.PA_PLATFORM_CONFIG;
  process.env.PA_PLATFORM_CONFIG = config;
  try { return fn(root, repo); }
  finally {
    if (previous === undefined) delete process.env.PA_PLATFORM_CONFIG; else process.env.PA_PLATFORM_CONFIG = previous;
    rmSync(root, { recursive: true, force: true });
  }
}

for (const declared of [true, false]) test(`general Pi plan is non-locking without Git status or lease access (${declared ? "declared" : "legacy"})`, () => {
  withRegisteredRepo((root, repo) => {
    const team = declared ? generalTeam : { ...generalTeam, name: "rogue-one", deploy_modes: [{ ...generalTeam.deploy_modes![0]!, session_kind: undefined }] };
    const operations: RepositoryAdmissionOperation[] = [];
    const plan = resolveExecutionPlan({
      request: { team: team.name, mode: "direct", objective: "Ship directly", repo }, teamConfig: team,
      runtime: "pi", deploymentId: "d-000123", deploymentDir: join(root, "deployments", "d-000123"),
      activityLogPath: join(root, "activity.jsonl"), environment: { PA_MODE: "other" }, timeoutSeconds: 60,
      observeRepositoryAdmissionOperation: operation => operations.push(operation),
      captureRepositoryGitSnapshot: () => { throw new Error("unexpected Git status"); },
    });
    assert.equal(plan.team, team.name);
    assert.equal(plan.mode, "direct");
    assert.equal(plan.rogue_one, true);
    assert.equal(plan.ticketRequired, false);
    assert.equal(plan.repositoryAdmission.access, "non-locking");
    assert.equal(plan.repositoryAdmission.ownershipIntent, "none");
    assert.deepEqual(operations, []);
    assert.equal(plan.objective, "Ship directly");
    assert.equal(plan.environment.PA_MODE, "direct");
    assert.equal(plan.environment.PA_ROGUE_ONE, "1");
    assert.equal(Object.isFrozen(plan), true);
  });
});

for (const withGuide of [true, false]) test(`general primer renders configured objective, audit and only selected guides (${withGuide})`, () => {
  withRegisteredRepo((root, repo) => {
    const guide = "docs/helper.md", body = "Configured helper guide fixture";
    const file = join(root, "helper.md"); writeFileSync(file, body);
    const paths: string[] = [];
    const primer = generatePrimer({
      runtime: "pi", teamConfig: { ...generalTeam, ...(withGuide ? { global_docs: [guide] } : {}) },
      objective: "Ship directly", repository: { repoKey: "registered", repoRoot: repo }, rogueOne: true, invocationChannel: "cli",
      resolveFile(path) { paths.push(path); assert.equal(path, guide); return file; },
      toolReference: { runtime: "pi", markdown: "Use runtime tools exposed by this session." },
    });
    assert.match(primer, /Team: helper\nMode: direct/);
    for (const text of ["Ship directly", "Configured objective", "repo_key: registered", "Use runtime tools exposed by this session", "## Evidence Routes", "GENERAL SESSION ACTIVE", "Invocation channel: cli", "does not assert direct human approval"]) assert.ok(primer.includes(text), text);
    assert.deepEqual(paths, withGuide ? [guide] : []);
    assert.equal(primer.split(body).length - 1, Number(withGuide));
  });
});
