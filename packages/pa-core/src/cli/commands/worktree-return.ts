// PAP-433 P1: `worktree-return preview [--repo K] [--json]`, shared by cpa and ppa.
// Strictly read-only: no Treehouse return, no Git, ticket, registry or state writes.
import { queryReadonlyDeploymentStatuses } from "../../registry/index.js";
import { resolveRepoExecutionPath } from "../../repos.js";
import { TicketStore } from "../../tickets/store.js";
import { checkoutOwnersFrom, formatWorktreeReturnPreview, observeTreehousePool, previewWorktreeReturns, type PreviewInput } from "../../worktree-return/preview.js";
import { readGeneratedPathManifest, readWorktreeBindings } from "../../worktree-return/state.js";
import type { CliIo } from "../utils.js";
import { parseFlagPairs, printError } from "../utils.js";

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
  io.stdout("Read-only: nothing is returned, moved or recorded.");
  io.stdout("");
  io.stdout("Options:");
  io.stdout("  --repo K   Registered repository key (default: the repository of the current directory)");
  io.stdout("  --json     Print pa-worktree-return-preview/v1 JSON");
}

function defaultInput(repo: PreviewRepository): PreviewInput {
  return {
    ...repo,
    observePool: () => observeTreehousePool(repo.repoRoot),
    bindings: readWorktreeBindings(),
    manifest: readGeneratedPathManifest(repo.repoKey),
    ticketStatus: ticket => TicketStore.readSummary(repo.repoKey, ticket)?.status,
    owners: () => checkoutOwnersFrom(queryReadonlyDeploymentStatuses(true)),
  };
}

export function runWorktreeReturnCommand(argv: string[], io: Required<CliIo>, binaryName: string, host: WorktreeReturnPreviewHost = defaultHost): number {
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") { printHelp(io, binaryName); return 0; }
  if (subcommand !== "preview") {
    io.stderr(`Unknown worktree-return subcommand: ${subcommand}`);
    io.stderr("Available subcommands: preview");
    return 1;
  }
  if (rest.includes("--help") || rest.includes("-h")) { printHelp(io, binaryName); return 0; }
  const flags = parseFlagPairs(rest, new Set(["--repo", "--json"]), new Set(["--json"]));
  if ("error" in flags) return printError(flags.error, io);
  let repo: PreviewRepository;
  try { repo = host.resolveRepository(flags.values["--repo"]); }
  catch (error) {
    io.stderr("Worktree return preview did not run: the repository could not be identified.");
    io.stderr(error instanceof Error ? error.message : String(error));
    io.stderr("Next: pass --repo with a registered key (see 'repos list'). Nothing was changed.");
    return 1;
  }
  let preview;
  try { preview = previewWorktreeReturns(host.input(repo)); }
  catch (error) {
    io.stderr(`Worktree return preview for ${repo.repoKey} did not complete: the pool or worktree-return state could not be read.`);
    io.stderr(error instanceof Error ? error.message : String(error));
    io.stderr("Next: fix the reported cause and rerun the preview. Nothing was returned or changed.");
    return 1;
  }
  if (flags.booleans.has("--json")) io.stdout(JSON.stringify(preview, null, 2));
  else for (const line of formatWorktreeReturnPreview(preview)) io.stdout(line);
  return 0;
}
