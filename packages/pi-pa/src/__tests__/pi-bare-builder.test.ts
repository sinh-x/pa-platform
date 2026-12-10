// PAP-406: bare builder/implement and builder/manager on the ordinary Pi launch path.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  BUILDER_WRITER_CLAIM_FILE, REPOSITORY_WRITE_GUARD_ENV, SUPPORTED_TREEHOUSE_VERSION, TreehouseClient, appendRegistryEvent, closeDb,
  inspectTicketCheckoutWriter, runBuilderWriter, type BuilderSessionDependencies, type RuntimeAdapter, type SpawnOpts, type SpawnResult,
} from "@pa-platform/pa-core";
import { deployWithPi } from "../deploy.js";
import { createBuilderManagerTools, createPaTools, isBuilderManagerSession } from "../pi-extension/index.js";
import { interceptToolCall } from "../pi-extension/safety.js";
import { piBuilderCapabilities, piProfile } from "../profile.js";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

interface Fixture { root: string; repo: string; checkout: string; dependencies: BuilderSessionDependencies }

async function withFixture(run: (fixture: Fixture) => Promise<void>, docRefs: Array<{ path: string; primary?: boolean }> = []): Promise<void> {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PA_|PI_|GIT_)/.test(key)));
  for (const key of Object.keys(inherited)) delete process.env[key];
  const cwd = process.cwd();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ppa-bare-builder-")));
  const repo = join(root, "repo"), checkout = join(root, "pool", "1", "repo"), config = join(root, "config"), teams = join(root, "teams");
  for (const dir of [repo, dirname(checkout), config, teams, join(root, "tickets")]) mkdirSync(dir, { recursive: true });
  git(["init", "-b", "develop"], repo); git(["config", "user.email", "test@example.com"], repo); git(["config", "user.name", "Test"], repo);
  writeFileSync(join(repo, "README.md"), "# Test\n"); git(["add", "README.md"], repo); git(["commit", "-m", "initial"], repo);
  git(["worktree", "add", "--detach", checkout], repo);
  writeFileSync(join(config, "config.yaml"), `config_dir: ${root}\n`);
  writeFileSync(join(config, "repos.yaml"), `repos:\n  pa-platform:\n    path: ${repo}\n    description: Test repo\n    prefix: PAP\n`);
  writeFileSync(join(teams, "builder.yaml"), ["name: builder", "description: Builder", "objective: Build", "agents:", "  - name: builder-agent", "    role: Builds",
    "default_mode: implement", "deploy_modes:",
    "  - id: implement", "    label: Implement", "    mode_type: interactive", "    provider: openai", "    model: openai/gpt-test",
    "  - id: manager", "    label: Manager", "    mode_type: interactive", "    provider: openai", "    model: openai/gpt-test"].join("\n") + "\n");
  Object.assign(process.env, { PA_PLATFORM_CONFIG: config, PA_PLATFORM_TEAMS: teams, PA_REGISTRY_DB: join(root, "registry.db"), PA_AI_USAGE_HOME: root,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
  const treehouse = new TreehouseClient({ run: (args) => ({ status: 0, stderr: Buffer.alloc(0), stdout: Buffer.from(args[0] === "--version" ? `v${SUPPORTED_TREEHOUSE_VERSION}\n`
    : JSON.stringify([{ path: checkout, status: "leased", leased: true, lease_id: "lease-1", lease_holder: "pa:pa-platform:PAP-1" }])) }) });
  const tickets = { get: (id: string) => id === "PAP-1" ? { id, project: "pa-platform", doc_refs: docRefs } : null } as unknown as NonNullable<BuilderSessionDependencies["tickets"]>;
  process.chdir(repo);
  try { await run({ root, repo, checkout, dependencies: { treehouse, tickets } }); }
  finally {
    process.chdir(cwd); closeDb();
    for (const key of Object.keys(process.env)) if (/^(PA_|PI_|GIT_)/.test(key)) delete process.env[key];
    Object.assign(process.env, inherited);
    rmSync(root, { recursive: true, force: true });
  }
}

function stubAdapter(onSpawn: (opts: SpawnOpts) => void): RuntimeAdapter {
  const result = (sessionId: string): SpawnResult => ({ sessionId, exitCode: 0, metadata: { sessionId } });
  return {
    name: "pi", defaultModel: "", sessionFileName: "session-id-pi.txt",
    preflight: async () => {}, allocateSessionId: () => "authoritative-session-id",
    installHooks() {},
    // The launcher calls spawn inside its startup mutex; a real session runs after that boundary, so the stub does too.
    async spawn(opts) { opts.onPid?.(process.pid); await new Promise(resolve => setImmediate(resolve)); onSpawn(opts); return result(opts.sessionId ?? ""); },
    resume(opts) { return result(opts.sessionId); }, extractActivity() { return []; },
    describeTools() { return { runtime: "pi", markdown: "stub" }; },
  } as RuntimeAdapter;
}

test("ppa builder/implement: starts in the ticket checkout under its writer lease, names the plan, frees the lease at exit", async () => {
  await withFixture(async (fixture) => {
    let spawned: SpawnOpts | undefined; let during: ReturnType<typeof inspectTicketCheckoutWriter> | undefined;
    const adapter = stubAdapter((opts) => { spawned = opts; during = inspectTicketCheckoutWriter(fixture.repo, fixture.checkout); });
    const result = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-1", repo: "pa-platform" }, adapter, undefined, { builderSession: fixture.dependencies });
    assert.equal(result.status, "success", result.reason);
    const plan = spawned!.executionPlan!;
    assert.equal(plan.worktreeRoot, fixture.checkout); assert.equal(plan.repoRoot, fixture.repo);
    assert.equal(plan.repositoryAdmission.plainInteractive, true);
    assert.equal(plan.builderWriterLeaseOwner, result.deploymentId);
    assert.equal(spawned!.env?.["PA_TICKET_ID"], "PAP-1");
    assert.equal(spawned!.env?.[REPOSITORY_WRITE_GUARD_ENV], undefined);
    assert.equal(during?.state, "live"); assert.equal(during?.holder?.deploymentId, result.deploymentId); assert.equal(during?.holder?.runtime, "pi");
    assert.equal(inspectTicketCheckoutWriter(fixture.repo, fixture.checkout).state, "absent");
    const primer = readFileSync(spawned!.primerPath, "utf8");
    assert.match(primer, /## Approved plan/); assert.match(primer, /- Analysis package \(primary\): \/plans\/analysis-package\.json/);
    assert.ok(!primer.includes("## Manager working rules"));

    // While one Implement holds the lease, a second is refused by name and nothing spawns.
    let second: Awaited<ReturnType<typeof deployWithPi>> | undefined; let secondSpawned = false;
    const outer = stubAdapter(() => undefined);
    const inner = stubAdapter(() => { secondSpawned = true; });
    const original = outer.spawn.bind(outer);
    outer.spawn = async (opts) => {
      await new Promise(resolve => setImmediate(resolve));
      second = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-1", repo: "pa-platform" }, inner, undefined, { builderSession: fixture.dependencies });
      return original(opts);
    };
    const first = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-1", repo: "pa-platform" }, outer, undefined, { builderSession: fixture.dependencies });
    assert.equal(first.status, "success", first.reason);
    assert.equal(second?.status, "failed"); assert.equal(secondSpawned, false);
    assert.match(second?.reason ?? "", /Builder Implement not started/);
    assert.ok((second?.reason ?? "").includes(first.deploymentId!), "the refusal names the holding deployment");
    for (const field of ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"]) assert.ok(second!.reason!.includes(field), field);
    assert.equal(inspectTicketCheckoutWriter(fixture.repo, fixture.checkout).state, "absent");

    // Refusals before any effect: no ticket, unknown ticket, background.
    for (const request of [{ team: "builder", mode: "implement", repo: "pa-platform" }, { team: "builder", mode: "implement", ticket: "PAP-9", repo: "pa-platform" },
      { team: "builder", mode: "implement", ticket: "PAP-1", repo: "pa-platform", background: true }]) {
      const refused = await deployWithPi(request, inner, undefined, { builderSession: fixture.dependencies });
      assert.equal(refused.status, "failed", JSON.stringify(request)); assert.equal(secondSpawned, false);
    }
  }, [{ path: "/plans/analysis-package.json", primary: true }]);
});

test("ppa builder/manager: ordinary session at the canonical root behind the write guard, with a claim-aware tool gate", async () => {
  await withFixture(async (fixture) => {
    let spawned: SpawnOpts | undefined; const seen: Record<string, ReturnType<typeof interceptToolCall>> = {};
    let claimCheckout: string | undefined; let toolNames: string[] = []; let claimFile = false;
    const adapter = stubAdapter((opts) => {
      spawned = opts;
      // The Pi extension runs inside the session process: give this process the session's environment.
      const saved = { ...process.env };
      Object.assign(process.env, opts.env);
      try {
        appendRegistryEvent({ deployment_id: opts.deployId, team: "builder", event: "pid", timestamp: new Date().toISOString(), pid: process.pid });
        toolNames = createPaTools().map(tool => tool.name);
        const write = (path: string) => interceptToolCall({ toolName: "write", input: { path, content: "x" } });
        const shell = (command: string) => interceptToolCall({ toolName: "bash", input: { command } });
        seen["canonicalWrite"] = write(join(fixture.repo, "README.md"));
        seen["checkoutWriteBeforeClaim"] = write(join(fixture.checkout, "a.txt"));
        seen["shellWrite"] = shell("echo x > README.md");
        seen["gitCommit"] = shell("git commit -am x");
        seen["gitStatus"] = shell("git status");
        seen["deployDirWrite"] = write(join(dirname(opts.primerPath), "notes.md"));
        claimCheckout = runBuilderWriter("claim", { managerWriteSupported: piBuilderCapabilities.managerWriteSupported, session: fixture.dependencies }).checkout;
        claimFile = existsSync(join(dirname(opts.primerPath), BUILDER_WRITER_CLAIM_FILE));
        seen["checkoutWriteAfterClaim"] = write(join(fixture.checkout, "a.txt"));
        seen["canonicalWriteAfterClaim"] = write(join(fixture.repo, "README.md"));
      } finally {
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
      }
    });
    const result = await deployWithPi({ team: "builder", mode: "manager", ticket: "PAP-1" }, adapter, undefined, { builderSession: fixture.dependencies });
    assert.equal(result.status, "success", result.reason);
    const plan = spawned!.executionPlan!;
    assert.equal(plan.worktreeRoot, fixture.repo); assert.equal(plan.repositoryAdmission.plainInteractive, true);
    assert.ok(spawned!.env?.[REPOSITORY_WRITE_GUARD_ENV]?.startsWith(dirname(spawned!.primerPath)));
    assert.ok(toolNames.includes("pa_delegate") && toolNames.includes("pa_builder_writer"), toolNames.join(","));
    for (const key of ["canonicalWrite", "checkoutWriteBeforeClaim", "shellWrite", "gitCommit", "canonicalWriteAfterClaim"]) {
      assert.equal(seen[key]!.allowed, false, key); assert.match(seen[key]!.reason ?? "", /REPOSITORY_WRITE_GUARD/, key);
    }
    for (const key of ["gitStatus", "deployDirWrite", "checkoutWriteAfterClaim"]) assert.equal(seen[key]!.allowed, true, `${key}: ${seen[key]!.reason ?? ""}`);
    assert.equal(claimCheckout, fixture.checkout); assert.equal(claimFile, true);
    assert.equal(inspectTicketCheckoutWriter(fixture.repo, fixture.checkout).state, "absent", "finalize frees a claim the Manager still holds");
    assert.ok(!existsSync(join(dirname(spawned!.primerPath), BUILDER_WRITER_CLAIM_FILE)));
    const primer = readFileSync(spawned!.primerPath, "utf8");
    assert.match(primer, /No approved plan is attached to this ticket\./);
    assert.match(primer, /## Manager working rules/); assert.match(primer, /pa_delegate/); assert.match(primer, /pa_builder_writer/);

    // Outside a Manager session the tools are absent and the guard decides nothing.
    assert.equal(isBuilderManagerSession(), false);
    assert.ok(!createPaTools().some(tool => tool.name === "pa_delegate"));
    assert.equal(interceptToolCall({ toolName: "write", input: { path: join(fixture.repo, "README.md"), content: "x" } }).allowed, true);
    assert.deepEqual(createBuilderManagerTools().map(tool => tool.name), ["pa_delegate", "pa_builder_writer"]);

    // From a linked worktree the Manager is refused.
    process.chdir(fixture.checkout);
    const linked = await deployWithPi({ team: "builder", mode: "manager", ticket: "PAP-1" }, adapter, undefined, { builderSession: fixture.dependencies });
    process.chdir(fixture.repo);
    assert.equal(linked.status, "failed");
  });
});

test("ppa profile: five bare Builder capabilities, headless delegate unsupported", () => {
  assert.deepEqual(Object.keys(piProfile), ["BB-CHECKOUT-LEASE", "BB-WRITE-GUARD", "BB-DELEGATE-HEADLESS", "BB-PA-TOOLS", "BB-MANAGER-WRITE"]);
  assert.equal(piProfile["BB-DELEGATE-HEADLESS"].tier, "unsupported");
  assert.equal(piBuilderCapabilities.headlessSupported(), false);
  assert.equal(piBuilderCapabilities.managerWriteSupported, true);
});
