// Daily AI usage report (PAP-404). This folder is self-contained: it imports only
// node:fs, node:os, node:path and its own files. The CLI and daily facts share these readers.

export type UsageRuntime = "pi" | "claudecode" | "codex" | "agy";

export const RUNTIME_LABEL: Record<UsageRuntime, string> = { claudecode: "Claude Code", pi: "Pi", codex: "Codex", agy: "Antigravity" };
export const SESSION_FLAG = { pi: "--pi-session-dir", claudecode: "--claude-projects-dir", codex: "--codex-session-dir", agy: "--agy-usage-file" } as const;

/** One model call, reduced to numbers, a local date and a bounded model name. */
export interface UsageEvent {
  runtime: UsageRuntime;
  /** Local calendar date (YYYY-MM-DD) in the report timezone. */
  date: string;
  model: string;
  input: number;
  output: number;
  cacheCreate: number;
  cacheRead: number;
  total: number;
  /** The saved record did not establish a total; `total` holds the known parts only. */
  totalIncomplete: boolean;
  /** USD estimate, or null when this call could not be priced. */
  usd: number | null;
  unpricedReason?: string;
}

export interface ReadLimits {
  maxFiles: number;
  maxTotalBytes: number;
  maxLineBytes: number;
}

export const DEFAULT_READ_LIMITS: ReadLimits = {
  maxFiles: 100_000,
  maxTotalBytes: 16 * 1024 ** 3,
  maxLineBytes: 64 * 1024 ** 2,
};

export type RootSource = "flag" | "env" | "default";

export interface RuntimeScan {
  runtime: UsageRuntime;
  rootSource: RootSource;
  /** Availability of the selected session directory or authorized metadata file. */
  rootState: "ok" | "missing" | "unreadable" | "unconfigured";
  events: UsageEvent[];
  filesRead: number;
  /** Lines that are not valid records, including oversize lines. */
  skippedLines: number;
  /** Files whose last line was cut off mid-record. */
  partialFiles: number;
  /** Files or folders that could not be opened or read. */
  unreadableFiles: number;
  /** Usage records that could not be counted safely (no timestamp, or no call identity). */
  uncountedRecords: number;
  limitHit: "files" | "bytes" | null;
  /** Links that point outside the sessions folder, or are broken; never read. */
  linksSkipped: number;
  /** Pi: copies proven by fork lineage and counted once. */
  forkCopies: number;
  /** Pi: identical records in unrelated files, set aside because a copy could not be proven. */
  ambiguousCopies: number;
  earliestDate: string | null;
  latestDate: string | null;
  webSearchRequests: number;
  webFetchRequests: number;
  /** Unpriced call counts by reason. */
  unpriced: Map<string, number>;
  /** Model names that are missing from the price table (bounded list). */
  unknownModels: Set<string>;
}

export interface ReportWindow {
  since: string;
  until: string;
  timezone: string;
}

export function emptyScan(runtime: UsageRuntime, rootSource: RootSource): RuntimeScan {
  return {
    runtime, rootSource, rootState: "ok", events: [], filesRead: 0, skippedLines: 0, partialFiles: 0, unreadableFiles: 0,
    uncountedRecords: 0, limitHit: null, linksSkipped: 0, forkCopies: 0, ambiguousCopies: 0, earliestDate: null, latestDate: null,
    webSearchRequests: 0, webFetchRequests: 0, unpriced: new Map(), unknownModels: new Set(),
  };
}

/** A runtime is incomplete when something saved could not be counted. */
export function isIncomplete(scan: RuntimeScan): boolean {
  return scan.skippedLines > 0 || scan.partialFiles > 0 || scan.unreadableFiles > 0 || scan.uncountedRecords > 0 || scan.limitHit !== null || scan.ambiguousCopies > 0;
}

const MODEL_NAME_LIMIT = 48;
const MODEL_ID = /^(?![a-z]:\/)[a-z0-9][a-z0-9._:+@-]*(?:\/[a-z0-9][a-z0-9._:+@-]*)*(?:\[[a-z0-9-]+\])?$/i;

/** Keep bounded model identifiers, not free text, absolute paths or relative path components. */
export function safeModelName(value: unknown): string {
  return typeof value === "string" && MODEL_ID.test(value) ? value.slice(0, MODEL_NAME_LIMIT) : "unattributed";
}

/** A token count: a non-negative safe integer, else null. */
export function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
