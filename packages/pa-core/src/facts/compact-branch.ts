import { sourceTime } from "../daily-activity/line-reader.js";
import { classifySessionEnd } from "../daily-activity/session-end.js";
import { childAuthorityNote, type CompactRegistryCandidate, type CompactRegistryEvent } from "../registry/daily-facts-read.js";

const sha = /^[a-f0-9]{40}$/;
const ownerNote = /^direct-owner-authority:([a-f0-9]{40}):([a-f0-9]{40})$/;
const binding = ["ticket_id", "repo", "repo_root", "worktree_root", "treehouse_path",
  "treehouse_lease_id", "treehouse_lease_holder", "branch_state", "branch_base_sha",
  "ticket_slot_id", "repository_permit"] as const;

function childProvesStep(candidate: CompactRegistryCandidate, parent: CompactRegistryEvent,
  childId: string, predecessor: string, successor: string, at: number) {
  const child = candidate.children.get(childId);
  const starts = child?.events.filter(event => event.event === "started");
  const start = starts?.[0];
  if (!child || !start || starts.length !== 1 || start.parent_deployment_id !== parent.deployment_id ||
      start.team !== "builder" || start.mode !== "implement" || start.runtime !== "pi" || start.binary !== "ppa" ||
      start.builder_authority !== "parented-implement" || start.branch_head_sha !== predecessor ||
      binding.some(field => start[field] !== parent[field])) return false;
  const startedAt = sourceTime(start.timestamp);
  if (startedAt === undefined || startedAt < (sourceTime(parent.timestamp) ?? Infinity) ||
      startedAt !== sourceTime(child.run.started_at)) return false;
  const terminals = child.events.filter(event => event.event === "completed" || event.event === "crashed");
  const end = terminals[0];
  const endedAt = sourceTime(end?.timestamp);
  return terminals.length === 1 && !!end && end.event === "completed" &&
    classifySessionEnd(end)?.kind === "exit" && endedAt !== undefined && endedAt >= startedAt && endedAt <= at &&
    child.run.status === end.status && sourceTime(child.run.completed_at) === endedAt &&
    (!end.branch_head_sha || end.branch_head_sha === successor);
}

/** Review only structured authority updates in their recorded predecessor order. */
export function compactBranchPoints(candidate: CompactRegistryCandidate, start: CompactRegistryEvent,
  from: number, split: number, until: number) {
  const observed: { current?: number; preceding?: number; gap?: boolean } = {};
  if (start.team !== "builder" || start.mode !== "orchestrator" || start.runtime !== "pi" || start.binary !== "ppa" ||
      start.builder_authority !== "orchestrator" || start.branch_state !== "materialized" ||
      !sha.test(start.branch_head_sha ?? "") || !sha.test(start.branch_base_sha ?? "")) return observed;
  let predecessor = start.branch_head_sha!;
  let last = sourceTime(start.timestamp) ?? Infinity;
  let later = false;
  const verified = new Map<string, string>();
  for (const event of candidate.events) {
    const note = event.authority_note;
    if (event.event !== "updated" || !note) continue;
    const at = sourceTime(event.timestamp);
    if (at === undefined) continue;
    if (at >= until) { later = true; continue; }
    const successor = event.branch_head_sha;
    if (at < last || event.branch_state !== "materialized" || event.branch_base_sha !== start.branch_base_sha ||
        !successor || !sha.test(successor)) {
      if (at >= from) observed.gap = true;
      continue;
    }
    if (verified.get(note) === successor) continue;
    const owner = ownerNote.exec(note);
    const child = childAuthorityNote.exec(note)?.[1];
    const proven = owner
      ? owner[1] === predecessor && owner[2] === successor
      : child && childProvesStep(candidate, start, child, predecessor, successor, at);
    if (!proven) {
      if (at >= from) observed.gap = true;
      continue;
    }
    verified.set(note, successor);
    last = at;
    if (successor === predecessor) continue;
    predecessor = successor;
    if (at >= split) observed.current = at;
    else if (at >= from) observed.preceding = at;
  }
  if (!later && verified.size && predecessor !== candidate.run.branch_head_sha &&
      (observed.current !== undefined || observed.preceding !== undefined)) return { gap: true };
  return observed;
}
