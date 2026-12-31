import { getAiUsageDir } from "../paths.js";
import { formatBoundedFiveFieldDiagnostic } from "../repos.js";
import type { UsageIo } from "../usage/command.js";
import { parseReviewEvidenceJson } from "../validation/review-contract.js";
import { type CompactObservation, CompactStoreError, getVersion, inspectCompactDay, readCompactDay, withCompactWriter } from "./compact-store.js";
import { dayMs, dayStart, validDay } from "./model.js";

type Intent = "create" | "refresh-today" | "finalize-past" | "read-only";
interface Selection {
  version: "pa-facts-selection/v1";
  date: string;
  visitAt: string;
  operation: Intent;
  expectedVersion: string | null;
  requestId: string;
}

const operations: Intent[] = ["create", "refresh-today", "finalize-past", "read-only"];
const maxSelectionBytes = 4096;
// The listener expires *unused* selections at 60 seconds. Its private pipe
// can also carry an admitted visit that waited for the running job and up
// to seven queued dates, including process teardown and reconciliation.
const maxSelectionAge = 92 * 60_000;
const compactHelp = [
  "facts ensure --date YYYY-MM-DD --json   Gather and save the compact summary for an ICT date.",
  "Refresh today on every invocation. Gather missing past days and finalize early summaries once after midnight.",
  "facts status --date YYYY-MM-DD --json   Check a saved day without gathering or saving.",
  "facts ensure --date YYYY-MM-DD --json --reconcile-only",
  "After the prior writer has exited, check current storage durability without gathering or changing report contents.",
  "Compact summaries are stored in statistics/daily-facts/dashboard/ under the configured ai-usage folder.",
];
export const compactFactsHelp = compactHelp.join("\n");

function intent(date: string, visit: number, initial: CompactObservation): Intent {
  const end = dayStart(date) + dayMs;
  if (initial.state === "absent") return "create";
  if (visit < end) return "refresh-today";
  return Date.parse(initial.facts.observedAt) < end ? "finalize-past" : "read-only";
}

async function readSelection(input: AsyncIterable<Uint8Array | string>, date: string, now: number): Promise<Selection> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > maxSelectionBytes) throw new CompactStoreError("invalid");
    chunks.push(bytes);
  }
  const data = parseReviewEvidenceJson(Buffer.concat(chunks), "Daily Facts selection", maxSelectionBytes) as Selection;
  if (!data || Object.keys(data).sort().join(",") !== "date,expectedVersion,operation,requestId,version,visitAt" ||
      data.version !== "pa-facts-selection/v1" || data.date !== date || !operations.includes(data.operation) ||
      typeof data.requestId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(data.requestId) ||
      (data.expectedVersion !== null && (typeof data.expectedVersion !== "string" || !/^[0-9a-f]{64}$/.test(data.expectedVersion))) ||
      typeof data.visitAt !== "string") throw new CompactStoreError("invalid");
  visitInstant(data, now);
  return data;
}

function visitInstant(selection: Selection, now: number) {
  const visit = Date.parse(selection.visitAt);
  if (!Number.isFinite(visit) || new Date(visit).toISOString() !== selection.visitAt ||
      visit < dayStart(selection.date) || visit > now || now - visit > maxSelectionAge) throw new CompactStoreError("invalid");
  return visit;
}

const reasons = {
  invalid: "The date, options or selection could not be verified",
  unsupported: "This installation could not verify the required Linux storage operations",
  unsafe: "PA could not complete the required data checks or storage operations",
  unavailable: "Neither ticket nor deployment activity could be read for this date",
  busy: "Another PA operation holds a required Daily Facts or ticket-store lock",
  conflict: "The file, date, access or earlier source evidence changed before publication",
  unconfirmed: "The file may have changed, but PA could not confirm a durable save and its acknowledgement",
} as const;

export async function runCompactFactsCommand(
  command: "status" | "ensure", args: string[], io: UsageIo, clock: () => number, input: AsyncIterable<Uint8Array | string> = process.stdin,
): Promise<number> {
  let publishedHere = false;
  let requestValidated = false;
  let date: string | undefined;
  let json = false, reconcileOnly = false, selectionInput = false, invalid = false;
  const version = command === "status" ? "pa-facts-status/v1" : "pa-facts-ensure/v1";
  const reply = (state: object) => io.stdout(JSON.stringify({ version, ...(date ? { date } : {}), ...state }));
  try {
    for (let i = 0; i < args.length; i++) {
      const option = args[i];
      if (option === "--date" && date === undefined && args[i + 1] && !args[i + 1]!.startsWith("-")) date = args[++i];
      else if (option === "--json" && !json) json = true;
      else if (option === "--reconcile-only" && command === "ensure" && !reconcileOnly) reconcileOnly = true;
      else if (option === "--selection-stdin" && command === "ensure" && !selectionInput) selectionInput = true;
      else invalid = true;
    }
    const now = clock();
    if (!date || !validDay(date) || !Number.isFinite(now) || dayStart(date) > now) {
      date = undefined;
      throw new CompactStoreError("invalid");
    }
    if (!json || invalid || (reconcileOnly && selectionInput)) throw new CompactStoreError("invalid");
    requestValidated = !selectionInput;
    const selectedDate = date;
    if (command === "status") {
      const result = await inspectCompactDay(getAiUsageDir, selectedDate, now);
      reply({ state: result.state, ...(result.state === "observed" ? { observedAt: result.facts.observedAt } : {}) });
      return 0;
    }
    if (reconcileOnly) {
      const result = await withCompactWriter(getAiUsageDir, writer => writer.reconcile(selectedDate, clock()));
      reply({ outcome: result.state === "absent" ? "stable-absent" : "stable-present", saved: false,
        ...(result.state === "observed" ? { observedAt: result.facts.observedAt } : {}) });
      return 0;
    }
    // The immediate parent may be the PA launcher, which can outlive the
    // listener. This check only detects loss of that parent. A surviving
    // worker must still hold the writer lock and match the selected file.
    const parent = process.ppid;
    const deadline = performance.now() + 600_000;
    const checkParentAndDeadline = () => {
      if (selectionInput && (process.ppid !== parent || performance.now() >= deadline))
        throw new CompactStoreError("conflict");
    };
    const selection = selectionInput ? await readSelection(input, selectedDate, clock()) : undefined;
    requestValidated = true;
    const visit = selection ? visitInstant(selection, clock()) : now;
    const initial = readCompactDay(getAiUsageDir, selectedDate, clock());
    const operation = intent(selectedDate, visit, initial);
    const expected = getVersion(initial);
    const end = dayStart(selectedDate) + dayMs;
    const canReuseWinner = (result: CompactObservation) =>
      operation === "read-only" || (operation === "create" && visit >= end && result.state === "observed" &&
        Date.parse(result.facts.observedAt) >= end);
    if (selection && (selection.expectedVersion !== expected || operation !== selection.operation)) {
      if (selection.operation === "create" && selection.expectedVersion === null &&
          operation === "read-only" && initial.state === "observed") {
        reply({ outcome: "reused", saved: false, observedAt: initial.facts.observedAt });
        return 0;
      }
      throw new CompactStoreError("conflict");
    }
    if (operation === "read-only" && initial.state === "observed") {
      reply({ outcome: "reused", saved: false, observedAt: initial.facts.observedAt });
      return 0;
    }
    const result = await withCompactWriter(getAiUsageDir, async writer => {
      if (selection) visitInstant(selection, clock());
      const current = writer.read(selectedDate, clock());
      if (getVersion(current) !== expected) {
        if (canReuseWinner(current) && current.state === "observed")
          return { outcome: "reused", saved: false, observedAt: current.facts.observedAt };
        throw new CompactStoreError("conflict");
      }
      const reconciled = writer.reconcile(selectedDate, clock(), expected);
      const { gatherCompactFacts } = await import("./compact-collection.js");
      const gathered = await gatherCompactFacts(selectedDate, () => {
        const cutoff = clock();
        if (visit < end && cutoff >= end) throw new CompactStoreError("conflict");
        return cutoff;
      }, reconciled.state === "observed" ? reconciled.facts : undefined);
      if (!gathered.priorPreserved || !gathered.precedingUnchanged()) throw new CompactStoreError("conflict");
      if (gathered.facts.coverage.tickets === "unavailable" && gathered.facts.coverage.deployments === "unavailable")
        throw new CompactStoreError("unavailable");
      const published = writer.publish(selectedDate, clock(), expected, gathered.facts, () => {
        if (!gathered.accessUnchanged() || !gathered.precedingUnchanged() || clock() < Date.parse(gathered.facts.observedAt))
          throw new CompactStoreError("conflict");
        checkParentAndDeadline();
      });
      publishedHere = true;
      const outcome = operation === "create" ? "created" : "refreshed";
      return {
        outcome, saved: true, observedAt: published.facts.observedAt,
        ...(selection ? { publication: { requestId: selection.requestId, operation, version: published.version } } : {}),
      };
    });
    reply(result);
    return 0;
  } catch (error) {
    let reason: keyof typeof reasons = "unsafe";
    try {
      if (error instanceof CompactStoreError && Object.hasOwn(reasons, error.reason)) reason = error.reason;
      else if (error instanceof Error && error.name === "ReviewContractError") reason = "invalid";
    } catch { /* hostile diagnostics do not enter either stream */ }
    if (publishedHere) reason = "unconfirmed";
    const uncertain = reason === "unconfirmed";
    const syntax = reason === "invalid" && !requestValidated;
    const headline = uncertain ? "PA could not confirm the Daily Facts save" :
      syntax ? "PA rejected the Daily Facts request" :
      command === "status" ? "PA could not verify the Daily Facts status" : "PA could not complete the Daily Facts operation";
    const condition = syntax ? "PA could not validate the request" :
      uncertain ? "The earlier save remains unconfirmed" :
      command === "status" ? "No verified status is available" : "The requested operation did not complete";
    const check = requestValidated && reason === "invalid"
      ? "Ask the PA owner with read access to inspect the date and saved summary without editing it (no new approval)"
      : date && !syntax
      ? `An operator with read access can run pa facts status --date ${date} --json (read-only, no new approval)`
      : "Check pa facts --help (read-only, no approval). Supply --date YYYY-MM-DD and --json exactly once";
    const recovery = date && uncertain
      ? `. Once the prior writer exits, an operator with write access can run pa facts ensure --date ${date} --json --reconcile-only (sync only, no new approval)`
      : "";
    io.stderr(headline + ".\n" + formatBoundedFiveFieldDiagnostic({
      condition, source: "PA Daily Facts", reason: requestValidated && reason === "invalid"
        ? "The saved summary or the date could not be verified" : reasons[reason],
      correction: check + recovery,
      resumeAction: uncertain
        ? "Without write access, ask the PA owner. Leave the file in place if the writer may still be active or the check fails. Keep the earlier save unconfirmed. Retry only after confirming writer exit and current storage"
        : syntax ? "Correct the date and options before retrying. For a dashboard request, select the date again"
        : reason === "invalid" ? "Retry once the PA owner confirms the date and saved summary are valid"
        : reason === "busy" ? "Wait for the other PA operation to finish before retrying"
        : "Inspect the date and storage before retrying",
    }, 2000 - headline.length - 2));
    reply(command === "status" ? { state: reason, reason } : { outcome: reason, saved: false, reason });
    return 1;
  }
}
