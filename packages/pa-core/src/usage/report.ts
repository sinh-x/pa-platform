import { PRICE_AGE_WARNING_DAYS, UNPRICED } from "./prices.js";
import { isIncomplete, RUNTIME_LABEL, SESSION_FLAG, type ReportWindow, type RuntimeScan, type UsageEvent, type UsageRuntime } from "./types.js";

export interface UsageTotals {
  input: number;
  output: number;
  cacheCreate: number;
  cacheRead: number;
  total: number;
  usd: number;
  calls: number;
  pricedCalls: number;
  totalIncomplete: boolean;
}

export interface UsageRow extends UsageTotals { date: string; runtime: UsageRuntime; model: string }

export interface DailyUsage {
  rows: UsageRow[];
  days: Array<UsageTotals & { date: string }>;
  range: UsageTotals;
}

function emptyTotals(): UsageTotals {
  return { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, total: 0, usd: 0, calls: 0, pricedCalls: 0, totalIncomplete: false };
}

function add(target: UsageTotals, event: UsageEvent): void {
  target.input += event.input;
  target.output += event.output;
  target.cacheCreate += event.cacheCreate;
  target.cacheRead += event.cacheRead;
  target.total += event.total;
  target.calls += 1;
  if (event.usd !== null) { target.usd += event.usd; target.pricedCalls += 1; }
  if (event.totalIncomplete) target.totalIncomplete = true;
}

/** Rows per local date x runtime x model, with day and range totals. */
export function aggregateDaily(events: Iterable<UsageEvent>): DailyUsage {
  const rows = new Map<string, UsageRow>();
  const days = new Map<string, UsageTotals & { date: string }>();
  const range = emptyTotals();
  for (const event of events) {
    const key = `${event.date}\u0000${event.runtime}\u0000${event.model}`;
    let row = rows.get(key);
    if (!row) { row = { ...emptyTotals(), date: event.date, runtime: event.runtime, model: event.model }; rows.set(key, row); }
    let day = days.get(event.date);
    if (!day) { day = { ...emptyTotals(), date: event.date }; days.set(event.date, day); }
    add(row, event);
    add(day, event);
    add(range, event);
  }
  const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return {
    rows: [...rows.values()].sort((a, b) => order(a.date, b.date) || order(RUNTIME_LABEL[a.runtime], RUNTIME_LABEL[b.runtime]) || order(a.model, b.model)),
    days: [...days.values()].sort((a, b) => order(a.date, b.date)),
    range,
  };
}

function count(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function plural(value: number, one: string, many = `${one}s`): string {
  return `${count(value)} ${value === 1 ? one : many}`;
}

function usdAmount(value: number): string {
  if (value > 0 && value < 0.005) return "<$0.01";
  const [whole, cents] = value.toFixed(2).split(".");
  return `$${count(Number(whole))}.${cents}`;
}

/** Complete estimate, a partial one, or unavailable. Never $0 for calls that have no price. */
function usdCell(totals: UsageTotals): string {
  if (totals.calls === 0) return usdAmount(0);
  if (totals.pricedCalls === 0) return "unavailable";
  return totals.pricedCalls < totals.calls ? `${usdAmount(totals.usd)} (partial)` : usdAmount(totals.usd);
}

const HEADERS = ["Date", "Runtime", "Model", "Input", "Output", "Cache create", "Cache read", "Total", "USD (est.)"];
const LEFT_ALIGNED = 3;

function table(lines: string[][]): string[] {
  const widths = HEADERS.map((_, column) => Math.max(...lines.map((cells) => cells[column]!.length)));
  return lines.map((cells) => cells.map((cell, column) => (column < LEFT_ALIGNED ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!))).join("  ").trimEnd());
}

function numbers(totals: UsageTotals): string[] {
  return [count(totals.input), count(totals.output), count(totals.cacheCreate), count(totals.cacheRead), totals.totalIncomplete ? `${count(totals.total)} (incomplete)` : count(totals.total), usdCell(totals)];
}

function rootName(scan: RuntimeScan): string {
  const where = scan.rootSource === "flag" ? `given with ${SESSION_FLAG[scan.runtime]}` : scan.rootSource === "env" ? "set by the environment" : "default location";
  return `the ${RUNTIME_LABEL[scan.runtime]} sessions folder (${where})`;
}

function incompleteReasons(scan: RuntimeScan): string[] {
  const reasons: string[] = [];
  if (scan.skippedLines > 0) reasons.push(`${plural(scan.skippedLines, "unreadable line")} skipped`);
  if (scan.partialFiles > 0) reasons.push(`${plural(scan.partialFiles, "file")} with a cut-off last line`);
  if (scan.unreadableFiles > 0) reasons.push(`${plural(scan.unreadableFiles, "file or folder", "files or folders")} could not be read`);
  if (scan.runtime === "agy") {
    if (scan.uncountedRecords > 0) reasons.push(`${plural(scan.uncountedRecords, "unusable record or uncertain interval", "unusable records or uncertain intervals")} excluded`);
    if (scan.ambiguousCopies > 0) reasons.push(`${plural(scan.ambiguousCopies, "conflicting usage position")} found`);
  } else if (scan.runtime === "codex") {
    if (scan.uncountedRecords > 0) reasons.push(`${plural(scan.uncountedRecords, "unusable record or unmatched summary", "unusable records or unmatched summaries")} excluded`);
    if (scan.ambiguousCopies > 0) reasons.push(`${plural(scan.ambiguousCopies, "response with conflicting copies", "responses with conflicting copies")} excluded`);
  } else if (scan.uncountedRecords > 0) reasons.push(`${plural(scan.uncountedRecords, "usage record")} without a time or call id left out`);
  if (scan.runtime !== "codex" && scan.runtime !== "agy" && scan.ambiguousCopies > 0) reasons.push(`${plural(scan.ambiguousCopies, "possible duplicate entry", "possible duplicate entries")} set aside because a copy could not be proven`);
  if (scan.limitHit === "bytes") reasons.push("the read size limit was reached before the oldest files");
  if (scan.limitHit === "files") reasons.push("the file count limit was reached");
  return reasons;
}

function sourceLine(scan: RuntimeScan): string {
  const label = RUNTIME_LABEL[scan.runtime];
  if (scan.runtime === "agy" && scan.rootState !== "ok") {
    const cause = scan.rootState === "unconfigured" ? "no metadata file configured" : "the selected metadata file could not be read";
    return `Antigravity usage unavailable: ${cause}. Select authorized metadata with --agy-usage-file or PA_AGY_USAGE_FILE.`;
  }
  if (scan.rootState !== "ok") {
    const cause = scan.rootState === "missing" ? "was not found" : "could not be read";
    const option = SESSION_FLAG[scan.runtime];
    return `${label} sessions unavailable: ${rootName(scan)} ${cause}. This is not zero usage. Check the folder or pass ${option}.`;
  }
  const history = scan.earliestDate && scan.latestDate ? ` Saved history: ${scan.earliestDate} to ${scan.latestDate}.` : "";
  if (isIncomplete(scan)) {
    const reasons = incompleteReasons(scan).join("; ");
    if (scan.events.length === 0) return `${label} usage unavailable: nothing could be counted (${reasons}). This is not zero usage.${history}`;
    return `${label} usage incomplete: ${plural(scan.events.length, "call")} counted; ${reasons}. Totals cover readable entries only.${history}`;
  }
  if (scan.events.length === 0) return `${label}: no recorded usage in this date range.${history}`;
  return `${label}: ${plural(scan.events.length, "call")} counted.${history}`;
}

export interface ReportInput {
  window: ReportWindow;
  scans: RuntimeScan[];
  priceTableDate: string;
  priceTableAgeDays: number;
}

/** The whole report as plain lines. Pure: no reads, writes or probes. */
export function renderUsageReport(input: ReportInput): string[] {
  const { window, scans } = input;
  const usage = aggregateDaily(scans.flatMap((scan) => scan.events));
  const runtimes = new Set(scans.map((scan) => scan.runtime));
  const span = window.since === window.until ? window.since : `${window.since} to ${window.until}`;
  const sources = [
    ...(runtimes.has("pi") ? ["Pi from costs stored by Pi"] : []),
    ...(runtimes.has("claudecode") ? [`Claude Code at list prices dated ${input.priceTableDate}`] : []),
  ];
  const out: string[] = [
    `AI usage, ${span} (${window.timezone}).`,
    ...(sources.length ? [`USD is estimated: ${sources.join("; ")}. Not a charge or subscription cost.`] : []),
    ...(runtimes.has("agy") && usage.rows.some(row => row.runtime === "agy") ? ["Antigravity metadata reports total tokens only. Component totals exclude Antigravity."] : []),
    ...(runtimes.has("codex") ? ["Codex costs are unavailable. Codex input includes cached tokens and output includes reasoning tokens."] : []),
    "",
  ];
  if (usage.rows.length > 0) {
    const partial = scans.some((scan) => isIncomplete(scan) || scan.rootState !== "ok");
    const lines: string[][] = [HEADERS];
    for (const day of usage.days) {
      for (const row of usage.rows) {
        if (row.date !== day.date) continue;
        const cells = numbers(row);
        if (row.runtime === "agy") cells.splice(0, 4, "—", "—", "—", "—");
        lines.push([row.date, RUNTIME_LABEL[row.runtime], row.model, ...cells]);
      }
      if (usage.days.length > 1) lines.push([day.date, "Day total", "", ...numbers(day)]);
    }
    lines.push([partial ? "Range total (incomplete)" : "Range total", "", "", ...numbers(usage.range)]);
    // The total label spans the first columns so it does not widen the date column.
    const totalLabel = lines[lines.length - 1]![0]!;
    lines[lines.length - 1]![0] = "";
    const rendered = table(lines);
    rendered[rendered.length - 1] = totalLabel + rendered[rendered.length - 1]!.slice(totalLabel.length);
    out.push(...rendered, "");
  }
  out.push("Sources");
  for (const scan of scans) out.push(`  ${sourceLine(scan)}`);

  const notes: string[] = [];
  for (const scan of scans) {
    const label = RUNTIME_LABEL[scan.runtime];
    if (scan.rootState === "ok" && scan.earliestDate && window.since < scan.earliestDate) {
      notes.push(`${label} has no saved sessions before ${scan.earliestDate}. Earlier days are missing, not zero.`);
    }
    // Shown on every run that reads Claude Code (Sinh, PAP-404 trial 2026-12-12).
    if (scan.runtime === "claudecode" && scan.rootState === "ok") notes.push("Claude Code removes old transcripts after its cleanupPeriodDays setting (settings.json); raise it to keep a longer history.");
    const unpriced = [...scan.unpriced.entries()];
    if (unpriced.length > 0) {
      const callsUnpriced = unpriced.reduce((sum, [, n]) => sum + n, 0);
      const reasons = unpriced.map(([reason, n]) => `${count(n)} ${reason}${reason === UNPRICED.unknownModel && scan.unknownModels.size > 0 ? ` (${[...scan.unknownModels].join(", ")})` : ""}`).join("; ");
      notes.push(`${label}: ${plural(callsUnpriced, "call")} could not be priced (${reasons}). Their tokens are counted; USD totals are partial.`);
    }
    if (scan.webSearchRequests + scan.webFetchRequests > 0) notes.push(`${label} USD excludes server tool fees (${plural(scan.webSearchRequests, "web search request")}, ${plural(scan.webFetchRequests, "web fetch request")} recorded).`);
    if (scan.forkCopies > 0) notes.push(`${label}: ${plural(scan.forkCopies, "forked-session copy", "forked-session copies")} counted once.`);
    if (scan.linksSkipped > 0) notes.push(`${label}: ${plural(scan.linksSkipped, "link")} pointing outside the sessions folder, or broken, ${scan.linksSkipped === 1 ? "was" : "were"} not read.`);
  }
  if (usage.rows.some((row) => row.totalIncomplete)) notes.push("Totals marked (incomplete) include records that did not state every token count.");
  if (runtimes.has("claudecode") && input.priceTableAgeDays > PRICE_AGE_WARNING_DAYS) notes.push("Claude Code prices are older than 90 days; estimates may be out of date.");
  if (notes.length > 0) {
    out.push("", "Notes");
    for (const note of notes) out.push(`  - ${note}`);
  }
  return out;
}
