import assert from "node:assert/strict";
import { test } from "node:test";
import type { RegistryEvent } from "@pa-platform/pa-core";
import { foregroundTerminalPublicationDiagnostic, publishForegroundTerminal } from "../foreground-terminal-publication.js";

const partial: RegistryEvent = Object.freeze({ deployment_id: "d-391001", team: "rogue-one", event: "completed", status: "partial", exit_code: 0, timestamp: "2026-12-08T00:00:00.000Z" });
const busy = Object.assign(new Error("fixture busy"), { code: "SQLITE_BUSY" });

test("foreground terminal publication retries the original event once on SQLite writer contention", async () => {
  const attempts: RegistryEvent[] = [], delays: number[] = [];
  const recorded = await publishForegroundTerminal(partial, event => {
    attempts.push(event);
    if (attempts.length === 1) throw busy;
    return { event, retainedExisting: false };
  }, async ms => { delays.push(ms); });
  assert.equal(recorded, partial);
  assert.deepEqual(attempts, [partial, partial]);
  assert.deepEqual(delays, [100]);
});

test("persistent contention stops after two attempts; uncertain faults do not replay", async () => {
  for (const [failure, expectedAttempts] of [[busy, 2], [new Error("SQLITE_BUSY"), 1], [Object.assign(new Error("fixture I/O"), { code: "SQLITE_IOERR" }), 1]] as const) {
    let attempts = 0;
    await assert.rejects(publishForegroundTerminal(partial, () => { attempts++; throw failure; }, async () => {}), error => error === failure);
    assert.equal(attempts, expectedAttempts);
  }
});

test("terminal publication diagnostics preserve uncertainty and the existing outcome", () => {
  for (const stage of ["registry", "local-closeout"] as const) {
    const text = foregroundTerminalPublicationDiagnostic(stage);
    for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(text.split(`\n${label}:`).length, 2);
    assert.ok(text.length <= 2000);
    assert.match(text, /Impact: read-only.*Actor: operator.*New approval: not required for inspection.*Prerequisite:/);
    assert.match(text, /Ticket writes and checkout return still require their own admission checks/);
    assert.doesNotMatch(text, /\x1b|\.\.\./);
  }
  assert.match(foregroundTerminalPublicationDiagnostic("registry"), /registry may still show running/);
  assert.match(foregroundTerminalPublicationDiagnostic("local-closeout"), /registry result is preserved/i);
});
