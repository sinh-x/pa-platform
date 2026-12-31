import { ActivityBudget } from "../daily-activity/budget.js";
import { inLocalDay, type LocalDay } from "../daily-activity/local-day.js";
import { sourceTime } from "../daily-activity/line-reader.js";
import { withRegistryActivitySnapshot } from "../daily-activity/registry-read.js";

type Identity = {
  team: string;
  mode: string | null;
  runtime: string | null;
  binary: string | null;
  repo: string | null;
  repo_root: string | null;
  worktree_root: string | null;
  ticket_id: string | null;
};

export interface CompactRegistryRun extends Identity {
  deployment_id: string;
  status: string;
  started_at: string | null;
  completed_at: string | null;
  pid: number | null;
  branch_head_sha: string | null;
}

type BranchBinding = {
  treehouse_path: string | null;
  treehouse_lease_id: string | null;
  treehouse_lease_holder: string | null;
  ticket_slot_id: string | null;
  repository_permit: number | null;
};

export interface CompactRegistryEvent extends Identity, BranchBinding {
  id: number;
  deployment_id: string;
  event: string;
  timestamp: string;
  status: string | null;
  summary: string | null;
  error: string | null;
  exit_code: number | null;
  fallback: number | null;
  previous_ticket_id: string | null;
  branch_state: string | null;
  branch_base_sha: string | null;
  branch_head_sha: string | null;
  authority_note: string | null;
  parent_deployment_id: string | null;
  builder_authority: string | null;
}

export interface CompactRegistryCandidate {
  run: CompactRegistryRun;
  events: CompactRegistryEvent[];
  unknownEvent?: boolean;
  children: Map<string, Pick<CompactRegistryCandidate, "run" | "events">>;
}

export const childAuthorityNote = /^direct-child-authority:(d-[a-f0-9]{6})(?::[a-f0-9]{64})?$/;

const fields = "team, mode, runtime, binary, repo, repo_root, worktree_root, ticket_id";
const knownTypes = new Set(["started", "pid", "completed", "crashed", "ticket-associated", "updated", "amended"]);
const margin = 2 * 86_400_000;

function charge(budget: ActivityBudget, row: object, live: boolean) {
  budget.chargeRecords();
  if (live) budget.chargeBytes(Object.values(row).reduce<number>((bytes, value) =>
    bytes + (typeof value === "string" ? Buffer.byteLength(value) : 8), 0));
}

/** Retain one coherent metadata snapshot. Prior saved IDs are eligible for comparison
 * even after a newer administrative change takes them outside the candidate window. */
export function readCompactRegistry(day: LocalDay, previous: readonly string[], budget: ActivityBudget, exactIds = false): CompactRegistryCandidate[] {
  return withRegistryActivitySnapshot(budget, (db, live) => {
    const selected = new Map<string, CompactRegistryCandidate>();
    const lower = new Date(day.start - margin).toISOString().slice(0, 10);
    const upper = new Date(day.until + margin).toISOString().slice(0, 10);
    const columns = `deployment_id, ${fields}, pid, started_at, completed_at, status, branch_head_sha`;
    const scan = db.prepare(`SELECT ${columns} FROM deployments
      WHERE (started_at IS NULL OR started_at < ?) AND
      (completed_at IS NULL OR completed_at >= ? OR EXISTS (
        SELECT 1 FROM registry_events e
        WHERE e.deployment_id = deployments.deployment_id AND e.timestamp >= ? AND e.timestamp < ?
      ))`);
    const add = (run: CompactRegistryRun) => {
      charge(budget, run, live);
      selected.set(run.deployment_id, { run, events: [], children: new Map() });
    };
    if (!exactIds) for (const row of scan.iterate(upper, lower, lower, upper)) add(row as CompactRegistryRun);
    if (previous.length) {
      const lookup = db.prepare(`SELECT ${columns} FROM deployments WHERE deployment_id = ?`);
      for (const id of previous) {
        budget.chargeRecords();
        if (selected.has(id)) continue;
        const row = lookup.get(id) as CompactRegistryRun | undefined;
        if (row) add(row);
      }
    }
    const events = db.prepare(`SELECT id, deployment_id, event, timestamp, ${fields}, status,
      CASE WHEN event IN ('completed', 'crashed') THEN summary ELSE NULL END AS summary,
      CASE WHEN event IN ('completed', 'crashed') THEN error ELSE NULL END AS error,
      exit_code, fallback, previous_ticket_id, branch_state, branch_base_sha, branch_head_sha,
      CASE WHEN event = 'updated' AND branch_head_sha IS NOT NULL
        AND (note LIKE 'direct-child-authority:%' OR note LIKE 'direct-owner-authority:%')
        AND length(note) <= 110 THEN note ELSE NULL END AS authority_note,
      parent_deployment_id, builder_authority, treehouse_path, treehouse_lease_id, treehouse_lease_holder,
      ticket_slot_id, repository_permit
      FROM registry_events WHERE deployment_id = ? ORDER BY id`);
    const readEvents = (id: string, owner: CompactRegistryCandidate) => {
      const rows: CompactRegistryEvent[] = [];
      for (const raw of events.iterate(id)) {
        const event = raw as CompactRegistryEvent;
        charge(budget, event, live);
        if (!knownTypes.has(event.event)) {
          // Do not let a future event supply a ticket, branch or time point.
          const at = sourceTime(event.timestamp);
          if (at === undefined || inLocalDay(day, at)) owner.unknownEvent = true;
          continue;
        }
        rows.push(event);
      }
      return rows;
    };
    for (const [id, candidate] of selected) candidate.events = readEvents(id, candidate);
    if (!exactIds) {
      const lookup = db.prepare(`SELECT ${columns} FROM deployments WHERE deployment_id = ?`);
      for (const candidate of selected.values()) for (const event of candidate.events) {
        const childId = childAuthorityNote.exec(event.authority_note ?? "")?.[1];
        if (!childId || candidate.children.has(childId)) continue;
        const known = selected.get(childId);
        if (known) {
          candidate.children.set(childId, known);
          continue;
        }
        budget.chargeRecords();
        const run = lookup.get(childId) as CompactRegistryRun | undefined;
        if (!run) continue;
        charge(budget, run, live);
        candidate.children.set(childId, { run, events: readEvents(childId, candidate) });
      }
    }
    return [...selected.values()];
  });
}
