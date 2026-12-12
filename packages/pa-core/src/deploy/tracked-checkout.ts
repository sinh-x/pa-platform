import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";

interface CheckoutFacts {
  kind: "unknown" | "not a Git repository" | "linked worktree" | "primary checkout";
  checkoutRoot?: string;
  primaryRoot?: string;
  branch?: string;
}

/** Best-effort observation only. Never run a hook, fetch, or wait indefinitely. */
export function observeTrackedCheckout(cwd: string, env: NodeJS.ProcessEnv): CheckoutFacts {
  const gitEnv = { ...Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith("GIT_"))), LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" };
  const git = (...args: string[]) => spawnSync("git", args, { cwd, env: gitEnv, timeout: 250, killSignal: "SIGKILL", maxBuffer: 65536, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const paths = git("rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--git-dir");
  if (paths.status !== 0) return { kind: paths.status === 128 && paths.stderr?.startsWith("fatal: not a git repository") ? "not a Git repository" : "unknown" };
  const [checkoutRoot, common, current, end] = paths.stdout.split("\n");
  if (!checkoutRoot || !common || !current || end !== "" || !isAbsolute(checkoutRoot)) return { kind: "unknown" };
  const primary = current === common;
  const facts: CheckoutFacts = { kind: primary ? "primary checkout" : "linked worktree", checkoutRoot };
  if (primary) facts.primaryRoot = checkoutRoot;
  else {
    // The first entry is the main checkout, including when .git lives separately.
    const list = git("worktree", "list", "--porcelain", "-z");
    const root = list.status === 0 ? /^worktree ([^\x00-\x1f]+)\0/.exec(list.stdout)?.[1] : undefined;
    if (root && isAbsolute(root)) facts.primaryRoot = root;
  }
  const branch = git("symbolic-ref", "--quiet", "--short", "HEAD");
  if (branch.status === 0) facts.branch = branch.stdout.trimEnd();
  if (branch.status === 1) facts.branch = "detached HEAD";
  return facts;
}
