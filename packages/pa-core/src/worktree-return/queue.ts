import { isCanonicalTicketId } from "../tickets/validate.js";
import { createHash } from "node:crypto";
import { getDataDir } from "../paths.js";
import { parseReviewEvidenceJson } from "../validation/review-contract.js";
import type { ReturnEffect } from "./effect.js";
import { validRepoKey } from "./policy.js";
import { MAX_STATE_BYTES, WorktreeReturnStateError } from "./state.js";
import { processorFile } from "./storage.js";

type Submission = Parameters<ConstructorParameters<typeof ReturnEffect>[0]["submitting"]>[2];
const states = ["waiting", "ready", "needs-review", "in-use", "submitting", "released", "uncertain", "superseded"] as const;
export interface Entry {
  repo: string;
  lease: string;
  path: string;
  ticket: string;
  state: typeof states[number];
  reason: string;
  operation?: string;
  receipt?: Submission;
}
export const pending = (e: Entry) => e.state === "submitting" || e.state === "uncertain";
export const terminal = (e: Entry) => pending(e) || e.state === "released" || e.state === "superseded";
export const leaseKey = (e: Pick<Entry, "repo" | "lease">) => createHash("sha256").update(JSON.stringify([e.repo, e.lease])).digest("hex");

export function readQueue(data = getDataDir()): Entry[] {
  try {
    const raw = processorFile(data, "queue.json");
    if (raw === undefined) return [];
    const {version, rows} = parseReviewEvidenceJson(Buffer.from(raw), "queue.json", MAX_STATE_BYTES) as {version:number; rows:Entry[]};
    if (version !== 1) throw new Error();
    const ids = new Set<string>();
    if (!Array.isArray(rows)) throw new Error();
    for (const row of rows) {
      if (!validRepoKey(row.repo) || !states.includes(row.state) || typeof row.lease !== "string" || !row.lease
        || typeof row.path !== "string" || !row.path.startsWith("/") || !isCanonicalTicketId(row.ticket)
        || typeof row.reason !== "string" || ids.has(leaseKey(row))
        || ((pending(row) || row.operation !== undefined) && !/^[a-f0-9-]{36}$/.test(row.operation ?? ""))
        || (row.receipt && row.receipt.operation !== row.operation)) throw new Error();
      ids.add(leaseKey(row));
    }
    // The strict parser uses null prototypes. Restore ordinary records for
    // the effect's strict equality check against the durable receipt.
    return structuredClone(rows);
  } catch { throw new WorktreeReturnStateError("queue.json", "malformed"); }
}

export function saveQueue(data: string, rows: Entry[]) {
  if (rows.some(row => !isCanonicalTicketId(row.ticket))) throw new Error("Invalid queue ticket");
  processorFile(data, "queue.json", {version:1, rows});
  return readQueue(data);
}
