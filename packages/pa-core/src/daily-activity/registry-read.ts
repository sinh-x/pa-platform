import Database from "better-sqlite3";
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { getRegistryDbPath } from "../paths.js";
import { REGISTRY_NATIVE_BINDING_ENV } from "../registry/db.js";
import { readReviewEvidenceFile, ReviewContractError } from "../validation/review-contract.js";
import { ACTIVITY_LIMITS, ActivityBudgetError, type ActivityBudget } from "./budget.js";
import { sourceTime } from "./line-reader.js";
import { inLocalDay, type LocalDay } from "./local-day.js";
import type { CoverageReason, SourceCoverage } from "./model.js";
import { classifySessionEnd } from "./session-end.js";

// The only columns this reader can return. Values are raw source data: paths and
// prose must pass admission before they reach a viewer.
const DEPLOYMENT_COLUMNS = ["deployment_id", "team", "mode", "runtime", "provider", "status", "started_at", "completed_at",
  "ticket_id", "objective", "repo", "repo_root", "worktree_root", "parent_deployment_id", "resumed_from_deployment_id"] as const;
const EVENT_COLUMNS = ["id", "deployment_id", "event", "timestamp", "status", "summary", "error", "exit_code", "fallback",
  "ticket_id", "previous_ticket_id", "actor", "reason"] as const;

/** The most closings that are checked for later work, newest first. */
const MOST_CLOSINGS = 16_000;
/** What a launcher writes when it saw its process end, as classifySessionEnd knows it.
 * Leaving these out keeps the check small. A row in doubt is still checked. */
const PLAIN_EXIT = `(coalesce(fallback, 0) = 0 AND ((event = 'completed' AND ((status IN ('success', 'partial') AND exit_code = 0) OR (status = 'failed' AND exit_code > 0)))
  OR (event = 'crashed' AND exit_code > 0 AND status IS NULL AND error <> '' AND (summary IS NULL OR summary = error))))`;

type Row<Columns extends readonly string[], Numbers extends string> = { [Name in Columns[number]]: (Name extends Numbers ? number : string) | null };
export type RegistryDeploymentRow = Row<typeof DEPLOYMENT_COLUMNS, never>;
export type RegistryEventRow = Row<typeof EVENT_COLUMNS, "id" | "exit_code" | "fallback">;

export interface RegistryDayRead {
  coverage: SourceCoverage;
  /** Runs with an event inside the day, or whose recorded span touches it. */
  deployments: RegistryDeploymentRow[];
  /** Every event of those runs in source order, including those outside the day. */
  events: RegistryEventRow[];
}

class RegistryGap extends Error {
  constructor(readonly reason: CoverageReason) { super(reason); }
}

/** Points where a test can change the files under the reader. */
export type RegistryReadStage = "inspected" | "pinned" | "read";

/** Read one day from the registry without changing it.
 *
 * Synchronous on purpose: no other work in this process can open or close a
 * registry connection while the read is in progress. Any doubt about the files
 * returns a gap with no rows, never rows labelled complete.
 *
 * PA can close the record of a run that still works. `workedSince` tells whether
 * such a run, closed before the day, left something newer. */
export function readRegistryDay(day: LocalDay, budget: ActivityBudget, atStage: (stage: RegistryReadStage) => void = () => undefined, workedSince: (deploymentId: string) => boolean = () => false): RegistryDayRead {
  const coverage: SourceCoverage = {
    source: "registry", state: "complete", reasons: [],
    readAt: new Date().toISOString(), cutoffAt: new Date(day.cutoff).toISOString(),
  };
  try {
    const rows = withRegistryActivitySnapshot(budget, (db, live) => readRows(db, day, budget, live, workedSince), atStage);
    coverage.reasons = [...(rows.undated ? ["event-time-missing" as const] : []), ...(rows.unchecked ? ["source-over-limit" as const] : [])];
    if (coverage.reasons.length) coverage.state = "partial";
    return { coverage, deployments: rows.deployments, events: rows.events };
  } catch (error) {
    return { coverage: { ...coverage, state: "unavailable", reasons: [gapReason(error)] }, deployments: [], events: [] };
  }
}

/** Pin the existing registry and use one SQLite read transaction without opening a
 * writable registry owner or a not-yet-existing journal. */
export function withRegistryActivitySnapshot<T>(
  budget: ActivityBudget,
  read: (db: Database.Database, live: boolean) => T,
  atStage: (stage: RegistryReadStage) => void = () => undefined,
): T {
  const path = physicalPath(getRegistryDbPath());
  const before = inspect(path);
  atStage("inspected");
  const connection = before.log ? openLive(path, before, budget, atStage) : openIdle(path, before, budget);
  try {
    const result = connection.db.transaction(() => read(connection.db, before.log !== undefined))();
    atStage("read");
    assertUnchanged(path, before);
    return result;
  } finally {
    connection.close();
  }
}

function gapReason(error: unknown): CoverageReason {
  if (error instanceof RegistryGap || error instanceof ActivityBudgetError) return error.reason;
  return (error as { code?: unknown } | null)?.code === "SQLITE_BUSY" ? "registry-busy" : "registry-unreadable";
}

// ---- File identity ----

interface Companions { main: string; log?: string; index?: string; version: string }

function physicalPath(path: string): string {
  try { return join(realpathSync(dirname(path)), basename(path)); }
  catch { throw new RegistryGap("registry-missing"); }
}

function inspect(path: string): Companions {
  const stat = (file: string) => {
    const found = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    // A second name could be replaced or written without this path changing.
    if (found && (!found.isFile() || found.nlink !== 1n)) throw new RegistryGap("registry-unsafe");
    return found;
  };
  const main = stat(path), log = stat(`${path}-wal`), index = stat(`${path}-shm`);
  if (!main) throw new RegistryGap("registry-missing");
  // SQLite treats an empty database beside a log as new, and deletes the log.
  if (main.size === 0n) throw new RegistryGap("registry-unreadable");
  if (stat(`${path}-journal`)) throw new RegistryGap("registry-unstable");
  if (log && !index) throw new RegistryGap("registry-index-missing");
  const identity = (file: typeof main) => `${file.dev}:${file.ino}`;
  return {
    main: identity(main),
    ...(log ? { log: identity(log) } : {}),
    ...(index ? { index: identity(index) } : {}),
    // A live database file may be checkpointed by its writers during the read.
    // An idle one has no reason to change.
    version: log ? "live" : `${main.size}:${main.mtimeNs}:${main.ctimeNs}`,
  };
}

function assertUnchanged(path: string, before: Companions): void {
  const after = inspect(path);
  if (after.main !== before.main || after.log !== before.log || after.index !== before.index || after.version !== before.version) {
    throw new RegistryGap("registry-unstable");
  }
}

// ---- Opening ----

interface Connection { db: Database.Database; close(): void }

function openDatabase(source: string | Buffer, timeout: number): Database.Database {
  const nativeBinding = process.env[REGISTRY_NATIVE_BINDING_ENV]?.trim();
  return new Database(source as string, { readonly: true, timeout, ...(typeof source === "string" ? { fileMustExist: true } : {}), ...(nativeBinding ? { nativeBinding } : {}) });
}

/** No log exists, so the database file alone is the committed state. Read a
 * stable copy into memory. SQLite never opens the file, because even a read-only
 * open would create the missing log and index. */
function openIdle(path: string, before: Companions, budget: ActivityBudget): Connection {
  const size = lstatSync(path).size;
  if (size > ACTIVITY_LIMITS.registryImageBytes) throw new RegistryGap("registry-over-limit");
  budget.chargeBytes(size);
  let bytes: Uint8Array;
  try { bytes = readReviewEvidenceFile(path, size, "idle registry"); }
  catch (error) { throw new RegistryGap(error instanceof ReviewContractError && error.code !== "REVIEW_IO" ? "registry-unstable" : "registry-unreadable"); }
  assertUnchanged(path, before);
  const image = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (image.length < 100 || image.toString("latin1", 0, 16) !== "SQLite format 3\0") throw new RegistryGap("registry-unreadable");
  // An in-memory image has no log. Only this private copy leaves log mode.
  image[18] = 1; image[19] = 1;
  const db = openDatabase(image, 0);
  return { db, close: () => db.close() };
}

/** Writers have an active log. Read through SQLite so its locks keep the
 * snapshot coherent while they commit and checkpoint.
 *
 * SQLite opens the log and index with permission to create them. Checking that
 * they exist first is not enough: the last writer can close, and delete both,
 * between the check and the open. So take a shared lock on the database before
 * the check. Writers can still commit, but none can delete the files. */
function openLive(path: string, before: Companions, budget: ActivityBudget, atStage: (stage: RegistryReadStage) => void): Connection {
  const pin = openDatabase(path, 0);
  let db: Database.Database | undefined;
  const close = () => { try { db?.close(); } finally { pin.close(); } };
  try {
    pinDatabase(pin, path);
    atStage("pinned");
    assertUnchanged(path, before);
    db = openDatabase(path, Math.min(1000, Math.ceil(budget.remainingMs())));
    return { db, close };
  } catch (error) { close(); throw error; }
}

/** In exclusive locking mode a connection keeps its shared lock, and must get an
 * exclusive one before it may open a log. A read-only file cannot get that. The
 * read therefore fails before it touches the log or index, and the shared lock
 * stays until the connection closes. */
function pinDatabase(pin: Database.Database, path: string): void {
  pin.pragma("locking_mode = EXCLUSIVE");
  let code: unknown;
  try { pin.prepare("SELECT 1 FROM sqlite_schema").get(); }
  catch (error) { code = (error as { code?: unknown }).code; }
  if (code === "SQLITE_IOERR_LOCK") return;
  // Busy has two causes. Either this process already has the registry open, so
  // the shared lock is held, or a closing writer refused it.
  if (code === "SQLITE_BUSY") {
    if (holdsSharedLock(path)) return;
    throw new RegistryGap("registry-busy");
  }
  throw new RegistryGap("registry-unstable");
}

/** Ask the kernel whether this process holds SQLite's shared range (510 bytes
 * at 1 GiB + 2) through any of its descriptors for the registry. The system-wide
 * list in /proc/locks is not usable: activity elsewhere can hide a line while it
 * is being read. Answers false where /proc is unavailable. */
function holdsSharedLock(path: string): boolean {
  let descriptors: string[];
  try { descriptors = readdirSync("/proc/self/fd"); } catch { return false; }
  return descriptors.some(descriptor => {
    try {
      return readlinkSync(`/proc/self/fd/${descriptor}`) === path
        && /^lock:.*\bPOSIX\b.*\bREAD\b.* 1073741826 1073742335$/m.test(readFileSync(`/proc/self/fdinfo/${descriptor}`, "utf8"));
    } catch { return false; } // The descriptor closed after it was listed.
  });
}

// ---- Rows ----

function readRows(db: Database.Database, day: LocalDay, budget: ActivityBudget, live: boolean, workedSince: (deploymentId: string) => boolean) {
  // An idle image is already charged in full. A live read charges what it decodes.
  const charge = (row: object) => {
    budget.chargeRecords();
    if (live) budget.chargeBytes(Object.values(row).reduce<number>((sum, value) => sum + (typeof value === "string" ? Buffer.byteLength(value) : 8), 0));
  };
  function* stream<T extends object>(sql: string, ...values: string[]): Generator<T> {
    for (const row of db.prepare(sql).iterate(...values)) { charge(row as T); yield row as T; }
  }
  let undated = false;
  const selected = new Set<string>();
  // Text order is only a first filter, so that old runs cost nothing. Stored
  // offsets shift the text by up to a day, so widen it and compare instants.
  const text = (at: number) => new Date(at).toISOString().slice(0, 10), DAY = 86_400_000, dated = "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*";
  // Runs that started earlier and may have been active in the day.
  for (const row of stream<{ id: string; started: string | null; completed: string | null }>(
    `SELECT deployment_id AS id, started_at AS started, completed_at AS completed FROM deployments
      WHERE (started_at IS NULL OR started_at < ? OR started_at NOT GLOB ?) AND (completed_at IS NULL OR completed_at >= ? OR completed_at NOT GLOB ?)`,
    text(day.until + 2 * DAY), dated, text(day.start - DAY), dated)) {
    const started = sourceTime(row.started), completed = sourceTime(row.completed);
    if ((started === undefined || started < day.until) && (completed === undefined || completed >= day.start)) selected.add(row.id);
  }
  // Runs with an event in the day.
  for (const row of stream<{ id: string; at: string }>(
    "SELECT deployment_id AS id, timestamp AS at FROM registry_events WHERE timestamp >= ? AND timestamp < ?",
    text(day.start - DAY), text(day.until + 2 * DAY))) {
    const at = sourceTime(row.at);
    // Without an offset the event may belong to this day or to another one.
    if (at === undefined) undated = true; else if (inLocalDay(day, at)) selected.add(row.id);
  }

  // Runs that PA closed before the day, however long ago, without having seen them end.
  let closings = 0;
  for (const row of stream<Parameters<typeof classifySessionEnd>[0] & { deployment_id: string | null }>(`SELECT deployment_id, event, timestamp, status, summary, error, exit_code, fallback FROM registry_events
    WHERE event IN ('completed', 'crashed') AND timestamp < ? AND ${PLAIN_EXIT} IS NOT 1 ORDER BY id DESC LIMIT ${MOST_CLOSINGS + 1}`, text(day.start + DAY))) {
    if (++closings > MOST_CLOSINGS) break;
    const end = classifySessionEnd(row);
    if (row.deployment_id !== null && !selected.has(row.deployment_id) && end !== null && end.kind !== "exit" && workedSince(row.deployment_id)) selected.add(row.deployment_id);
  }

  const deployments: RegistryDeploymentRow[] = [], events: RegistryEventRow[] = [];
  for (const id of [...selected].sort()) {
    for (const row of stream<RegistryDeploymentRow>(`SELECT ${DEPLOYMENT_COLUMNS.join(", ")} FROM deployments WHERE deployment_id = ?`, id)) {
      if (sourceTime(row.started_at) === undefined) undated = true;
      deployments.push(row);
    }
    for (const row of stream<RegistryEventRow>(`SELECT ${EVENT_COLUMNS.join(", ")} FROM registry_events WHERE deployment_id = ? ORDER BY id`, id)) {
      if (sourceTime(row.timestamp) === undefined) undated = true;
      events.push(row);
    }
  }
  return { deployments, events, undated, unchecked: closings > MOST_CLOSINGS };
}
