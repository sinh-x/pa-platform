import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { observePair, type ObserverInputs, type ObserverSlot } from "./observer-protocol.js";
import type { WorktreeRegistryObservation } from "../registry/worktree-observation.js";
import { authenticatePrimaryRepository, CheckoutIdentityError } from "./checkout.js";
import { checkUnleasedCheckout, evaluateWorktreeReturn, type EligibilityInput, type EligibilityResult, type PoolSlotObservation, type WorktreeReturnVerdict } from "./eligibility.js";
import { assertControlledGitConfigTree, gitReader, isInstance, ReadEnvironmentError } from "./read-env.js";

export const WORKTREE_RETURN_PREVIEW_SCHEMA = "pa-worktree-return-preview/v1";

export interface PreviewSlot extends Omit<EligibilityResult, "verdict"> {
  /** "free" rows are unleased slots; they are never returned and only counted. */
  readonly kind: "leased" | "free";
  readonly verdict: WorktreeReturnVerdict | "free";
}

export interface WorktreeReturnPreview {
  readonly schema: typeof WORKTREE_RETURN_PREVIEW_SCHEMA;
  readonly repoKey: string;
  readonly targetBranch: string;
  readonly slots: readonly PreviewSlot[];
  readonly totals: { readonly returnedVerified: 0; readonly availableNow: number; readonly verdicts: Readonly<Record<WorktreeReturnVerdict, number>> };
}

export interface PreviewInput extends Omit<EligibilityInput, "slot" | "pool" | "owners" | "gitEnv"> {
  selection: ObserverInputs;
  registry: (path: string) => WorktreeRegistryObservation;
}

export type PoolObservationProblem = "repository" | "configuration" | "environment" | "registry" |
  "LOCK_BUSY" | "VISIBILITY_UNKNOWN" | "STATE_CHANGED" | "LOCK_BUDGET" | "POOL_UNVERIFIED";
export class PoolObservationError extends Error {
  constructor(readonly problem: PoolObservationProblem) { super("pool observation failed"); }
}

export function checkRepository(repo: string, env: NodeJS.ProcessEnv, record?: (value: Buffer) => void): void {
  try {
    const read = gitReader(env);
    const primary = authenticatePrimaryRepository(read, repo);
    assertControlledGitConfigTree((args, cwd) => {
      const result = read(args, cwd);
      if (record) {
        record(Buffer.from(JSON.stringify([cwd, args])));
        record(read(args.filter(arg => arg !== "--name-only"), cwd));
      }
      return result;
    }, primary.commonDir);
  } catch (error) {
    if (isInstance(error, ReadEnvironmentError)) throw new PoolObservationError(error.kind === "environment" ? "environment" : "configuration");
    if (isInstance(error, CheckoutIdentityError)) throw new PoolObservationError("repository");
    throw error;
  }
}

function project(row: ObserverSlot): PoolSlotObservation {
  return { path: row.path, state: row.state, leased: row.leased, processes: row.processCount,
    ...(row.leased ? { leaseId: row.leaseId, leaseHolder: row.holder } : {}),
    attention: [...(row.attention.length ? ["locked" as const] : []), ...(row.ownerState === "reserved" ? ["owner_pid" as const] : [])] };
}

function explain(result: EligibilityResult, slot: PoolSlotObservation): string {
  const { reason, verdict } = result;
  if (verdict === "ready" || verdict === "generated-to-move") return reason;
  if (reason.startsWith("No binding") && slot.state === "leased" && !slot.attention?.length && slot.processes === 0)
    return "No recorded binding for this lease. The repository operator should verify the original assignment, then run worktree-return adopt --ticket T with that ticket ID. Confirmation records the lease and branch without returning the checkout.";
  if (reason.startsWith("No binding")) return "No recorded binding for this lease. The repository operator should verify the original assignment and keep the checkout leased.";
  if (reason.startsWith("The recorded binding")) return reason.split(".")[0] + ". The repository operator should verify the original assignment and keep the checkout leased.";
  let action = "The checkout owner should inspect this issue and keep the checkout leased.";
  if (reason.startsWith("could not observe ticket ")) action = "The ticket owner should verify the ticket record before a fresh preview.";
  else if (/lease holder|stale lease|Treehouse|pool|binding ticket/.test(reason)) action = "The repository operator should verify the lease and keep the checkout leased.";
  else if (reason.startsWith("ticket is ")) action = "The ticket owner should confirm completion before a fresh preview.";
  else if (/^(cancelled|rejected),/.test(reason)) action = "The ticket owner should confirm disposition and keep the checkout leased.";
  else if (reason.startsWith("done, not integrated")) action = "The integration owner should verify this exact tip on the target before a fresh preview.";
  else if (reason === "exact tree without matching parent") action = "The integration owner should verify the squash history and keep this checkout leased.";
  else if (/^could not observe (integration|target branch)|^bound branch is the integration target/.test(reason)) action = "The integration owner should inspect the target history and keep the checkout leased.";
  else if (reason === "branch differs from binding") action = "The checkout owner should verify the bound branch and keep the lease.";
  else if (reason.startsWith("unknown ignored path ")) action = "The checkout owner should review and preserve this file before a fresh preview.";
  else if (reason.startsWith("Git lock ")) action = "The checkout owner should confirm the Git operation has finished before a fresh preview. Leave the lock in place.";
  const safe = displaySafe(reason, Infinity);
  if (safe !== reason || safe.length + action.length + 2 > MAX_DISPLAY) {
    const issue = reason.includes("ignored") ? "An ignored path needs review" : "Checkout evidence needs review";
    return issue + " (name omitted for safety or length). " + action;
  }
  return safe + ". " + action;
}

// Keep private evidence separate from both v1 presentations. Even a stable
// verdict can mask a different target commit, owner or ignored descendant.
function evaluate(input: PreviewInput, pool: readonly PoolSlotObservation[]) {
  const gitEnv = { PATH: input.selection.gitDirectory };
  const digest = createHash("sha256");
  const record = (value: string | Buffer) => { digest.update(String(value.length) + ":").update(value); };
  checkRepository(input.repoRoot, gitEnv, record);
  record(JSON.stringify([input.repoKey, input.targetBranch, input.bindings, input.manifest]));
  let roster: unknown;
  // Even an empty inventory requires two complete, comparable owner views.
  if (!pool.length) {
    const state = input.registry(input.selection.pool);
    if (state.kind === "unproven") throw new PoolObservationError("registry");
    roster = state.owners;
    record(state.kind);
  }
  const ownership = pool.map(slot => {
    const state = input.registry(slot.path);
    if (state.kind === "unproven") throw new PoolObservationError("registry");
    if (roster && !isDeepStrictEqual(roster, state.owners)) throw new PoolObservationError("STATE_CHANGED");
    roster = state.owners;
    return state.kind;
  });
  const ticketStatus = (ticket: string) => {
    const status = input.ticketStatus(ticket);
    record(JSON.stringify([ticket, status]));
    return status;
  };
  const verdicts: Record<WorktreeReturnVerdict, number> = { ready: 0, "generated-to-move": 0, "in-use": 0, wait: 0, "needs-review": 0 };
  let availableNow = 0;
  const slots = pool.map((slot, index): PreviewSlot => {
    const active = ownership[index] === "busy" || !!slot.processes;
    if (!slot.leased) {
      const candidate = !active && slot.state === "available" && slot.processes === 0 && !slot.attention?.length;
      const checkout = candidate ? checkUnleasedCheckout({ repoRoot: input.repoRoot, targetBranch: input.targetBranch, slot, gitEnv, record }) : undefined;
      if (checkout === "changed") throw new PoolObservationError("STATE_CHANGED");
      if (checkout === "clean") availableNow += 1;
      const reason = checkout === "clean" ? "available" : checkout === "dirty" ? "unleased, checkout has local changes"
        : checkout === "unverified" ? "unleased, checkout cleanliness unverified" : active ? "unleased, checkout in use" : slot.attention?.length ? `unleased, Treehouse reports ${slot.attention[0]}`
        : `unleased, Treehouse state ${slot.state && /^[a-z][a-z-]{0,31}$/.test(slot.state) ? slot.state : "unknown"}`;
      return Object.freeze({ kind: "free", path: slot.path, verdict: "free" as const, reason, generated: [] });
    }
    if (active) {
      verdicts["in-use"]++;
      const fact = slot.processes ? "A process is using this checkout" : "A PA deployment is using this checkout";
      // Use only a unique matching binding. Do not open a busy checkout
      // to guess its current tip or integration proof.
      const matches = input.bindings.filter(b => b.repoKey === input.repoKey && b.leaseId === slot.leaseId);
      const binding = matches.length === 1 && matches[0]!.path === slot.path && matches[0]!.leaseHolder === slot.leaseHolder
        ? matches[0] : undefined;
      return { kind: "leased", path: slot.path, verdict: "in-use", generated: [],
        ...(binding && { ticket: binding.ticket, ...(binding.branch && { branch: binding.branch }) }),
        reason: fact + ". The current owner should finish using it before a fresh preview." };
    }
    // The registry owner already checked every path and terminal PID above.
    const result = evaluateWorktreeReturn({ ...input, gitEnv, ticketStatus, record, slot, pool, owners: () => [] });
    if (result.reason === "checkout changed during inspection") throw new PoolObservationError("STATE_CHANGED");
    record(JSON.stringify(result));
    verdicts[result.verdict]++;
    return { kind: "leased", ...result, reason: explain(result, slot) };
  });
  const preview: WorktreeReturnPreview = { schema: WORKTREE_RETURN_PREVIEW_SCHEMA, repoKey: input.repoKey,
    targetBranch: input.targetBranch, slots, totals: { returnedVerified: 0, availableNow, verdicts } };
  return { preview, roster, ownership, evidence: digest.digest("hex") };
}

export async function previewWorktreeReturns(load: () => PreviewInput): Promise<WorktreeReturnPreview> {
  return inspectPool(load, (_input, _pool, preview) => preview);
}

/** Keep lease identities private to the observer and adoption owners. */
export async function inspectPool<T>(load: () => PreviewInput,
  projectResult: (input: PreviewInput, pool: readonly PoolSlotObservation[], preview: WorktreeReturnPreview) => T): Promise<T> {
  const first = load();
  if (first.repoRoot !== first.selection.repo) throw new PoolObservationError("repository");
  checkRepository(first.repoRoot, { PATH: first.selection.gitDirectory });
  let failure: unknown;
  const pair = await observePair(first.selection, async rows => {
    try {
      const pool = rows.map(project);
      const before = evaluate(first, pool);
      const result = projectResult(first, pool, before.preview);
      const last = load();
      if (last.repoRoot !== first.repoRoot || !isDeepStrictEqual(first.selection, last.selection) || !isDeepStrictEqual(before, evaluate(last, pool))) {
        throw new PoolObservationError("STATE_CHANGED");
      }
      if (!isDeepStrictEqual(result, projectResult(last, pool, before.preview))) throw new PoolObservationError("STATE_CHANGED");
      return result;
    } catch (error) {
      failure = error;
      throw error;
    }
  });
  if (pair.ok) return pair.value;
  if (failure) throw failure;
  if (pair.code === "UNKNOWN") throw new Error();
  throw new PoolObservationError(pair.code);
}

const MAX_DISPLAY = 300;
/** Display-safe text: control/format characters replaced, bounded length. */
export const displaySafe = (value: string, max = MAX_DISPLAY): string => {
  const clean = value.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "?");
  return clean.length <= max ? clean : `${clean.slice(0, max - 3)}...`;
};

/** Human view: one block per leased slot, then totals. No color. */
export function formatWorktreeReturnPreview(preview: WorktreeReturnPreview): string[] {
  const lines = [`Worktree return preview for ${displaySafe(preview.repoKey, 128)} (read-only; target ${displaySafe(preview.targetBranch, 128)}; no return was requested)`, ""];
  return [...lines, ...formatInspectionRows(preview), formatReturnTotals(preview.totals)];
}

export function formatInspectionRows(preview: WorktreeReturnPreview): string[] {
  const lines: string[] = [];
  const leased = preview.slots.filter(slot => slot.kind === "leased");
  if (!leased.length) lines.push("No leased slots.", "");
  for (const slot of leased) {
    lines.push(`${slot.verdict.padEnd(17)} ${displaySafe(slot.ticket ?? "-", 64)}  ${displaySafe(slot.path)}`);
    lines.push(`  branch ${displaySafe(slot.branch ?? "-")} · tip ${slot.tip ? slot.tip.slice(0, 12) : "-"} · proof ${displaySafe(slot.proof ?? "-")}`);
    lines.push(`  reason: ${displaySafe(slot.reason)}`);
    for (const path of slot.generated) lines.push(`  generated: ${displaySafe(path)}`);
  }
  const v = preview.totals.verdicts;
  if (leased.length) lines.push("");
  lines.push(`Verdicts: ready ${v.ready} · generated-to-move ${v["generated-to-move"]} · in-use ${v["in-use"]} · wait ${v.wait} · needs-review ${v["needs-review"]}`);
  return lines;
}

export function formatReturnTotals(totals: {returnedVerified: number; availableNow: number}): string {
  return `Returned ${totals.returnedVerified} (verified) · Available now ${totals.availableNow}`;
}
