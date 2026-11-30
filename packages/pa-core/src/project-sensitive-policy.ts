import { createHash } from "node:crypto";
import fs, { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { ProtectedWorkflowStore, withPreparedWorkflowLocks, workflowObject } from "./deploy/prepared-workflow.js";
import { assertUnmanagedOperator } from "./operator-origin.js";
import { resolveRepoExecutionPath } from "./repos.js";

export type SensitivePermission = "read" | "write" | "consume";
export interface SensitiveRule {
  readonly id: string;
  readonly pattern: string;
  readonly permissions: readonly SensitivePermission[];
  readonly profileSha256?: string;
}
export interface SensitiveProject { readonly key: string; readonly root: string }
export interface SensitivePolicy {
  readonly schemaVersion: "project-sensitive-policy/v1";
  readonly project: SensitiveProject;
  readonly sequence: number;
  readonly previousVersion: string | null;
  readonly requestId: string;
  readonly intentSha256: string;
  readonly rules: readonly SensitiveRule[];
}
export interface SensitivePolicySnapshot { readonly version: string; readonly policy: SensitivePolicy | null }
export type SensitivePolicyCode = "POLICY_REQUEST" | "POLICY_OPERATOR" | "POLICY_CONTEXT" | "POLICY_STALE" | "POLICY_REPLAY" | "POLICY_TERMINAL" | "POLICY_LIMIT" | "POLICY_UNAVAILABLE";
export class SensitivePolicyError extends Error {
  constructor(readonly code: SensitivePolicyCode) { super(code); }
}
const fail = (code: SensitivePolicyCode): never => { throw new SensitivePolicyError(code); };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const EMPTY_VERSION = digest(["project-sensitive-policy/v1", "empty"]);
const identifier = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
const hex = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function object(value: unknown, keys: string[]): Record<string, unknown> {
  try { return workflowObject(value, keys); } catch { return fail("POLICY_REQUEST"); }
}

/** Anchored project-relative grammar. ** is a complete directory component;
 * A globstar directory prefix deliberately includes root and future nested files. No braces,
 * escapes, character classes, negation, dot/traversal segments or absolute paths. */
export function compileSensitivePattern(value: unknown): { test(path: string): boolean } {
  if (typeof value !== "string" || value.length < 1 || value.length > 256 || !/^[A-Za-z0-9_.*?/-]+$/.test(value)) return fail("POLICY_REQUEST");
  const parts = value.split("/");
  if (parts.some((part, index) => !part || [".", "..", ".git", ".pa"].includes(part.toLowerCase())
    || (part.includes("**") && (part !== "**" || index === parts.length - 1)))) return fail("POLICY_REQUEST");
  // Bounded dynamic programming avoids catastrophic regexp backtracking in
  // human-proposed patterns such as repeated globstars or alternating stars.
  const segment = (pattern: string, text: string): boolean => {
    let previous = Array<boolean>(text.length + 1).fill(false); previous[0] = true;
    for (const char of pattern) {
      const next = Array<boolean>(text.length + 1).fill(false);
      if (char === "*") next[0] = previous[0]!;
      for (let index = 1; index <= text.length; index++) next[index] = char === "*"
        ? previous[index]! || next[index - 1]!
        : previous[index - 1]! && (char === "?" || char === text[index - 1]);
      previous = next;
    }
    return previous[text.length]!;
  };
  return Object.freeze({ test(path: string): boolean {
    if (!path || path.length > 4096 || path.split("/").some(part => !part || part === "." || part === "..")) return false;
    const names = path.split("/");
    let previous = Array<boolean>(names.length + 1).fill(false); previous[0] = true;
    for (const part of parts) {
      const next = Array<boolean>(names.length + 1).fill(false);
      if (part === "**") next[0] = previous[0]!;
      for (let index = 1; index <= names.length; index++) next[index] = part === "**"
        ? previous[index]! || next[index - 1]!
        : previous[index - 1]! && segment(part, names[index - 1]!);
      previous = next;
    }
    return previous[names.length]!;
  } });
}
export function parseSensitiveRules(value: unknown): readonly SensitiveRule[] {
  if (!Array.isArray(value) || value.length > 64) return fail("POLICY_REQUEST");
  const ids = new Set<string>();
  const rules = Array.from(value, entry => {
    const keys = ["id", "pattern", "permissions"];
    const pinned = entry !== null && typeof entry === "object" && Object.hasOwn(entry, "profileSha256");
    const row = object(entry, pinned ? [...keys, "profileSha256"] : keys);
    if (!identifier(row.id) || ids.has(row.id)) return fail("POLICY_REQUEST");
    ids.add(row.id); compileSensitivePattern(row.pattern);
    if (!Array.isArray(row.permissions) || !row.permissions.length || row.permissions.length > 2) return fail("POLICY_REQUEST");
    const permissions = Array.from(row.permissions);
    if (pinned) {
      if (permissions.length !== 1 || permissions[0] !== "consume" || !hex(row.profileSha256)) return fail("POLICY_REQUEST");
      return Object.freeze({ id: row.id, pattern: row.pattern as string,
        permissions: Object.freeze<SensitivePermission[]>(["consume"]), profileSha256: row.profileSha256 });
    }
    if (permissions.some(permission => permission !== "read" && permission !== "write")
      || new Set(permissions).size !== permissions.length) return fail("POLICY_REQUEST");
    // Keep legacy rule serialization and intent digests unchanged.
    return Object.freeze({ id: row.id, pattern: row.pattern as string,
      permissions: Object.freeze((permissions as SensitivePermission[]).sort()) });
  });
  return Object.freeze(rules);
}
function project(value: SensitiveProject): SensitiveProject {
  const row = object(value, ["key", "root"]);
  if (!identifier(row.key) || typeof row.root !== "string" || !isAbsolute(row.root) || resolve(row.root) !== row.root || /[\u0000-\u001f\u007f]/.test(row.root)) return fail("POLICY_CONTEXT");
  return Object.freeze({ key: row.key, root: row.root });
}
function recordName(id: string, sequence: number): string {
  return sequence === 1 ? `${id}.intent.json` : `${id}.transaction-${sequence - 1}.json`;
}
function parsePolicy(value: unknown, expected: SensitiveProject): SensitivePolicy {
  const row = object(value, ["schemaVersion", "project", "sequence", "previousVersion", "requestId", "intentSha256", "rules"]);
  const owner = project(row.project as SensitiveProject);
  if (row.schemaVersion !== "project-sensitive-policy/v1" || owner.key !== expected.key || owner.root !== expected.root
    || !Number.isSafeInteger(row.sequence) || Number(row.sequence) < 1 || Number(row.sequence) > 1000
    || (row.previousVersion !== null && !hex(row.previousVersion)) || !identifier(row.requestId) || !hex(row.intentSha256)) return fail("POLICY_UNAVAILABLE");
  const rules = parseSensitiveRules(row.rules);
  if (row.sequence === 1000 && rules.length !== 0) return fail("POLICY_UNAVAILABLE");
  if (row.intentSha256 !== digest([owner, row.previousVersion ?? EMPTY_VERSION, row.requestId, rules])) return fail("POLICY_UNAVAILABLE");
  return Object.freeze({ schemaVersion: "project-sensitive-policy/v1", project: owner, sequence: Number(row.sequence), previousVersion: row.previousVersion,
    requestId: row.requestId, intentSha256: row.intentSha256, rules });
}
function bootstrap(root: string): void {
  const missing: string[] = []; let current = root;
  for (;;) {
    try {
      const stat = lstatSync(current);
      if (!stat.isDirectory() || realpathSync(current) !== current) return fail("POLICY_UNAVAILABLE");
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      missing.push(current); current = dirname(current);
    }
  }
  for (const path of missing.reverse()) mkdirSync(path, { mode: 0o700 });
  // Also reaffirm existing ancestors after an interrupted bootstrap. Directory
  // entry durability is separate from the record's own file/directory fsync.
  for (let path = root; ; path = dirname(path)) {
    if (realpathSync(path) !== path) return fail("POLICY_UNAVAILABLE");
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fs.fsyncSync(fd); } finally { closeSync(fd); }
    if (dirname(path) === path) break;
  }
}

/** Native owner, outside Git under the existing protected-authority path class.
 * No environment/root/actor override on the production constructor. Native
 * tests may provide a separate isolated store, never policy/tool request data.
 * The existing journal assumes trusted same-UID storage, not an OS sandbox.
 * This foundation grants policy membership only: NO file effect is enabled. */
export class ProjectSensitivePolicyAuthority {
  readonly #root: string;
  readonly #operator: () => void;
  readonly #resolve: (key: string) => SensitiveProject;
  constructor(fixture?: { root: string; assertOperator: () => void; resolveProject: (key: string) => SensitiveProject }) {
    this.#root = fixture?.root ?? join(userInfo().homedir, ".local/share/pa-platform/prepared-autonomy/project-sensitive-policy");
    this.#operator = fixture?.assertOperator ?? assertUnmanagedOperator;
    this.#resolve = fixture?.resolveProject ?? (key => {
      const context = resolveRepoExecutionPath(key);
      return { key: context.repoKey, root: context.repoRoot };
    });
    // Test seams cannot replace native authentication at the production root.
    if (fixture && resolve(fixture.root) === join(userInfo().homedir, ".local/share/pa-platform/prepared-autonomy/project-sensitive-policy")) fail("POLICY_CONTEXT");
  }
  #identity(key: string): SensitiveProject {
    try {
      const result = project(this.#resolve(key));
      if (result.key !== key) return fail("POLICY_CONTEXT");
      return result;
    } catch { return fail("POLICY_CONTEXT"); }
  }
  #store(owner: SensitiveProject, create = false): ProtectedWorkflowStore | null {
    try {
      try { lstatSync(this.#root); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (!create) return null;
        bootstrap(this.#root);
      }
      // Validate the shared parent without enumerating it through the record
      // primitive's per-journal 4096-entry limit. Old flat journals are retained
      // and fail closed; this unreleased foundation never migrates authority.
      new ProtectedWorkflowStore(this.#root);
      if (readdirSync(this.#root).some(name => name.endsWith(".json"))) return fail("POLICY_UNAVAILABLE");
      const root = join(this.#root, digest(["project-sensitive-policy/v1", owner]));
      if (create) bootstrap(root);
      else {
        try { lstatSync(root); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
      }
      return new ProtectedWorkflowStore(root);
    } catch { return fail("POLICY_UNAVAILABLE"); }
  }
  #history(owner: SensitiveProject): SensitivePolicy[] {
    const store = this.#store(owner); if (!store) return [];
    try {
      const id = digest(["project-sensitive-policy/v1", owner]);
      const names = store.records().filter(name => name.startsWith(`${id}.`));
      if (names.length > 1000 || names.some(name => !Array.from({ length: names.length }, (_, i) => recordName(id, i + 1)).includes(name))) return fail("POLICY_UNAVAILABLE");
      const rows = names.map((_, index) => parsePolicy(store.read(recordName(id, index + 1)), owner));
      const requests = new Set<string>();
      for (let index = 0; index < rows.length; index++) {
        const row = rows[index]!;
        if (row.sequence !== index + 1 || row.previousVersion !== (index ? digest(rows[index - 1]) : null) || requests.has(row.requestId)) return fail("POLICY_UNAVAILABLE");
        requests.add(row.requestId);
      }
      return rows;
    } catch { return fail("POLICY_UNAVAILABLE"); }
  }
  identify(key: string): SensitiveProject { return this.#identity(key); }
  inspectRequest(key: string, requestId: string): SensitivePolicySnapshot | null {
    if (!identifier(requestId)) return fail("POLICY_REQUEST");
    const policy = this.#history(this.#identity(key)).find(row => row.requestId === requestId);
    return policy ? Object.freeze({ version: digest(policy), policy }) : null;
  }
  inspect(key: string): SensitivePolicySnapshot {
    const policy = this.#history(this.#identity(key)).at(-1) ?? null;
    return Object.freeze({ version: policy ? digest(policy) : EMPTY_VERSION, policy });
  }
  /** Call only AFTER foreground confirmation of exactly this full replacement.
   * Removing/editing is the same CAS operation; [] removes every rule. Durable
   * request identity permits response-loss inspection without a second effect.
   * Immutable no-clobber sequence publication serializes competing writers. */
  replace(key: string, expectedVersion: string, requestId: string, proposedRules: unknown, expectedProject?: SensitiveProject): SensitivePolicySnapshot {
    try { this.#operator(); } catch { return fail("POLICY_OPERATOR"); }
    const owner = this.#identity(key), rules = parseSensitiveRules(proposedRules);
    if (expectedProject && digest(project(expectedProject)) !== digest(owner)) return fail("POLICY_CONTEXT");
    if (!hex(expectedVersion) || !identifier(requestId)) return fail("POLICY_REQUEST");
    const intentSha256 = digest([owner, expectedVersion, requestId, rules]);
    const rows = this.#history(owner), prior = rows.find(row => row.requestId === requestId);
    if (prior) {
      if (prior.intentSha256 !== intentSha256) return fail("POLICY_REPLAY");
      // A lost fsync acknowledgement is not durable success until reaffirmed.
      // Return the original result, never imply it is still the current policy.
      try {
        const store = this.#store(owner, true)!;
        withPreparedWorkflowLocks({ repository: run => run(), worktree: run => run() }, scope => store.reaffirm(scope));
      } catch { return fail("POLICY_UNAVAILABLE"); }
      return Object.freeze({ version: digest(prior), policy: prior });
    }
    const previous = rows.at(-1) ?? null;
    if ((previous ? digest(previous) : EMPTY_VERSION) !== expectedVersion) return fail("POLICY_STALE");
    const row: SensitivePolicy = Object.freeze({ schemaVersion: "project-sensitive-policy/v1", project: owner, sequence: rows.length + 1,
      previousVersion: previous ? digest(previous) : null, requestId, intentSha256, rules });
    // Reserve the final immutable slot for full human removal. Normal capacity
    // exhaustion must never strand active rules without a removal operation.
    if (row.sequence > 1000 || (row.sequence === 1000 && rules.length !== 0)) return fail("POLICY_LIMIT");
    try {
      this.#operator();
      if (digest(this.#identity(key)) !== digest(owner)) return fail("POLICY_CONTEXT");
      const store = this.#store(owner, true)!;
      withPreparedWorkflowLocks({ repository: run => run(), worktree: run => run() }, scope => {
        if (this.inspect(key).version !== expectedVersion) return fail("POLICY_STALE");
        store.publish(scope, recordName(digest(["project-sensitive-policy/v1", owner]), row.sequence), row);
      });
      return Object.freeze({ version: digest(row), policy: row });
    } catch (error) {
      if (error instanceof SensitivePolicyError) throw error;
      // Publication may have succeeded. Inspect the same request before retry.
      return fail("POLICY_UNAVAILABLE");
    }
  }
}

export interface SensitiveMembership {
  readonly eligible: boolean;
  readonly reason: "matched" | "no-rule" | "wrong-permission" | "context" | "unsupported-operation";
  readonly version: string;
  readonly ruleIds: readonly string[];
}
/** Pure membership only, NOT path binding or permission to execute. The caller
 * must obtain current native policy, context and verified profile digest itself;
 * never accept them from model JSON, prefixes, repository config or environment. */
export function evaluateSensitiveMembership(snapshot: SensitivePolicySnapshot, context: SensitiveProject & { worktreeRoot: string; profileSha256?: string }, target: string, operation: string): SensitiveMembership {
  const result = (reason: SensitiveMembership["reason"], ruleIds: readonly string[] = []): SensitiveMembership =>
    Object.freeze({ eligible: reason === "matched", reason, version: snapshot.version, ruleIds: Object.freeze([...ruleIds]) });
  if (!["metadata", "read", "consume-env", "write", "edit"].includes(operation)) return result("unsupported-operation");
  const policy = snapshot.policy;
  if (!policy) return result("no-rule");
  if (digest(policy) !== snapshot.version || policy.project.key !== context.key || policy.project.root !== context.root
    || !isAbsolute(context.worktreeRoot) || resolve(context.worktreeRoot) !== context.worktreeRoot || !isAbsolute(target)
    || resolve(target) !== target || target.includes("\\") || /[\u0000-\u001f\u007f]/.test(target)) return result("context");
  const path = relative(context.worktreeRoot, target);
  if (!path || path.startsWith("../") || isAbsolute(path) || path.split("/").some(part => [".git", ".pa"].includes(part.toLowerCase()))) return result("context");
  const matches = policy.rules.filter(rule => compileSensitivePattern(rule.pattern).test(path));
  if (!matches.length) return result("no-rule");
  if (operation === "consume-env") {
    const eligible = hex(context.profileSha256) ? matches.filter(rule => rule.profileSha256 === context.profileSha256
      && rule.permissions.length === 1 && rule.permissions[0] === "consume") : [];
    return eligible.length ? result("matched", eligible.map(rule => rule.id)) : result("wrong-permission");
  }
  const legacyMatches = matches.filter(rule => rule.profileSha256 === undefined);
  const needed: SensitivePermission[] = operation === "edit" ? ["read", "write"] : [operation === "write" ? "write" : "read"];
  const permissions = new Set(legacyMatches.flatMap(rule => rule.permissions));
  return needed.every(permission => permissions.has(permission)) ? result("matched", legacyMatches.map(rule => rule.id)) : result("wrong-permission");
}
