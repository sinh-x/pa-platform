import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  creationDigest, getDeployPaths, parseReviewEvidenceJson, processIsWithinFingerprintLineage, queryReadonlyDeploymentEvents,
  queryReadonlyDeploymentStatus, readProcessFingerprint, type OrdinaryReferenceAuthorizer,
} from "@pa-platform/pa-core";

/** Start-record note written only by `ppa run` (tracked Pi launch). */
export const TRACKED_PI_RUN_NOTE = "ppa-run/v1 track-only";
const PACKAGE_LIMIT = 8 * 1024 * 1024;
const actorPart = /^[a-z][a-z0-9_-]{0,63}$/;

export interface TrackedReferenceDependencies {
  status: typeof queryReadonlyDeploymentStatus; events: typeof queryReadonlyDeploymentEvents;
  fingerprint: typeof readProcessFingerprint; inLineage: typeof processIsWithinFingerprintLineage;
  readPackage(path: string): Buffer; pid: number;
}

function readBounded(path: string): Buffer {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (size > PACKAGE_LIMIT) throw new Error("package limit");
    const bytes = Buffer.alloc(size);
    let count = 0, read: number;
    while (count < size && (read = readSync(fd, bytes, count, size - count, null))) count += read;
    return bytes.subarray(0, count);
  } finally { closeSync(fd); }
}

/**
 * Producer proof for a tracked (`ppa run`) Pi session. The caller is never
 * taken from the request: PA_DEPLOYMENT_ID only names a candidate, and the
 * registry plus real process lineage must agree that this worker runs inside
 * that deployment's registered Pi process. Add is limited to the session's own
 * saved artifacts and to the ticket the registry currently associates with it.
 * The owner calls this again under the ticket mutex, so a changed association
 * (including A→B→A) between preflight and commit refuses the write.
 */
export function authorizeTrackedOrdinaryReference(scope: Parameters<OrdinaryReferenceAuthorizer>[0], env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<TrackedReferenceDependencies> = {}): ReturnType<OrdinaryReferenceAuthorizer> {
  try {
    const d: TrackedReferenceDependencies = { status: queryReadonlyDeploymentStatus, events: queryReadonlyDeploymentEvents,
      fingerprint: readProcessFingerprint, inLineage: processIsWithinFingerprintLineage, readPackage: readBounded, pid: process.pid, ...overrides };
    const deploymentId = env.PA_DEPLOYMENT_ID;
    if (!deploymentId || !/^d-[a-f0-9]{6}$/.test(deploymentId) || env.PA_TRACK_ONLY !== "1" || scope.artifact.producer !== deploymentId) return;
    const status = d.status(deploymentId, true), events = d.events(deploymentId, true);
    const starts = events.filter(event => event.event === "started"), start = starts[0];
    if (starts.length !== 1 || !start || !status || status.status !== "running" || status.runtime !== "pi" || start.runtime !== "pi"
      || start.binary !== "ppa" || start.note !== TRACKED_PI_RUN_NOTE || start.team !== status.team || (start.mode ?? null) !== (status.mode ?? null)
      || env.PA_TEAM !== status.team || !status.pid) return;
    const owner = d.fingerprint(status.pid);
    if (!owner || !d.inLineage(d.pid, owner)) return;
    const ticket = status.ticket_id || null;
    if (!ticket || ticket !== scope.ticket) return;
    if (scope.artifact.kind === "analysis-package") {
      const raw = d.readPackage(join(getDeployPaths(deploymentId).deployDir, "artifacts", scope.artifact.path));
      if (createHash("sha256").update(raw).digest("hex") !== scope.artifact.sha256) return;
      const doc = parseReviewEvidenceJson(raw, "tracked analysis package") as { content?: { ticket?: unknown; repository?: unknown } } | null;
      if (!doc || doc.content?.ticket !== scope.ticket || doc.content?.repository !== scope.project) return;
    }
    const mode = status.mode || "run";
    if (!actorPart.test(status.team) || !actorPart.test(mode)) return;
    // The association generation is part of the identity: returning to the same
    // ticket after a switch is a different admission, not a resumed one.
    const generation = events.filter(event => event.event === "ticket-associated").length;
    return { deploymentId, producer: deploymentId, actor: `${status.team}/${mode}`,
      identitySha256: creationDigest({ deploymentId, owner, startedAt: status.started_at, note: start.note, ticket, generation }) };
  } catch { return; }
}
