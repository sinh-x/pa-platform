// Repository write guard for a Builder Manager session (PAP-406, DC-2).
//
// A guardrail, not confinement: it denies write tools and recognisable shell
// writes that target a registered repository checkout. It does not stop an
// arbitrary program started from the shell from writing wherever it likes.
//
// Node built-ins only: the Claude Code hook loads this file on every tool call.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";

export const REPOSITORY_WRITE_GUARD = "REPOSITORY_WRITE_GUARD";
export const REPOSITORY_WRITE_GUARD_ENV = "PA_REPOSITORY_WRITE_GUARD";
export const REPOSITORY_WRITE_GUARD_FILE = "repository-write-guard.json";
export const REPOSITORY_WRITE_GUARD_SCHEMA = "pa-repository-write-guard/v1";
export const BUILDER_WRITER_CLAIM_FILE = "builder-writer.claim.json";
export const BUILDER_WRITER_CLAIM_SCHEMA = "pa-builder-writer-claim/v1";
const MAX_GUARD_FILE_BYTES = 1024 * 1024;

export interface RepositoryWriteGuardConfig {
  readonly schemaVersion: typeof REPOSITORY_WRITE_GUARD_SCHEMA;
  readonly deploymentId: string;
  /** Registered repository roots and the linked worktrees seen at launch. */
  readonly roots: readonly string[];
  /** Never guarded, even inside a root: the deployment's own directory. */
  readonly allowRoots: readonly string[];
  /** Where the Manager's writer claim record lives while it holds the lease. */
  readonly claimPath: string;
}

export interface BuilderWriterClaim {
  readonly schemaVersion: typeof BUILDER_WRITER_CLAIM_SCHEMA;
  readonly deploymentId: string;
  readonly ticket: string;
  readonly repoKey: string;
  readonly repoRoot: string;
  readonly checkout: string;
  readonly leasePath: string;
  readonly ownershipToken: string;
  readonly claimedAt: string;
}

export type RepositoryWriteGuardCall =
  | { readonly kind: "write"; readonly path: string; readonly cwd?: string }
  | { readonly kind: "shell"; readonly command: string; readonly cwd: string };

export interface RepositoryWriteGuardDecision {
  readonly allowed: boolean;
  readonly code?: typeof REPOSITORY_WRITE_GUARD;
  readonly reason?: string;
}

export interface RepositoryWriteGuardFiles {
  readText(path: string): string | undefined;
  exists(path: string): boolean;
  realpath(path: string): string;
}

const defaultFiles: RepositoryWriteGuardFiles = {
  readText(path) {
    try {
      const stat = statSync(path);
      if (!stat.isFile() || stat.size > MAX_GUARD_FILE_BYTES) return undefined;
      return readFileSync(path, "utf8");
    } catch { return undefined; }
  },
  exists: existsSync,
  realpath: realpathSync,
};

const ALLOW: RepositoryWriteGuardDecision = Object.freeze({ allowed: true });

function deny(reason: string): RepositoryWriteGuardDecision {
  const line = reason.replace(/[\u0000-\u001f\u007f]+/g, " ");
  return { allowed: false, code: REPOSITORY_WRITE_GUARD, reason: `${REPOSITORY_WRITE_GUARD}: ${line.length > 600 ? `${line.slice(0, 597)}...` : line}` };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string" && isAbsolute(item));
}

export function parseRepositoryWriteGuardConfig(text: string | undefined): RepositoryWriteGuardConfig | undefined {
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    if (!value || value["schemaVersion"] !== REPOSITORY_WRITE_GUARD_SCHEMA || typeof value["deploymentId"] !== "string"
      || !isStringArray(value["roots"]) || value["roots"].length === 0 || !isStringArray(value["allowRoots"])
      || typeof value["claimPath"] !== "string" || !isAbsolute(value["claimPath"])) return undefined;
    return value as unknown as RepositoryWriteGuardConfig;
  } catch { return undefined; }
}

export function parseBuilderWriterClaim(text: string | undefined): BuilderWriterClaim | undefined {
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    if (!value || value["schemaVersion"] !== BUILDER_WRITER_CLAIM_SCHEMA) return undefined;
    for (const key of ["deploymentId", "ticket", "repoKey", "repoRoot", "checkout", "leasePath", "ownershipToken", "claimedAt"]) {
      if (typeof value[key] !== "string" || !value[key]) return undefined;
    }
    if (!isAbsolute(value["checkout"] as string) || !isAbsolute(value["leasePath"] as string)) return undefined;
    return value as unknown as BuilderWriterClaim;
  } catch { return undefined; }
}

/**
 * The checkout this Manager may write in right now, or undefined. Checked on
 * every call: the claim record alone is not enough, the lease file must still
 * name this deployment and the same ownership token.
 */
export function activeWriterCheckout(config: RepositoryWriteGuardConfig, files: RepositoryWriteGuardFiles = defaultFiles): string | undefined {
  const claim = parseBuilderWriterClaim(files.readText(config.claimPath));
  if (!claim || claim.deploymentId !== config.deploymentId) return undefined;
  try {
    const lease = JSON.parse(files.readText(claim.leasePath) ?? "null") as Record<string, unknown> | null;
    if (!lease || lease["deploymentId"] !== config.deploymentId || lease["ownershipToken"] !== claim.ownershipToken
      || lease["worktreeRoot"] !== claim.checkout) return undefined;
    return claim.checkout;
  } catch { return undefined; }
}

function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** Resolve symlinks on the deepest existing ancestor; the rest stays lexical. */
function physical(path: string, files: RepositoryWriteGuardFiles): string {
  let current = resolve(path);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = files.realpath(current);
      return tail.length ? resolve(real, ...tail.reverse()) : real;
    } catch { /* not there yet: try the parent */ }
    const parent = dirname(current);
    if (parent === current) return resolve(path);
    tail.push(basename(current));
    current = parent;
  }
}

/** The checkout root that holds `path`, when it belongs to a guarded repository. */
function guardedRoot(path: string, config: RepositoryWriteGuardConfig, files: RepositoryWriteGuardFiles): string | undefined {
  const listed = config.roots.filter(root => inside(path, root)).sort((a, b) => b.length - a.length)[0];
  // A linked worktree created after launch is not in the list. Its `.git` file
  // points into the owning repository, which is.
  let current = path;
  for (;;) {
    const marker = resolve(current, ".git");
    if (files.exists(marker)) {
      if (config.roots.includes(current)) return current;
      const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(files.readText(marker) ?? "")?.[1];
      if (pointer) {
        const gitDir = resolve(current, pointer);
        const owner = dirname(resolve(gitDir, "..", ".."));
        if (basename(dirname(gitDir)) === "worktrees" && config.roots.includes(owner)) return current;
      }
      break;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return listed;
}

interface Target { readonly path: string; readonly what: string }

function targetDecision(target: Target, config: RepositoryWriteGuardConfig, writer: string | undefined, files: RepositoryWriteGuardFiles): RepositoryWriteGuardDecision {
  const path = physical(target.path, files);
  if (config.allowRoots.some(root => inside(path, root))) return ALLOW;
  if (writer && inside(path, writer)) return ALLOW;
  const root = guardedRoot(path, config, files);
  if (!root) return ALLOW;
  return deny(writer
    ? `${target.what} ${path} was not run: it is inside repository checkout ${root}, and this Manager holds the writer claim for ${writer} only. Write only inside that checkout.`
    : `${target.what} ${path} was not run: it is inside repository checkout ${root}, and a Builder Manager does not write repository files. Delegate to Implement, or claim the ticket checkout with the builder-writer operation and write only there.`);
}

// ---------------------------------------------------------------------------
// Shell commands

const SEPARATORS = new Set([";", "&", "|", "\n", "(", ")", "`"]);

/** Drop heredoc bodies so their text is not read as commands. */
const SHELL_KEYWORDS: ReadonlySet<string> = new Set(["if", "then", "else", "elif", "do", "while", "until", "{", "(", "!", "time"]);

function withoutHeredocs(command: string): string {
  const lines = command.split("\n");
  const kept: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    kept.push(line);
    // Not a here-string (`<<<`) and not a `<<` inside quotes: those start no heredoc body.
    for (const match of line.matchAll(/(?<!<)<<(?!<)-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g)) {
      const before = line.slice(0, match.index).replace(/\\./g, "");
      if ((before.match(/"/g)?.length ?? 0) % 2 === 1 || (before.replace(/"[^"]*"/g, "").match(/'/g)?.length ?? 0) % 2 === 1) continue;
      const end = match[2]!;
      while (index + 1 < lines.length && lines[index + 1]!.trim() !== end) index++;
      index++;
    }
  }
  return kept.join("\n");
}

interface Word { readonly text: string; readonly redirect?: boolean }

/** Split into simple commands; quotes are removed, `>` targets are marked. */
function parseShell(command: string): Word[][] {
  const segments: Word[][] = [];
  let words: Word[] = [];
  let current = "";
  let started = false;
  let quote: "'" | '"' | undefined;
  let redirectNext = false;
  const flush = (): void => {
    if (started) { words.push(redirectNext ? { text: current, redirect: true } : { text: current }); redirectNext = false; }
    current = ""; started = false;
  };
  const end = (): void => { flush(); if (words.length) segments.push(words); words = []; redirectNext = false; };
  const text = withoutHeredocs(command);
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quote) {
      if (char === quote) quote = undefined;
      else if (char === "\\" && quote === '"' && index + 1 < text.length) current += text[++index];
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') { quote = char; started = true; continue; }
    if (char === "\\" && text[index + 1] === "\n") { index++; continue; } // line continuation
    if (char === "\\" && index + 1 < text.length) { current += text[++index]; started = true; continue; }
    if (char === "$" && text[index + 1] === "(") { end(); index++; continue; }
    if (char === ">") {
      // `2>file`, `&>file`: the fd prefix is not a word.
      if (/^(?:\d+|&)$/.test(current)) { current = ""; started = false; } else flush();
      if (text[index + 1] === ">") index++;
      if (text[index + 1] === "|") index++;
      if (text[index + 1] === "&") {
        // `>&2` duplicates a descriptor; `>&file` writes a file.
        const rest = /^&(\d+|-)(?![^\s;&|)])/.exec(text.slice(index + 1));
        if (rest) { index += rest[0].length; continue; }
        index++;
      }
      redirectNext = true;
      continue;
    }
    if (char === "<") { flush(); continue; }
    if (SEPARATORS.has(char)) { end(); continue; }
    if (char === " " || char === "\t" || char === "\r") { flush(); continue; }
    if (char === "#" && !started) {
      const eol = text.indexOf("\n", index);
      if (eol === -1) break;
      end(); index = eol; continue;
    }
    current += char; started = true;
  }
  end();
  return segments;
}

function expand(word: string, home: string): string {
  if (word === "~") return home;
  if (word.startsWith("~/")) return `${home}${word.slice(1)}`;
  return word.replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, home);
}

const WRAPPERS = new Set(["sudo", "command", "env", "time", "nohup", "exec", "nice", "builtin", "xargs", "stdbuf", "timeout"]);
const WRITE_ALL = new Set(["rm", "rmdir", "unlink", "shred", "touch", "mkdir", "chmod", "chown", "chgrp", "truncate", "tee", "mv"]);
const WRITE_LAST = new Set(["cp", "install", "ln", "rsync"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "fish"]);
const GIT_READ = new Set([
  "status", "log", "diff", "show", "rev-parse", "rev-list", "ls-files", "ls-tree", "ls-remote", "blame", "describe", "cat-file",
  "grep", "shortlog", "merge-base", "for-each-ref", "name-rev", "check-ignore", "check-attr", "whatchanged", "version", "help",
  "diff-tree", "diff-index", "diff-files", "show-ref", "show-branch", "var", "count-objects", "verify-commit", "verify-tag", "cherry", "range-diff",
]);
const GIT_VALUE_OPTIONS = new Set(["-c", "--exec-path", "--namespace", "--config-env"]);

function gitWrites(args: readonly string[]): boolean {
  const [sub, ...rest] = args;
  if (!sub) return false;
  if (GIT_READ.has(sub)) return false;
  const positional = rest.filter(arg => !arg.startsWith("-"));
  const has = (...flags: string[]): boolean => rest.some(arg => flags.includes(arg));
  if (sub === "branch") return positional.length > 0 || has("-d", "-D", "-m", "-M", "-c", "-C", "-f", "--delete", "--move", "--copy", "--force", "-u", "--unset-upstream", "--edit-description") || rest.some(arg => arg.startsWith("--set-upstream-to"));
  if (sub === "tag") return !(rest.length === 0 || has("-l", "--list") || (positional.length === 0 && rest.every(arg => /^-n\d*$/.test(arg))));
  if (sub === "remote") return !(positional.length === 0 || positional[0] === "show" || positional[0] === "get-url");
  if (sub === "stash") return !(positional[0] === "list" || positional[0] === "show");
  if (sub === "worktree") return positional[0] !== "list";
  if (sub === "config") return !has("--get", "--get-all", "--get-regexp", "--list", "-l");
  if (sub === "notes") return !(positional.length === 0 || positional[0] === "list" || positional[0] === "show");
  if (sub === "reflog") return !(positional.length === 0 || positional[0] === "show");
  if (sub === "symbolic-ref") return positional.length > 1 || has("-d", "--delete");
  if (sub === "submodule") return !(positional.length === 0 || positional[0] === "status" || positional[0] === "summary");
  return true;
}

/** Inspect literal Git invocations, not words in arguments or heredoc bodies.
 * This is a policy guardrail. Filesystem confinement is owned by the runtime sandbox.
 */
export function selectionChangesGitWorkspace(command: string, selectionOnly = true, depth = 0): boolean {
  if (depth > 3) return true;
  for (const segment of parseShell(command)) {
    const plain = segment.filter(word => !word.redirect).map(word => word.text);
    let i = 0;
    while (i < plain.length) {
      const word = plain[i]!;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || SHELL_KEYWORDS.has(word)) { i++; continue; }
      if (!WRAPPERS.has(basename(word))) break;
      i++;
      while (plain[i]?.startsWith("-")) i++;
      if (basename(word) === "timeout" && /^\d/.test(plain[i] ?? "")) i++;
    }
    const name = basename(plain[i] ?? "");
    const rest = plain.slice(i + 1);
    if (name === "eval") {
      if (selectionChangesGitWorkspace(rest.join(" "), selectionOnly, depth + 1)) return true;
    } else if (SHELLS.has(name)) {
      const scriptFlag = rest.findIndex(arg => /^-[A-Za-z]*c$/.test(arg));
      if (scriptFlag !== -1 && selectionChangesGitWorkspace(rest[scriptFlag + 1] ?? "", selectionOnly, depth + 1)) return true;
    } else if (name === "git") {
      let subIndex = 0;
      while (rest[subIndex]?.startsWith("-")) {
        const flag = rest[subIndex]!;
        if (flag === "-C") subIndex += 2;
        else if (["--no-optional-locks", "--no-pager", "-P", "--literal-pathspecs", "--version", "--help"].includes(flag)) subIndex++;
        else if (selectionOnly) return true; // No global aliases or alternate metadata roots in selection-only mode.
        else subIndex += GIT_VALUE_OPTIONS.has(flag) || flag === "--git-dir" || flag === "--work-tree" ? 2 : 1;
      }
      const sub = rest[subIndex];
      const args = rest.slice(subIndex + 1);
      if (!selectionOnly) {
        if (sub === "worktree" && gitWrites([sub, ...args])) return true;
        continue;
      }
      if (!sub || GIT_READ.has(sub) || ["add", "commit", "restore"].includes(sub)) continue;
      if (sub === "checkout" && args[0] === "--") continue;
      if (["worktree", "branch", "stash", "tag", "remote", "symbolic-ref", "reflog"].includes(sub) && !gitWrites([sub, ...args])) continue;
      return true;
    }
  }
  return false;
}

/** Every recognisable write target of one command line, resolved against `cwd`. */
export function shellWriteTargets(command: string, cwd: string, home = homedir(), depth = 0): Target[] {
  const targets: Target[] = [];
  let dir = cwd;
  const at = (word: string): string => resolve(dir, expand(word, home));
  for (const segment of parseShell(command)) {
    const plain: string[] = [];
    for (const word of segment) {
      if (word.redirect) targets.push({ path: at(word.text), what: "Shell output redirection to" });
      else plain.push(word.text);
    }
    let start = 0;
    for (;;) {
      const word = plain[start];
      if (word === undefined) break;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { start++; continue; }
      // Shell keywords introduce a command; they are not the command.
      if (SHELL_KEYWORDS.has(word)) { start++; continue; }
      if (WRAPPERS.has(basename(word))) {
        start++;
        while (plain[start]?.startsWith("-")) start++;
        if (basename(word) === "timeout" && /^\d/.test(plain[start] ?? "")) start++;
        continue;
      }
      break;
    }
    const name = plain[start] === undefined ? undefined : basename(plain[start]!);
    const args = plain.slice(start + 1);
    if (!name) continue;
    const positional = args.filter(arg => !arg.startsWith("-"));
    if (name === "cd" || name === "pushd") {
      if (positional[0] && !positional[0].includes("$")) dir = at(positional[0]);
    } else if (WRITE_ALL.has(name)) {
      for (const arg of positional) targets.push({ path: at(arg), what: `Shell command ${name} on` });
    } else if (WRITE_LAST.has(name)) {
      const last = positional[positional.length - 1];
      if (last && positional.length > 1) targets.push({ path: at(last), what: `Shell command ${name} into` });
    } else if (name === "dd") {
      for (const arg of args) if (arg.startsWith("of=")) targets.push({ path: at(arg.slice(3)), what: "Shell command dd into" });
    } else if (name === "sed" || name === "perl") {
      if (args.some(arg => arg === "--in-place" || arg.startsWith("--in-place=") || /^-[A-Za-z]*i/.test(arg))) {
        // Skip the script: the value after -e/-f, or the first plain argument.
        const files: string[] = [];
        let scriptSeen = args.some(arg => /^-[A-Za-z]*[ef]$/.test(arg) || arg === "--expression" || arg === "--file");
        for (let index = 0; index < args.length; index++) {
          const arg = args[index]!;
          if (/^-[A-Za-z]*[ef]$/.test(arg) || arg === "--expression" || arg === "--file") { index++; continue; }
          if (arg.startsWith("-")) continue;
          if (!scriptSeen) { scriptSeen = true; continue; }
          files.push(arg);
        }
        for (const file of files) targets.push({ path: at(file), what: `Shell in-place edit (${name}) of` });
      }
    } else if (name === "patch") {
      targets.push({ path: dir, what: "Shell command patch in" });
    } else if (name === "git") {
      let gitDir = dir;
      let index = 0;
      for (; index < args.length; index++) {
        const arg = args[index]!;
        if (arg === "-C" && args[index + 1] !== undefined) { gitDir = resolve(gitDir, expand(args[++index]!, home)); continue; }
        if (arg === "--work-tree" && args[index + 1] !== undefined) { gitDir = resolve(dir, expand(args[++index]!, home)); continue; }
        if (arg.startsWith("--work-tree=")) { gitDir = resolve(dir, expand(arg.slice("--work-tree=".length), home)); continue; }
        if (arg === "--git-dir" || GIT_VALUE_OPTIONS.has(arg)) { index++; continue; }
        if (arg.startsWith("-")) continue;
        break;
      }
      const gitArgs = args.slice(index);
      if (gitWrites(gitArgs)) targets.push({ path: gitDir, what: `Shell command git ${gitArgs[0]} in` });
    } else if ((SHELLS.has(name) || name === "eval") && depth < 3) {
      const script = name === "eval" ? args.join(" ") : args[args.findIndex(arg => /^-[A-Za-z]*c$/.test(arg)) + 1];
      const nested = name === "eval" || args.some(arg => /^-[A-Za-z]*c$/.test(arg));
      if (nested && script) targets.push(...shellWriteTargets(script, dir, home, depth + 1));
    }
  }
  return targets;
}

/**
 * Pure decision for one tool call. `config` undefined means the guard is
 * configured but its roots could not be read: every write-class call is denied.
 */
export function evaluateRepositoryWriteGuard(config: RepositoryWriteGuardConfig | undefined, call: RepositoryWriteGuardCall, files: RepositoryWriteGuardFiles = defaultFiles, home = homedir()): RepositoryWriteGuardDecision {
  const targets: Target[] = call.kind === "write"
    ? [{ path: resolve(call.cwd ?? "/", expand(call.path, home)), what: "The file write to" }]
    : shellWriteTargets(call.command, call.cwd, home);
  if (targets.length === 0) return ALLOW;
  if (!config) return deny(`${targets[0]!.what} ${targets[0]!.path} was not run: the Manager write guard could not read its repository list, so every write is refused. Ask the operator to relaunch the Manager session.`);
  const writer = activeWriterCheckout(config, files);
  for (const target of targets) {
    const decision = targetDecision(target, config, writer, files);
    if (!decision.allowed) return decision;
  }
  return ALLOW;
}

/** Adapter entry point: no guard configured means no decision is made here. */
export function evaluateRepositoryWriteGuardFromEnvironment(env: NodeJS.ProcessEnv, call: RepositoryWriteGuardCall, files: RepositoryWriteGuardFiles = defaultFiles): RepositoryWriteGuardDecision {
  const path = env[REPOSITORY_WRITE_GUARD_ENV];
  if (!path) return ALLOW;
  return evaluateRepositoryWriteGuard(parseRepositoryWriteGuardConfig(files.readText(path)), call, files);
}
