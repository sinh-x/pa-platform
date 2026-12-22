import { createHash } from "node:crypto";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { runObserver } from "./observer-transport.js";

const version = "v3.1.8";
const maxHeld = 125_000_000;
const refusals = ["LOCK_BUSY", "STATE_CHANGED", "VISIBILITY_UNKNOWN", "LOCK_BUDGET", "POOL_UNVERIFIED"] as const;
type Failure = { ok: false; code: typeof refusals[number] | "UNKNOWN" };
const unknown = Object.freeze({ ok: false, code: "UNKNOWN" } as const);

interface Slot {
  name: string;
  path: string;
  checkoutIdentity: string;
  state: "available" | "leased" | "locked" | "unverified" | "in-use";
  ownerState: "none" | "reserved";
  processCoverage: "complete";
  processCount: number;
  attention: readonly [] | readonly ["LOCKED"];
}
export type ObserverSlot = Readonly<Slot & (
  { leased: true; leaseId: string; holder: string } | { leased: false }
)>;
interface Snapshot {
  schema: "pa-treehouse-observation/v1";
  sourceVersion: typeof version;
  canonicalRepo: string;
  canonicalPool: string;
  complete: true;
  snapshotIdentity: string;
  slots: ObserverSlot[];
  lockHeldNs: number;
  visibilityScopeVerified: true;
  visibilityScopeId: string;
}
type Sample = Failure | { ok: true; snapshot: Snapshot };

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function clean(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !/[\p{Cc}\p{Cs}]/u.test(value);
}
function directory(path: unknown): path is string {
  return clean(path) && path !== "/" && resolve(path) === path &&
    realpathSync.native(path) === path && statSync(path).isDirectory();
}
function digest(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}
function integer(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function validSlot(row: unknown, pool: string): row is ObserverSlot {
  const keys = ["name", "path", "checkoutIdentity", "state", "leased", "ownerState",
    "processCoverage", "processCount", "attention"];
  if (row && typeof row === "object" && "leased" in row && row.leased === true) keys.push("leaseId", "holder");
  if (!exact(row, keys) || typeof row.leased !== "boolean" ||
      typeof row.name !== "string" || !/^[1-9][0-9]*$/.test(row.name) ||
      !directory(row.path) || dirname(row.path) !== join(pool, row.name) ||
      !digest(row.checkoutIdentity) || (row.ownerState !== "none" && row.ownerState !== "reserved") || row.processCoverage !== "complete" ||
      !integer(row.processCount, 4_194_304) || !Array.isArray(row.attention) ||
      row.attention.length > 1 || (row.attention.length === 1 && row.attention[0] !== "LOCKED")) return false;
  if (row.leased && (!clean(row.leaseId) || !clean(row.holder) ||
      row.holder === "quarantined: acquisition state incomplete" ||
      row.holder === "recovered: state file was corrupt or truncated; verify before reuse")) return false;

  // Match inventory, authenticate and scanProcesses in that order.
  const state = row.processCount ? "in-use" : row.attention.length ? "locked" :
    row.ownerState === "reserved" ? "unverified" : row.leased ? "leased" : "available";
  return row.state === state;
}

function validSnapshot(value: unknown, repo: string, pool: string): value is Snapshot {
  if (!exact(value, ["schema", "sourceVersion", "canonicalRepo", "canonicalPool", "complete",
    "snapshotIdentity", "slots", "lockHeldNs", "visibilityScopeVerified", "visibilityScopeId"]) ||
    value.schema !== "pa-treehouse-observation/v1" || value.sourceVersion !== version ||
    value.canonicalRepo !== repo || value.canonicalPool !== pool || value.complete !== true ||
    !digest(value.snapshotIdentity) || !integer(value.lockHeldNs, maxHeld) ||
    value.visibilityScopeVerified !== true || typeof value.visibilityScopeId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(value.visibilityScopeId) || !Array.isArray(value.slots)) return false;
  const seen = new Set<string>();
  for (const row of value.slots) {
    if (!validSlot(row, pool)) return false;
    const identities = ["name:" + row.name, "path:" + row.path, "checkout:" + row.checkoutIdentity];
    if (row.leased) identities.push("lease:" + row.leaseId);
    for (const id of identities) {
      if (seen.has(id)) return false;
      seen.add(id);
    }
    Object.freeze(row.attention);
    Object.freeze(row);
  }
  Object.freeze(value.slots);
  return true;
}

function sameInventory(first: Snapshot, last: Snapshot): boolean {
  if (first.visibilityScopeId !== last.visibilityScopeId || first.snapshotIdentity !== last.snapshotIdentity ||
      first.slots.length !== last.slots.length) return false;
  const byPath = new Map(first.slots.map(row => [row.path, row]));
  return last.slots.every(row => {
    const before = byPath.get(row.path);
    if (!before) return false;
    // Only positive counts on the same authenticated lease can fluctuate.
    if (before.leased && row.leased && before.processCount && row.processCount) {
      return isDeepStrictEqual({ ...before }, { ...row, processCount: before.processCount });
    }
    return isDeepStrictEqual(before, row);
  });
}

/** Supplied exclusively by the package owner and validated primary selection.
 * Never derive the executable, digest, Git directory or version from CLI/env.
 * The package must be immutable for the entire pair. */
export interface ObserverInputs {
  readonly executable: string;
  readonly sha256: string;
  readonly sourceVersion: string;
  readonly gitDirectory: string;
  readonly repo: string;
  readonly pool: string;
  readonly home: string;
  readonly root: string;
}

function binding(input: ObserverInputs): string {
  const { executable, sha256, sourceVersion, gitDirectory, repo, pool, home, root } = input;
  const common = join(repo, ".git");
  const git = join(gitDirectory, "git");
  if (sourceVersion !== version || !digest(sha256) || basename(executable) !== "treehouse-observe" ||
      realpathSync.native(executable) !== executable || !statSync(executable).isFile() ||
      ![repo, common, pool, home, root, gitDirectory].every(directory) || dirname(pool) !== join(root, ".treehouse") || root.includes("$") ||
      gitDirectory.includes(":") || !statSync(git).isFile() ||
      createHash("sha256").update(readFileSync(executable)).digest("hex") !== sha256) throw new Error();
  accessSync(executable, constants.X_OK);
  accessSync(git, constants.X_OK);
  return [executable, git, repo, common, pool, root, home].map(path => {
    const stat = statSync(path, { bigint: true });
    return [stat.dev, stat.ino].join(":");
  }).join("/");
}

async function sample(input: ObserverInputs, expected: string): Promise<Sample> {
  try {
    const { executable, repo, pool, home, root, gitDirectory } = input;
    const result = await runObserver({ executable, cwd: repo, env: {
      HOME: home, TREEHOUSE_ROOT: root, PATH: gitDirectory, LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1",
    } });
    if (!result.ok || binding(input) !== expected) return unknown;
    const value = result.payload;
    if (result.exitCode === 2) {
      if (exact(value, ["schema", "code"]) && value.schema === "pa-treehouse-refusal/v1") {
        for (const code of refusals) if (value.code === code) return { ok: false, code };
      }
      return unknown;
    }
    return validSnapshot(value, repo, pool) ? { ok: true, snapshot: value } : unknown;
  } catch {
    return unknown;
  }
}

/** OP2 performs both rounds of dependent reads inside evaluate. Its provisional
 * result stays private until a fresh invocation confirms the same inventory. */
export async function observePair<T>(
  selection: ObserverInputs,
  evaluate: (slots: readonly ObserverSlot[]) => Promise<T>,
): Promise<Failure | { ok: true; value: T; lockHeldNs: number }> {
  try {
    const input = Object.freeze({ ...selection });
    const expected = binding(input);
    const first = await sample(input, expected);
    if (!first.ok) return first;
    const value = await evaluate(first.snapshot.slots);
    if (binding(input) !== expected) return unknown;
    const last = await sample(input, expected);
    if (!last.ok) return last;
    const lockHeldNs = first.snapshot.lockHeldNs + last.snapshot.lockHeldNs;
    // Both samples were individually checked against maxHeld during decoding.
    if (!sameInventory(first.snapshot, last.snapshot)) return { ok: false, code: "STATE_CHANGED" };
    return { ok: true, value, lockHeldNs };
  } catch {
    return unknown;
  }
}
