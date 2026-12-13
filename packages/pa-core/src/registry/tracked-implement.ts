// Tracked Builder start correlation. This journal is not a lease, a process
// supervisor, or permission to edit. Only the caller that commits the original
// insert may continue to the adapter. There is deliberately no reclaim path.
import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { openDurableRegistryDatabase, openReadonlyRegistryDatabase } from "./db.js";
import type { RuntimeName } from "../types.js";

/** Supplied by the tracked Manager operation, not reconstructed from a PID,
 * ticket label, preview command, or caller-provided parent override. */
export interface ImplementIntent {
  parent: string;
  runtime: RuntimeName;
  request: string;
  project: string;
  ticket: string;
  ticketVersion: string;
  phase: string;
  checkout: string;
  branch: string;
  startSha: string;
  /** Digest of the entire phase contract (including paths, checks and dependencies). */
  assignmentDigest: string;
}
export interface ImplementReceipt { parent: string; child: string; request: string; phase: string }
export class ImplementIntentConflict extends Error {
  constructor(readonly causeCode: "invalid-intent" | "manager-mismatch" | "assignment-mismatch" | "target-unreconciled" | "child-collision") { super(causeCode); }
}
const id = /^d-[0-9a-f]{6}$/, token = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, digest = /^[a-f0-9]{64}$/;
function subject(i: ImplementIntent): string {
  if ([i.parent, i.runtime, i.request, i.project, i.ticket, i.ticketVersion, i.phase, i.checkout, i.branch, i.startSha, i.assignmentDigest].some(v => typeof v !== "string" || /\p{Cc}/u.test(v))
    || !id.test(i.parent) || !["pi", "claudecode"].includes(i.runtime) || !token.test(i.request) || !token.test(i.phase)
    || !/^[a-z][a-z0-9._-]{0,127}$/.test(i.project) || !/^[A-Z][A-Z0-9]*-[0-9]+$/.test(i.ticket) || i.ticket.length > 64
    || !digest.test(i.ticketVersion) || !digest.test(i.assignmentDigest) || !/^[0-9a-f]{40}$/.test(i.startSha)
    || !i.checkout.startsWith("/") || i.checkout.length > 4096 || !i.branch || i.branch.length > 255) throw new ImplementIntentConflict("invalid-intent");
  return JSON.stringify([1, i.parent, i.runtime, i.request, i.project, i.ticket, i.ticketVersion, i.phase, i.checkout, i.branch, i.startSha, i.assignmentDigest]);
}
function assertParent(db: Database.Database, i: ImplementIntent): void {
  const rows = db.prepare(`SELECT s.note FROM registry_events s JOIN deployments d ON d.deployment_id=s.deployment_id
    WHERE s.deployment_id=? AND s.event='started' AND s.team='builder' AND s.mode='manager'
    AND s.ticket_id=? AND s.runtime=? AND s.binary=? AND d.status='running' AND d.team=s.team AND d.mode=s.mode
    AND d.ticket_id=s.ticket_id AND d.runtime=s.runtime AND d.binary=s.binary AND d.repo=s.repo`).all(i.parent, i.ticket, i.runtime, i.runtime === "pi" ? "ppa" : "cpa") as { note: string }[];
  if (rows.length !== 1 || rows[0]?.note !== `${i.runtime === "pi" ? "ppa" : "cpa"}-run/v1 track-only`) throw new ImplementIntentConflict("manager-mismatch");
}
function original(db: Database.Database, i: ImplementIntent, body: string): ImplementReceipt | undefined {
  const rows = db.prepare(`SELECT subject,child FROM tracked_implement_intents WHERE (parent=? AND request=?) OR (project=? AND ticket=? AND phase=?)`)
    .all(i.parent, i.request, i.project, i.ticket, i.phase) as { subject: string; child: string }[];
  if (!rows.length) return undefined;
  const row = rows[0]!;
  if (rows.length !== 1 || row.subject !== body || !id.test(row.child)) throw new ImplementIntentConflict("assignment-mismatch");
  return { parent: i.parent, child: row.child, request: i.request, phase: i.phase };
}

/** No write, migration, or creation on inspection. Missing evidence is not a
 * start permit. In particular, this never returns the insertion discriminator. */
export function observeImplementIntent(i: ImplementIntent): ImplementReceipt | undefined {
  const body = subject(i), db = openReadonlyRegistryDatabase(true);
  try { return db.transaction(() => { assertParent(db, i); return original(db, i, body); })(); } finally { db.close(); }
}

/** On a lost commit reply the outcome is unknown. Inspect the same assignment;
 * never treat the error as a negative acknowledgement or run the adapter. */
export function reserveImplementIntent(i: ImplementIntent): { inserted: boolean; receipt: ImplementReceipt } {
  const body = subject(i), db = openDurableRegistryDatabase();
  try {
    return db.transaction(() => {
      assertParent(db, i);
      const retained = original(db, i, body);
      if (retained) return { inserted: false, receipt: retained };
      // Only an explicit new assignment from the same Manager may reuse its
      // target after a correlated return, process close AND terminal registry
      // record. This does not certify the checks or trigger a successor. An
      // orphan, question, missing reply or mere terminal label retains the hold.
      const holds = db.prepare(`SELECT t.parent,t.project,t.ticket,t.child,t.phase,t.request,d.status,s.body AS started,f.body AS finished
        FROM tracked_implement_intents t LEFT JOIN deployments d ON d.deployment_id=t.child
        LEFT JOIN tracked_implement_returns s ON s.child=t.child AND s.kind='started'
        LEFT JOIN tracked_implement_returns f ON f.child=t.child AND f.kind='finished'
        WHERE t.checkout=? OR (t.project=? AND t.branch=?)`).all(i.checkout, i.project, i.branch) as Array<Record<string,string | null>>;
      for (const h of holds) {
        const result = h.finished && JSON.parse(h.finished);
        if (h.parent !== i.parent || h.project !== i.project || h.ticket !== i.ticket || !h.started || !["success", "partial", "failed", "crashed"].includes(h.status ?? "")
          || result?.state !== "returned" || result.handback?.child !== h.child || result.handback.parent !== h.parent || result.handback.phase !== h.phase || result.handback.request !== h.request) throw new ImplementIntentConflict("target-unreconciled");
      }
      const child = `d-${randomBytes(3).toString("hex")}`;
      if (db.prepare("SELECT 1 FROM registry_events WHERE deployment_id=? UNION ALL SELECT 1 FROM deployments WHERE deployment_id=? LIMIT 1").get(child, child)) throw new ImplementIntentConflict("child-collision");
      db.prepare("INSERT INTO tracked_implement_intents(child,parent,request,project,ticket,phase,checkout,branch,subject) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(child, i.parent, i.request, i.project, i.ticket, i.phase, i.checkout, i.branch, body);
      return { inserted: true, receipt: { parent: i.parent, child, request: i.request, phase: i.phase } };
    }).immediate();
  } finally { db.close(); }
}
