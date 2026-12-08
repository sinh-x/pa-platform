import { workflowDigest, workflowObject, type PreparedLockScope } from "@pa-platform/pa-core";
import type { BuilderManagerOwner } from "./builder-manager-owner.js";

export interface AcceptedManagerPhase {
  readonly schemaVersion: "pa-builder-manager-acceptance/v1";
  readonly ordinal: number;
  readonly phaseId: string;
  readonly requestId: string;
  readonly deploymentId: string;
  readonly approval: string;
  readonly subjectSha256: string;
  readonly slotSha256: string;
  readonly checkoutSha256: string;
  readonly startSha: string;
  readonly candidateSha: string;
  readonly handbackSha256: string;
}
const name = (ordinal: number) => `${workflowDigest("pa-builder-manager-accepted-lineage/v1")}.transaction-${ordinal + 1}.json`;
const keys = ["schemaVersion", "ordinal", "phaseId", "requestId", "deploymentId", "approval", "subjectSha256", "slotSha256", "checkoutSha256", "startSha", "candidateSha", "handbackSha256"];
function parse(value: unknown, index: number): AcceptedManagerPhase {
  const r = workflowObject(value, keys);
  const valid = (key: string, re: RegExp) => typeof r[key] === "string" && re.test(r[key]);
  if (r.schemaVersion !== "pa-builder-manager-acceptance/v1" || r.ordinal !== index || r.startSha === r.candidateSha
    || !valid("deploymentId", /^d-[0-9a-f]{6}$/) || !["phaseId", "requestId"].every(key => valid(key, /^[a-z][a-z0-9.-]{0,127}$/))
    || !["startSha", "candidateSha"].every(key => valid(key, /^[a-f0-9]{40}$/))
    || !["approval", "subjectSha256", "slotSha256", "checkoutSha256", "handbackSha256"].every(key => valid(key, /^[a-f0-9]{64}$/))) {
    throw new Error("Manager acceptance evidence is invalid");
  }
  return r as unknown as AcceptedManagerPhase;
}
/** No latest revision inference or alternate lineage. Corrupt or missing
 * predecessor records hold admission. The current approved pair must still
 * independently match this chain before it can supply the next start. */
export function readManagerLineage(owner: BuilderManagerOwner): readonly AcceptedManagerPhase[] {
  const store = owner.phaseLedger(), entries = new Set(store?.records() ?? []), accepted: AcceptedManagerPhase[] = [];
  if (entries.size > 32) throw new Error("Manager acceptance evidence exceeds roster limit");
  for (let index = 0; index < entries.size; index++) {
    if (!entries.has(name(index))) throw new Error("Manager acceptance chain is incomplete");
    const row = parse(store!.read(name(index)), index), prev = accepted.at(-1);
    if (accepted.some(entry => entry.requestId === row.requestId || entry.phaseId === row.phaseId)
      || (prev && (row.startSha !== prev.candidateSha || row.approval !== prev.approval || row.subjectSha256 !== prev.subjectSha256 || row.checkoutSha256 !== prev.checkoutSha256))) {
      throw new Error("Manager acceptance chain conflicts");
    }
    accepted.push(row);
  }
  return accepted;
}
export function publishManagerAcceptance(owner: BuilderManagerOwner, scope: PreparedLockScope, row: AcceptedManagerPhase): void {
  const accepted = readManagerLineage(owner);
  if (row.ordinal > accepted.length || (row.ordinal < accepted.length && JSON.stringify(accepted[row.ordinal]) !== JSON.stringify(row))) {
    throw new Error("Manager acceptance already recorded for another original attempt");
  }
  parse(row, row.ordinal);
  owner.phaseLedger(true)!.publish(scope, name(row.ordinal), row);
  if (JSON.stringify(readManagerLineage(owner)[row.ordinal]) !== JSON.stringify(row)) throw new Error("Manager acceptance cannot be read back");
}