import { workflowDigest, workflowObject, type PreparedLockScope } from "@pa-platform/pa-core";
import type { BuilderManagerOwner } from "./builder-manager-owner.js";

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
export function parseManagerDispatch(value: unknown, index: number): ManagerDispatchIntent {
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
/** Intents are one per ordinal and ordered. A gap or a later ordinal before
 * its predecessors is corrupt evidence, not an inferred retry. */
export function readManagerDispatches(owner: BuilderManagerOwner): readonly ManagerDispatchIntent[] {
  const store = owner.dispatchLedger(), entries = new Set(store?.records() ?? []), intents: ManagerDispatchIntent[] = [];
  if (entries.size > 32) throw new Error("Manager dispatch evidence exceeds roster limit");
  for (let index = 0; index < entries.size; index++) {
    if (!entries.has(name(index))) throw new Error("Manager dispatch chain is incomplete");
    const row = parseManagerDispatch(store!.read(name(index)), index);
    if (intents.some(entry => entry.requestId === row.requestId || entry.phaseId === row.phaseId)) throw new Error("Manager dispatch evidence conflicts");
    intents.push(row);
  }
  return Object.freeze(intents);
}
export function publishManagerDispatch(owner: BuilderManagerOwner, scope: PreparedLockScope, intent: ManagerDispatchIntent): void {
  const intents = readManagerDispatches(owner);
  if (intent.ordinal < intents.length && JSON.stringify(intents[intent.ordinal]) !== JSON.stringify(intent)) {
    throw new Error("Manager dispatch already recorded for another original attempt");
  }
  if (intent.ordinal > intents.length) throw new Error("Manager dispatch would skip an ordered phase");
  parseManagerDispatch(intent, intent.ordinal);
  owner.dispatchLedger(true)!.publish(scope, name(intent.ordinal), intent);
  if (JSON.stringify(readManagerDispatches(owner)[intent.ordinal]) !== JSON.stringify(intent)) throw new Error("Manager dispatch cannot be read back");
}
/** The next phase's intent, if any. Callers also compare it with accepted lineage. */
export function pendingManagerDispatch(owner: BuilderManagerOwner, accepted: number): ManagerDispatchIntent | undefined {
  return readManagerDispatches(owner).find(row => row.ordinal === accepted);
}