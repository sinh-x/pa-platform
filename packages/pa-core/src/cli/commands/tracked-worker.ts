import { parseReviewEvidenceJson } from "../../validation/review-contract.js";
import { assertNoSensitiveMatch } from "../../sensitive-patterns.js";
import { formatBoundedFiveFieldDiagnostic } from "../../repos.js";
import { dispatchTrackedWorker } from "../../operations/tracked-worker-host.js";
import { observeTrackedImplement, originalTrackedImplement, type ImplementAssignment } from "../../operations/tracked-implement.js";
import { readWorkerObservation } from "../../registry/tracked-worker-observation.js";
import type { RuntimeName } from "../../types.js";
import type { CliIo } from "../utils.js";
import { normalizeIo } from "../utils.js";

export interface WorkerCliHost { runtime: RuntimeName; qualifiedEntry?: URL }
const keys = ["request", "project", "ticket", "ticketVersion", "phase", "checkout", "branch", "startSha", "objective", "allowedPaths", "dependencies", "requiredChecks"];
async function stdin() {
  if (process.stdin.isTTY) throw new Error("missing-input");
  const chunks: Buffer[] = []; let size = 0;
  for await (const piece of process.stdin) {
    const chunk = Buffer.from(piece); size += chunk.length;
    if (size > 32768) throw new Error("input-too-large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function parse(bytes: Buffer): ImplementAssignment {
  const value = parseReviewEvidenceJson(bytes, "worker-assignment", 32768) as Record<string, unknown>;
  if (!value || Object.keys(value).length !== keys.length) throw new Error("invalid-assignment");
  for (const k of keys) {
    const v = value[k];
    if (!Object.hasOwn(value, k) || (["allowedPaths", "dependencies", "requiredChecks"].includes(k) ? !Array.isArray(v) || !v.every(s => typeof s === "string") : typeof v !== "string")) throw new Error("invalid-assignment");
  }
  assertNoSensitiveMatch("content", JSON.stringify(value));
  return value as unknown as ImplementAssignment;
}
export async function runTrackedWorkerCommand(args: readonly string[], host: WorkerCliHost, output?: CliIo, input = stdin): Promise<number> {
  const io = normalizeIo(output), cli = host.runtime === "pi" ? "ppa" : "cpa";
  if (args.length === 0 || args.length === 1 && ["--help", "-h", "help"].includes(args[0]!)) {
    io.stdout(`Usage: ${cli} worker <start|observe> --stdin\nSupply the exact phase assignment as JSON on standard input. Fields: ${keys.join(", ")}.\nA start requires a qualified adapter. Observe only reads the original worker's state. Returned work is for the Manager to assess, not phase acceptance.`); return 0;
  }
  const fail = (headline: string, reason: string, action: string, resume: string) => {
    io.stderr(`${headline}\n\n` + formatBoundedFiveFieldDiagnostic({ condition: headline.replace(/\.$/, ""), source: "Tracked Builder worker command", reason: reason.replace(/\.$/, ""),
      correction: `${action} Impact: read-only. Actor: agent or operator. New approval: not required. Prerequisite: the original assignment`, resumeAction: resume.replace(/\.$/, "") })); return 1;
  };
  if (args.length !== 2 || !["start", "observe"].includes(args[0]!) || args[1] !== "--stdin") return fail("Worker request not submitted.", "Expected start or observe with --stdin.", "Inspect the command help.", "Submit the intended action with its exact assignment.");
  if (args[0] === "start" && !host.qualifiedEntry) return fail("Worker not started on this runtime.", "This adapter has not qualified background execution with the paired Builder configuration.", "Check qualification with the runtime owner.", "Keep the assignment until this adapter qualifies; start will recheck admission.");
  let assignment: ImplementAssignment;
  try { assignment = parse(await input()); }
  catch { return fail("Worker request not submitted.", "The assignment input is missing, invalid, sensitive or exceeds its size limit.", "Inspect the original assignment against the command help.", "Use the corrected, bounded assignment; start will recheck admission."); }
  try {
    const reader = { runtime: host.runtime, observe: readWorkerObservation };
    const result = args[0] === "start" ? originalTrackedImplement(assignment, reader) ?? await dispatchTrackedWorker(host.qualifiedEntry!, assignment) : observeTrackedImplement(assignment, reader);
    io.stdout(JSON.stringify(result)); return 0;
  } catch { return fail("Original worker state not established.", "The caller, assignment, tracking evidence or dispatch reply could not be verified. A prior start is possible.", "Inspect the original assignment and Manager record.", "Observe the same assignment before considering further work; do not substitute a new start."); }
}
