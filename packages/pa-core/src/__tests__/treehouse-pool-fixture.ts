// PAP-433 P0: reusable disposable Treehouse pool for end-to-end worktree-return
// tests. It runs the real pinned Treehouse executable against a temporary
// repository with two submodules. Every path and state directory (HOME, XDG,
// global Git config, pool root) lives under one mkdtemp directory, and the
// child environment drops PA_*, TREEHOUSE_* and GIT_* variables of the
// launching shell, so no operator pool, lease or repository is observed.
// The fixture never passes --force, --all, prune or destroy to Treehouse.
import { once } from "node:events";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUPPORTED_TREEHOUSE_VERSION, TreehouseClient, deriveTreehouseLeaseHolder, type TreehouseLeaseEvidence, type TreehouseStatusEntry } from "../deploy/treehouse.js";

import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";
import { checkRepository } from "../worktree-return/preview.js";
import { treehouseObserverEnv } from "../worktree-return/read-env.js";
import type { PoolSlotObservation } from "../worktree-return/eligibility.js";
import type { ObserverInputs } from "../worktree-return/observer-protocol.js";

export const POOL_REPO_KEY = "fixture";
export const POOL_SUBMODULES = ["mods/alpha", "mods/beta"] as const;
/** With `grandchild: true`, mods/alpha itself carries this submodule (superproject -> module -> submodule). */
export const POOL_GRANDCHILD = "mods/alpha/deep/gamma";

export interface TreehousePoolFixture {
  readonly dir: string;
  /** Canonical checkout with two registered submodules, pushed to a local bare origin. */
  readonly repo: string;
  readonly origin: string;
  readonly poolRoot: string;
  /** Isolated child environment used for every Git and Treehouse call. */
  readonly env: NodeJS.ProcessEnv;
  readonly treehouse: TreehouseClient;
  git(args: readonly string[], cwd: string): string;
  /** Raw Treehouse call in the isolated environment (stdin closed). */
  runTreehouse(args: readonly string[], cwd?: string): { status: number | null; stdout: string; stderr: string };
  /** Durable lease for the deterministic PA holder of `ticket`; no fetch. */
  lease(ticket: string): TreehouseLeaseEvidence;
  /** Read-only target check through the shared client. */
  inspect(lease: TreehouseLeaseEvidence): "matches" | "busy" | "changed";
  /** One non-force return pinned to the lease ID and holder, then status readback. */
  returnConditionally(lease: TreehouseLeaseEvidence): "released" | "unknown" | "refused";
  /** Status readback through the shared client. */
  status(): readonly TreehouseStatusEntry[];
  cleanup(): void;
}

export interface TreehousePoolFixtureOptions {
  /** Treehouse executable name or path, resolved against the isolated PATH. Defaults to `treehouse`. */
  readonly binary?: string;
  /** Existing temp parent owned by the calling test. */
  readonly tempParent?: string;
  readonly maxTrees?: number;
  /** Record the physical checkout for each successful submodule hook. */
  readonly traceHooks?: boolean;
  /** Add a nested submodule `deep/gamma` inside mods/alpha (ignores `*.log`). Default false. */
  readonly grandchild?: boolean;
}

/**
 * Builds the disposable pool. The first Treehouse call is the shared client's
 * pinned-version preflight, run inside the disposable repository and isolated
 * environment. A missing, wrong-version or failing Treehouse throws an
 * actionable "V0 blocked" error; there is no skip path.
 */
export function createTreehousePoolFixture(options: TreehousePoolFixtureOptions = {}): TreehousePoolFixture {
  const dir = realpathSync(mkdtempSync(join(options.tempParent ?? tmpdir(), "pa-treehouse-pool-")));
  try {
    const env = isolatedEnvironment(dir);
    const git = (args: readonly string[], cwd: string): string =>
      execFileSync("git", [...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

    // Disposable global config: identity, local file transport for submodules.
    writeFileSync(env["GIT_CONFIG_GLOBAL"]!, "[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = develop\n[protocol \"file\"]\n\tallow = always\n[commit]\n\tgpgsign = false\n");
    // Treehouse v3.1.8 runs lifecycle hooks only from the user config (repository
    // hooks are ignored), so the disposable HOME carries the submodule hook.
    const treehouseConfig = join(env["XDG_CONFIG_HOME"]!, "treehouse");
    mkdirSync(treehouseConfig, { recursive: true });
    const limit = options.maxTrees === undefined ? "" : `max_trees = ${options.maxTrees}\n`;
    const hook = "git submodule update --init --recursive" + (options.traceHooks ? ' && pwd -P >> "$HOME/hooks.log"' : "");
    writeFileSync(join(treehouseConfig, "config.toml"), limit + `[hooks]\npost_create = ${JSON.stringify([hook])}\n`);

    const sources = POOL_SUBMODULES.map((path) => {
      const source = join(dir, "sources", path.replace("/", "-"));
      mkdirSync(source, { recursive: true });
      git(["init", "-q"], source);
      writeFileSync(join(source, "README.md"), `${path}\n`);
      git(["add", "README.md"], source);
      git(["commit", "-q", "-m", `init ${path}`], source);
      return { path, source };
    });
    if (options.grandchild) {
      const gamma = join(dir, "sources", "deep-gamma");
      mkdirSync(gamma, { recursive: true });
      git(["init", "-q"], gamma);
      writeFileSync(join(gamma, "README.md"), "deep/gamma\n");
      writeFileSync(join(gamma, ".gitignore"), "*.log\n");
      git(["add", "README.md", ".gitignore"], gamma);
      git(["commit", "-q", "-m", "init deep/gamma"], gamma);
      const alpha = sources.find(({ path }) => path === "mods/alpha")!.source;
      git(["submodule", "add", "-q", gamma, "deep/gamma"], alpha);
      git(["commit", "-q", "-m", "add deep/gamma"], alpha);
    }

    const origin = join(dir, "origin.git");
    git(["init", "-q", "--bare", origin], dir);
    const repo = join(dir, "repo");
    mkdirSync(repo);
    git(["init", "-q"], repo);
    const treehouse = new TreehouseClient({ env, ...(options.binary ? { binary: options.binary } : {}) });
    try { treehouse.preflight(repo); }
    catch (error) {
      throw new Error(`PAP-433 V0 blocked: pinned Treehouse v${SUPPORTED_TREEHOUSE_VERSION} preflight failed inside the disposable fixture (binary "${options.binary ?? "treehouse"}" on the isolated PATH). `
        + "Resume: run V0 from nix develop or with exact Treehouse v" + SUPPORTED_TREEHOUSE_VERSION + " first on PATH, then rerun; V0 never skips. "
        + `Client diagnostic: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    writeFileSync(join(repo, "README.md"), "fixture\n");
    git(["add", "README.md"], repo);
    git(["commit", "-q", "-m", "initial"], repo);
    for (const { path, source } of sources) git(["submodule", "add", "-q", source, path], repo);
    git(["commit", "-q", "-m", "add two submodules"], repo);
    git(["remote", "add", "origin", origin], repo);
    git(["push", "-q", "-u", "origin", "develop"], repo);

    const poolRoot = join(dir, "pool");
    const runTreehouse = (args: readonly string[], cwd = repo) => {
      const result = spawnSync(options.binary ?? "treehouse", [...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, killSignal: "SIGKILL" });
      return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    };
    return {
      dir, repo, origin, poolRoot, env, treehouse, git, runTreehouse,
      lease: (ticket) => treehouse.getLease(repo, deriveTreehouseLeaseHolder(POOL_REPO_KEY, ticket), { noFetch: true }),
      inspect: (lease) => treehouse.inspectReturnTarget(repo, lease),
      returnConditionally: (lease) => treehouse.requestConditionalReturn(repo, lease),
      status: () => treehouse.status(repo),
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function isolatedEnvironment(dir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PA_|PI_|PPA_|OPA_|TREEHOUSE_|GIT_|SSH_|NODE_TEST_CONTEXT$)/.test(key)));
  const home = join(dir, "home");
  Object.assign(env, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local/share"),
    XDG_STATE_HOME: join(home, ".local/state"),
    XDG_CACHE_HOME: join(home, ".cache"),
    GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    TREEHOUSE_ROOT: join(dir, "pool"),
  });
  for (const key of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const) mkdirSync(env[key]!, { recursive: true });
  return env;
}

// V1 eligibility controls only. Never used inside a preview window.
export function fixtureRows(pool: TreehousePoolFixture, env = pool.env): PoolSlotObservation[] {
  checkRepository(pool.repo, env);
  const controlled = treehouseObserverEnv(env);
  let captured = "";
  const client = new TreehouseClient({ run(args, cwd) {
    const result = spawnSync("treehouse", args, { cwd, env: controlled, timeout: 15000, stdio: ["ignore", "pipe", "pipe"] });
    if (args[0] === "status") captured = result.stdout.toString();
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } });
  const rows = client.status(pool.repo);
  const raw = JSON.parse(captured) as { path: string; status: string; processes: unknown[] }[];
  return rows.map(row => {
    const sample = raw.find(item => item.path === row.path)!;
    return { ...row, state: sample.status, processes: sample.processes.length };
  });
}

// Synthetic visibility belongs only to this disposable fixture. The helper
// emits the supplied inventory without touching the measured repository.
export function fixtureObserver(pool: TreehousePoolFixture, rows: readonly PoolSlotObservation[]) {
  const base = rows.length ? dirname(dirname(rows[0]!.path)) : join(pool.poolRoot, ".treehouse", "empty");
  mkdirSync(base, { recursive: true });
  const executable = join(pool.dir, "treehouse-observe");
  const snapshot = {
    schema: "pa-treehouse-observation/v1", sourceVersion: "v3.1.8", canonicalRepo: pool.repo,
    canonicalPool: base, complete: true, snapshotIdentity: "c".repeat(64), lockHeldNs: 100,
    visibilityScopeVerified: true, visibilityScopeId: "isolated",
    slots: rows.map(row => ({
      path: row.path, name: basename(dirname(row.path)), checkoutIdentity: createHash("sha256").update(row.path).digest("hex"),
      leased: row.leased, ...(row.leased ? { leaseId: row.leaseId, holder: row.leaseHolder } : {}),
      processCoverage: "complete", processCount: row.processes, ownerState: "none", attention: [], state: row.state,
    })),
  };
  const gitDirectory = realpathSync(pool.env.PATH!.split(":").find(dir => existsSync(join(dir, "git")))!);
  function install(body = "process.stdout.write(JSON.stringify(snapshot))"): ObserverInputs {
    const script = `#!${process.execPath}
if (process.argv.slice(2).join() !== "--json") process.exit(1);
const snapshot = ${JSON.stringify(snapshot)};
${body}
`;
    writeFileSync(executable, script, { mode: 0o700 });
    return { executable, repo: pool.repo, root: pool.poolRoot, home: pool.env.HOME!, gitDirectory,
      pool: base, sha256: createHash("sha256").update(script).digest("hex"), sourceVersion: "v3.1.8" };
  }
  return { snapshot, install };
}

/** Signal after taking the directory flock, then release without the JS caller
 * having to drive its event loop while waiting in a synchronous writer. */
export async function overlapDirectoryWriter(dir: string, action: () => void) {
  const holder = spawn("flock", ["-w", "2", dir, process.execPath, "-e",
    'process.stdout.write("locked"); setTimeout(() => {}, 350)']);
  const done = once(holder, "close");
  const ready = await Promise.race([once(holder.stdout, "data"), done]);
  if (String(ready[0]) !== "locked") throw new Error("fixture lock unavailable");
  try { action(); } finally { await done; }
}
