import { parseReviewEvidenceJson, workflowDigest, workflowObject } from "@pa-platform/pa-core";

export const ORGANIZER_RUNTIME_CONTRACT = "pa-organizer-runtime/v1";
export interface OrganizerPairSelection {
  readonly schemaVersion: "pa-organizer-runtime-selection/v1";
  readonly runtime: typeof ORGANIZER_RUNTIME_CONTRACT;
  readonly worker: "bounded-effects/v1";
  readonly review: "reviewer/auto";
  readonly repair: "paired-reservations/v1";
  readonly reviewerSelectionSha256: string;
}

/** Static compatibility only. Input bytes are from the retained selected
 * config (or an explicit disposable fixture), never from a tool/CLI override.
 * This never installs, grants authority, or enables a live mode. Mixed,
 * legacy, unknown and unqualified selections cannot silently fall back. */
export function inspectOrganizerPair(bytes: Uint8Array, selectedReviewerSha256: string) {
  const deny = () => Object.freeze({ compatible: false as const, executionAdmitted: false as const });
  try {
    if (bytes.byteLength > 4096) return deny();
    const row = workflowObject(parseReviewEvidenceJson(bytes, "Organizer runtime selection"), ["schemaVersion", "runtime", "worker", "review", "repair", "reviewerSelectionSha256"]);
    if (row.schemaVersion !== "pa-organizer-runtime-selection/v1" || row.runtime !== ORGANIZER_RUNTIME_CONTRACT || row.worker !== "bounded-effects/v1"
      || row.review !== "reviewer/auto" || row.repair !== "paired-reservations/v1" || !/^[a-f0-9]{64}$/.test(selectedReviewerSha256)
      || row.reviewerSelectionSha256 !== selectedReviewerSha256) return deny();
    return Object.freeze({ compatible: true as const, executionAdmitted: false as const, selectionSha256: workflowDigest(bytes), selection: Object.freeze(row as unknown as OrganizerPairSelection) });
  } catch { return deny(); }
}
