import { workflowDigest, workflowObject, type PreparedLockScope } from "@pa-platform/pa-core";
import type { BuilderManagerOwner } from "./builder-manager-owner.js";
import { readManagerLineage } from "./builder-manager-lineage.js";

/** A retained request for a separate guarded worker launcher. This is not a
 * capacity claim, checkout allocation, grant or worker start. */
export interface ManagerDispatchIntent {
  readonly schemaVersion: "pa-builder-manager-dispatch/v1";
  readonly ordinal: number;
  readonly phaseId: string;
  readonly requestId: string;
  readonly deploymentId: string;
  readonly generation: string;
  readonly runId: string;
  readonly decisionId: string;
  readonly approval: string;
  readonly subjectSha256: string;
  readonly assignmentSha256: string;
  readonly worktreeRoot: string;
  readonly startSha: string;
  readonly checkoutSha256: string;
}
const keys = ["schemaVersion", "ordinal", "phaseId", "requestId", "deploymentId", "generation", "runId", "decisionId", "approval", "subjectSha256", "assignmentSha256", "worktreeRoot", "startSha", "checkoutSha256"];
const name = (ordinal: number) => `${workflowDigest("pa-builder-manager-dispatch/v1")}.transaction-${ordinal + 1}.json`;
const id = /^[a-z][a-z0-9.-]{0,127}$/;
function parseManagerDispatch(value: unknown, index: number): ManagerDispatchIntent {
  const r = workflowObject(value, keys);
  const text = (key: string, re: RegExp) => typeof r[key] === "string" && re.test(r[key]);
  if (r.schemaVersion !== "pa-builder-manager-dispatch/v1" || r.ordinal !== index || r.startSha === undefined
    || !text("deploymentId", /^d-[a-f0-9]{6}$/) || !["phaseId", "requestId", "runId", "decisionId"].every(key => text(key, id))
    || !text("generation", /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
    || !["approval", "subjectSha256", "assignmentSha256", "checkoutSha256"].every(key => text(key, /^[a-f0-9]{64}$/))
    || !text("startSha", /^[a-f0-9]{40}$/) || typeof r.worktreeRoot !== "string" || !r.worktreeRoot.startsWith("/")) {
    throw new Error("Manager dispatch intent is invalid");
  }
  return r as unknown as ManagerDispatchIntent;
}
/** Delegate records use the actual roster ordinal; accepted direct phases do
 * not create delegate placeholders. A later record without accepted lineage
 * for every preceding phase is conflicting evidence, not an inferred retry. */
export function readManagerDispatches(owner: BuilderManagerOwner): readonly ManagerDispatchIntent[] {
  const store = owner.dispatchLedger(), entries = new Set(store?.records() ?? []), intents: ManagerDispatchIntent[] = [];
  if (!entries.size) return Object.freeze(intents);
  if (entries.size > 32) throw new Error("Manager dispatch evidence exceeds roster limit");
  const accepted = readManagerLineage(owner);
  for (let index = 0; index <= accepted.length && index < 32; index++) {
    if (!entries.delete(name(index))) continue;
    const row = parseManagerDispatch(store!.read(name(index)), index), result = accepted[index], predecessor = accepted[index - 1];
    if (intents.some(entry => entry.requestId === row.requestId || entry.phaseId === row.phaseId)
      || predecessor && (predecessor.candidateSha !== row.startSha || predecessor.approval !== row.approval
        || predecessor.subjectSha256 !== row.subjectSha256 || predecessor.checkoutSha256 !== row.checkoutSha256)
      || result && (result.requestId !== row.requestId || result.phaseId !== row.phaseId || result.startSha !== row.startSha
        || result.approval !== row.approval || result.subjectSha256 !== row.subjectSha256 || result.checkoutSha256 !== row.checkoutSha256)) {
      throw new Error("Manager dispatch evidence conflicts");
    }
    intents.push(row);
  }
  if (entries.size) throw new Error("Manager dispatch evidence has no accepted predecessors");
  return Object.freeze(intents);
}
export function publishManagerDispatch(owner: BuilderManagerOwner, scope: PreparedLockScope, intent: ManagerDispatchIntent): void {
  const existing = readManagerDispatches(owner).find(row => row.ordinal === intent.ordinal);
  if (existing ? JSON.stringify(existing) !== JSON.stringify(intent) : intent.ordinal !== readManagerLineage(owner).length || intent.ordinal >= 32) {
    throw new Error("Manager dispatch does not match an existing request or the next ordered phase");
  }
  parseManagerDispatch(intent, intent.ordinal);
  owner.dispatchLedger(true)!.publish(scope, name(intent.ordinal), intent);
  if (JSON.stringify(readManagerDispatches(owner).find(row => row.ordinal === intent.ordinal)) !== JSON.stringify(intent)) throw new Error("Manager dispatch cannot be read back");
}
/** The next phase's intent, if any. Callers also compare it with accepted lineage. */
export function pendingManagerDispatch(owner: BuilderManagerOwner, accepted: number): ManagerDispatchIntent | undefined {
  return readManagerDispatches(owner).find(row => row.ordinal === accepted);
}