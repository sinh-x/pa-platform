import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { assertCurrentRegistrySchema, openReadonlyRegistryDatabase, readonlyRegistryFailure, RegistryReadError, RegistryWalUnsupportedError, type RegistryReadCause } from "./db.js";

interface Owner {
  deployId: string;
  status: string;
  pid?: number;
  paths: string[];
}

export type WorktreeRegistryObservation =
  | { kind: "clear" | "busy"; owners: Owner[] }
  | { kind: "unproven"; reason: RegistryReadCause | "live-wal-unsupported" | "pid-unknown" };

const terminal = new Set(["success", "partial", "failed", "crashed"]);

function invalid(): never { throw new RegistryReadError("registry-unsafe"); }

// The general deployment projection coerces PID values and can discard the
// entire correlation group. Neither behavior is safe for checkout ownership.
function readOwners(manual: boolean): Owner[] {
  const db = openReadonlyRegistryDatabase(manual ? "manual" : "checkpoint");
  try {
    if (manual) assertCurrentRegistrySchema(db);
    if (db.pragma("integrity_check", { simple: true }) !== "ok"
      || db.prepare("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('deployments','registry_events')").pluck().get() !== 2
      || db.prepare(`SELECT 1 FROM registry_events e WHERE e.event='started'
          AND NOT EXISTS (SELECT 1 FROM deployments d WHERE d.deployment_id=e.deployment_id) LIMIT 1`).get()) invalid();

    const owners: Owner[] = [];
    const ids = new Set<string>();
    const rows = db.prepare(`SELECT deployment_id, status, pid, repo, worktree_root, treehouse_path,
      typeof(pid) AS pid_type FROM deployments NOT INDEXED`).iterate();
    for (const row of rows as Iterable<Record<string, unknown>>) {
      const { deployment_id: deployId, status, pid } = row;
      if (typeof deployId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(deployId) || ids.has(deployId)
        || typeof status !== "string" || !["running", "success", "partial", "failed", "crashed", "dead", "unknown"].includes(status)
        || (pid !== null && (row.pid_type !== "integer" || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff))) invalid();
      ids.add(deployId);
      const paths: string[] = [];
      for (const path of [row.repo, row.worktree_root, row.treehouse_path]) {
        if (path === null) continue;
        if (typeof path !== "string" || !isAbsolute(path) || path.length > 4096 || /[\0\uFFFD]/.test(path) || path.split("/").includes("..")) invalid();
        paths.push(path);
      }
      if (!paths.length && (!terminal.has(status) || pid !== null)) invalid();
      owners.push({ deployId, status, ...(pid === null ? {} : { pid }), paths });
    }
    if (owners.length !== db.prepare("SELECT count(*) FROM deployments").pluck().get()) invalid();
    return owners;
  } finally { db.close(); }
}

// Historical rows can name removed children below an existing symlink.
function physical(path: string): string {
  const tail: string[] = [];
  for (;;) {
    try { return join(realpathSync.native(path), ...tail.reverse()); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path === "/") throw error;
      try { lstatSync(path); invalid(); } // dangling symlink
      catch (missing) { if ((missing as NodeJS.ErrnoException).code !== "ENOENT") throw missing; }
      tail.push(basename(path));
      path = dirname(path);
    }
  }
}

function visiblePid(pid: number): boolean | undefined {
  if (process.platform !== "linux") return undefined;
  try { lstatSync(`/proc/${pid}`); return true; }
  catch { return undefined; } // Absence alone cannot establish namespace coverage.
}

/** Fresh observation for either lease state. Clear concerns PA ownership only.
 * Manual status reads include live WAL commits. Preview retains its separate
 * checkpoint and visibility requirements. */
export function observeWorktreeRegistry(checkout: string, alive: (pid: number) => boolean | undefined = visiblePid, manual = false): WorktreeRegistryObservation {
  try {
    if (!isAbsolute(checkout) || checkout.split("/").includes("..")) invalid();
    const canonical = realpathSync.native(checkout);
    const roots = new Set([resolve(checkout), canonical]);
    if (roots.has("/") || !lstatSync(canonical).isDirectory()) invalid();
    const within = (path: string) => [...roots].some(root => path === root || path.startsWith(root + "/"));
    const owners = readOwners(manual);
    let unknown = false;
    for (const owner of owners) {
      if (!owner.paths.some(path => within(resolve(path)) || within(physical(resolve(path))))) continue;
      if (!terminal.has(owner.status)) return { kind: "busy", owners };
      if (owner.pid === undefined) continue;
      let live;
      try { live = alive(owner.pid); } catch { live = undefined; }
      if (live === true) return { kind: "busy", owners };
      if (live !== false) unknown = true;
    }
    return unknown ? { kind: "unproven", reason: "pid-unknown" } : { kind: "clear", owners };
  } catch (error) {
    return { kind: "unproven", reason: error instanceof RegistryWalUnsupportedError ? "live-wal-unsupported" : readonlyRegistryFailure(error).reason };
  }
}
