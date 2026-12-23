import type { BudgetReason } from "./budget.js";

export const ACTIVITY_SCHEMA_VERSION = "pa-daily-activity/v1";

export type ActivitySource = "registry" | "ticket" | "task" | "activity-log" | "file-time" | "git" | "delivery";

/** Finite facts only. A reason never carries a path, an identifier or source text. */
export type CoverageReason = BudgetReason
  | "registry-missing" | "registry-unsafe" | "registry-unreadable" | "registry-over-limit"
  | "registry-unstable" | "registry-index-missing" | "registry-busy"
  | "repositories-unavailable" | "repository-withheld"
  | "event-time-missing" | "end-time-unknown" | "run-project-unknown"
  | "source-missing" | "source-unsafe" | "source-unreadable" | "source-over-limit" | "source-changed"
  | "records-malformed" | "file-history-unknown" | "hosted-facts-unavailable" | "screening-unavailable"
  | "history-incomplete" | "linked-commit-missing"
  | "source-not-read" | "ticket-record-missing"
  | "run-attribution-unavailable" | "run-attribution-partial";

export interface SourceCoverage {
  source: ActivitySource;
  state: "complete" | "partial" | "unavailable";
  reasons: CoverageReason[];
  /** When this source was read. Never evidence of when an event happened. */
  readAt: string;
  /** Evidence after this instant is outside the observation. */
  cutoffAt: string;
}

export type ActivityCount =
  | { state: "known"; value: number }
  | { state: "partial"; value: number; reasons: CoverageReason[] }
  | { state: "unknown"; value: null; reasons: CoverageReason[] }
  /** The selected filter cannot be applied to this kind of record. */
  | { state: "inapplicable"; value: null; reasons: CoverageReason[] };

export type ActivityKind = "session-started" | "session-ended" | "session-settled" | "ticket-switched"
  | "ticket-changed" | "activity" | "commit" | "delivery";

export interface ActivityEvent {
  /** Stable across repeated reads. See activityKey. */
  key: string;
  source: ActivitySource;
  nativeId: string;
  /** Orders events within one source stream when their times are equal. */
  sourceOrder: number;
  kind: ActivityKind;
  /** The instant of the event, in UTC. Null when the source did not record it. */
  occurredAt: string | null;
  /** The earliest durable PA observation of this event. Null when not evidenced;
   * never filled from readAt, a file time or a page opening. */
  observedAt: string | null;
  confidence: "recorded" | "inferred";
  project: string;
  deploymentId?: string;
  ticketId?: string;
}

export interface ActivityObservation {
  schemaVersion: typeof ACTIVITY_SCHEMA_VERSION;
  date: string;
  timezone: string;
  cutoffAt: string;
  coverage: SourceCoverage[];
  events: ActivityEvent[];
}

export function activityKey(source: ActivitySource, nativeId: string): string {
  return `${source}:${encodeURIComponent(nativeId)}`;
}

/** Zero is a claim that nothing happened, so it needs complete evidence. */
export function countActivity(matches: number, coverage: readonly SourceCoverage[]): ActivityCount {
  if (coverage.length > 0 && coverage.every(source => source.state === "complete")) return { state: "known", value: matches };
  const reasons = [...new Set(coverage.flatMap(source => source.reasons))];
  return matches > 0 ? { state: "partial", value: matches, reasons } : { state: "unknown", value: null, reasons };
}

/** Collapses repeated observations of one native event, then orders by instant.
 * Equal instants keep their source order. Undated events come last. */
export function orderActivity<Event extends ActivityEvent>(events: readonly Event[]): Event[] {
  const unique = new Map<string, Event>();
  for (const event of events) {
    const { key, observedAt } = event;
    const known = unique.get(key);
    if (!known) unique.set(key, event);
    else if (observedAt !== null && (known.observedAt === null || Date.parse(observedAt) < Date.parse(known.observedAt))) {
      unique.set(key, { ...known, observedAt });
    }
  }
  const instant = (event: ActivityEvent) => event.occurredAt === null ? Number.MAX_VALUE : Date.parse(event.occurredAt);
  const text = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  return [...unique.values()].sort((a, b) => instant(a) - instant(b) || text(a.source, b.source)
    || a.sourceOrder - b.sourceOrder || text(a.nativeId, b.nativeId));
}
