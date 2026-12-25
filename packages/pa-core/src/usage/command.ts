import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readAgyUsage } from "./agy.js";
import { BUNDLED_CLAUDE_PRICES, priceTableAgeDays, type PriceTable } from "./prices.js";
import { readClaudeCodeSessions, readCodexSessions, readPiSessions, type ReaderContext } from "./readers.js";
import { renderUsageReport } from "./report.js";
import { realUsageFs, type UsageFs } from "./scan.js";
import { DEFAULT_READ_LIMITS, RUNTIME_LABEL, SESSION_FLAG, type ReadLimits, type ReportWindow, type RootSource, type RuntimeScan, type UsageRuntime } from "./types.js";

export interface UsageIo { stdout: (text: string) => void; stderr: (text: string) => void }

/** Trusted embedding and test seams; never read from argv. */
export interface UsageCommandDeps {
  now?: Date;
  binaryName?: string;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  fs?: UsageFs;
  limits?: Partial<ReadLimits>;
  priceTable?: PriceTable;
  hostTimezone?: string;
}

const DEFAULT_DAYS = 7;
const VALUE_FLAGS = ["--since", "--until", "--timezone", "--runtime", ...Object.values(SESSION_FLAG)] as const;
type ValueFlag = typeof VALUE_FLAGS[number];

function helpLines(binary: string): string[] {
  return [
    `Usage: ${binary} usage daily [options]`,
    "",
    "Show daily model usage from saved Pi, Claude Code and Codex sessions and authorized Antigravity metadata.",
    "Includes tracked and direct sessions when the selected source identifies them. Reads local files only.",
    "",
    "Options:",
    "  --since <YYYY-MM-DD>          First day to include (default: 7 days ending at --until)",
    "  --until <YYYY-MM-DD>          Last day to include (default: today)",
    "  --timezone <IANA name>        Timezone that defines each day (default: this machine's)",
    "  --runtime <pi|claudecode|codex|agy|all> Which saved usage to read (default: all)",
    "  --agy-usage-file <file>       Authorized Antigravity usage metadata (default: $PA_AGY_USAGE_FILE)",
    "  --pi-session-dir <dir>        Pi sessions folder (default: $PI_CODING_AGENT_SESSION_DIR, else ~/.pi/agent/sessions)",
    "  --claude-projects-dir <dir>   Claude Code projects folder (default: $CLAUDE_CONFIG_DIR/projects, else ~/.claude/projects)",
    "  --codex-session-dir <dir>     Codex sessions folder (default: $CODEX_HOME/sessions, else ~/.codex/sessions)",
    "  -h, --help                    Show this help; reads no session file",
    "",
    "Columns: date, runtime, model, input, output, cache create, cache read, total tokens, USD (est.).",
    "USD is an estimate, not a charge or subscription cost. Pi uses stored costs.",
    "Claude Code uses bundled list prices. Codex and Antigravity costs are unavailable.",
    "Antigravity requires an explicit metadata file. No native history is searched.",
    "Unpriced calls make estimates partial. Missing days do not imply zero usage.",
  ];
}

/** Five-field diagnostic (docs/cli-message-standard.md C2) built from fixed text only. */
function diagnostic(headline: string, fields: { condition: string; source: string; reason: string; action: string; prerequisite: string; resume: string }): string {
  return [
    headline,
    "",
    `Condition: ${fields.condition}`,
    `Source: ${fields.source}`,
    `Reason: ${fields.reason}`,
    "Correction:",
    `  1. ${fields.action}`,
    "     Impact: read-only. Actor: operator or agent. New approval: not required.",
    `     Prerequisite: ${fields.prerequisite}`,
    `Resume Action: ${fields.resume}`,
  ].join("\n");
}

function optionProblem(binary: string, summary: string, reason: string, example: string): string {
  return diagnostic(`Usage report not started: ${summary}`, {
    condition: "The usage report did not start; no session file was read.",
    source: "Command option check.",
    reason,
    action: `Run the command again with corrected options, for example: ${example}`,
    prerequisite: `none. '${binary} usage --help' lists the options.`,
    resume: "Correct the option and run the command again; the options are checked again before anything is read.",
  });
}

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Local calendar date for an instant; cached per quarter hour, the finest UTC offset step. */
export function localDateFormatter(timezone: string): (timestampMs: number) => string {
  const format = new Intl.DateTimeFormat("en-US", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" });
  const cache = new Map<number, string>();
  const step = 900_000;
  return (timestampMs) => {
    const bucket = Math.floor(timestampMs / step);
    let date = cache.get(bucket);
    if (date === undefined) {
      const parts: Record<string, string> = {};
      for (const part of format.formatToParts(bucket * step)) parts[part.type] = part.value;
      date = `${parts["year"]}-${parts["month"]}-${parts["day"]}`;
      cache.set(bucket, date);
    }
    return date;
  };
}

interface ParsedOptions { window: ReportWindow; runtimes: UsageRuntime[]; flags: Partial<Record<ValueFlag, string>> }

function parseOptions(argv: string[], binary: string, now: Date, hostTimezone: string): ParsedOptions | { error: string } {
  const flags: Partial<Record<ValueFlag, string>> = {};
  const example = `${binary} usage daily --since 2026-12-01 --until 2026-12-07`;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const equals = arg.indexOf("=");
    const name = (equals === -1 ? arg : arg.slice(0, equals)) as ValueFlag;
    if (!VALUE_FLAGS.includes(name)) return { error: optionProblem(binary, "an option is not supported.", "The command line contains an option or word this command does not know.", example) };
    const value = equals === -1 ? argv[++index] : arg.slice(equals + 1);
    if (value === undefined || value.length === 0 || (equals === -1 && value.startsWith("--"))) return { error: optionProblem(binary, `${name} needs a value.`, `${name} was given without a value.`, example) };
    flags[name] = value;
  }
  const timezone = flags["--timezone"] ?? hostTimezone;
  try { new Intl.DateTimeFormat("en-US", { timeZone: timezone }); } catch {
    return { error: optionProblem(binary, "--timezone is not a known timezone.", "--timezone must be an IANA timezone name such as Asia/Ho_Chi_Minh or UTC.", `${binary} usage daily --timezone Asia/Ho_Chi_Minh`) };
  }
  for (const name of ["--since", "--until"] as const) {
    if (flags[name] !== undefined && !isCalendarDate(flags[name])) return { error: optionProblem(binary, `${name} is not a calendar date.`, `${name} must be a real date written as YYYY-MM-DD.`, example) };
  }
  const until = flags["--until"] ?? localDateFormatter(timezone)(now.getTime());
  const since = flags["--since"] ?? shiftDate(until, -(DEFAULT_DAYS - 1));
  if (since > until) return { error: optionProblem(binary, "--since is after --until.", "The first day of the range must not be later than the last day.", example) };
  const runtime = flags["--runtime"] ?? "all";
  if (runtime !== "pi" && runtime !== "claudecode" && runtime !== "codex" && runtime !== "agy" && runtime !== "all") return { error: optionProblem(binary, "--runtime is not one of pi, claudecode, codex, agy, all.", "--runtime selects which saved sessions to read and accepts only pi, claudecode, codex, agy or all.", `${binary} usage daily --runtime pi`) };
  return { window: { since, until, timezone }, runtimes: runtime === "all" ? ["claudecode", "pi", "codex", "agy"] : [runtime], flags };
}

function expandHome(path: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

/** Sessions folder for a runtime: the flag, then the runtime's own environment override, then its default. */
export function resolveSessionRoot(runtime: UsageRuntime, flag: string | undefined, env: Record<string, string | undefined>, home: string): { root: string; source: RootSource } {
  if (flag) return { root: resolve(expandHome(flag, home)), source: "flag" };
  if (runtime === "agy") {
    const file = env["PA_AGY_USAGE_FILE"];
    return file ? { root: resolve(expandHome(file, home)), source: "env" } : { root: "", source: "default" };
  }
  if (runtime === "pi") {
    if (env["PI_CODING_AGENT_SESSION_DIR"]) return { root: resolve(expandHome(env["PI_CODING_AGENT_SESSION_DIR"], home)), source: "env" };
    if (env["PI_CODING_AGENT_DIR"]) return { root: resolve(expandHome(env["PI_CODING_AGENT_DIR"], home), "sessions"), source: "env" };
    return { root: join(home, ".pi", "agent", "sessions"), source: "default" };
  }
  if (runtime === "codex") {
    if (env["CODEX_HOME"]) return { root: resolve(expandHome(env["CODEX_HOME"], home), "sessions"), source: "env" };
    return { root: join(home, ".codex", "sessions"), source: "default" };
  }
  if (env["CLAUDE_CONFIG_DIR"]) return { root: resolve(expandHome(env["CLAUDE_CONFIG_DIR"], home), "projects"), source: "env" };
  return { root: join(home, ".claude", "projects"), source: "default" };
}

/** `usage` command: read-only daily rollup of saved Pi, Claude Code and Codex model usage. */
export async function runUsageCommand(argv: string[], io: UsageIo, deps: UsageCommandDeps = {}): Promise<number> {
  const binary = deps.binaryName ?? "pa";
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h" || (subcommand === "daily" && (rest.includes("--help") || rest.includes("-h")))) {
    for (const line of helpLines(binary)) io.stdout(line);
    return 0;
  }
  if (subcommand !== "daily") {
    io.stderr(optionProblem(binary, "only the 'daily' report exists.", "The word after 'usage' is not a report this command provides.", `${binary} usage daily`));
    return 1;
  }
  const now = deps.now ?? new Date();
  const parsed = parseOptions(rest, binary, now, deps.hostTimezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  if ("error" in parsed) { io.stderr(parsed.error); return 1; }

  const { scans, prices } = collectDailyUsage(parsed.window, deps, parsed.runtimes, parsed.flags);
  return printDailyUsage(scans, prices, parsed.window, now, io);
}

export function collectDailyUsage(window: ReportWindow, deps: UsageCommandDeps = {}, runtimes: UsageRuntime[] = ["claudecode", "pi", "agy"], flags: ParsedOptions["flags"] = {}) {
  const env = deps.env ?? process.env;
  const home = deps.homeDir ?? homedir();
  const prices = deps.priceTable ?? BUNDLED_CLAUDE_PRICES;
  const base = {
    fs: deps.fs ?? realUsageFs,
    limits: { ...DEFAULT_READ_LIMITS, ...deps.limits },
    window,
    // A day starts at most 14 hours before the same UTC date; allow a wide margin.
    mtimeFloorMs: Date.parse(`${window.since}T00:00:00Z`) - 36 * 3_600_000,
    localDate: localDateFormatter(window.timezone),
  };
  const scans: RuntimeScan[] = runtimes.map((runtime) => {
    const { root, source } = resolveSessionRoot(runtime, flags[SESSION_FLAG[runtime]], env, home);
    const ctx: ReaderContext = { ...base, root, rootSource: source };
    if (runtime === "agy") return readAgyUsage(ctx);
    if (runtime === "codex") return readCodexSessions(ctx);
    return runtime === "pi" ? readPiSessions(ctx) : readClaudeCodeSessions(ctx, prices);
  });

  return { scans, prices };
}

function printDailyUsage(scans: RuntimeScan[], prices: PriceTable, window: ReportWindow, now: Date, io: UsageIo): number {
  if (scans.every((scan) => scan.rootState !== "ok")) {
    const agy = scans.find(scan => scan.runtime === "agy");
    if (agy) {
      const legacy = scans.filter(scan => scan.runtime !== "agy");
      const reason = agy.rootState === "unconfigured" ? "An Antigravity metadata file was not configured." : "The selected Antigravity metadata file could not be read.";
      io.stderr(diagnostic("Usage report unavailable: no selected usage source could be read.", {
        condition: "The report has no usage figures.",
        source: "Saved usage source check.",
        reason: reason + (legacy.length ? " The other selected sessions folders were also unavailable." : ""),
        action: "Select a readable, authorized Antigravity metadata file with --agy-usage-file." +
          (legacy.length ? ` For the other runtimes, check the folders or use ${legacy.map(scan => SESSION_FLAG[scan.runtime]).join(", ")}.` : ""),
        prerequisite: "the selected usage source exists and this user can read it.",
        resume: "Run the report again after a selected usage source becomes readable.",
      }));
      return 1;
    }
    const options = scans.map(scan => SESSION_FLAG[scan.runtime]).join(", ");
    io.stderr(diagnostic("Usage report unavailable: no selected sessions folder could be read.", {
      condition: "The usage report ran but found no readable sessions folder, so it has no figures. This is not zero usage.",
      source: "Sessions folder check.",
      reason: scans.map((scan) => `The ${RUNTIME_LABEL[scan.runtime]} sessions folder ${scan.rootState === "missing" ? "was not found" : "exists but could not be listed"}.`).join(" "),
      action: `Check the selected folders or specify their locations with ${options}.`,
      prerequisite: "the folder exists and this user can read it.",
      resume: "Run the command again once a sessions folder is readable; it reads the folders again.",
    }));
    return 1;
  }
  for (const line of renderUsageReport({ window, scans, priceTableDate: prices.effectiveDate, priceTableAgeDays: priceTableAgeDays(prices, now) })) io.stdout(line);
  return 0;
}
