// PAP-433 P1: vetted, read-only subprocess environments for worktree-return
// observations. Git and the Treehouse observer (and every Git child it starts)
// get a constructed environment: no inherited GIT_* redirects or file tracing,
// no global/system configuration, no optional index writes, no lazy fetch and
// no transport. Repository configuration files must not include other files.
import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { LOCAL_GIT_CONTROL_FLAGS } from "../deploy/local-git-effects.js";

/** `instanceof` on an untrusted thrown value; a hostile prototype or proxy is simply not an instance. */
export function isInstance<T>(value: unknown, type: abstract new (...args: never[]) => T): value is T {
  try { return value instanceof type; } catch { return false; }
}

/** A required observation could not be made safely; the caller decides the verdict. */
export class ReadEnvironmentError extends Error {
  constructor(readonly kind: "environment" | "configuration" | "metadata") { super(`unsupported read ${kind}`); }
}

const READ_GIT_KEYS = Object.freeze({
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
});
/** Command-scope overrides, also passed to observer children through GIT_CONFIG_COUNT. */
const READ_GIT_CONFIG: readonly (readonly [string, string])[] = Object.freeze([
  ["core.fsmonitor", "false"], ["core.untrackedCache", "false"], ["core.hooksPath", "/dev/null"],
  ["protocol.allow", "never"], ["submodule.recurse", "false"], ["maintenance.auto", "false"], ["gc.auto", "0"],
]);

function requiredPath(base: NodeJS.ProcessEnv): string {
  const path = base["PATH"];
  if (typeof path !== "string" || !path || path.length > 8192 || /[\0\n]/.test(path)) throw new ReadEnvironmentError("environment");
  return path;
}

/** Environment for PA's own Git reads: built from scratch, only PATH is taken from `base`.
 * HOME and XDG_CONFIG_HOME point at /dev/null so no user ignore, attribute or config file is read. */
export function gitReadEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { PATH: requiredPath(base), LC_ALL: "C", HOME: "/dev/null", XDG_CONFIG_HOME: "/dev/null", ...READ_GIT_KEYS };
}

/** Environment for the Treehouse pool observer. Treehouse needs its own HOME/XDG
 * and TREEHOUSE_ROOT; every GIT_* key, other TREEHOUSE_* keys and preload hooks
 * are dropped, then the read-only Git settings are added for its Git children. */
export function treehouseObserverEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  requiredPath(base);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value !== "string") continue;
    if (/^GIT_/.test(key) || /^TREEHOUSE_/.test(key) && key !== "TREEHOUSE_ROOT" || /^LD_(?:PRELOAD|AUDIT)$/.test(key)) continue;
    env[key] = value;
  }
  Object.assign(env, READ_GIT_KEYS, { GIT_CONFIG_COUNT: String(READ_GIT_CONFIG.length) });
  READ_GIT_CONFIG.forEach(([key, value], index) => { env[`GIT_CONFIG_KEY_${index}`] = key; env[`GIT_CONFIG_VALUE_${index}`] = value; });
  return env;
}

export type GitRead = (args: readonly string[], cwd: string) => Buffer;

/** Read-only Git runner: vetted environment, command-scope overrides, closed stdin, bounded output. */
export function gitReader(base: NodeJS.ProcessEnv): GitRead {
  const env = gitReadEnv(base);
  const flags = ["--no-pager", "--no-optional-locks", "--no-replace-objects", ...LOCAL_GIT_CONTROL_FLAGS, ...READ_GIT_CONFIG.flatMap(([key, value]) => ["-c", `${key}=${value}`])];
  return (args, cwd) => execFileSync("git", [...flags, ...args], { cwd, env, timeout: 15_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
}

const MAX_CONFIG_FILES = 4096;

/** One repository configuration file: a regular file whose keys include no other file. Absent is fine. */
export function assertControlledGitConfigFile(git: GitRead, file: string, cwd: string): void {
  let stat;
  try { stat = lstatSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw new ReadEnvironmentError("configuration"); }
  if (!stat.isFile()) throw new ReadEnvironmentError("configuration");
  let keys: string[];
  try { keys = git(["config", "--file", file, "--null", "--name-only", "--list"], cwd).toString("utf8").split("\0").filter(Boolean); }
  catch { throw new ReadEnvironmentError("configuration"); }
  if (keys.some(key => /^include(?:if)?\./i.test(key))) throw new ReadEnvironmentError("configuration");
}

/** Every configuration file a Git process in this repository or its linked
 * worktrees and (nested) submodules can read: common config, per-worktree
 * config and each module gitdir. Walks without following symlinks, bounded. */
export function assertControlledGitConfigTree(git: GitRead, commonDir: string): void {
  let files = 0;
  const visitGitDir = (dir: string, depth: number) => {
    for (const name of ["config", "config.worktree"]) {
      if ((files += 1) > MAX_CONFIG_FILES) throw new ReadEnvironmentError("metadata");
      assertControlledGitConfigFile(git, join(dir, name), commonDir);
    }
    walkModules(join(dir, "modules"), depth + 1);
  };
  const walkModules = (dir: string, depth: number) => {
    if (depth > 32) throw new ReadEnvironmentError("metadata");
    for (const name of listDirectory(dir)) {
      const child = join(dir, name);
      if (!isPlainDirectory(child)) continue;
      if (exists(join(child, "HEAD"))) visitGitDir(child, depth);
      else walkModules(child, depth + 1);
    }
  };
  visitGitDir(commonDir, 0);
  for (const name of listDirectory(join(commonDir, "worktrees"))) {
    const dir = join(commonDir, "worktrees", name);
    if (isPlainDirectory(dir)) visitGitDir(dir, 1);
  }
}

function listDirectory(dir: string): string[] {
  try { return readdirSync(dir).sort(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw new ReadEnvironmentError("metadata"); }
}
function isPlainDirectory(path: string): boolean {
  try { const stat = lstatSync(path); return stat.isDirectory(); }
  catch { throw new ReadEnvironmentError("metadata"); }
}
function exists(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw new ReadEnvironmentError("metadata"); }
}
