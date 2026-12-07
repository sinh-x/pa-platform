import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export function workspaceFixture(t: TestContext, form: "locator" | "absolute" = "locator") {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "pap-workspace-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home"), central = join(dir, "central"), local = join(dir, "local"), ai = join(dir, "ai-usage");
  const root = join(ai, "named-workspaces"), shared = join(root, "private-canary"), distinct = join(root, "distinct");
  for (const p of [home, central, local, ai, root, shared, distinct, join(central, "teams")]) mkdirSync(p, { mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: home, PA_PLATFORM_HOME: central, PA_PLATFORM_CONFIG: local,
    PA_PLATFORM_TEAMS: join(central, "teams"), PA_PLATFORM_DATA: join(dir, "data"), PA_AI_USAGE_HOME: ai,
    ...(process.env.PA_SECURITY_DEFAULTS ? { PA_SECURITY_DEFAULTS: process.env.PA_SECURITY_DEFAULTS } : {}) };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
    { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const init = (cwd: string) => {
    git(cwd, "init", "--initial-branch=develop");
    git(cwd, "commit", "--allow-empty", "-m", "fixture");
  };
  const roots = Object.fromEntries(["alpha", "beta", "gamma", "delta"].map(key => {
    const p = join(dir, key);
    mkdirSync(p, { mode: 0o700 }); init(p);
    return [key, p];
  })) as Record<"alpha" | "beta" | "gamma" | "delta", string>;
  init(central);
  const tracked = `evidence_workspaces:\n  shared: { ${form === "absolute" ? `path: ${JSON.stringify(shared)}` : "locator: private-canary"} }\n  distinct: { ${form === "absolute" ? `path: ${JSON.stringify(distinct)}` : "locator: distinct"} }\nrepos:\n  alpha: { path: ${JSON.stringify(roots.alpha)}, evidenceWorkspace: shared }\n  beta: { path: ${JSON.stringify(roots.beta)}, evidenceWorkspace: shared }\n  gamma: { path: ${JSON.stringify(roots.gamma)}, evidenceWorkspace: distinct }\n  delta: { path: ${JSON.stringify(roots.delta)} }\n`;
  writeFileSync(join(central, "config.yaml"), tracked);
  git(central, "add", "config.yaml"); git(central, "commit", "-m", "configure fixture");
  writeFileSync(join(local, "config.yaml"), `config_dir: ${JSON.stringify(central)}\n${form === "locator" ? `evidence_workspace_root: ${JSON.stringify(root)}\n` : ""}`, { mode: 0o600 });
  function linked(repo: "alpha" | "beta", id: string) {
    const worktree = join(dir, `checkout-${repo}`), branch = `feature/${id}-workspace-fixture`;
    git(roots[repo], "worktree", "add", "-b", branch, worktree);
    const head = git(worktree, "rev-parse", "HEAD"), tickets = join(ai, "tickets");
    mkdirSync(tickets, { mode: 0o700, recursive: true });
    const ticketPath = join(tickets, `${id}.json`);
    const doc = { id, project: repo, linkedBranches: [{ repo, branch, state: "materialized", baseSha: head, headSha: head }] };
    writeFileSync(ticketPath, JSON.stringify(doc), { mode: 0o600 });
    const lease = { path: worktree, leaseId: "fixture-lease", leaseHolder: `pa:${repo}:${id}` };
    return { worktree, ticketPath, doc, lease };
  }
  function withEnv<T>(run: () => T): T {
    const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    Object.assign(process.env, env);
    try { return run(); }
    finally { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
  return { dir, root, shared, distinct, roots, env, central, local, ai, tracked, git, linked, withEnv };
}
