// `delegate` and `builder-writer` (PAP-406): the shell surface of the Builder
// Manager operations. Pi exposes the same operations as in-session tools.
import { BUILDER_WRITER_ACTIONS, runBuilderWriter, type BuilderWriterAction } from "../../operations/builder-writer.js";
import { delegateImplement } from "../../operations/delegate.js";
import type { RuntimeName } from "../../types.js";
import type { CliIo } from "../utils.js";
import { parseFlagPairs, printError } from "../utils.js";

/** What the calling runtime's profile declares; supplied by ppa or cpa, never by argv. */
export interface BuilderCliCapabilities {
  readonly headlessSupported?: (runtime: RuntimeName | undefined) => boolean;
  readonly managerWriteSupported?: boolean;
  readonly managerWriteUnsupportedReason?: string;
}

function printDelegateHelp(io: Required<CliIo>, binary: string): void {
  io.stdout(`Usage: ${binary} delegate [options]`);
  io.stdout("");
  io.stdout("From inside a running Builder Manager session: print the command that starts");
  io.stdout("the child Implement session for the Manager's ticket. Nothing is started.");
  io.stdout("");
  io.stdout("Options:");
  io.stdout("  --runtime <pi|claudecode>  Child runtime (tracked: Manager's runtime; managed: team's default)");
  io.stdout("  --objective <text>         Tracked child objective (1–1024 characters, no control characters)");
  io.stdout("  --headless                 Tracked: print the background form, which you run yourself; it returns at once");
  io.stdout("  --json                     Output as JSON");
}

export function runDelegateCommand(argv: string[], io: Required<CliIo>, binary: string, capabilities: BuilderCliCapabilities = {}): number {
  if (argv.includes("--help") || argv.includes("-h")) { printDelegateHelp(io, binary); return 0; }
  const parsed = parseFlagPairs(argv, new Set(["--runtime", "--objective", "--headless", "--json"]), new Set(["--headless", "--json"]));
  if ("error" in parsed) return printError(parsed.error, io);
  const result = delegateImplement({ objective: parsed.values["--objective"], runtime: parsed.values["--runtime"], headless: parsed.booleans.has("--headless"), headlessSupported: capabilities.headlessSupported });
  io.stdout(parsed.booleans.has("--json") ? JSON.stringify(result, null, 2) : result.message);
  return 0;
}

function printWriterHelp(io: Required<CliIo>, binary: string): void {
  io.stdout(`Usage: ${binary} builder-writer <claim|release|status> [--json]`);
  io.stdout("");
  io.stdout("From inside a running Builder Manager session: take, give back or inspect the");
  io.stdout("single-writer lease of the ticket checkout.");
  io.stdout("");
  io.stdout("  claim    Take the lease. The Manager may then write only inside the ticket checkout.");
  io.stdout("  release  Give the lease back. An Implement session can start again.");
  io.stdout("  status   Show who is writing in the ticket checkout. Changes nothing.");
}

export function runBuilderWriterCommand(argv: string[], io: Required<CliIo>, binary: string, capabilities: BuilderCliCapabilities = {}): number {
  const [action, ...rest] = argv;
  if (!action || action === "--help" || action === "-h" || rest.includes("--help") || rest.includes("-h")) { printWriterHelp(io, binary); return action ? 0 : 1; }
  if (!BUILDER_WRITER_ACTIONS.includes(action as BuilderWriterAction)) return printError(`Unknown builder-writer action: ${action}. Use claim, release or status.`, io);
  const parsed = parseFlagPairs(rest, new Set(["--json"]), new Set(["--json"]));
  if ("error" in parsed) return printError(parsed.error, io);
  const result = runBuilderWriter(action as BuilderWriterAction, { managerWriteSupported: capabilities.managerWriteSupported, unsupportedReason: capabilities.managerWriteUnsupportedReason });
  io.stdout(parsed.booleans.has("--json") ? JSON.stringify(result, null, 2) : result.message);
  return 0;
}
