// PAP-406 P0/V-1: the ticket checkout's single-writer lease across runtimes.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BuilderSessionError, SUPPORTED_TREEHOUSE_VERSION, TreehouseClient, acquireRepositoryMutationLease, acquireTicketCheckoutLease,
  inspectTicketCheckoutWriter, releaseRepositoryMutationLease, repositoryMutationLeasePath, type RuntimeName,
} from "../index.js";

for (const key of Object.keys(process.env)) if (key.startsWith("PA_") && key !== "PA_SQLITE_NATIVE_BINDING") delete process.env[key];

const moduleUrl = new URL("../deploy/builder-session.ts", import.meta.url).href;
const treehouseUrl = new URL("../deploy/treehouse.ts", import.meta.url).href;
const RUNTIMES: readonly RuntimeName[] = ["pi", "claudecode"];

function git(args: string[], cwd: string): string { return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); }

interface Fixture { dir: string; repo: string; checkout: string; cleanup(): void }

function fixture(): Fixture {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pa-builder-lease-")));
  const repo = join(dir, "repo"), checkout = join(dir, "pool", "1", "repo");
  mkdirSync(repo); mkdirSync(join(dir, "pool", "1"), { recursive: true });
  git(["init", "-b", "develop"], repo);
  git(["config", "user.email", "test@example.com"], repo);
  git(["config", "user.name", "Test"], repo);
  writeFileSync(join(repo, "README.md"), "# fixture\n");
  git(["add", "README.md"], repo);
  git(["commit", "-m", "initial"], repo);
  git(["worktree", "add", "--detach", checkout], repo);
  writeFileSync(join(checkout, "work-in-progress.txt"), "uncommitted work\n");
  return { dir, repo, checkout, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A Treehouse that already leased `checkout` to the ticket; records every call. */
function fakeTreehouse(checkout: string, calls: string[][] = []): TreehouseClient {
  return new TreehouseClient({ run: (args) => {
    calls.push([...args]);
    const out = args[0] === "--version" ? `v${SUPPORTED_TREEHOUSE_VERSION}\n`
      : JSON.stringify([{ path: checkout, status: "leased", leased: true, lease_id: "lease-1", lease_holder: "pa:fixture:PAP-1" }]);
    return { status: 0, stdout: Buffer.from(out), stderr: Buffer.alloc(0) };
  } });
}

function acquire(f: Fixture, runtime: RuntimeName, deploymentId: string, mode: "implement" | "manager" = "implement", pid?: number) {
  return acquireTicketCheckoutLease({ mode, repoKey: "fixture", repoRoot: f.repo, ticket: "PAP-1", runtime, deploymentId, deploymentDirectory: join(f.dir, deploymentId),
    ...(pid !== undefined ? { pid } : {}) }, { treehouse: fakeTreehouse(f.checkout) });
}

/** Source of a helper process that takes the lease, optionally for another process, then waits or exits. */
function helperScript(f: Fixture, runtime: RuntimeName, deploymentId: string, options: { forPid?: number; wait: boolean }): string {
  return `
    import { writeFileSync } from 'node:fs';
    import { acquireTicketCheckoutLease } from ${JSON.stringify(moduleUrl)};
    import { TreehouseClient, SUPPORTED_TREEHOUSE_VERSION } from ${JSON.stringify(treehouseUrl)};
    const checkout = ${JSON.stringify(f.checkout)};
    const treehouse = new TreehouseClient({ run: (args) => ({ status: 0, stderr: Buffer.alloc(0), stdout: Buffer.from(args[0] === '--version' ? 'v' + SUPPORTED_TREEHOUSE_VERSION + '\\n'
      : JSON.stringify([{ path: checkout, status: 'leased', leased: true, lease_id: 'lease-1', lease_holder: 'pa:fixture:PAP-1' }])) }) });
    acquireTicketCheckoutLease({ mode: 'implement', repoKey: 'fixture', repoRoot: ${JSON.stringify(f.repo)}, ticket: 'PAP-1', runtime: ${JSON.stringify(runtime)},
      deploymentId: ${JSON.stringify(deploymentId)}, deploymentDirectory: ${JSON.stringify(join(f.dir, deploymentId))}${options.forPid !== undefined ? `, pid: ${options.forPid}` : ""} }, { treehouse });
    writeFileSync(${JSON.stringify(join(f.dir, `${deploymentId}.ready`))}, 'ready');
    ${options.wait ? "setInterval(() => undefined, 1000);" : ""}
  `;
}

const helperArgs = (script: string): string[] => ["--import", "tsx", "--input-type=module", "-e", script];
const helperOptions = (f: Fixture) => ({ cwd: process.cwd(), env: { PATH: process.env["PATH"], HOME: f.dir } });

async function waitFor(path: string, child?: ChildProcess): Promise<void> {
  const deadline = Date.now() + 30_000;
  let stderr = "";
  child?.stderr?.on("data", (chunk: Buffer) => { stderr += chunk; });
  while (!existsSync(path)) {
    if (Date.now() > deadline || (child && child.exitCode !== null)) throw new Error(`helper did not become ready: ${stderr}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function killed(child: ChildProcess): Promise<void> {
  const closed = new Promise(resolve => child.once("close", resolve));
  child.kill("SIGKILL");
  await closed;
}

function refusal(run: () => unknown): BuilderSessionError {
  try { run(); } catch (error) { assert.ok(error instanceof BuilderSessionError, String(error)); return error; }
  assert.fail("expected the lease to be refused");
}

for (const runtime of RUNTIMES) {
  test(`${runtime}: a live Implement holder is refused by name and released after a normal exit`, () => {
    const f = fixture();
    try {
      const first = acquire(f, runtime, "d-aaaaaa");
      assert.equal(first.checkout, f.checkout);
      assert.equal(first.lease.runtime, runtime);
      assert.equal(first.leasePath, repositoryMutationLeasePath(f.checkout, "implement"));
      for (const other of RUNTIMES) {
        const error = refusal(() => acquire(f, other, "d-bbbbbb"));
        assert.equal(error.holderDeploymentId, "d-aaaaaa");
        assert.match(error.message, /^Builder Implement not started: deployment d-aaaaaa is already writing in the PAP-1 checkout\./);
        assert.match(error.message, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
        assert.ok(error.message.length <= 2000);
      }
      // A Manager claim contends for the same lease.
      assert.equal(refusal(() => acquire(f, runtime, "d-cccccc", "manager")).holderDeploymentId, "d-aaaaaa");
      assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: f.repo, worktreeRoot: f.checkout, slot: "implement", ownershipToken: first.lease.ownershipToken }).status, "released");
      assert.equal(inspectTicketCheckoutWriter(f.repo, f.checkout).state, "absent");
      assert.equal(acquire(f, runtime, "d-bbbbbb").lease.deploymentId, "d-bbbbbb");
      assert.equal(readFileSync(join(f.checkout, "work-in-progress.txt"), "utf8"), "uncommitted work\n");
    } finally { f.cleanup(); }
  });

  test(`${runtime}: a holder killed with SIGKILL is replaced without force and the checkout is unchanged`, async () => {
    const f = fixture();
    const child = spawn(process.execPath, helperArgs(helperScript(f, runtime, "d-dddddd", { wait: true })), { ...helperOptions(f), stdio: ["ignore", "ignore", "pipe"] });
    try {
      await waitFor(join(f.dir, "d-dddddd.ready"), child);
      assert.equal(refusal(() => acquire(f, runtime, "d-eeeeee")).holderDeploymentId, "d-dddddd", "live holder refused");
      await killed(child);
      const writer = inspectTicketCheckoutWriter(f.repo, f.checkout);
      assert.equal(writer.state, "stale");
      assert.equal(writer.holder?.deploymentId, "d-dddddd");
      // The existing primitive never takes over a dead holder on its own.
      const plain = acquireRepositoryMutationLease({ canonicalRepoKey: "fixture", canonicalRepoRoot: f.repo, worktreeRoot: f.checkout, deploymentId: "d-eeeeee",
        deploymentDirectory: join(f.dir, "d-eeeeee"), runtime, mode: "implement", team: "builder" });
      assert.equal(plain.status, "rejected");
      const next = acquire(f, runtime, "d-eeeeee");
      assert.equal(next.lease.deploymentId, "d-eeeeee");
      assert.equal(inspectTicketCheckoutWriter(f.repo, f.checkout).state, "live");
      assert.equal(readFileSync(join(f.checkout, "work-in-progress.txt"), "utf8"), "uncommitted work\n");
      assert.equal(git(["status", "--porcelain"], f.checkout), "?? work-in-progress.txt");
    } finally { child.kill("SIGKILL"); f.cleanup(); }
  });

  test(`${runtime}: a lease taken for another process outlives the helper and frees when that process dies`, async () => {
    const f = fixture();
    const session = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { stdio: "ignore" });
    try {
      assert.ok(session.pid);
      const helper = spawnSync(process.execPath, helperArgs(helperScript(f, runtime, "d-ffffff", { forPid: session.pid, wait: false })), { ...helperOptions(f), encoding: "utf8" });
      assert.equal(helper.status, 0, helper.stderr);
      const writer = inspectTicketCheckoutWriter(f.repo, f.checkout);
      assert.equal(writer.state, "live", "held after the acquiring helper exited");
      assert.equal(writer.holder?.deploymentId, "d-ffffff");
      assert.equal(refusal(() => acquire(f, runtime, "d-111111")).holderDeploymentId, "d-ffffff");
      await killed(session);
      assert.equal(inspectTicketCheckoutWriter(f.repo, f.checkout).state, "stale");
      assert.equal(acquire(f, runtime, "d-111111").lease.deploymentId, "d-111111");
    } finally { session.kill("SIGKILL"); f.cleanup(); }
  });
}

test("a Treehouse path that is not a linked worktree of the repository is refused before any lease", () => {
  const f = fixture();
  try {
    const stray = join(f.dir, "stray");
    mkdirSync(stray); git(["init", "-b", "develop"], stray);
    const error = refusal(() => acquireTicketCheckoutLease({ mode: "implement", repoKey: "fixture", repoRoot: f.repo, ticket: "PAP-1", runtime: "pi",
      deploymentId: "d-222222", deploymentDirectory: join(f.dir, "d-222222") }, { treehouse: fakeTreehouse(stray) }));
    assert.match(error.message, /^Builder Implement not started: the ticket checkout for PAP-1 is not available\./);
    assert.equal(existsSync(repositoryMutationLeasePath(f.checkout, "implement")), false);
  } finally { f.cleanup(); }
});
