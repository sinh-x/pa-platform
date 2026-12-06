import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readArtifactFile } from "../artifacts/manifest.js";
import { LOCAL_GIT_CONTROL_FLAGS } from "../deploy/local-git-effects.js";
import { observePrimaryRepositoryIdentity } from "../deploy/repository-admission.js";
import { RegistryHandoffBranchJournal } from "../documents/handoff-branch.js";
import { handoffBranchIntentSha } from "../documents/handoff-contract.js";
import { RegistryHandoffGitOwner } from "../documents/handoff-git.js";
import { nativeHandoffPlanIdentity } from "../documents/handoff-planning.js";
import { digest } from "../workflows/contracts.js";
import { getTicketsDir } from "../paths.js";
import { openReadonlyRegistryDatabase } from "../registry/db.js";
import { RegistryHandoffReviewJournal } from "../registry/handoff-reviews.js";
import { getBranchPattern, listRepos, resolveRepoExecutionPath } from "../repos.js";
import { assertNoSensitiveMatch } from "../sensitive-patterns.js";
import { parseReviewEvidenceJson } from "../validation/review-contract.js";
import { creationDigest } from "./create-intent.js";
import { validateBranchNameForTicket } from "./git-validation.js";
import { handoffMaterializedLink } from "./handoff-intent.js";
import { TicketStore } from "./store.js";
import { isCanonicalTicketId } from "./validate.js";

const schema = "pa-ticket-branch/v1";
const gitSha = /^[a-f0-9]{40}$/;
const token = (v: unknown, pattern: RegExp): v is string => typeof v === "string" && v === v.trim() && pattern.test(v);
const branchSyntax = /^[A-Za-z0-9][A-Za-z0-9/_-]{0,254}$/;
function safeBranch(v: unknown): v is string {
  if (!token(v, branchSyntax) || v.endsWith("/") || v.includes("//")) return false;
  try { assertNoSensitiveMatch("content", v); return true; } catch { return false; }
}
export type BranchObservationCode = "BRANCH_INPUT" | "BRANCH_DENIED" | "BRANCH_CHANGED" | "BRANCH_UNVERIFIED";
const reasons: Record<BranchObservationCode, string> = {
  BRANCH_INPUT: "The input is not an exact registered-ticket branch observation request.",
  BRANCH_DENIED: "The selected caller, ticket association, repository or original operation scope could not be authenticated.",
  BRANCH_CHANGED: "Evidence changed during observation; the earlier facts no longer establish the current result.",
  BRANCH_UNVERIFIED: "The requested evidence could not be verified; this is not proof of absence.",
};
export class BranchObservationError extends Error {
  constructor(readonly code: BranchObservationCode) {
    super(`Ticket branch observation has no verified result.\nCondition: The requested read is blocked or incomplete; no branch effect was attempted.\nSource: Registered ticket and local branch observation (${code}).\nReason: ${reasons[code]}\nCorrection: Ask the runtime or branch owner to inspect the same scope. Impact: read-only. Actor: agent or operator. New approval: not required to inspect. Prerequisite: retain the observed ticket, repository and original operation if known.\nResume Action: Reobserve after the scope or evidence can be verified. This cannot admit repair, branch writes or execution.`);
  }
}
const fail = (code: BranchObservationCode): never => { throw new BranchObservationError(code); };
export interface BranchObserverCaller { deploymentId: string; identitySha256: string; repoKey: string; repoRoot: string; ticket: string | null; handoff?: { identitySha256: string; selectionSha256: string; sessionId: string } }
interface Operation { subjectSha256: string; decisionId: string }
type Request = { action: "capabilities" } | { action: "inspect"; repository: string; ticket: string; branch?: string; operation?: Operation };
function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function parse(raw: string): Request {
  try {
    if (typeof raw !== "string" || Buffer.byteLength(raw) > 4096) return fail("BRANCH_INPUT");
    const row = parseReviewEvidenceJson(Buffer.from(raw), schema) as Record<string, unknown>;
    const keys = ["schemaVersion", "action"];
    if (row?.schemaVersion !== schema) return fail("BRANCH_INPUT");
    if (row.action === "capabilities" && exact(row, keys)) return { action: "capabilities" };
    if (row.action !== "inspect" || !exact(row, [...keys, "repository", "ticket", ...["branch", "operation"].filter(key => Object.hasOwn(row, key))])
      || !token(row.repository, /^[a-z][a-z0-9._-]{0,127}$/) || !isCanonicalTicketId(row.ticket) || Object.hasOwn(row, "branch") && !safeBranch(row.branch)) return fail("BRANCH_INPUT");
    const op = row.operation;
    if (Object.hasOwn(row, "operation") && (!exact(op, ["subjectSha256", "decisionId"]) || !token(op.subjectSha256, /^[a-f0-9]{64}$/) || !token(op.decisionId, /^[a-z][a-z0-9.-]{0,127}$/))) return fail("BRANCH_INPUT");
    return row as unknown as Request;
  } catch { return fail("BRANCH_INPUT"); }
}

/** Fixed Git observation, no network, user Git env or optional lock. A lookup
 * error is not absence: only show-ref --exists's exact missing exit is. */
function git(root: string, args: string[]) {
  const result = spawnSync("git", [...LOCAL_GIT_CONTROL_FLAGS, "-c", "core.hooksPath=/dev/null", ...args], {
    cwd: root, env: { PATH: process.env.PATH, HOME: "/nonexistent", LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000, maxBuffer: 65536,
  });
  return { status: result.error ? null : result.status, value: result.stdout?.trim() };
}
function safeStorage(root: string, path: string): void {
  let current = join(root, ".git");
  const parts = path.split("/");
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (realpathSync(current) !== current || stat.isSymbolicLink() || (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) fail("BRANCH_UNVERIFIED");
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  }
}
function physicalRef(root: string, branch?: string, base?: string, recordedHead?: string) {
  if (!branch) return { state: "not-selected" as const };
  try {
    if (git(root, ["rev-parse", "--show-toplevel"]).value !== root || git(root, ["rev-parse", "--show-ref-format"]).value !== "files"
      || git(root, ["rev-parse", "--show-object-format"]).value !== "sha1") return { state: "unverified" as const };
    const ref = `refs/heads/${branch}`;
    safeStorage(root, ref); safeStorage(root, "packed-refs");
    if (git(root, ["symbolic-ref", "--quiet", ref]).status !== 1) return { state: "unverified" as const };
    const exists = git(root, ["show-ref", "--exists", ref]).status;
    if (exists === 2) return { state: "absent" as const };
    if (exists !== 0) return { state: "unverified" as const };
    const head = git(root, ["show-ref", "--verify", "--hash", ref]);
    const isCommit = (value: string) => { const o = git(root, ["cat-file", "-t", value]); return o.status === 0 && o.value === "commit"; };
    if (head.status !== 0 || !token(head.value, gitSha) || !isCommit(head.value)) return { state: "unverified" as const };
    const ancestor = (sha?: string) => {
      if (!sha) return "not-recorded";
      if (!isCommit(sha)) return "unverified";
      const status = git(root, ["merge-base", "--is-ancestor", sha, head.value!]).status;
      return status === 0 ? "ancestor" : status === 1 ? "not-ancestor" : "unverified";
    };
    return { state: "present" as const, headSha: head.value, baseRelationship: ancestor(base), recordedHeadRelationship: recordedHead === head.value ? "exact" : ancestor(recordedHead) };
  } catch { return { state: "unverified" as const }; }
}

function observeOperation(op: Operation, caller: BranchObserverCaller, ticket: string, root: string, repository: string) {
  const db = openReadonlyRegistryDatabase(true);
  try {
    const journal = new RegistryHandoffReviewJournal(db, false);
    const { subject, intent } = journal.subject(op.subjectSha256);
    if (intent.ticket !== ticket || intent.repository.key !== repository || intent.repository.root !== root || !subject.effects.branchRef) return fail("BRANCH_DENIED");
    const planIdentity = subject.schemaVersion === "pa-handoff-review/v2" ? subject.origin.planIdentity : caller.handoff
      && subject.callerIdentitySha256 === caller.handoff.identitySha256 && subject.selectionSha256 === caller.handoff.selectionSha256
      ? nativeHandoffPlanIdentity({ ...caller, ...caller.handoff, ticket }, intent.requestId) : null;
    const events = journal.events(op.subjectSha256);
    const capture = events.find(event => event.kind === "requested" && event.request.operation === "capture" && event.request.decisionId === op.decisionId);
    if (!capture) return fail("BRANCH_UNVERIFIED");
    const effects = journal.branchEffect(op.subjectSha256, op.decisionId);
    const last = effects.started ? new RegistryHandoffBranchJournal(db, false).events(effects.operationId).at(-1) : undefined;
    if (last && last.bindingSha256 !== digest(JSON.stringify([op.subjectSha256, handoffBranchIntentSha(intent), op.decisionId]))) return fail("BRANCH_UNVERIFIED");
    let authority = "not-current-or-unverified";
    try { journal.approved(op.subjectSha256, op.decisionId, "branchRef"); authority = "recorded-approval"; } catch { /* no grant inferred */ }
    const revoked = events.some(event => event.kind === "requested" && event.request.operation === "revoke" && event.request.targetDecisionId === op.decisionId
      && events.some(outcome => outcome.kind === "issued" && outcome.decision.requestKey === event.request.requestKey && outcome.decision.outcome === "approved"));
    if (revoked) authority = "revoked";
    let physical: ReturnType<RegistryHandoffGitOwner["observeExistingOperation"]> = { state: "unknown" };
    try { physical = new RegistryHandoffGitOwner(db, false).observeExistingOperation(intent, effects.operationId); } catch { /* missing Git proof is not absence */ }
    const expectedHead = intent.action === "reuse" ? intent.lineage!.observedHeadSha : intent.base.sha;
    const attributed = physical.state === "present" && physical.headSha === expectedHead
      && (!last?.headSha || last.headSha === physical.headSha && last.evidenceSha256 === physical.evidenceSha256)
      && (physical.owner.kind === "operation" && physical.owner.id === effects.operationId || physical.owner.kind === "lineage" && physical.owner.sha256 === intent.lineage?.operationSha256);
    let link = "unverified";
    try {
      const plan = planIdentity ? TicketStore.observeHandoffWithIntent(planIdentity, ticket) : undefined;
      const materialization = TicketStore.observeHandoffWithIntent({ scope: op.subjectSha256, requestId: `branch-link-${effects.operationId}` }, ticket);
      if (plan?.complete && plan.record?.change.kind === "plan" && handoffBranchIntentSha(plan.record.change.intent) === handoffBranchIntentSha(intent)
        && isDeepStrictEqual(plan.ticket, materialization.ticket)) {
        const planned = plan.record.after.linkedBranches, expected = [handoffMaterializedLink(plan.record, intent, expectedHead)];
        if (materialization.record) {
          const { record } = materialization;
          if (record.actor === "documents/handoff" && isDeepStrictEqual(record.change, { kind: "materialize", planKey: plan.record.key, operationId: effects.operationId, headSha: expectedHead })
            && isDeepStrictEqual(record.before.linkedBranches, planned) && isDeepStrictEqual(record.after.linkedBranches, expected)) {
            if (isDeepStrictEqual(materialization.ticket.linkedBranches, expected)) link = materialization.complete ? "attributed" : "visible-unsettled";
            else if (!materialization.complete && isDeepStrictEqual(materialization.ticket.linkedBranches, planned)) link = "not-materialized";
          }
        } else if (isDeepStrictEqual(materialization.ticket.linkedBranches, planned)) link = isDeepStrictEqual(planned, expected) ? "attributed" : "not-materialized";
      }
    } catch { /* no migration or repair of unsettled evidence */ }
    return { operationId: effects.operationId, branch: intent.branch, baseSha: intent.base.sha, expectedHead, authority, journal: last?.kind ?? "not-started", link,
      refAttribution: attributed ? "attributed" : "unproven", physicalState: physical.state,
      ...(physical.state === "present" ? { observedHead: physical.headSha, attributionEvidence: physical.evidenceSha256 } : {}),
      state: attributed && link === "attributed" && effects.completed ? "verified-ref-and-link" : attributed ? "partial"
        : effects.started || physical.state !== "absent" ? "conflict-or-unverified" : "not-started" };
  } finally { db.close(); }
}

/** Double observation, not a lock. Neither native admission nor Treehouse is
 * consulted to infer availability or a permission for a subsequent write. */
export function ticketBranchObservation(raw: string, authenticate: () => BranchObserverCaller) {
  const request = parse(raw), caller = structuredClone(authenticate());
  const check = () => {
    if (!isDeepStrictEqual(authenticate(), caller) || !token(caller.deploymentId, /^d-[a-f0-9]{6}$/)
      || !token(caller.identitySha256, /^[a-f0-9]{64}$/)) return fail("BRANCH_DENIED");
  };
  check();
  if (request.action === "capabilities") return { schemaVersion: schema, actions: ["capabilities", "inspect"], effect: "read-only", executionAdmitted: false };
  const { repository, ticket } = request;
  if (caller.repoKey !== repository || caller.ticket !== ticket) return fail("BRANCH_DENIED");
  const snapshot = () => {
    const matches = listRepos().filter(repo => repo.name === repository || repo.path === caller.repoRoot);
    const registered = matches[0];
    if (matches.length !== 1 || !registered || registered.name !== repository || registered.path !== caller.repoRoot) return fail("BRANCH_DENIED");
    const root = registered.path, pattern = getBranchPattern(registered);
    if (request.branch && !validateBranchNameForTicket(request.branch, ticket, pattern)) return fail("BRANCH_INPUT");
    const bytes = readArtifactFile(join(getTicketsDir(), `${ticket}.json`), 1_048_576, "ARTIFACT_STALE");
    const raw = parseReviewEvidenceJson(bytes, "branch observation ticket") as Record<string, unknown>;
    if (!raw || raw.id !== ticket || raw.project !== repository || raw._alias) return fail("BRANCH_DENIED");
    if (raw.linkedBranches !== undefined && (!Array.isArray(raw.linkedBranches) || raw.linkedBranches.some(row => !row || typeof row !== "object" || Array.isArray(row) || typeof row.repo !== "string"))) return fail("BRANCH_UNVERIFIED");
    const links = (raw.linkedBranches ?? []) as Record<string, unknown>[], candidates = links.filter(link => link.repo === repository), row = candidates[0];
    const branch = row && safeBranch(row.branch) && validateBranchNameForTicket(row.branch, ticket, pattern) ? row.branch : undefined;
    const validShape = branch && ((row!.state === "planned" && row!.baseSha === undefined && row!.headSha === undefined && row!.sha === undefined)
      || (row!.state === "materialized" && token(row!.baseSha, gitSha) && token(row!.headSha, gitSha) && (row!.sha === undefined || row!.sha === row!.headSha)));
    const link = !candidates.length ? { state: links.length ? "foreign-only" : "absent" }
      : candidates.length !== 1 || request.branch && branch && branch !== request.branch ? { state: "conflicting" }
        : !validShape ? { state: "unverified" } : { state: row!.state, branch, baseSha: row!.baseSha as string | undefined, headSha: row!.headSha as string | undefined };
    const canonical = resolveRepoExecutionPath(undefined, root);
    if (canonical.repoKey !== repository || canonical.repoRoot !== root || canonical.worktreeRoot !== root || canonical.gitDir !== join(root, ".git") || canonical.gitCommonDir !== canonical.gitDir) return fail("BRANCH_DENIED");
    const identity = observePrimaryRepositoryIdentity(root);
    const operation = request.operation ? observeOperation(request.operation, caller, ticket, root, repository) : undefined;
    const target = request.branch ?? operation?.branch ?? (candidates.length === 1 ? branch : undefined);
    if (operation && (target !== operation.branch || request.branch && request.branch !== operation.branch)) return fail("BRANCH_DENIED");
    if (target && (!safeBranch(target) || !validateBranchNameForTicket(target, ticket, pattern))) return fail("BRANCH_UNVERIFIED");
    const physical = physicalRef(root, target, operation?.baseSha ?? (target === link.branch ? link.baseSha : undefined), target === link.branch ? link.headSha : undefined);
    const consistent = !operation || operation.physicalState === "unknown"
      || operation.physicalState === "absent" && physical.state === "absent"
      || operation.physicalState === "present" && physical.state === "present" && operation.observedHead === physical.headSha;
    if (!consistent) return fail("BRANCH_CHANGED");
    return { identity, version: creationDigest(raw), target: target ?? null, link, physical, operation: operation ?? null };
  };
  try {
    const a = snapshot(); check();
    const b = snapshot(); check();
    if (!isDeepStrictEqual(a, b)) return fail("BRANCH_CHANGED");
    const { identity: _identity, ...facts } = b;
    return { schemaVersion: schema, action: request.action, repository, ticket, ...facts, observedAt: new Date().toISOString(),
      attribution: facts.operation?.refAttribution ?? (facts.physical.state === "present" ? "unproven" : "not-observed"),
      checkout: "not-observed", lease: "not-observed", executionAdmitted: false };
  } catch (error) { if (error instanceof BranchObservationError) throw error; return fail("BRANCH_UNVERIFIED"); }
}
