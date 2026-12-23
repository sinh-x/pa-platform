import { basename, join } from "node:path";
import { getAgentTeamsDir } from "../paths.js";
import { admitTicket, type Admission } from "./admission.js";
import type { ActivityBudget } from "./budget.js";
import { gapReason, inspectFile, isRecord, listNames, readRecord, realFolder, sourceTime } from "./line-reader.js";
import { inLocalDay, type LocalDay } from "./local-day.js";
import type { CoverageReason } from "./model.js";

const LARGEST_APPROVAL = 256 * 1024;
/** PA makes these IDs itself. Any other text could say something private. */
const DECISION_ID = /^decision-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** One typed decision about a document package. It names no person, because the
 * record itself says that its principal is not a proven human identity. */
export interface ApprovalRecord {
  nativeId: string;
  /** Orders decisions of one ticket that share a time. */
  order: number;
  ticket: string;
  project: string;
  deploymentId: string | null;
  at: string;
  action: string;
  detail: string;
}

/** Read the approval files that PA kept for document packages. PA keeps no typed,
 * dated record of a hosted pull request, merge, release or deployment, so this
 * source is never complete. */
export function readApprovals(day: LocalDay, admission: Admission, budget: ActivityBudget): { approvals: ApprovalRecord[]; reasons: Set<CoverageReason> } {
  const approvals: ApprovalRecord[] = [], reasons = new Set<CoverageReason>(["hosted-facts-unavailable"]);
  const attempt = (read: () => void) => { try { read(); } catch (error) { reasons.add(gapReason(error)); } };
  attempt(() => {
    const root = realFolder(join(getAgentTeamsDir(), "requirements", "artifacts", "approvals"));
    for (const ticket of listNames(root, budget)) {
      // A folder for a project that is not registered is not even a gap.
      if (![...admission.projects.keys()].some(project => admitTicket(admission, { id: ticket, project }))) continue;
      attempt(() => {
        const folder = join(root, ticket);
        if (realFolder(folder) !== folder) return;
        for (const name of listNames(folder, budget)) {
          if (!name.endsWith(".json")) continue;
          attempt(() => {
            const path = join(folder, name);
            // The file is written after the decision and never changed.
            if (Number(inspectFile(path).mtimeMs) < day.start) return;
            const found = approval(readRecord(path, LARGEST_APPROVAL, budget), ticket, basename(name, ".json"), admission);
            if (typeof found === "string") reasons.add(found);
            else if (found && inLocalDay(day, Date.parse(found.at))) approvals.push(found);
          });
        }
      });
    }
  });
  return { approvals, reasons };
}

const DECISIONS: Record<string, string> = { approved: "approval recorded", rejected: "approval rejected", "changes-requested": "changes requested", cancelled: "approval request cancelled" };

/** Undefined when the record belongs to another project. */
function approval(row: Record<string, unknown>, ticket: string, id: string, admission: Admission): ApprovalRecord | CoverageReason | undefined {
  const { repository, scope, native, decision, operation, deploymentId } = row;
  if (row["schemaVersion"] !== "pa-document-approval/v1" || row["ticket"] !== ticket || row["decisionId"] !== id || !DECISION_ID.test(id) || !isRecord(repository) || typeof repository["key"] !== "string"
    || !isRecord(scope) || typeof decision !== "string" || !Object.hasOwn(DECISIONS, decision) || (operation !== "capture" && operation !== "revoke")) return "records-malformed";
  const project = admitTicket(admission, { id: ticket, project: repository["key"] }), at = sourceTime(row["recordedAt"]);
  if (project === undefined) return undefined;
  if (at === undefined) return "event-time-missing";
  const revision = isRecord(native) ? native["requestRevision"] : undefined;
  return {
    nativeId: `${ticket}:${id}`, order: Number.isSafeInteger(revision) ? revision as number : 0, ticket, project,
    deploymentId: typeof deploymentId === "string" ? deploymentId : null, at: new Date(at).toISOString(),
    action: operation === "capture" ? DECISIONS[decision]! : decision === "approved" ? "approval revoked" : "approval kept",
    detail: operation === "revoke" ? decision === "approved" ? "An earlier approval of a document package no longer applies." : "A request to revoke an approval was not confirmed."
      : `Decision on a document package. ${decision !== "approved" ? `It gives no permission${scope["publish"] === true ? ". Publishing the documents inside PA was part of the request" : ""}.`
        : scope["publish"] === true ? "It allows publishing the documents inside PA." : "It covers the content only."} It does not show that anything was merged, released or deployed.`,
  };
}
