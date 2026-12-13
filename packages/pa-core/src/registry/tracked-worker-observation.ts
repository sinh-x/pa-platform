import type Database from "better-sqlite3";
import type { ImplementIntent, ImplementReceipt } from "./tracked-implement.js";
import type { WorkerObservation } from "../operations/tracked-implement.js";
import { readProcessFingerprint } from "../deploy/repository-admission.js";
import { openDurableRegistryDatabase, openReadonlyRegistryDatabase } from "./db.js";

/** Validate the ordinary tracked start, not managed parent/child authority. */
function requireStart(db: Database.Database, r: ImplementReceipt, i: ImplementIntent) {
  const cli = i.runtime === "pi" ? "ppa" : "cpa";
  const ok = db.prepare(`SELECT 1 FROM tracked_implement_intents t JOIN registry_events s ON s.deployment_id=t.child
    WHERE t.child=? AND t.parent=? AND t.request=? AND t.phase=? AND t.project=? AND t.ticket=? AND s.event='started'
    AND s.team='builder' AND s.mode='implement' AND s.ticket_id=t.ticket AND s.repo=t.checkout AND s.worktree_root=t.checkout
    AND s.runtime=? AND s.binary=? AND s.note=?`).get(r.child, i.parent, i.request, i.phase, i.project, i.ticket, i.runtime, cli, `${cli}-run/v1 tracked-implement:${i.parent}:${i.assignmentDigest}`);
  if (!ok) throw new Error("worker-start-unverified");
}
// Unique, durable point of no replay immediately before the only runtime spawn.
export function markWorkerDispatching(r: ImplementReceipt, i: ImplementIntent) { append(r, i, "dispatching", { version: 1 }); }
function append(r: ImplementReceipt, i: ImplementIntent, kind: "dispatching" | "started" | "finished", value: unknown) {
  const db = openDurableRegistryDatabase();
  try { db.transaction(() => {
    requireStart(db, r, i);
    db.prepare("INSERT INTO tracked_implement_returns(child,kind,body) VALUES(?,?,?)").run(r.child, kind, JSON.stringify(value));
  }).immediate(); } finally { db.close(); }
}
export function markWorkerStarted(r: ImplementReceipt, i: ImplementIntent, pid: number) {
  const fp = readProcessFingerprint(pid);
  if (!fp) throw new Error("worker-process-unverified");
  append(r, i, "started", fp);
}
export function markWorkerFinished(r: ImplementReceipt, i: ImplementIntent, outcome: WorkerObservation) { append(r, i, "finished", outcome); }
/** The owning supervisor failed before the durable dispatch fence. This path
 * cannot cover up an ambiguous process start or replace an existing return. */
export function markWorkerNotDispatched(r: ImplementReceipt) {
  const db = openDurableRegistryDatabase();
  try { db.prepare(`INSERT INTO tracked_implement_returns(child,kind,body)
    SELECT t.child,'finished','{"state":"failed"}' FROM tracked_implement_intents t
    WHERE t.child=? AND t.parent=? AND t.request=? AND t.phase=?
    AND NOT EXISTS(SELECT 1 FROM tracked_implement_returns e WHERE e.child=t.child)`)
    .run(r.child,r.parent,r.request,r.phase); } finally { db.close(); }
}
export function readWorkerObservation(r: ImplementReceipt, i: ImplementIntent): WorkerObservation {
  const db = openReadonlyRegistryDatabase(true);
  try { return db.transaction((): WorkerObservation => {
    const rows = db.prepare("SELECT kind,body FROM tracked_implement_returns WHERE child=?").all(r.child) as { kind: string; body: string }[];
    // Called only after Manager/intent readback. By protocol no worker can be
    // spawned without the durable dispatch marker. Prepared is NOT authority
    // to dispatch again (the original supervisor may still own the first call).
    if (!rows.length) return { state: "prepared" };
    const end = rows.find(row => row.kind === "finished");
    if (rows.length === 1 && end?.body === '{"state":"failed"}') return { state: "failed" };
    requireStart(db, r, i);
    if (end) return JSON.parse(end.body) as WorkerObservation;
    const start = rows.find(row => row.kind === "started");
    if (start && start.body === JSON.stringify(readProcessFingerprint(JSON.parse(start.body).pid))) return { state: "started" };
    return { state: "uncertain" };
  })(); } finally { db.close(); }
}
