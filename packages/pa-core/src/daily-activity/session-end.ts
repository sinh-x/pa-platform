import { sourceTime } from "./line-reader.js";
import type { RegistryEventRow } from "./registry-read.js";

type TerminalFields = Pick<RegistryEventRow, "event" | "timestamp" | "status" | "summary" | "error" | "exit_code" | "fallback">;

export type SessionEnd =
  /** A launcher saw its process end. Only this places a run in a day by its end. */
  | { kind: "exit"; occurredAt: string | null; cause: "completed" | "failed" | "signal" | "no-completion-note" }
  /** PA settled the record later. The time says when PA did that, not when work stopped. */
  | { kind: "administrative"; settledAt: string | null; by: "registry-sweep" | "registry-clean" | "stale-pid" | "supervisor-recovery" | "codex-recovery" }
  /** The record does not say who wrote it. Show the end as unknown, with a gap. */
  | { kind: "unknown"; recordedAt: string | null };

type Administrative = Extract<SessionEnd, { kind: "administrative" }>["by"];

// Text written by the PA commands that settle records. The registry has no typed
// origin, so each marker counts only with the exact fields its writer sets.
const SWEEP = "Resolved by pa registry sweep (fallback)";
const CLEAN = "Marked as dead by registry clean";
const OBSERVER_CRASHES: readonly [RegExp, Administrative][] = [
  [/^status wait detected stale pid \d+$/, "stale-pid"],
  [/^Pi supervisor pid \d+ exited before finalizing child pid (?:\d+|unknown); /, "supervisor-recovery"],
  [/^Pi supervisor finalization exceeded \d+ms after child pid \d+ exited$/, "supervisor-recovery"],
  [/^Codex launcher abandoned before settlement\. Reconciled by the PA owner\.$/, "codex-recovery"],
];
const NO_NOTE_FALLBACK = /^(?:Session ended without a completion record|Deployment ended without an agent completion marker)\. [A-Z]{2,5} recorded a partial outcome\.$/;
const NO_NOTE_PI = "ppa foreground session exited without a staged completion payload";

/** Classify one registry event. Returns null when it is not a terminal event. */
export function classifySessionEnd(row: TerminalFields): SessionEnd | null {
  if (row.event !== "completed" && row.event !== "crashed") return null;
  const time = sourceTime(row.timestamp), at = time === undefined ? null : new Date(time).toISOString();
  const unknown: SessionEnd = { kind: "unknown", recordedAt: at };
  const exit = (cause: Extract<SessionEnd, { kind: "exit" }>["cause"]): SessionEnd => ({ kind: "exit", occurredAt: at, cause });
  const settled = (by: Administrative): SessionEnd => ({ kind: "administrative", settledAt: at, by });
  const fallback = Boolean(row.fallback);
  const { status, summary, error, exit_code: code } = row;

  if (summary === SWEEP) return row.event === "completed" && status === "partial" && fallback && code === null && !error ? settled("registry-sweep") : unknown;
  if (summary === CLEAN) return row.event === "crashed" && code === -1 && !fallback && !error ? settled("registry-clean") : unknown;
  const observer = OBSERVER_CRASHES.find(([marker]) => marker.test(summary ?? "") || marker.test(error ?? ""));
  if (observer) return row.event === "crashed" && code === -1 && !fallback && summary === error ? settled(observer[1]) : unknown;

  // Launchers always record the exit code they saw. Settlements use -1 or none.
  if (code === null || code < 0) return unknown;
  if (row.event === "crashed") {
    if (code === 0 || fallback || status !== null || !error || (summary !== null && summary !== error)) return unknown;
    return exit(/ was stopped by SIG[A-Z0-9]+$/.test(error) ? "signal" : "failed");
  }
  // A fallback flag alone does not identify the writer. The launcher's own text does.
  if (fallback) return status === "partial" && code === 0 && NO_NOTE_FALLBACK.test(summary ?? "") ? exit("no-completion-note") : unknown;
  if (status === "failed") return code > 0 ? exit("failed") : unknown;
  if ((status !== "success" && status !== "partial") || code !== 0) return unknown;
  return exit(summary === NO_NOTE_PI ? "no-completion-note" : "completed");
}
