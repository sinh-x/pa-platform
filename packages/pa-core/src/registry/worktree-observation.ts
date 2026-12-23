import { lstatSync, realpathSync } from "node:fs";
import { uptime } from "node:os";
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

// Legacy deployments sometimes retained a repo key instead of a path. A
// completed process cannot survive a host reboot. Never use age alone to
// excuse an open start, an unknown state or a current checkout owner.
const historical = new Set([...terminal, "cancelled", "killed", "dead"]);
function legacyLocation(row: Record<string, unknown>) {
  return row.worktree_root === null && row.treehouse_path === null && row.repo_root === null
    && row.treehouse_lease_id === null && row.treehouse_lease_holder === null
    && row.ticket_slot_id === null && row.repository_slot === null
    && (row.repo === null || typeof row.repo === "string" && /^[a-zA-Z0-9_+-][\w.+-]{0,127}$/.test(row.repo));
}

function historicalTime(value: unknown, before: number): number | undefined {
  if (typeof value !== "string") return;
  // Older importers emitted a SQL timestamp without an offset. Require
  // even the latest possible interpretation to be before boot.
  const sql = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value);
  if (!sql && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:?\d\d)$/.test(value)) return;
  const time = Date.parse(sql ? value.replace(" ", "T") + "Z" : value);
  if (time > 0 && time + (sql ? 14 * 3600000 : 0) < before) return time;
}

// The general deployment projection coerces PID values and can discard the
// entire correlation group. Neither behavior is safe for checkout ownership.
function readOwners(manual: boolean): Owner[] {
  const db = openReadonlyRegistryDatabase(manual ? "manual" : "checkpoint");
  try {
    if (manual) assertCurrentRegistrySchema(db);
    if (db.pragma("integrity_check", { simple: true }) !== "ok"
      || db.prepare("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('deployments','registry_events')").pluck().get() !== 2) invalid();
    const before = manual && process.platform === "linux" ? Date.now() - (uptime() + 1) * 1000 : 0;
    // A missing projection still blocks unless each start has an explicit
    // later completion in the same deployment's pre-boot event history.
    const retired = new Set<string>();
    const gaps = db.prepare(`SELECT e.deployment_id, e.timestamp, e.team, e.id FROM registry_events e
      WHERE e.event='started' AND NOT EXISTS (SELECT 1 FROM deployments d WHERE d.deployment_id=e.deployment_id)`).iterate();
    const closed = db.prepare(`SELECT event, status, timestamp FROM registry_events WHERE deployment_id=? AND team=?
      AND id>? AND event IN ('started','completed','pid') ORDER BY id DESC LIMIT 1`);
    for (const event of gaps as Iterable<Record<string, unknown>>) {
      const start = historicalTime(event.timestamp, before);
      if (!start || typeof event.deployment_id !== "string"
          || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(event.deployment_id)) invalid();
      const end = closed.get(event.deployment_id, event.team, event.id) as { event: string; status: string; timestamp: string } | undefined;
      if (end?.event !== "completed" || !historical.has(end.status) || (historicalTime(end.timestamp, before) ?? 0) < start) invalid();
      retired.add(event.deployment_id);
    }

    const owners: Owner[] = [];
    const ids = new Set<string>();
    const rows = db.prepare(`SELECT deployment_id, status, pid, repo, repo_root, worktree_root, treehouse_path,
      started_at, completed_at, treehouse_lease_id, treehouse_lease_holder, ticket_slot_id, repository_slot,
      typeof(pid) AS pid_type FROM deployments NOT INDEXED`).iterate();
    for (const row of rows as Iterable<Record<string, unknown>>) {
      const { deployment_id: deployId, status, pid } = row;
      if (typeof deployId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(deployId) || ids.has(deployId)
        || typeof status !== "string"
        || (pid !== null && (row.pid_type !== "integer" || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff))) invalid();
      ids.add(deployId);
      if (before && historical.has(status) && legacyLocation(row)
          && historicalTime(row.started_at, before) && historicalTime(row.completed_at, before)) {
        retired.add(deployId);
        continue;
      }
      if (!terminal.has(status) && !["running", "dead", "unknown"].includes(status)) invalid();
      const paths: string[] = [];
      for (const path of [row.repo, row.worktree_root, row.treehouse_path]) {
        if (path === null) continue;
        if (typeof path !== "string" || !isAbsolute(path) || path.length > 4096 || /[\0\uFFFD]/.test(path) || path.split("/").includes("..")) invalid();
        paths.push(path);
      }
      if (!paths.length && (!terminal.has(status) || pid !== null)) invalid();
      owners.push({ deployId, status, ...(pid === null ? {} : { pid }), paths });
    }
    if (ids.size !== db.prepare("SELECT count(*) FROM deployments").pluck().get()) invalid();
    // A stale projection cannot excuse a new start or PID under a reused ID.
    if (retired.size) {
      const activity = db.prepare(`SELECT deployment_id, timestamp, repo, repo_root, worktree_root, treehouse_path,
        treehouse_lease_id, treehouse_lease_holder, ticket_slot_id, repository_slot
        FROM registry_events WHERE event IN ('started','pid')`).iterate();
      for (const event of activity as Iterable<Record<string, unknown>>) {
        if (typeof event.deployment_id === "string" && retired.has(event.deployment_id)
            && (!historicalTime(event.timestamp, before) || !legacyLocation(event))) invalid();
      }
    }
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
