import { runInspection } from "../../worktree-return/run.js";
import { outstanding } from "../../worktree-return/processor.js";
// Shared cpa and ppa dispatcher. Policy changes have a separate operator gate.
// Preview is strictly read-only: no Treehouse return, no Git, ticket, registry or state writes.
// Success goes to stdout (JSON or text); every failure is one bounded blocker
// envelope on stderr with exit 1 (worktree-return/diagnostics.ts). No color.
import { runAdoptCommand } from "../../worktree-return/adopt.js";
import { policyUsage, runPolicyCommand } from "../../worktree-return/policy-command.js";
import { observeWorktreeRegistry } from "../../registry/worktree-observation.js";
import { packagedObserver } from "../../worktree-return/observer-selection.js";
import { resolveRepoExecutionPath } from "../../repos.js";
import { TicketStore } from "../../tickets/store.js";
import { previewFailureBlocker, repositoryBlocker, usageBlocker } from "../../worktree-return/diagnostics.js";
import { PoolObservationError, formatWorktreeReturnPreview, previewWorktreeReturns, type PreviewInput, type WorktreeReturnPreview } from "../../worktree-return/preview.js";
import { readGeneratedPathManifest, readWorktreeBindings } from "../../worktree-return/state.js";
import type { CliIo } from "../utils.js";

export interface PreviewRepository { repoKey: string; repoRoot: string; targetBranch: string }

/** Trusted test seam; never derived from argv. */
export interface WorktreeReturnPreviewHost {
  resolveRepository(repoArg: string | undefined): PreviewRepository;
  input(repo: PreviewRepository): PreviewInput;
}

const defaultHost: WorktreeReturnPreviewHost = {
  resolveRepository(repoArg) {
    const resolved = resolveRepoExecutionPath(repoArg, process.cwd(), { allowLinkedWorktreeCwd: true });
    return { repoKey: resolved.repoKey, repoRoot: resolved.repoRoot, targetBranch: resolved.repo.developBranch ?? "develop" };
  },
  input: defaultInput,
};

function printHelp(io: Required<CliIo>, binaryName: string): void {
  io.stdout(`Usage: ${binaryName} worktree-return preview [--repo K] [--json]`);
  io.stdout("");
  io.stdout("Show which leased Treehouse checkouts could be returned, with one reason per slot.");
  io.stdout("Preview is read-only: nothing is returned, moved or recorded.");
  io.stdout("");
  io.stdout("Options:");
  io.stdout("  --repo K   Registered repository key (default: the repository of the current directory)");
  io.stdout("  --json     Print pa-worktree-return-preview/v1 JSON");
  io.stdout("");
  io.stdout(`Usage: ${binaryName} worktree-return run [--repo K] [--ticket T]`);
  io.stdout("Record inspections for this repository. A ticket filter limits return attempts. Automatic returns remain disabled.");
  io.stdout(`Usage: ${binaryName} worktree-return reconcile --lease L`);
  io.stdout("From the repository, confirm the lease digest shown by preview to record a verified release.");
  io.stdout(`Usage: ${binaryName} worktree-return timer install [--every 15m] | timer remove`);
  io.stdout("Operators can schedule inspections of currently registered repositories. Timer changes and reconciliation require a terminal.");
  io.stdout(`Usage: ${binaryName} worktree-return adopt --ticket T`);
  io.stdout("An operator can confirm the original assignment to record a lease and link its branch. The checkout stays leased.");
  io.stdout(`Usage: ${binaryName} ${policyUsage}`);
  io.stdout("Policy changes require operator confirmation. Automatic returns remain disabled.");
}

function defaultInput(repo: PreviewRepository): PreviewInput {
  return {
    ...repo,
    selection: packagedObserver(repo.repoRoot),
    bindings: readWorktreeBindings(),
    manifest: readGeneratedPathManifest(repo.repoKey),
    ticketStatus: ticket => TicketStore.readSummary(repo.repoKey, ticket)?.status,
    registry: observeWorktreeRegistry,
  };
}

type Parsed = { repo?: string; json: boolean } | { kind: "option" | "value" | "repeated"; token: string };
function parseArgs(argv: readonly string[]): Parsed {
  let repo: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") { json = true; continue; }
    if (arg === "--repo") {
      const value = argv[i + 1];
      if (repo !== undefined) return { kind: "repeated", token: arg };
      if (value === undefined || value === "" || value.startsWith("-")) return { kind: "value", token: arg };
      repo = value;
      i += 1;
      continue;
    }
    return { kind: "option", token: arg };
  }
  return { ...(repo !== undefined ? { repo } : {}), json };
}

const writeLines = (lines: readonly string[], write: (line: string) => void) => { for (const line of lines) write(line); };

export async function runWorktreeReturnCommand(argv: string[], io: Required<CliIo>, binaryName: string, host: WorktreeReturnPreviewHost = defaultHost): Promise<number> {
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") { printHelp(io, binaryName); return 0; }
  if (["run", "timer", "reconcile"].includes(subcommand)) {
    if (rest.length === 1 && ["--help", "-h"].includes(rest[0]!)) { printHelp(io, binaryName); return 0; }
    return runInspection(subcommand, rest, io, repo => host.input(host.resolveRepository(repo)), binaryName);
  }
  if (subcommand === "adopt") return runAdoptCommand(rest, io, () => defaultInput(defaultHost.resolveRepository(undefined)));
  if (subcommand === "policy") return runPolicyCommand(rest, io);
  if (subcommand !== "preview") { writeLines(usageBlocker(binaryName, { kind: "subcommand", token: subcommand }), io.stderr); return 1; }
  if (rest.includes("--help") || rest.includes("-h")) { printHelp(io, binaryName); return 0; }
  const parsed = parseArgs(rest);
  if ("kind" in parsed) { writeLines(usageBlocker(binaryName, parsed), io.stderr); return 1; }
  let repo: PreviewRepository;
  try { repo = host.resolveRepository(parsed.repo); }
  catch { writeLines(repositoryBlocker(binaryName, parsed.repo), io.stderr); return 1; }
  let preview: WorktreeReturnPreview;
  let unresolved;
  try {
    let first = true;
    preview = await previewWorktreeReturns(() => {
      if (first) {
        first = false;
        return host.input(repo);
      }
      let current: PreviewRepository;
      try { current = host.resolveRepository(parsed.repo); }
      catch { throw new PoolObservationError("STATE_CHANGED"); }
      if (current.repoKey !== repo.repoKey || current.repoRoot !== repo.repoRoot || current.targetBranch !== repo.targetBranch)
        throw new PoolObservationError("STATE_CHANGED");
      return host.input(current);
    });
    unresolved = outstanding(repo.repoKey);
  }
  catch (error) { writeLines(previewFailureBlocker(error, repo.repoKey), io.stderr); return 1; }
  if (parsed.json) io.stdout(JSON.stringify(unresolved.length ? {...preview, unresolved} : preview, null, 2));
  else writeLines([...formatWorktreeReturnPreview(preview), ...unresolved.map(row => row.operation + " · " + row.action)], io.stdout);
  return 0;
}
