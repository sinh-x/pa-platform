// PAP-433 P1: physical identity of a leased checkout and its submodules.
// Matching lease strings are not enough: the Git observations must come from
// the registered repository's own linked worktree at exactly the bound path,
// and every submodule must be a distinct physical directory inside its parent
// with its Git directory inside the parent's modules directory. Mirrors the
// linked-worktree checks of the existing return owner (repos.ts
// isAuthenticatedLinkedWorktree / observeEvidenceWorkspaceGit) with the vetted
// read-only Git runner.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { GitRead } from "./read-env.js";

/** The checkout could not be authenticated; `reason` is the single actionable reason. */
export class CheckoutIdentityError extends Error {
  constructor(readonly reason: string) { super(reason); }
}

export interface CheckoutIdentity {
  readonly dir: string;
  readonly gitDir: string;
  readonly commonDir: string;
  /** Paths whose dev:ino make up `fingerprint`. */
  readonly identityPaths: readonly string[];
  /** dev:ino of the directory, its .git entry, gitdir and common dir. */
  readonly fingerprint: string;
}

const MAX_POINTER_BYTES = 4096;

/** Small bounded, nonblocking, no-follow regular-file read; undefined when missing. */
export function readPointerFile(path: string): string | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_POINTER_BYTES) throw new Error("unsupported pointer file");
    const buffer = Buffer.alloc(MAX_POINTER_BYTES + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length <= MAX_POINTER_BYTES;) { read = readSync(fd, buffer, length, buffer.length - length, null); length += read; }
    if (length > MAX_POINTER_BYTES) throw new Error("unsupported pointer file");
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
  } finally { closeSync(fd); }
}

function line(git: GitRead, args: readonly string[], cwd: string): string {
  const value = new TextDecoder("utf-8", { fatal: true }).decode(git(args, cwd));
  if (!value.endsWith("\n") || /[\0\r\n]/.test(value.slice(0, -1))) throw new Error("unexpected Git output");
  return value.slice(0, -1);
}

/** Absolute, normalized, physical (no symlink component) directory. */
function isPhysicalDirectory(path: string): boolean {
  try {
    if (!isAbsolute(path) || resolve(path) !== path) return false;
    return lstatSync(path).isDirectory() && realpathSync(path) === path;
  } catch { return false; }
}

function physicalGitPath(path: string): string {
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) throw new Error("Git metadata path is not physical");
  return path;
}

function gitPaths(git: GitRead, dir: string): { top: string; gitDir: string; commonDir: string } {
  const top = line(git, ["rev-parse", "--path-format=absolute", "--show-toplevel"], dir);
  const gitDir = physicalGitPath(line(git, ["rev-parse", "--path-format=absolute", "--git-dir"], dir));
  const commonDir = physicalGitPath(line(git, ["rev-parse", "--path-format=absolute", "--git-common-dir"], dir));
  return { top, gitDir, commonDir };
}

/** `gitdir: <path>` pointer resolved against its own directory. */
function pointerTarget(file: string): string | undefined {
  const content = readPointerFile(file);
  if (content === undefined) return undefined;
  const match = /^gitdir: ([^\0\r\n]+)\n?$/.exec(content);
  if (!match) throw new Error("malformed gitdir pointer");
  const target = match[1]!;
  return realpathSync(isAbsolute(target) ? target : resolve(dirname(file), target));
}

function identity(dir: string, gitDir: string, commonDir: string, identityPaths: readonly string[]): CheckoutIdentity {
  return Object.freeze({ dir, gitDir, commonDir, identityPaths: Object.freeze([...identityPaths]), fingerprint: fingerprint(identityPaths) });
}

function fingerprint(paths: readonly string[]): string {
  return paths.map(path => { const stat = lstatSync(path, { bigint: true }); return `${stat.dev}:${stat.ino}`; }).join(",");
}

/** Canonical primary checkout of the registered repository. */
export function authenticatePrimaryRepository(git: GitRead, repoRoot: string): CheckoutIdentity {
  const fail = () => new CheckoutIdentityError("repository root could not be authenticated");
  try {
    if (!isPhysicalDirectory(repoRoot) || !lstatSync(join(repoRoot, ".git")).isDirectory()) throw fail();
    const { top, gitDir, commonDir } = gitPaths(git, repoRoot);
    if (top !== repoRoot || gitDir !== join(repoRoot, ".git") || commonDir !== gitDir) throw fail();
    return identity(repoRoot, gitDir, commonDir, [repoRoot, gitDir]);
  } catch (error) { if (error instanceof CheckoutIdentityError) throw error; throw fail(); }
}

/** The bound slot must be a registered linked worktree of `primary`, at exactly `path`. */
export function authenticateLinkedCheckout(git: GitRead, primary: CheckoutIdentity, path: string): CheckoutIdentity {
  if (!isPhysicalDirectory(path)) throw new CheckoutIdentityError("checkout path is not a physical directory");
  let paths: { top: string; gitDir: string; commonDir: string };
  try { paths = gitPaths(git, path); }
  catch { throw new CheckoutIdentityError("could not observe the checkout's Git directories"); }
  if (paths.top !== path) throw new CheckoutIdentityError("checkout path is not the root of its Git worktree");
  if (paths.commonDir !== primary.commonDir) throw new CheckoutIdentityError("checkout does not belong to the registered repository");
  if (paths.gitDir === paths.commonDir || dirname(paths.gitDir) !== join(primary.commonDir, "worktrees")) throw new CheckoutIdentityError("checkout is not a linked worktree of the registered repository");
  try {
    const dotGit = join(path, ".git");
    if (!lstatSync(dotGit).isFile()) throw new Error("not a gitfile");
    if (pointerTarget(dotGit) !== paths.gitDir) throw new Error("pointer mismatch");
    const reverse = readPointerFile(join(paths.gitDir, "gitdir"));
    if (reverse === undefined || realpathSync(reverse.replace(/\n$/, "")) !== dotGit) throw new Error("reverse pointer mismatch");
    const common = readPointerFile(join(paths.gitDir, "commondir"));
    if (common === undefined) throw new Error("missing commondir");
    const commonPath = common.replace(/\n$/, "");
    if (realpathSync(isAbsolute(commonPath) ? commonPath : resolve(paths.gitDir, commonPath)) !== primary.commonDir) throw new Error("commondir mismatch");
  } catch { throw new CheckoutIdentityError("checkout's linked-worktree metadata is missing or inconsistent"); }
  let registered: number;
  try {
    registered = new TextDecoder("utf-8", { fatal: true }).decode(git(["worktree", "list", "--porcelain", "-z"], primary.dir))
      .split("\0").filter(field => field === `worktree ${path}`).length;
  } catch { throw new CheckoutIdentityError("could not observe the repository's registered worktrees"); }
  if (registered !== 1) throw new CheckoutIdentityError("checkout is not registered exactly once with the repository");
  try { return identity(path, paths.gitDir, paths.commonDir, [path, join(path, ".git"), paths.gitDir, paths.commonDir]); }
  catch { throw new CheckoutIdentityError("could not observe the checkout's identity"); }
}

export type SubmoduleObservation = { readonly state: "uninitialized" } | { readonly state: "initialized"; readonly identity: CheckoutIdentity };

/**
 * One gitlink entry of `parent`. Every component below the parent directory
 * must be a real directory (no symlink), the submodule must be its own Git
 * top level with a gitfile pointing into the parent's modules directory.
 * Missing directory or missing .git means uninitialized.
 */
export function observeSubmodule(git: GitRead, parent: CheckoutIdentity, entryPath: string, label: string): SubmoduleObservation {
  const fail = (what: string) => new CheckoutIdentityError(`submodule ${label} ${what}`);
  const parts = entryPath.split("/");
  if (parts.some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) throw fail("has an unsupported path");
  let dir = parent.dir;
  for (const part of parts) {
    dir = join(dir, part);
    let stat;
    try { stat = lstatSync(dir); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "uninitialized" }; throw fail("could not be observed"); }
    if (!stat.isDirectory()) throw fail("is not a physical directory");
  }
  let dotGit;
  try { dotGit = lstatSync(join(dir, ".git")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "uninitialized" }; throw fail("could not be observed"); }
  if (!dotGit.isFile()) throw fail("does not use a gitfile");
  if (realpathSync(dir) !== dir) throw fail("is not a physical directory");
  let paths: { top: string; gitDir: string; commonDir: string };
  try { paths = gitPaths(git, dir); }
  catch { throw fail("could not be observed"); }
  if (paths.top !== dir) throw fail("is not the root of its own Git checkout");
  if (paths.gitDir !== paths.commonDir || !paths.gitDir.startsWith(`${join(parent.gitDir, "modules")}/`)) throw fail("has a Git directory outside its parent's modules");
  try { if (pointerTarget(join(dir, ".git")) !== paths.gitDir) throw new Error("pointer mismatch"); }
  catch { throw fail("has an inconsistent gitfile"); }
  try { return { state: "initialized", identity: identity(dir, paths.gitDir, paths.commonDir, [dir, join(dir, ".git"), paths.gitDir]) }; }
  catch { throw fail("could not be observed"); }
}

/** Recomputes a fingerprint; a changed or vanished identity means the checkout changed during inspection. */
export function identityUnchanged(identity: CheckoutIdentity): boolean {
  try { return fingerprint(identity.identityPaths) === identity.fingerprint; }
  catch { return false; }
}
