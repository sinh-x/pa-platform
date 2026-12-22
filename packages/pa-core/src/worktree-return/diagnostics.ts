// PAP-433 P1: human-facing blocker messages for `worktree-return preview`
// (docs/cli-message-standard.md C1-C3). Each failure renders one outcome
// headline and exactly one Condition, Source, Reason, Correction and Resume
// Action, at most 2,000 JavaScript characters in total. Text is built only from
// fixed wording and validated tokens; exception messages, subprocess output,
// file contents and lease identifiers never reach it. Formatting is pure.
import { PoolObservationError, type PoolObservationProblem } from "./preview.js";
import { isInstance } from "./read-env.js";
import { MAX_STATE_BYTES, WorktreeReturnStateError, type WorktreeReturnStateProblem } from "./state.js";

export const MAX_BLOCKER_CHARS = 2000;

export type ActionImpact = "none" | "read-only" | "state-changing" | "destructive" | "unknown";
export interface BlockerAction {
  readonly action: string;
  readonly impact: ActionImpact;
  readonly actor: string;
  readonly approval: string;
  readonly prerequisite: string;
}
export interface Blocker {
  readonly headline: string;
  readonly condition: string;
  readonly source: string;
  readonly reason: string;
  /** Recommended action first; one to three actions. */
  readonly correction: readonly [BlockerAction, ...BlockerAction[]];
  readonly resumeAction: string;
}

/** Renders the envelope as lines (the caller writes each to stderr). */
export function renderBlocker(blocker: Blocker): string[] {
  if (blocker.correction.length < 1 || blocker.correction.length > 3) throw new Error("a blocker needs one to three correction actions");
  const numbered = blocker.correction.length > 1;
  const lines = [
    blocker.headline, "",
    `Condition: ${blocker.condition}`,
    `Source: ${blocker.source}`,
    `Reason: ${blocker.reason}`,
    "Correction:",
    ...blocker.correction.flatMap((item, index) => [
      `  ${numbered ? `${index + 1}. ` : ""}${item.action}`,
      `     Impact: ${item.impact}. Actor: ${item.actor}. New approval: ${item.approval}.`,
      `     Prerequisite: ${item.prerequisite}`,
    ]),
    `Resume Action: ${blocker.resumeAction}`,
  ];
  const rendered = lines.join("\n");
  if (rendered.length > MAX_BLOCKER_CHARS || /[\0-\x09\x0b-\x1f\x7f-\x9f]/.test(rendered)) throw new Error("blocker text exceeds its bound or contains control characters");
  return lines;
}

/** Only short, known-shape tokens from argv or the caller may be shown. */
export const safeBinary = (binaryName: string) => /^[a-z][a-z0-9-]{0,15}$/.test(binaryName) ? binaryName : "pa";
const safeOption = (value: string) => /^--?[a-z][a-z-]{0,30}$/.test(value) ? value : undefined;
const safeRepoKey = (value: string | undefined) => value !== undefined && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value) ? value : undefined;

const NOT_STARTED = "The preview did not start; no pool, checkout or state file was read.";
const STOPPED = "The preview stopped before reporting any slot; no return was requested.";

function helpAction(binaryName: string): BlockerAction {
  return { action: `Show the supported usage with ${safeBinary(binaryName)} worktree-return --help.`, impact: "read-only", actor: "operator or agent", approval: "not required", prerequisite: "none" };
}

/** Invalid argv: unknown subcommand, unsupported option or missing value. */
export function usageBlocker(binaryName: string, problem: { kind: "subcommand" | "option" | "value" | "repeated"; token: string }): string[] {
  const shown = problem.kind === "subcommand" ? (/^[a-z][a-z-]{0,30}$/.test(problem.token) ? problem.token : undefined) : safeOption(problem.token);
  const reason = problem.kind === "subcommand"
    ? `${shown ? `Subcommand ${shown}` : "The subcommand"} is not supported. See --help for supported usage.`
    : problem.kind === "value" ? `${shown ?? "An option"} requires a value.`
      : problem.kind === "repeated" ? `${shown ?? "An option"} was given more than once.`
      : `${shown ? `Option ${shown}` : "An argument"} is not supported.`;
  return renderBlocker({
    headline: "Worktree return command did not run. Check the command line.",
    condition: NOT_STARTED, source: "Command-line options check.", reason,
    correction: [helpAction(binaryName)],
    resumeAction: "Run the command again with supported options. Nothing needs to change in the pool or checkouts first.",
  });
}

/** The repository could not be identified from --repo or the current directory. */
export function repositoryBlocker(binaryName: string, repoArg: string | undefined): string[] {
  const shown = safeRepoKey(repoArg);
  return renderBlocker({
    headline: "Worktree return preview did not run: the repository could not be identified.",
    condition: NOT_STARTED,
    source: "PA repository registry lookup.",
    reason: repoArg === undefined
      ? "The current directory is not a registered repository or one of its linked worktrees, and --repo was not given."
      : `${shown ? `--repo ${shown}` : "The --repo value"} does not name exactly one registered repository.`,
    correction: [{ action: `List registered repositories with ${safeBinary(binaryName)} repos list.`, impact: "read-only", actor: "operator or agent", approval: "not required", prerequisite: "none" }],
    resumeAction: "Run the preview again with --repo set to a listed key. The repository lookup runs again.",
  });
}

const STATE_REASON: Record<WorktreeReturnStateProblem, (file: string, line?: number) => string> = {
  malformed: (file, line) => `${file}${line ? ` line ${line}` : ""} is not in the expected format.`,
  unreadable: file => `${file} exists but could not be opened or read.`,
  "unsupported-file": file => `${file} is a symlink, FIFO, directory or other non-regular file, so it was not read.`,
  "too-large": file => `${file} is larger than ${MAX_STATE_BYTES / 1024 / 1024} MiB, so it was not read.`,
};
const STATE_MEANING: Record<WorktreeReturnStateError["file"], string> = {
  "queue.json": "The preview cannot verify outstanding operations. Keep the queue intact.",
  "bindings.jsonl": "Without it the preview cannot tell which ticket each lease belongs to, so it reports no slot rather than guess.",
  "policy.json": "Without it the preview cannot tell which ignored paths are generated data, so it reports no slot rather than guess.",
};

const POOL: Record<PoolObservationProblem, { source: string; reason: string }> = {
  registry: { source: "PA ownership check.", reason: "The complete deployment roster or process activity could not be verified." },
  LOCK_BUSY: { source: "Treehouse pool lock.", reason: "The pool lock was busy. The preview could not read a stable inventory." },
  STATE_CHANGED: { source: "Repeated preview checks.", reason: "Evidence changed during inspection. All provisional results were discarded." },
  VISIBILITY_UNKNOWN: { source: "Host process visibility.", reason: "The observer could not verify which processes can reach these checkouts." },
  LOCK_BUDGET: { source: "Treehouse pool lock.", reason: "The observer exhausted its time allowance under the lock." },
  POOL_UNVERIFIED: { source: "Treehouse pool identity.", reason: "The observer could not verify the pool inventory." },
  repository: { source: "Repository identity check before the pool read.", reason: "The registered repository root is not a physical primary Git checkout, so pool evidence cannot be tied to it." },
  configuration: { source: "Git configuration check before the pool read.", reason: "A Git configuration file of the repository, a worktree or a submodule includes another file or could not be read. Git and Treehouse do not run under configuration that was not checked." },
  environment: { source: "Read-only environment check before the pool read.", reason: "PATH is missing or malformed, so Git cannot run in the read-only environment." },
};

/** Any failure after the repository was identified. Unknown errors keep their text private. */
export function previewFailureBlocker(error: unknown, repoKey: string): string[] {
  const repo = safeRepoKey(repoKey) ?? "the repository";
  if (isInstance(error, WorktreeReturnStateError)) {
    return renderBlocker({
      headline: `Worktree return preview for ${repo} did not complete: worktree-return state could not be read. No return was requested.`,
      condition: STOPPED,
      source: `Worktree-return state reader (${error.file} in the PA data directory).`,
      reason: `${STATE_REASON[error.problem](error.file, error.line)} ${STATE_MEANING[error.file]}`,
      correction: [{ action: `Ask the file's owner to inspect worktree-return/${error.file} in the PA data directory.`, impact: "read-only", actor: "operator", approval: "not required to inspect", prerequisite: "keep the file; this preview provides no command that repairs it" }],
      resumeAction: "Run the preview again after the file is corrected by its owner. The preview reads it again and stays read-only.",
    });
  }
  if (isInstance(error, PoolObservationError)) {
    const pool = POOL[error.problem];
    const actor = error.problem === "VISIBILITY_UNKNOWN" ? "host operator" : error.problem === "registry" ? "PA operator" : "pool operator";
    const actions: Record<PoolObservationProblem, string> = {
      VISIBILITY_UNKNOWN: "Verify the current runtime’s process visibility scope without relying on saved evidence.",
      registry: "Inspect the current PA ownership records and registry availability.",
      LOCK_BUSY: "Check whether the pool lock is available. Leave the lock in place.",
      STATE_CHANGED: "Check that the pool and checkout evidence have stabilized.",
      LOCK_BUDGET: "Verify the lock timing bound for this runtime.",
      POOL_UNVERIFIED: "Verify the pool identity and checkout inventory.",
      configuration: "Inspect repository and worktree configuration for unsupported includes.",
      environment: "Verify the packaged Git environment.",
      repository: "Verify the registered primary checkout.",
    };
    return renderBlocker({
      headline: `Preview could not establish pool state for ${repo}. No return was requested.`,
      condition: STOPPED, source: pool.source, reason: pool.reason,
      correction: [{ action: actions[error.problem], impact: "read-only", actor, approval: "not required", prerequisite: "keep every lease and checkout as it is; no return, prune or force" }],
      resumeAction: "Run the preview again only when the pool state can be read. It observes the pool again; nothing is repaired or replayed.",
    });
  }
  return renderBlocker({
    headline: `Worktree return preview for ${repo} did not complete: the cause was not identified. No return was requested.`,
    condition: STOPPED,
    source: "Worktree return preview.",
    reason: "An unexpected failure stopped the preview. Its text is not shown because it is not validated; slot states are unknown.",
    correction: [{ action: "Ask the operator to arrange inspection of the preview failure.", impact: "none", actor: "agent or operator", approval: "not required to ask", prerequisite: "keep every lease and checkout as it is" }],
    resumeAction: "Run the preview again after the cause is identified. It is read-only; nothing is repaired or replayed.",
  });
}
