import { setTimeout as delay } from "node:timers/promises";
import { formatBoundedFiveFieldDiagnostic, reconcileTerminalRegistryEvent, type RegistryEvent } from "@pa-platform/pa-core";

const BUSY_RETRY_DELAY_MS = 100;

/** The original launcher already decided what it can report. Retry the exact
 * event once for a known SQLite writer conflict; never retry uncertain I/O or
 * create a different event in response to a publication error. */
export async function publishForegroundTerminal(
  event: RegistryEvent,
  publish = reconcileTerminalRegistryEvent,
  wait: (ms: number) => Promise<unknown> = delay,
): Promise<RegistryEvent> {
  try { return publish(event).event; }
  catch (error) {
    let busy = false;
    try { busy = Object.getOwnPropertyDescriptor(error, "code")?.value === "SQLITE_BUSY"; }
    catch { /* Unknown errors are not retryable. */ }
    if (!busy) throw error;
  }
  await wait(BUSY_RETRY_DELAY_MS);
  return publish(event).event;
}

export function foregroundTerminalPublicationDiagnostic(stage: "registry" | "local-closeout"): string {
  const registry = stage === "registry";
  const headline = registry
    ? "Pi terminal registry outcome could not be confirmed.\n"
    : "Pi terminal registry outcome is recorded; local closeout did not finish.\n";
  return headline + formatBoundedFiveFieldDiagnostic({
    condition: registry ? "The foreground launcher received a runtime result but could not confirm its terminal registry write" : "The terminal record was confirmed before local closeout stopped",
    source: registry ? "Original foreground Pi launcher, deployment registry writer" : "Original foreground Pi launcher, local deployment records",
    reason: registry ? "The publication attempt did not return a confirmed result. The registry may still show running; custody is not settled by this diagnostic" : "The registry result is preserved. The local status or completion record may be incomplete; this is not a new deployment failure in the registry",
    correction: "Ask the Pi runtime operator to inspect the same deployment and existing records. Impact: read-only. Actor: operator. New approval: not required for inspection. Prerequisite: preserve the original records; repairs need separate authority",
    resumeAction: "Continue only after the owning service verifies the recorded outcome and any incomplete closeout. Ticket writes and checkout return still require their own admission checks",
  }, 2000 - headline.length).replace(/\. (Source|Reason|Correction|Resume Action): /g, ".\n$1: ");
}
