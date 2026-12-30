// Shared fixture for the PAP-406 bare Builder tests: one registered Git
// repository with a detached linked worktree as its Treehouse ticket checkout,
// isolated PA state directories, and a recording fake Treehouse.
import { writeRogueOne } from "./tracked-launch-fixture.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BuilderSessionError } from "../deploy/builder-session.js";
import { getDeployPaths } from "../deploy/paths.js";
import { SUPPORTED_TREEHOUSE_VERSION, TreehouseClient } from "../deploy/treehouse.js";
import type { TicketStore } from "../tickets/store.js";
import type { DeploymentStatus, RuntimeName } from "../types.js";

export const REPO_KEY = "fixture";
export const TICKET = "PAP-1";
const STATE_ENV = ["PA_PLATFORM_CONFIG", "PA_PLATFORM_HOME", "PA_PLATFORM_DATA", "PA_AI_USAGE_HOME", "PA_REGISTRY_DB"] as const;

/** Call once at module load: no PA_* variable of the launching shell reaches the code under test. */
export function clearPaEnvironment(): void {
  for (const key of Object.keys(process.env)) if (key.startsWith("PA_") && key !== "PA_SQLITE_NATIVE_BINDING") delete process.env[key];
}

export function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export interface BuilderFixture {
  readonly dir: string;
  /** Canonical checkout, registered as repository `fixture`. */
  readonly repo: string;
  /** Linked worktree the fake Treehouse leases to PAP-1. */
  readonly checkout: string;
  readonly treehouseCalls: string[][];
  readonly treehouse: TreehouseClient;
  /** Existing deployment directory under the isolated ai-usage home. */
  deploymentDirectory(deploymentId: string): string;
  activity(deploymentId: string): Array<{ kind: string; partType?: string; body?: string; source?: string; metadata?: Record<string, unknown> }>;
  cleanup(): void;
}

/** A Treehouse that already leased `checkout` to the ticket (or holds no lease when `checkout` is undefined). */
export function fakeTreehouse(checkout: string | undefined, calls: string[][] = []): TreehouseClient {
  return new TreehouseClient({ run: (args) => {
    calls.push([...args]);
    const out = args[0] === "--version" ? `v${SUPPORTED_TREEHOUSE_VERSION}\n`
      : JSON.stringify(checkout ? [{ path: checkout, status: "leased", leased: true, lease_id: "lease-1", lease_holder: `pa:${REPO_KEY}:${TICKET}` }] : []);
    return { status: 0, stdout: Buffer.from(out), stderr: Buffer.alloc(0) };
  } });
}

export function builderFixture(): BuilderFixture {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pa-builder-session-")));
  const repo = join(dir, "repo"), checkout = join(dir, "pool", "1", "repo");
  const prior = Object.fromEntries(STATE_ENV.map(key => [key, process.env[key]]));
  mkdirSync(repo); mkdirSync(join(dir, "pool", "1"), { recursive: true });
  for (const name of ["config", "home", "data", "ai-usage"]) mkdirSync(join(dir, name));
  git(["init", "-b", "develop"], repo);
  git(["config", "user.email", "test@example.com"], repo);
  git(["config", "user.name", "Test"], repo);
  writeFileSync(join(repo, "README.md"), "# fixture\n");
  git(["add", "README.md"], repo);
  git(["commit", "-m", "initial"], repo);
  git(["worktree", "add", "--detach", checkout], repo);
  writeFileSync(join(dir, "config", "config.yaml"), `repos:\n  ${REPO_KEY}:\n    path: ${repo}\n    prefix: PAP\n`);
  process.env["PA_PLATFORM_CONFIG"] = join(dir, "config");
  process.env["PA_PLATFORM_HOME"] = join(dir, "home");
  process.env["PA_PLATFORM_DATA"] = join(dir, "data");
  process.env["PA_AI_USAGE_HOME"] = join(dir, "ai-usage");
  process.env["PA_REGISTRY_DB"] = join(dir, "data", "registry.db");
  writeRogueOne(join(dir, "home"));
  const treehouseCalls: string[][] = [];
  return {
    dir, repo, checkout, treehouseCalls, treehouse: fakeTreehouse(checkout, treehouseCalls),
    deploymentDirectory(deploymentId) {
      const path = getDeployPaths(deploymentId).deployDir;
      mkdirSync(path, { recursive: true });
      return path;
    },
    activity(deploymentId) {
      const path = getDeployPaths(deploymentId).activityLogPath;
      return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
    },
    cleanup() {
      for (const key of STATE_ENV) { if (prior[key] === undefined) delete process.env[key]; else process.env[key] = prior[key]; }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Registry row of a running Builder Manager on the fixture repository. */
export function managerStatus(f: BuilderFixture, deploymentId: string, runtime: RuntimeName, overrides: Partial<DeploymentStatus> = {}): DeploymentStatus {
  return { deploy_id: deploymentId, team: "builder", mode: "manager", status: "running", started_at: "2026-12-10T00:00:00.000Z", agents: [],
    ticket_id: TICKET, runtime, repo_root: f.repo, pid: process.pid, ...overrides };
}

/** The two caller seams: the session's environment and its registry row. */
export function callerSeams(deploymentId: string | undefined, status: DeploymentStatus | null | (() => DeploymentStatus | null)) {
  const lookups: string[] = [];
  return {
    lookups,
    environment: (deploymentId === undefined ? {} : { PA_DEPLOYMENT_ID: deploymentId }) as NodeJS.ProcessEnv,
    status: (id: string): DeploymentStatus | null => { lookups.push(id); return typeof status === "function" ? status() : status; },
  };
}

export function fakeTickets(rows: Record<string, unknown>): Pick<TicketStore, "get"> {
  return { get: (id: string) => rows[id] } as unknown as Pick<TicketStore, "get">;
}

/** Runs `run`, expects a BuilderSessionError, and checks the bounded five-field shape. */
export function refusal(run: () => unknown, headline?: RegExp | string): BuilderSessionError {
  let thrown: unknown;
  try { run(); } catch (error) { thrown = error; }
  assert.ok(thrown !== undefined, "expected a BuilderSessionError, nothing was thrown");
  assert.ok(thrown instanceof BuilderSessionError, String(thrown));
  assert.equal(thrown.name, "BuilderSessionError");
  const [first, blank, ...rest] = thrown.message.split("\n");
  assert.ok(first && first.length > 0, "headline");
  assert.equal(blank, "", "one blank line after the headline");
  const fields = rest.join("\n");
  assert.match(fields, /^Condition: .+\. Source: .+\. Reason: .+\. Correction: .+\. Resume Action: .+\.$/s);
  for (const label of ["Condition: ", "Source: ", "Reason: ", "Correction: ", "Resume Action: "]) assert.equal(fields.split(label).length, 2, `one ${label.trim()} field`);
  assert.ok(thrown.message.length <= 2000, `message has ${thrown.message.length} characters`);
  if (typeof headline === "string") assert.equal(first, headline);
  else if (headline) assert.match(thrown.message, headline);
  return thrown;
}
