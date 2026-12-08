import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveExecutionPlan, type ExecutionPlan } from "../deploy/plan.js";
import { DeployModeSelectionError, resolveDeployMode, validateDeployRequestFields, type DeployRequest } from "../deploy/control.js";
import { MAX_REPOSITORY_DIAGNOSTIC_CHARS } from "../repos.js";
import { repositoryMutationLeasePath, type RepositoryAdmissionOperation, type RepositoryGitSnapshot } from "../deploy/repository-admission.js";
import type { TeamConfig } from "../types.js";
import { READONLY_DOCUMENT_PROFILE, parseModeCapabilityBinding, parseModeCapabilityPolicy } from "../mode-capabilities.js";
import { RogueOneConfigError } from "../deploy/rogue-one-config.js";

function team(skill?: string): TeamConfig {
  return {
    name: "builder",
    description: "builder",
    objective: "objective",
    agents: [],
    default_mode: "implement",
    deploy_modes: [{
      id: "implement",
      label: "Implement",
      ...(skill ? { skills: [{ name: skill, "inject-as": "reference" as const }] } : {}),
    }],
  };
}

test("strict mode resolution rejects unknown explicit/default and retired selections without substitution or input disclosure", () => {
  const orchestrator = { id: "orchestrator", label: "Orchestrator", require_ticket: true };
  const directOnly: TeamConfig = { ...team(), default_mode: "orchestrator", deploy_modes: [orchestrator] };
  assert.equal(resolveDeployMode(directOnly), orchestrator);
  assert.equal(resolveDeployMode(directOnly, "orchestrator"), orchestrator);
  assert.equal(resolveDeployMode(team(), "implement")?.id, "implement", "old configured bootstrap remains distinct");
  assert.equal(resolveDeployMode({ ...team(), default_mode: undefined, deploy_modes: undefined }), undefined);
  assert.throws(() => resolveDeployMode({ ...directOnly, name: "rogue-one", default_mode: "unused" }, "implement"), RogueOneConfigError);
  const rogueMode = { id: "direct", label: "Direct", mode_type: "interactive" as const, require_ticket: false };
  assert.equal(resolveDeployMode({ ...directOnly, name: "rogue-one", default_mode: "direct", deploy_modes: [rogueMode] }), rogueMode, "Rogue-One now honors configured selection without ordinary admission");
  for (const id of ["implement", "private-sentinel", "", "\u0000private-sentinel", "x".repeat(5000)]) {
    for (const explicit of [true, false]) {
      assert.throws(() => resolveDeployMode(explicit ? directOnly : { ...directOnly, default_mode: id }, explicit ? id : undefined), (error: unknown) => {
        assert.ok(error instanceof DeployModeSelectionError);
        assert.match(error.message, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
        assert.ok(error.message.length <= 2000);
        assert.doesNotMatch(error.message, /private-sentinel|x{50}|\u0000/);
        return true;
      });
    }
  }
  assert.throws(() => resolveDeployMode({ ...directOnly, deploy_modes: [orchestrator, orchestrator] }), DeployModeSelectionError);
  for (const mode of ["", null, {}, 1, "\u0000private-sentinel"]) {
    const result = validateDeployRequestFields({ team: "builder", mode });
    assert.ok("error" in result);
    if ("error" in result) assert.match(result.error, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
  }
});

test("native draft/reasoning names cannot enter generic deployment through explicit or default selection", () => {
  for (const id of ["auto-draft", "auto-draft-isolated-v1", "auto-reasoning", "auto-reasoning-shortlist-v1"]) {
    const mode = { id, label: "Native-only draft" };
    const config: TeamConfig = { ...team(), name: "requirements", default_mode: id, deploy_modes: [mode] };
    for (const explicit of [true, false]) {
      assert.throws(() => resolveDeployMode(config, explicit ? id : undefined), (error: unknown) => {
        assert.ok(error instanceof DeployModeSelectionError);
        assert.match(error.message, /^(?:Draft|Reasoning session) not started:.*\n\nCondition:.*\nSource:.*\nReason:.*\nCorrection:.*\nResume Action:/s);
        assert.ok(error.message.length <= MAX_REPOSITORY_DIAGNOSTIC_CHARS);
        for (const label of ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"]) assert.equal(error.message.split(label).length, 2);
        return true;
      });
    }
    for (const runtime of ["pi"] as const) {
      assert.throws(() => resolveExecutionPlan({ request: { team: "requirements", mode: id, force: true, background: true },
        teamConfig: config, mode, runtime, deploymentId: "d-111111", deploymentDir: "/must-not-write",
        activityLogPath: "/must-not-write/activity.jsonl", environment: {}, timeoutSeconds: 60,
        captureRepositoryGitSnapshot: () => { throw new Error("repository access must not happen"); },
        observeRepositoryAdmissionOperation: () => { throw new Error("admission must not happen"); },
      }), DeployModeSelectionError);
    }
  }
  const retained = { id: "analyze-auto", label: "Existing analyze-auto" };
  assert.equal(resolveDeployMode({ ...team(), name: "requirements", default_mode: retained.id, deploy_modes: [retained] }), retained);
});

test("immutable planning revalidates the original request before repository, skill or admission effects", () => {
  const configured = { id: "orchestrator", label: "Orchestrator" };
  const directOnly: TeamConfig = { ...team(), default_mode: "orchestrator", deploy_modes: [configured] };
  const effects: string[] = [];
  for (const request of [
    { mode: "implement" }, { mode: "implement", force: true }, { mode: "implement", resume: "d-111111" },
    { mode: "implement", background: true, force: true }, { mode: "private-sentinel" }, {},
  ]) {
    assert.throws(() => resolveExecutionPlan({
      request: { team: "builder", repo: "/must-not-resolve", ...request },
      teamConfig: Object.keys(request).length ? directOnly : { ...directOnly, default_mode: "private-sentinel" },
      mode: configured, runtime: "pi", deploymentId: "d-111111", deploymentDir: "/must-not-write",
      activityLogPath: "/must-not-write/activity.jsonl", environment: {}, timeoutSeconds: 60,
      captureRepositoryGitSnapshot: () => { effects.push("git"); throw new Error("forbidden"); },
      observeRepositoryAdmissionOperation: (operation) => effects.push(operation),
    }), DeployModeSelectionError);
  }
  assert.deepEqual(effects, []);
  assert.throws(() => resolveExecutionPlan({ request: { team: "builder", mode: "orchestrator" },
    teamConfig: directOnly, mode: { id: "implement", label: "stale selection" }, runtime: "pi",
    deploymentId: "d-111111", deploymentDir: "/must-not-write", activityLogPath: "/must-not-write/activity.jsonl",
    environment: {}, timeoutSeconds: 60,
  }), DeployModeSelectionError);
});

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

interface ExecutionRepoFixture {
  root: string;
  config: string;
  repo: string;
  linked: string;
}

function initializeRepo(path: string): void {
  mkdirSync(path);
  git(["init", "-b", "develop"], path);
  git(["config", "user.email", "test@example.com"], path);
  git(["config", "user.name", "Test"], path);
  writeFileSync(join(path, "README.md"), "# Test\n");
  git(["add", "README.md"], path);
  git(["commit", "-m", "initial"], path);
}

function createFixture(name: string): ExecutionRepoFixture {
  const root = mkdtempSync(join(tmpdir(), `execution-plan-${name}-`));
  const config = join(root, "config");
  const repo = join(root, "repo");
  const linked = join(root, "linked");
  mkdirSync(config);
  initializeRepo(repo);
  git(["worktree", "add", "-b", `feature/${name}`, linked], repo);
  writeFileSync(join(config, "config.yaml"), `repos:\n  registered:\n    path: ${repo}\n`);
  return { root, config, repo, linked };
}

function withPlatformConfig<T>(config: string, callback: () => T): T {
  const previous = process.env["PA_PLATFORM_CONFIG"];
  process.env["PA_PLATFORM_CONFIG"] = config;
  try {
    return callback();
  } finally {
    if (previous === undefined) delete process.env["PA_PLATFORM_CONFIG"];
    else process.env["PA_PLATFORM_CONFIG"] = previous;
  }
}

test("PAP-318 profile plans derive read-only semantics independently of public names and reject widened or noncanonical routes", () => {
  const fixture = createFixture("readonly-profile");
  try { withPlatformConfig(fixture.config, () => {
    const policy = parseModeCapabilityPolicy({ version: "pa-mode-capabilities/v1", allow: ["context.read"] });
    const mode = { id: "report", label: "Report", objective: "docs/report.md", document_profile: READONLY_DOCUMENT_PROFILE, capability_policy: policy };
    const teamConfig: TeamConfig = { name: "builder", description: "Public name is not role authority", agents: [], objective: "unused", deploy_modes: [mode] };
    const binding = parseModeCapabilityBinding({ schemaVersion: "pa-mode-capability-binding/v3", configRoot: fixture.config, configRevision: "a".repeat(40), resourcePath: "teams/builder.yaml", resourceSha256: "b".repeat(64),
      profile: READONLY_DOCUMENT_PROFILE, policy, repoKey: "registered", identity: { publicTeam: "builder", publicMode: "report", effectiveTeam: "requirements", effectiveMode: "analyze", actor: "requirements/analyze" }, resources: [{ path: "teams/builder.yaml", sha256: "b".repeat(64) }] });
    const options = { request: { team: "builder", mode: "report" }, teamConfig, mode, runtime: "pi" as const, deploymentId: "d-318001", deploymentDir: fixture.root,
      activityLogPath: join(fixture.root, "activity.jsonl"), environment: { PA_TEAM: "builder", PA_MODE: "report" }, timeoutSeconds: 60, cwd: fixture.repo, modeCapabilityBinding: binding };
    const plan = resolveExecutionPlan(options);
    assert.equal(plan.team, "builder"); assert.equal(plan.mode, "report"); assert.equal(plan.repositoryAdmission.access, "read-only"); assert.equal(plan.repositoryAdmission.ownershipIntent, "none");
    for (const request of [{ force: true }, { background: true }, { resume: "d-318999" }, { ticketWorktree: true }]) assert.throws(() => resolveExecutionPlan({ ...options, request: { ...options.request, ...request } }));
    assert.throws(() => resolveExecutionPlan({ ...options, cwd: fixture.linked }));
    assert.throws(() => resolveExecutionPlan({ ...options, environment: { PA_TEAM: "requirements", PA_MODE: "analyze" } }));
    assert.throws(() => resolveExecutionPlan({ ...options, modeCapabilityBinding: undefined }));
    assert.throws(() => resolveExecutionPlan({ ...options, runtime: "opencode" as never }));
    for (const name of ["analyst", "evidence-lab", "builder", "requirements"]) {
      assert.throws(() => resolveExecutionPlan({ ...options, teamConfig: { ...teamConfig, name }, mode: undefined, modeCapabilityBinding: undefined,
        request: { team: name }, environment: {} }), /CAPABILITY_PROFILE/, `missing mode must not create a generic ${name} route`);
    }
  }); } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

function resolveRepoPlan(repo: string | undefined, fixture: ExecutionRepoFixture, deploymentId = "d-plan", cwd?: string): ExecutionPlan {
  const teamConfig = team();
  return resolveExecutionPlan({
    request: { team: "builder", mode: "implement", ...(repo ? { repo } : {}) },
    teamConfig,
    mode: teamConfig.deploy_modes?.[0],
    runtime: "pi",
    deploymentId,
    deploymentDir: join(fixture.root, deploymentId),
    activityLogPath: join(fixture.root, deploymentId, "activity.jsonl"),
    environment: { PA_REPO: "/stale/request/path" },
    timeoutSeconds: 60,
    ...(cwd ? { cwd } : {}),
  });
}

test("selection-only plans freeze dual-root evidence and exclude protected builder environment", () => {
  const fixture = createFixture("selection");
  try {
    withPlatformConfig(fixture.config, () => {
      const evidence = {
        repoKey: "registered", repoRoot: fixture.repo, ticket: "PAP-234", worktreeRoot: fixture.linked,
        gitDir: git(["rev-parse", "--path-format=absolute", "--git-dir"], fixture.linked),
        gitCommonDir: git(["rev-parse", "--path-format=absolute", "--git-common-dir"], fixture.linked),
        leaseId: "lease-234", leaseHolder: "pa:registered:PAP-234", branch: "feature/selection",
        baseSha: git(["rev-parse", "HEAD"], fixture.linked), headSha: git(["rev-parse", "HEAD"], fixture.linked),
      };
      const options = {
        request: { team: "requirements", ticket: "PAP-234", ticketWorktree: true },
        teamConfig: { ...team(), name: "requirements" }, runtime: "pi" as const, deploymentId: "d-aabbcc",
        deploymentDir: fixture.root, activityLogPath: join(fixture.root, "activity.jsonl"), timeoutSeconds: 60,
        cwd: fixture.linked, ticketWorktreeSelection: evidence,
        environment: { PA_REPO: "/wrong", PA_TICKET_SLOT: "inherited-slot", PA_REPOSITORY_PERMIT: "2" },
      };
      const plan = resolveExecutionPlan(options);
      assert.equal(Object.isFrozen(plan.ticketWorktreeSelection), true);
      assert.equal(plan.repoRoot, fixture.repo);
      for (const path of [plan.worktreeRoot, plan.repositoryCwd, plan.memoryDocumentRoot, plan.environment.PA_REPO, plan.environment.PA_WORKTREE_ROOT]) assert.equal(path, fixture.linked);
      assert.equal(plan.repositoryAdmission.ownershipIntent, "none");
      assert.equal(plan.treehouse, undefined);
      for (const key of ["PA_TREEHOUSE_LEASE_ID", "PA_TREEHOUSE_LEASE_HOLDER", "PA_TICKET_SLOT", "PA_REPOSITORY_PERMIT"] as const) assert.equal(plan.environment[key], "");
      evidence.headSha = "0".repeat(40);
      assert.notEqual(plan.ticketWorktreeSelection?.headSha, evidence.headSha);
      assert.throws(() => resolveExecutionPlan({ ...options, ticketWorktreeSelection: undefined }), /requires authenticated/);
      for (const override of [{ repoRoot: fixture.linked }, { worktreeRoot: fixture.repo }, { gitDir: "/wrong" }, { ticket: "PAP-235" }, { leaseHolder: "pa:other:PAP-234" }, { baseSha: "short" }]) {
        assert.throws(() => resolveExecutionPlan({ ...options, ticketWorktreeSelection: { ...evidence, ...override } }), /selection-only evidence/);
      }
      assert.throws(() => resolveExecutionPlan({ ...options, request: { ...options.request, invocationChannel: "agent-api" } }), /selection-only evidence/);
    });
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("execution plans are immutable and resolve selected skill paths", () => {
  const fixture = createFixture("immutable");
  const skillPath = join(fixture.root, "pa-cli", "SKILL.md");
  mkdirSync(join(fixture.root, "pa-cli"));
  writeFileSync(skillPath, "# pa-cli\n");
  try {
    const plan = withPlatformConfig(fixture.config, () => resolveExecutionPlan({
      request: { team: "builder", mode: "implement" },
      teamConfig: team("pa-cli"),
      mode: team("pa-cli").deploy_modes?.[0],
      runtime: "pi",
      deploymentId: "d-plan01",
      deploymentDir: fixture.root,
      activityLogPath: join(fixture.root, "activity.jsonl"),
      environment: { PA_TEAM: "builder" },
      timeoutSeconds: 60,
      skillsDir: fixture.root,
      cwd: fixture.repo,
    }));
    assert.equal(plan.skills[0]?.path, skillPath);
    assert.equal(plan.repoKey, "registered");
    assert.equal(plan.repoRoot, fixture.repo);
    assert.equal(plan.worktreeRoot, fixture.repo);
    assert.equal(plan.repositoryCwd, fixture.repo);
    assert.equal(plan.repositoryKind, "primary");
    assert.equal(plan.memoryDocumentRoot, fixture.repo);
    assert.equal(plan.objective, "objective");
    assert.equal(plan.userObjectiveOverride, undefined);
    assert.equal(plan.environment.PA_REPO, fixture.repo);
    assert.equal(Object.isFrozen(plan), true);
    assert.equal(Object.isFrozen(plan.skills), true);
    assert.equal(Object.isFrozen(plan.environment), true);
    assert.equal(plan.repositoryAdmission.access, "exclusive-builder");
    assert.equal(plan.repositoryAdmission.ownershipIntent, "acquire-before-spawn");
    assert.equal(Object.isFrozen(plan.repositoryAdmission), true);
    assert.equal(Object.isFrozen(plan.repositoryAdmission.gitSnapshot), true);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("execution plans preserve user objective authority and repository-keyed guides", () => {
  const fixture = createFixture("guides");
  const teamConfig = team();
  const mode = teamConfig.deploy_modes![0]!;
  mode.objective = "configured objective";
  mode.project_guides = { registered: ["docs/registered.md"], unrelated: ["docs/unrelated.md"] };
  try {
    const plan = withPlatformConfig(fixture.config, () => resolveExecutionPlan({
      request: { team: "builder", mode: "implement", objective: "operator override" },
      teamConfig,
      mode,
      runtime: "pi",
      deploymentId: "d-guides",
      deploymentDir: fixture.root,
      activityLogPath: join(fixture.root, "activity.jsonl"),
      environment: {},
      timeoutSeconds: 60,
      cwd: fixture.repo,
    }));
    assert.equal(plan.objective, "operator override");
    assert.equal(plan.userObjectiveOverride, "operator override");
    assert.deepEqual(plan.memoryDocuments, ["docs/registered.md"]);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("missing selected skills fail with team, mode, name, and attempted path", () => {
  const fixture = createFixture("missing-skill");
  try {
    withPlatformConfig(fixture.config, () => {
      assert.throws(() => resolveExecutionPlan({
        request: { team: "builder", mode: "implement" },
        teamConfig: team("missing"),
        mode: team("missing").deploy_modes?.[0],
        runtime: "pi",
        deploymentId: "d-plan02",
        deploymentDir: fixture.root,
        activityLogPath: join(fixture.root, "activity.jsonl"),
        environment: {},
        timeoutSeconds: 60,
        skillsDir: fixture.root,
        cwd: fixture.repo,
      }), /team 'builder'.*mode 'implement'.*skill 'missing'.*attempted path/);
    });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("registered key and exact root produce identical repository plan fields", () => {
  const fixture = createFixture("exact");
  try {
    withPlatformConfig(fixture.config, () => {
      const byKey = resolveRepoPlan("registered", fixture, "d-key");
      const byPath = resolveRepoPlan(fixture.repo, fixture, "d-path");
      assert.deepEqual(
        { key: byKey.repoKey, root: byKey.repoRoot, cwd: byKey.repositoryCwd, memoryRoot: byKey.memoryDocumentRoot, paRepo: byKey.environment.PA_REPO },
        { key: byPath.repoKey, root: byPath.repoRoot, cwd: byPath.repositoryCwd, memoryRoot: byPath.memoryDocumentRoot, paRepo: byPath.environment.PA_REPO },
      );
    });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("Pi plans authenticate omitted linked-worktree CWD while explicit and non-Pi paths remain rejected", () => {
  const fixture = createFixture("linked-resolution");
  const nested = join(fixture.linked, "nested");
  mkdirSync(nested);
  try {
    withPlatformConfig(fixture.config, () => {
      const plan = resolveRepoPlan(undefined, fixture, "d-cwd", nested);
      assert.equal(plan.repoKey, "registered");
      assert.equal(plan.repoRoot, fixture.repo);
      assert.equal(plan.worktreeRoot, fixture.linked);
      assert.equal(plan.repositoryCwd, fixture.linked);
      assert.equal(plan.repositoryKind, "linked");
      assert.equal(plan.memoryDocumentRoot, fixture.linked);
      assert.equal(plan.environment.PA_REPO, fixture.linked);
      assert.equal(plan.environment.PA_WORKTREE_ROOT, fixture.linked);
      assert.equal(plan.repositoryAdmission.gitSnapshot?.branch, "feature/linked-resolution");

      assert.throws(() => resolveRepoPlan(fixture.linked, fixture, "d-explicit"), (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.ok(message.length <= MAX_REPOSITORY_DIAGNOSTIC_CHARS);
        assert.match(message, /linked Git working tree/i);
        assert.match(message, /Corrective action/i);
        return true;
      });
      assert.throws(() => resolveExecutionPlan({
        request: { team: "builder", mode: "implement" },
        teamConfig: team(),
        mode: team().deploy_modes?.[0],
        runtime: "opencode" as never,
        deploymentId: "d-retired",
        deploymentDir: fixture.root,
        activityLogPath: join(fixture.root, "activity.jsonl"),
        environment: {},
        timeoutSeconds: 60,
        cwd: nested,
      }), (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.ok(message.length <= MAX_REPOSITORY_DIAGNOSTIC_CHARS);
        assert.match(message, /runtime is retired/i);
        assert.match(message, /(?:only an explicit Pi runtime is supported|runtime is retired)/i);
        return true;
      });
    });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("authenticated Treehouse plans scope runtime repository environment to the worktree while retaining canonical identity", () => {
  const fixture = createFixture("treehouse-env");
  const teamConfig = team();
  try {
    withPlatformConfig(fixture.config, () => {
      const head = git(["rev-parse", "HEAD"], fixture.linked);
      const plan = resolveExecutionPlan({
        request: { team: "builder", mode: "implement", ticket: "PAP-216" },
        teamConfig,
        mode: teamConfig.deploy_modes?.[0],
        runtime: "pi",
        deploymentId: "d-treehouse-env",
        deploymentDir: join(fixture.root, "d-treehouse-env"),
        activityLogPath: join(fixture.root, "d-treehouse-env", "activity.jsonl"),
        environment: { PA_REPO: "/stale/canonical-assumption", PA_WORKTREE_ROOT: "/stale/worktree" },
        timeoutSeconds: 60,
        cwd: fixture.linked,
        treehouse: {
          authority: "standalone-implement",
          ticket: "PAP-216",
          path: fixture.linked,
          leaseId: "lease-216",
          leaseHolder: "pa:registered:PAP-216",
          branch: "feature/treehouse-env",
          branchState: "materialized",
          baseSha: head,
          headSha: head,
          ticketSlotId: "pa:registered:PAP-216",
          repositoryPermit: 2,
        },
      });
      assert.equal(plan.repoRoot, fixture.repo);
      assert.equal(plan.worktreeRoot, fixture.linked);
      assert.equal(plan.repositoryCwd, fixture.linked);
      assert.equal(plan.treehouse?.path, fixture.linked);
      assert.equal(plan.environment.PA_REPO, fixture.linked);
      assert.equal(plan.environment.PA_WORKTREE_ROOT, fixture.linked);
    });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a self-asserted parent deployment ID never changes child planning or grants borrowed ownership", () => {
  const fixture = createFixture("parent-id-alone");
  const teamConfig = team();
  try {
    const request: DeployRequest & { parentDeploymentId: string } = {
      team: "builder",
      mode: "implement",
      repo: "registered",
      ticket: "PAP-191",
      background: true,
      force: true,
      parentDeploymentId: "d-parent",
    };
    const plan = withPlatformConfig(fixture.config, () => resolveExecutionPlan({
      request,
      teamConfig,
      mode: teamConfig.deploy_modes?.[0],
      runtime: "pi",
      deploymentId: "d-child",
      deploymentDir: join(fixture.root, "d-child"),
      activityLogPath: join(fixture.root, "d-child", "activity.jsonl"),
      environment: {},
      timeoutSeconds: 60,
      cwd: fixture.repo,
    }));
    assert.equal(plan.repositoryAdmission.access, "exclusive-builder");
    assert.equal(plan.repositoryAdmission.launchMode, "background");
    assert.equal(plan.repositoryAdmission.ownershipIntent, "acquire-before-spawn");
    assert.equal("parentDeploymentId" in plan, false);
    assert.equal("capability" in plan.environment, false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("two same-root plans independently reach the injected spawn seam without ownership mutation", async () => {
  const fixture = createFixture("same-root");
  try {
    const gitMetadataBefore = readdirSync(join(fixture.repo, ".git")).sort();
    const plans = withPlatformConfig(fixture.config, () => [
      resolveRepoPlan("registered", fixture, "d-first"),
      resolveRepoPlan(fixture.repo, fixture, "d-second"),
    ]);
    const spawned: string[] = [];
    const injectedSpawn = async (plan: ExecutionPlan): Promise<void> => {
      assert.equal(plan.repoRoot, fixture.repo);
      assert.equal(plan.environment.PA_REPO_ROOT, fixture.repo);
      assert.deepEqual(Object.keys(plan.environment).sort(), ["PA_MAX_RUNTIME", "PA_REPO", "PA_REPO_ROOT", "PA_WORKTREE_ROOT"]);
      spawned.push(plan.lifecycle.deploymentId);
    };

    await Promise.all(plans.map(injectedSpawn));

    assert.deepEqual(spawned.sort(), ["d-first", "d-second"]);
    assert.deepEqual(readdirSync(join(fixture.repo, ".git")).sort(), gitMetadataBefore);
    assert.equal(plans[0]!.environment.PA_REPO, plans[1]!.environment.PA_REPO);
    assert.equal(plans[0]!.repositoryAdmission.ownershipIntent, "acquire-before-spawn");
    assert.equal(plans[1]!.repositoryAdmission.ownershipIntent, "acquire-before-spawn");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

const dirtySnapshot: RepositoryGitSnapshot = Object.freeze({
  branch: "feature/PAP-174-dirty",
  head: "b".repeat(40),
  stagedCount: 1,
  unstagedCount: 2,
  untrackedCount: 3,
  dirty: true,
  statusSummary: "M  staged.ts\\n M unstaged.ts\\n?? untracked.ts",
});

test("all requirements modes bypass Git status and lease operations even with dirty and live-looking evidence", () => {
  const fixture = createFixture("requirements-bypass");
  const leasePath = repositoryMutationLeasePath(fixture.repo);
  const exactEvidence = JSON.stringify({ deploymentId: "d-live", processFingerprint: { pid: process.pid, startTimeTicks: "live", bootId: "fixture" } });
  writeFileSync(leasePath, exactEvidence);
  const requirements: TeamConfig = {
    name: "requirements",
    description: "requirements",
    objective: "analyze",
    agents: [],
    default_mode: "analyze",
    deploy_modes: ["analyze", "review", "review-auto", "review-auto-openai", "focus", "focus-openai", "spike", "spike-minimax", "spike-openai", "analyze-auto", "analyze-auto-openai"].map((id) => ({ id, label: id })),
  };
  const operations: RepositoryAdmissionOperation[] = [];
  const spawned: string[] = [];
  try {
    withPlatformConfig(fixture.config, () => {
      for (const mode of requirements.deploy_modes ?? []) {
        const plan = resolveExecutionPlan({
          request: { team: requirements.name, mode: mode.id, background: true },
          teamConfig: requirements,
          mode,
          runtime: "pi",
          deploymentId: `d-${mode.id}`,
          deploymentDir: join(fixture.root, `d-${mode.id}`),
          activityLogPath: join(fixture.root, `d-${mode.id}`, "activity.jsonl"),
          environment: {},
          timeoutSeconds: 60,
          cwd: fixture.repo,
          captureRepositoryGitSnapshot: () => { throw new Error(`requirements/${mode.id} inspected Git status`); },
          observeRepositoryAdmissionOperation: (operation) => operations.push(operation),
        });
        assert.deepEqual(plan.repositoryAdmission, {
          access: "read-only",
          launchMode: "background",
          ownershipIntent: "none",
          force: false,
        });
        spawned.push(plan.lifecycle.deploymentId);
      }
    });
    assert.deepEqual(operations, []);
    assert.deepEqual(spawned, ["d-analyze", "d-review", "d-review-auto", "d-review-auto-openai", "d-focus", "d-focus-openai", "d-spike", "d-spike-minimax", "d-spike-openai", "d-analyze-auto", "d-analyze-auto-openai"]);
    assert.equal(readFileSync(leasePath, "utf8"), exactEvidence);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("other teams retain non-locking planning behavior without Git status inspection", () => {
  const fixture = createFixture("non-locking");
  const maintenance: TeamConfig = { name: "maintenance", description: "maintenance", objective: "inspect", agents: [], default_mode: "fix", deploy_modes: [{ id: "fix", label: "Fix" }] };
  try {
    const plan = withPlatformConfig(fixture.config, () => resolveExecutionPlan({
      request: { team: "maintenance", mode: "fix", background: true, force: true },
      teamConfig: maintenance,
      mode: maintenance.deploy_modes?.[0],
      runtime: "pi",
      deploymentId: "d-maintenance",
      deploymentDir: join(fixture.root, "d-maintenance"),
      activityLogPath: join(fixture.root, "d-maintenance", "activity.jsonl"),
      environment: {},
      timeoutSeconds: 60,
      cwd: fixture.repo,
      captureRepositoryGitSnapshot: () => { throw new Error("non-locking team inspected Git status"); },
    }));
    assert.deepEqual(plan.repositoryAdmission, { access: "non-locking", launchMode: "background", ownershipIntent: "none", force: true });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("dirty foreground builders retain immutable evidence while dirty background builders reject without ownership", () => {
  const fixture = createFixture("dirty-builder");
  const teamConfig = team();
  const operations: RepositoryAdmissionOperation[] = [];
  try {
    withPlatformConfig(fixture.config, () => {
      const foreground = resolveExecutionPlan({
        request: { team: "builder", mode: "implement", force: true },
        teamConfig,
        mode: teamConfig.deploy_modes?.[0],
        runtime: "pi",
        deploymentId: "d-foreground",
        deploymentDir: join(fixture.root, "d-foreground"),
        activityLogPath: join(fixture.root, "d-foreground", "activity.jsonl"),
        environment: {},
        timeoutSeconds: 60,
        cwd: fixture.repo,
        captureRepositoryGitSnapshot: () => dirtySnapshot,
        observeRepositoryAdmissionOperation: (operation) => operations.push(operation),
      });
      assert.deepEqual(foreground.repositoryAdmission, {
        access: "exclusive-builder",
        launchMode: "foreground",
        ownershipIntent: "acquire-before-spawn",
        force: true,
        slot: "implement",
        gitSnapshot: dirtySnapshot,
      });
      assert.equal(Object.isFrozen(foreground.repositoryAdmission), true);
      assert.equal(Object.isFrozen(foreground.repositoryAdmission.gitSnapshot), true);

      const dryRun = resolveExecutionPlan({
        request: { team: "builder", mode: "implement", dryRun: true, force: true },
        teamConfig,
        mode: teamConfig.deploy_modes?.[0],
        runtime: "pi",
        deploymentId: "d-dry-run",
        deploymentDir: join(fixture.root, "d-dry-run"),
        activityLogPath: join(fixture.root, "d-dry-run", "activity.jsonl"),
        environment: {},
        timeoutSeconds: 60,
        cwd: fixture.repo,
        captureRepositoryGitSnapshot: () => dirtySnapshot,
        observeRepositoryAdmissionOperation: (operation) => operations.push(operation),
      });
      assert.equal(dryRun.repositoryAdmission.launchMode, "dry-run");
      assert.equal(dryRun.repositoryAdmission.ownershipIntent, "preview");

      assert.throws(() => resolveExecutionPlan({
        request: { team: "builder", mode: "implement", background: true, force: true, ticket: "PAP-174" },
        teamConfig,
        mode: teamConfig.deploy_modes?.[0],
        runtime: "pi",
        deploymentId: "d-background",
        deploymentDir: join(fixture.root, "d-background"),
        activityLogPath: join(fixture.root, "d-background", "activity.jsonl"),
        environment: {},
        timeoutSeconds: 60,
        cwd: fixture.repo,
        captureRepositoryGitSnapshot: () => dirtySnapshot,
        observeRepositoryAdmissionOperation: (operation) => operations.push(operation),
      }), (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.ok(message.length <= MAX_REPOSITORY_DIAGNOSTIC_CHARS);
        assert.match(message, /state=dirty-background/);
        assert.match(message, /no ownership was acquired/);
        assert.match(message, /foreground.*'ppa' 'deploy' 'builder'.*'--ticket' 'PAP-174'/);
        assert.match(message, /Deploy force does not bypass/);
        assert.doesNotMatch(message, /--force|manual quarantine|\bmv\b/);
        return true;
      });

      const authenticatedInherited = resolveExecutionPlan({
        request: { team: "builder", mode: "implement", background: true, force: true, ticket: "PAP-174" },
        teamConfig,
        mode: teamConfig.deploy_modes?.[0],
        runtime: "pi",
        deploymentId: "d-inherited-background",
        deploymentDir: join(fixture.root, "d-inherited-background"),
        activityLogPath: join(fixture.root, "d-inherited-background", "activity.jsonl"),
        environment: {},
        timeoutSeconds: 60,
        cwd: fixture.repo,
        captureRepositoryGitSnapshot: () => dirtySnapshot,
        observeRepositoryAdmissionOperation: (operation) => operations.push(operation),
        allowDirtyInheritedBorrow: true,
      });
      assert.equal(authenticatedInherited.repositoryAdmission.launchMode, "background");
      assert.deepEqual(authenticatedInherited.repositoryAdmission.gitSnapshot, dirtySnapshot);
      assert.equal("allowDirtyInheritedBorrow" in authenticatedInherited.repositoryAdmission, false);
    });
    assert.deepEqual(operations, ["git-status", "git-status", "git-status", "git-status"]);
    assert.equal(readdirSync(join(fixture.repo, ".git")).some((name) => name.includes("pa-repository-mutation")), false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("force does not bypass the ticket guard or trigger status inspection", () => {
  const fixture = createFixture("force-ticket");
  const teamConfig = team();
  const mode = teamConfig.deploy_modes![0]!;
  mode.require_ticket = true;
  let statusCalls = 0;
  try {
    withPlatformConfig(fixture.config, () => {
      assert.throws(() => resolveExecutionPlan({
        request: { team: "builder", mode: "implement", force: true },
        teamConfig,
        mode,
        runtime: "pi",
        deploymentId: "d-ticket",
        deploymentDir: join(fixture.root, "d-ticket"),
        activityLogPath: join(fixture.root, "d-ticket", "activity.jsonl"),
        environment: {},
        timeoutSeconds: 60,
        cwd: fixture.repo,
        captureRepositoryGitSnapshot: () => { statusCalls += 1; return dirtySnapshot; },
      }), /Ticket is required/);
    });
    assert.equal(statusCalls, 0);
    assert.equal(readdirSync(join(fixture.repo, ".git")).some((name) => name.includes("pa-repository-mutation")), false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
