// Runtime-neutral start/recovery protocol. This is an internal adapter port:
// no CLI, environment flag, or tool argument may supply a launch callback.
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { observeImplementIntent, reserveImplementIntent, type ImplementIntent, type ImplementReceipt } from "../registry/tracked-implement.js";
import { processIsWithinFingerprintLineage, readProcessFingerprint } from "../deploy/repository-admission.js";
import { statusVersion } from "../tickets/status-intent.js";
import { TicketStore } from "../tickets/store.js";
import { resolveBuilderManagerCaller } from "./builder-manager-caller.js";
import { assertImplementStartTarget, inspectImplementHandback, type ImplementHandback } from "./tracked-implement-target.js";

export interface ImplementAssignment {
  request: string; project: string; ticket: string; ticketVersion: string; phase: string;
  checkout: string; branch: string; startSha: string; objective: string;
  allowedPaths: string[]; dependencies: string[]; requiredChecks: string[];
}
export type WorkerObservation = { state: "prepared" | "started" | "failed" | "uncertain" } |
  { state: "waiting-for-input"; question: string } | { state: "returned"; handback: ImplementHandback };
/** Trusted runtime adapter. admit is mandatory: the registry reservation is
 * NOT proof of sufficient scope, project policy, writer separation or readiness.
 * launch returns after dispatch, never waits for implementation. observe must
 * correlate the original child AND assignment, not merely inspect a PID. */
export interface TrackedImplementAdapter {
  runtime: ImplementIntent["runtime"];
  admit(intent: ImplementIntent, assignment: ImplementAssignment): void;
  launch(receipt: ImplementReceipt, intent: ImplementIntent, assignment: ImplementAssignment): Promise<void>;
  observe(receipt: ImplementReceipt, intent: ImplementIntent): WorkerObservation;
}
function bounded(text: unknown, max: number): text is string {
  return typeof text === "string" && !!text.trim() && text.length <= max && !/\p{Cc}/u.test(text);
}
function list(items: string[], max: number, optional = false) {
  return Array.isArray(items) && (optional || items.length > 0) && items.length <= 128 && items.every(v => bounded(v, max)) && new Set(items).size === items.length;
}
function assignmentDigest(a: ImplementAssignment): string {
  if (!bounded(a.objective, 2048) || !list(a.allowedPaths, 1024) || !list(a.requiredChecks, 256) || !list(a.dependencies, 128, true)
    || a.dependencies.includes(a.phase) || a.allowedPaths.some(p => isAbsolute(p) || p.split("/").some(s => !s || s === "." || s === ".." || s === ".git"))) throw new Error("invalid-assignment");
  return createHash("sha256").update(JSON.stringify([1, a.objective, a.allowedPaths, a.dependencies, a.requiredChecks])).digest("hex");
}
function context(a: ImplementAssignment) {
  const caller = resolveBuilderManagerCaller("Tracked Implement");
  const fingerprint = caller.pid && readProcessFingerprint(caller.pid);
  if (!caller.tracked || !fingerprint || !processIsWithinFingerprintLineage(process.pid, fingerprint) || caller.repoKey !== a.project || caller.ticket !== a.ticket) throw new Error("manager-mismatch");
  const { request, project, ticket, ticketVersion, phase, checkout, branch, startSha } = a;
  const intent: ImplementIntent = { request, project, ticket, ticketVersion, phase, checkout, branch, startSha,
    parent: caller.deploymentId, runtime: caller.runtime, assignmentDigest: assignmentDigest(a) };
  return { repoRoot: caller.repoRoot, intent };
}
type WorkerReader = Pick<TrackedImplementAdapter, "runtime" | "observe">;
function observe(adapter: WorkerReader, receipt: ImplementReceipt, intent: ImplementIntent, a: ImplementAssignment, root: string) {
  try {
    const result = adapter.observe(receipt, intent);
    if (result.state === "returned") return { ...receipt, state: result.state, handback: inspectImplementHandback(root, intent, receipt, a.allowedPaths, a.requiredChecks, result.handback) };
    if (result.state === "waiting-for-input" && bounded(result.question, 1024)) return { ...receipt, state: result.state, question: result.question };
    if (result.state === "prepared" || result.state === "started" || result.state === "failed") return { ...receipt, state: result.state };
    return { ...receipt, state: "uncertain" as const };
  } catch { return { ...receipt, state: "uncertain" as const }; }
}
/** The Manager CLI checks the exact caller and original intent before allocating
 * a supervisor. The supervisor repeats admission and the atomic insert. */
export function originalTrackedImplement(a: ImplementAssignment, adapter?: WorkerReader) {
  const { repoRoot, intent } = context(a);
  if (adapter && adapter.runtime !== intent.runtime) throw new Error("unsupported-background-adapter");
  const receipt = observeImplementIntent(intent);
  if (!receipt) return undefined;
  if (!adapter || adapter.runtime !== intent.runtime) return { ...receipt, state: "uncertain" as const };
  return observe(adapter, receipt, intent, a, repoRoot);
}

/** Missing tracking is never proof of a safe new launch. */
export function observeTrackedImplement(a: ImplementAssignment, adapter?: WorkerReader) {
  return originalTrackedImplement(a, adapter) ?? { state: "uncertain" as const };
}

/** Lost reply/restart is observation only. No adapter is selected by default;
 * an unqualified adapter must remain absent, never a foreground substitution. */
export async function requestTrackedImplement(a: ImplementAssignment, adapter?: TrackedImplementAdapter) {
  const { repoRoot, intent } = context(a);
  if (!adapter || adapter.runtime !== intent.runtime) throw new Error("unsupported-background-adapter");
  const retained = observeImplementIntent(intent);
  if (retained) return observe(adapter, retained, intent, a, repoRoot);
  const admit = () => {
    const current = context(a);
    if (current.repoRoot !== repoRoot || JSON.stringify(current.intent) !== JSON.stringify(intent)) throw new Error("manager-mismatch");
    const ticket = new TicketStore(undefined, {}, false).get(a.ticket);
    if (!ticket || ticket.project !== intent.project || ticket.id !== intent.ticket || statusVersion(ticket) !== intent.ticketVersion) throw new Error("ticket-mismatch");
    adapter.admit(intent, a);
    assertImplementStartTarget(repoRoot, intent);
  };
  admit();
  const { inserted, receipt } = reserveImplementIntent(intent);
  if (inserted) {
    try { admit(); await adapter.launch(receipt, intent, a); }
    catch { return { ...receipt, state: "uncertain" as const }; }
  }
  return observe(adapter, receipt, intent, a, repoRoot);
}
