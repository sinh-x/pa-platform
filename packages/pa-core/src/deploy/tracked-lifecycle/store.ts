import Database from "better-sqlite3";
import { closeSync, constants, lstatSync, openSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { REGISTRY_NATIVE_BINDING_ENV } from "../../registry/db.js";
import { TrackedSelectionError } from "../tracked-selection/index.js";

export function requireLifecycle(ok: unknown): asserts ok {
  if (!ok) throw new TrackedSelectionError("delivery");
}

function privateDirectory(path: string) {
  const dir = lstatSync(path);
  requireLifecycle(dir.isDirectory() && realpathSync(path) === path && dir.uid === process.getuid?.() && !(dir.mode & 0o077));
}

function stamp(path: string) {
  const file = lstatSync(path, { bigint: true });
  requireLifecycle(file.isFile() && file.uid === BigInt(process.getuid!()) && file.nlink === 1n && !(file.mode & 0o077n));
  return `${file.dev}:${file.ino}:${file.birthtimeNs}`;
}

function sidecars(path: string) {
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    try {
      stamp(path + suffix);
      requireLifecycle(suffix === "-journal");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function open(path: string) {
  const nativeBinding = process.env[REGISTRY_NATIVE_BINDING_ENV]?.trim();
  return new Database(path, { fileMustExist: true, ...(nativeBinding ? { nativeBinding } : {}) });
}

/** Reservation is one-way: a failed initialization never authorizes replacement. */
export function createLifecycleStore(path: string, initialize: (db: Database.Database) => void) {
  privateDirectory(dirname(path));
  closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600));
  const identity = stamp(path);
  lifecycleTransaction(path, identity, initialize);
  return identity;
}

/** Never creates or repairs a missing journal. SQLite serializes claims across processes. */
export function lifecycleTransaction<T>(path: string, identity: string, apply: (db: Database.Database) => T): T {
  privateDirectory(dirname(path));
  requireLifecycle(stamp(path) === identity);
  sidecars(path);
  const db = open(path);
  try {
    requireLifecycle(stamp(path) === identity);
    db.pragma("busy_timeout = 5000");
    db.pragma("synchronous = FULL");
    requireLifecycle(db.pragma("journal_mode", { simple: true }) === "delete");
    return db.transaction(() => {
      const result = apply(db);
      requireLifecycle(stamp(path) === identity);
      return result;
    }).immediate();
  } finally { db.close(); }
}
