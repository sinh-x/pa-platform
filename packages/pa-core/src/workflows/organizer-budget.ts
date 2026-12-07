import { workflowDigest, workflowObject, type PreparedLockScope, type ProtectedWorkflowStore } from "../deploy/prepared-workflow.js";

const sha = /^[a-f0-9]{64}$/;
const gitSha = /^[a-f0-9]{40}$/;
const label = /^[a-z0-9][a-z0-9.-]{0,127}$/;
const scopeName = /^[a-z0-9][a-z0-9-]{0,63}$/;
const pathName = /^[a-z0-9][a-z0-9-]{0,63}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const criterionId = /^(?:FR|AC)-[0-9]{1,12}$/;
const hash = (value: unknown) => workflowDigest(JSON.stringify(value));
export class OrganizerBudgetError extends Error {
  constructor(readonly code: "invalid" | "conflict" | "unsettled" | "exhausted" | "material-change" | "no-progress") {
    super(`ORGANIZER_BUDGET_${code.toUpperCase().replaceAll("-", "_")}`);
  }
}
function require(condition: unknown, code: OrganizerBudgetError["code"] = "invalid"): asserts condition {
  if (!condition) throw new OrganizerBudgetError(code);
}
const matches = (pattern: RegExp, value: unknown): value is string => typeof value === "string" && value === value.trim() && pattern.test(value);

export interface OrganizerBudgetBinding {
  readonly runId: string;
  readonly ticket: string;
  readonly subjectSha256: string;
  readonly worktreeSha256: string;
  readonly repairCap: number;
  readonly scopes: readonly string[];
  readonly criteria: readonly string[];
}
export interface OrganizerCheckedCandidate {
  readonly candidateSha: string;
  readonly treeSha256: string;
  readonly sealSha256: string;
}
export interface OrganizerReviewEvidence extends OrganizerCheckedCandidate {
  readonly intentSha256: string;
  readonly findingsSha256: string;
  readonly deviates: readonly string[];
  readonly unverified: readonly string[];
}
export interface OrganizerRepairProposal {
  readonly repairId: string;
  readonly candidateSha: string;
  readonly findingsSha256: string;
  readonly criterion: string;
  readonly path: string;
  readonly expectedSha256: string;
  readonly replacementSha256: string;
}
export type OrganizerBudgetCommand =
  | { readonly kind: "initial-review"; readonly candidate: OrganizerCheckedCandidate; readonly intentSha256: string }
  | { readonly kind: "review-observed"; readonly review: OrganizerReviewEvidence }
  | { readonly kind: "repair-reserved"; readonly proposal: OrganizerRepairProposal }
  | { readonly kind: "repair-dispatch"; readonly repairId: string }
  | { readonly kind: "repair-candidate"; readonly repairId: string; readonly candidate: OrganizerCheckedCandidate }
  | { readonly kind: "paired-review"; readonly repairId: string; readonly intentSha256: string }
  | { readonly kind: "stop"; readonly reason: "material-change" | "no-progress" | "uncertain-custody" };

interface Cycle {
  proposal: OrganizerRepairProposal;
  dispatched?: true;
  checked?: OrganizerCheckedCandidate;
  reviewIntent?: string;
  review?: OrganizerReviewEvidence;
}
export interface OrganizerBudgetState {
  readonly initial?: { candidate: OrganizerCheckedCandidate; intentSha256: string; review?: OrganizerReviewEvidence };
  readonly cycles: readonly Cycle[];
  readonly stop?: "material-change" | "no-progress" | "uncertain-custody";
}
function checked(value: unknown): OrganizerCheckedCandidate {
  const row = workflowObject(value, ["candidateSha", "treeSha256", "sealSha256"]);
  require(matches(gitSha, row.candidateSha) && matches(sha, row.treeSha256) && matches(sha, row.sealSha256));
  return { candidateSha: row.candidateSha, treeSha256: row.treeSha256, sealSha256: row.sealSha256 };
}
function approvedIds(value: unknown, allowed: readonly string[]): string[] {
  require(Array.isArray(value) && value.every(item => matches(criterionId, item) && allowed.includes(item)) && new Set(value).size === value.length);
  return [...value];
}
function parseBinding(value: unknown): OrganizerBudgetBinding {
  const row = workflowObject(value, ["runId", "ticket", "subjectSha256", "worktreeSha256", "repairCap", "scopes", "criteria"]);
  require(matches(label, row.runId) && matches(/^[A-Z][A-Z0-9]*-[0-9]{1,12}$/, row.ticket) && matches(sha, row.subjectSha256)
    && matches(sha, row.worktreeSha256) && Number.isInteger(row.repairCap) && Number(row.repairCap) >= 0 && Number(row.repairCap) <= 3
    && Array.isArray(row.scopes) && row.scopes.length && row.scopes.length <= 32 && row.scopes.every(item => matches(scopeName, item)) && new Set(row.scopes).size === row.scopes.length
    && Array.isArray(row.criteria) && row.criteria.length && row.criteria.length <= 256 && row.criteria.every(item => matches(criterionId, item)) && new Set(row.criteria).size === row.criteria.length);
  return { runId: row.runId, ticket: row.ticket, subjectSha256: row.subjectSha256, worktreeSha256: row.worktreeSha256,
    repairCap: Number(row.repairCap), scopes: [...row.scopes], criteria: [...row.criteria] };
}
function parseCommand(value: unknown, binding: OrganizerBudgetBinding): OrganizerBudgetCommand {
  const kind = (value as { kind?: unknown } | null)?.kind;
  if (kind === "initial-review") {
    const row = workflowObject(value, ["kind", "candidate", "intentSha256"]);
    require(matches(sha, row.intentSha256));
    return { kind, candidate: checked(row.candidate), intentSha256: row.intentSha256 };
  }
  if (kind === "review-observed") {
    const row = workflowObject(value, ["kind", "review"]);
    const review = workflowObject(row.review, ["candidateSha", "treeSha256", "sealSha256", "intentSha256", "findingsSha256", "deviates", "unverified"]);
    const { intentSha256, findingsSha256, deviates: rawDeviates, unverified: rawUnverified, ...candidate } = review;
    require(matches(sha, intentSha256) && matches(sha, findingsSha256));
    const deviates = approvedIds(rawDeviates, binding.criteria), unverified = approvedIds(rawUnverified, binding.criteria);
    require(!deviates.some(id => unverified.includes(id)));
    return { kind, review: { ...checked(candidate), intentSha256, findingsSha256, deviates, unverified } };
  }
  if (kind === "repair-reserved") {
    const row = workflowObject(value, ["kind", "proposal"]);
    const p = workflowObject(row.proposal, ["repairId", "candidateSha", "findingsSha256", "criterion", "path", "expectedSha256", "replacementSha256"]);
    require(matches(label, p.repairId) && matches(gitSha, p.candidateSha) && matches(sha, p.findingsSha256)
      && matches(criterionId, p.criterion) && matches(pathName, p.path) && matches(sha, p.expectedSha256) && matches(sha, p.replacementSha256));
    require(binding.criteria.includes(p.criterion) && binding.scopes.includes(p.path.split("/")[0]!), "material-change");
    require(p.expectedSha256 !== p.replacementSha256, "no-progress");
    return { kind, proposal: { repairId: p.repairId, candidateSha: p.candidateSha, findingsSha256: p.findingsSha256,
      criterion: p.criterion, path: p.path, expectedSha256: p.expectedSha256, replacementSha256: p.replacementSha256 } };
  }
  if (kind === "repair-dispatch" || kind === "repair-candidate" || kind === "paired-review") {
    const row = workflowObject(value, ["kind", "repairId", ...(kind === "repair-candidate" ? ["candidate"] : kind === "paired-review" ? ["intentSha256"] : [])]);
    require(matches(label, row.repairId));
    if (kind === "repair-candidate") return { kind, repairId: row.repairId, candidate: checked(row.candidate) };
    if (kind === "paired-review") { require(matches(sha, row.intentSha256)); return { kind, repairId: row.repairId, intentSha256: row.intentSha256 }; }
    return { kind, repairId: row.repairId };
  }
  const row = workflowObject(value, ["kind", "reason"]);
  require(kind === "stop" && (row.reason === "material-change" || row.reason === "no-progress" || row.reason === "uncertain-custody"));
  return { kind, reason: row.reason };
}

function locator(command: OrganizerBudgetCommand): string {
  if (command.kind === "initial-review" || command.kind === "stop") return command.kind;
  if (command.kind === "review-observed") return `${command.kind}:${command.review.intentSha256}`;
  return `${command.kind}:${command.kind === "repair-reserved" ? command.proposal.repairId : command.repairId}`;
}

function advance(state: OrganizerBudgetState, command: OrganizerBudgetCommand, binding: OrganizerBudgetBinding): OrganizerBudgetState {
  require(!state.stop, "unsettled");
  if (command.kind === "stop") return { ...state, stop: command.reason };
  if (command.kind === "initial-review") {
    require(!state.initial, "conflict");
    return { ...state, initial: { candidate: command.candidate, intentSha256: command.intentSha256 } };
  }
  require(state.initial, "unsettled");
  const last = state.cycles.at(-1);
  if (command.kind === "review-observed") {
    const { candidateSha, treeSha256, sealSha256, intentSha256 } = command.review;
    require(intentSha256 === (last ? last.reviewIntent : state.initial.intentSha256)
      && hash({ candidateSha, treeSha256, sealSha256 }) === hash(last ? last.checked : state.initial.candidate), "conflict");
    return last ? { ...state, cycles: [...state.cycles.slice(0, -1), { ...last, review: command.review }] }
      : { ...state, initial: { ...state.initial, review: command.review } };
  }
  const review = last ? last.review : state.initial.review;
  if (command.kind === "repair-reserved") {
    require(review && !review.unverified.length, "unsettled");
    require(state.cycles.length < binding.repairCap, "exhausted");
    const p = command.proposal;
    require(review.candidateSha === p.candidateSha && review.findingsSha256 === p.findingsSha256 && review.deviates.includes(p.criterion), "conflict");
    require(!state.cycles.some(({ proposal }) => proposal.candidateSha === p.candidateSha && proposal.findingsSha256 === p.findingsSha256), "conflict");
    return { ...state, cycles: [...state.cycles, { proposal: p }] }; // Repair AND its one Review are charged here.
  }
  require(last && last.proposal.repairId === command.repairId && !last.review, "conflict");
  let next: Cycle;
  if (command.kind === "repair-dispatch") { require(!last.dispatched, "conflict"); next = { ...last, dispatched: true }; }
  else if (command.kind === "repair-candidate") {
    require(last.dispatched && !last.checked, "conflict");
    const previous = state.cycles.at(-2)?.checked ?? state.initial.candidate;
    const candidate = command.candidate;
    require(previous.candidateSha !== candidate.candidateSha && previous.treeSha256 !== candidate.treeSha256 && previous.sealSha256 !== candidate.sealSha256, "no-progress");
    require(![state.initial.candidate, ...state.cycles.flatMap(cycle => cycle.checked ? [cycle.checked] : [])].some(old =>
      old.candidateSha === candidate.candidateSha || old.treeSha256 === candidate.treeSha256 || old.sealSha256 === candidate.sealSha256), "no-progress");
    next = { ...last, checked: candidate };
  } else {
    require(last.checked && !last.reviewIntent, "unsettled");
    require(command.intentSha256 !== state.initial.intentSha256 && !state.cycles.some(cycle => cycle.reviewIntent === command.intentSha256), "conflict");
    next = { ...last, reviewIntent: command.intentSha256 };
  }
  return { ...state, cycles: [...state.cycles.slice(0, -1), next] };
}

/** Append-only budget under the existing protected store and live repository
 * lock scope. Keyed by run, not deployment, revision, SHA or process. The
 * authenticated owner derives binding and commands from exact native proofs;
 * these are not public tool inputs or extensions to the approval ledger. */
export class OrganizerRunBudget {
  readonly #name: string;
  readonly #binding: OrganizerBudgetBinding;
  constructor(readonly store: ProtectedWorkflowStore, binding: OrganizerBudgetBinding) {
    this.#binding = parseBinding(binding);
    this.#name = hash(["pa-organizer-run-budget/v1", this.#binding.runId]);
  }
  #read() {
    const names = this.store.records().filter(name => name.startsWith(`${this.#name}.`));
    const root = `${this.#name}.intent.json`, seed = { schemaVersion: "pa-organizer-budget-binding/v1", binding: this.#binding };
    let state: OrganizerBudgetState = { cycles: [] };
    const commands: OrganizerBudgetCommand[] = [];
    let previous = hash(seed);
    if (!names.length) return { state, commands, previous, seed, root };
    require(names.length <= 20 && names.includes(root) && hash(this.store.read(root)) === previous, "conflict");
    for (let index = 1; index < names.length; index++) {
      const record = workflowObject(this.store.read(`${this.#name}.${index}.json`), ["schemaVersion", "previous", "command"]);
      require(record.schemaVersion === "pa-organizer-budget-event/v1" && record.previous === previous, "conflict");
      const command = parseCommand(record.command, this.#binding);
      require(!commands.some(old => locator(old) === locator(command)), "conflict");
      state = advance(state, command, this.#binding); commands.push(command);
      previous = hash(record);
    }
    return { state, commands, previous, seed, root };
  }
  status(): OrganizerBudgetState { return this.#read().state; }
  record(scope: PreparedLockScope, command: OrganizerBudgetCommand): { readonly replayed: boolean; readonly state: OrganizerBudgetState } {
    const current = this.#read();
    command = parseCommand(command, this.#binding);
    const already = current.commands.find(old => locator(old) === locator(command));
    if (already) {
      require(hash(already) === hash(command), "conflict");
      this.store.reaffirm(scope);
      return { replayed: true, state: current.state };
    }
    const state = advance(current.state, command, this.#binding);
    this.store.publish(scope, current.root, current.seed);
    const record = { schemaVersion: "pa-organizer-budget-event/v1", previous: current.previous, command };
    require(this.store.publish(scope, `${this.#name}.${current.commands.length + 1}.json`, record) === "published", "conflict");
    return { replayed: false, state };
  }
}
