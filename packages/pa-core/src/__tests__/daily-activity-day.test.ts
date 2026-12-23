import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runCoreCommand } from "../cli/core-command.js";
import { inLocalDay, localTime, resolveLocalDay } from "../daily-activity/local-day.js";
import { activityKey, countActivity, orderActivity, type ActivityEvent, type SourceCoverage } from "../daily-activity/model.js";
import { ActivityBudget } from "../daily-activity/budget.js";
import { readRegistryDay, type RegistryEventRow } from "../daily-activity/registry-read.js";
import { classifySessionEnd } from "../daily-activity/session-end.js";
import { finalizeTrackedSession } from "../deploy/tracked-run.js";
import { getDb } from "../registry/index.js";
import { activityFixture, ZONE } from "./daily-activity-fixture.js";

const HOUR = 3_600_000;
const LATER = new Date("2027-01-15T00:00:00Z");
function day(date: string, timezone: string, now = LATER) {
  const result = resolveLocalDay({ date, timezone, now });
  assert.ok(result.ok, result.ok ? "" : result.reason);
  return result.day;
}
function problem(date: string, timezone: string | undefined, now = LATER) {
  const result = resolveLocalDay({ date, timezone, now });
  return result.ok ? "accepted" : result.reason;
}
/** Run the same assertions under different host zones. Node applies TZ changes at once. */
function onHosts(run: () => void) {
  const before = process.env["TZ"];
  try {
    for (const host of ["UTC", "America/Los_Angeles", "Pacific/Kiritimati"]) {
      process.env["TZ"] = host;
      assert.equal(new Intl.DateTimeFormat().resolvedOptions().timeZone, host);
      run();
    }
  } finally { if (before === undefined) delete process.env["TZ"]; else process.env["TZ"] = before; }
}

test("a day starts at local midnight and ends before the next, on any host", () => onHosts(() => {
  for (const zone of [ZONE, "Asia/Saigon"]) {
    const selected = day("2026-12-22", zone);
    const starts = ["2026-12-21T23:59:59+07:00", "2026-12-22T00:00:00+07:00", "2026-12-22T06:13:00+07:00", "2026-12-23T00:00:00+07:00"];
    assert.deepEqual(starts.map(at => inLocalDay(selected, Date.parse(at))), [false, true, true, false]);
    assert.equal(inLocalDay(selected, Date.parse("2026-12-22T23:59:59.999+07:00")), true);
  }
}));

test("zones and dates are checked without falling back to the host", () => onHosts(() => {
  assert.equal(problem("2026-12-22", undefined), "zone-missing");
  assert.equal(problem("2026-12-22", ""), "zone-missing");
  for (const zone of ["Mars/Base", "+07:00", "local"]) assert.equal(problem("2026-12-22", zone), "zone-invalid", zone);
  for (const date of ["2026-02-30", "2026-13-01", "22-12-2026", "2026-12-22T00:00", "today", ""]) assert.equal(problem(date, ZONE), "date-malformed", date);
  // 23 Dec has begun in Vietnam but not yet in UTC.
  const now = new Date("2026-12-22T18:00:00Z");
  assert.equal(problem("2026-12-23", ZONE, now), "accepted");
  assert.equal(problem("2026-12-23", "UTC", now), "date-future");
  assert.equal(problem("2026-12-24", ZONE, now), "date-future");
}));

test("today stops at the observation, an elapsed day at the next midnight", () => {
  const now = new Date("2026-12-22T05:00:00Z");
  const today = day("2026-12-22", ZONE, now);
  assert.equal(today.until, now.getTime());
  assert.equal(inLocalDay(today, now.getTime() - 1), true);
  assert.equal(inLocalDay(today, now.getTime() + 1), false);
  const elapsed = day("2026-12-21", ZONE, now);
  assert.equal(new Date(elapsed.until).toISOString(), "2026-12-21T17:00:00.000Z");
});

test("clock changes give 23 and 25 hour days, and repeated times keep their offsets", () => onHosts(() => {
  const zone = "America/New_York";
  const spring = day("2026-03-08", zone), autumn = day("2026-11-01", zone);
  assert.deepEqual([(spring.end - spring.start) / HOUR, (autumn.end - autumn.start) / HOUR], [23, 25]);
  const first = Date.parse("2026-11-01T01:30:00-04:00"), second = Date.parse("2026-11-01T01:30:00-05:00");
  assert.deepEqual([first, second].map(at => localTime(at, zone)), [
    { date: "2026-11-01", time: "01:30:00", offset: "-04:00" }, { date: "2026-11-01", time: "01:30:00", offset: "-05:00" }]);
  assert.equal(second - first, HOUR);
  const ordered = orderActivity([event("b", second), event("a", first), event("b", second)]);
  assert.deepEqual(ordered.map(item => item.nativeId), ["a", "b"]);
  assert.ok(ordered.every(item => inLocalDay(autumn, Date.parse(item.occurredAt!))));
}));

test("a skipped date is rejected and its neighbours still meet", () => {
  assert.equal(problem("2011-12-30", "Pacific/Apia"), "date-skipped");
  const before = day("2011-12-29", "Pacific/Apia"), after = day("2011-12-31", "Pacific/Apia");
  assert.equal(before.end, after.start);
  assert.equal((before.end - before.start) / HOUR, 24);
  // Observed before the jump, the same date is still ahead.
  assert.equal(problem("2011-12-30", "Pacific/Apia", new Date("2011-12-29T00:00:00Z")), "date-future");
});

test("a date can begin after midnight when the clock jumps over it", () => {
  const start = day("2018-11-04", "America/Sao_Paulo").start;
  assert.deepEqual(localTime(start, "America/Sao_Paulo"), { date: "2018-11-04", time: "01:00:00", offset: "-02:00" });
  assert.equal(localTime(start - 1, "America/Sao_Paulo").date, "2018-11-03");
  assert.equal(day("2018-11-03", "America/Sao_Paulo").end, start);
});

function event(nativeId: string, at: number | null, fields: Partial<ActivityEvent> = {}): ActivityEvent {
  return { key: activityKey(fields.source ?? "registry", nativeId), source: "registry", nativeId, sourceOrder: 0, kind: "activity",
    occurredAt: at === null ? null : new Date(at).toISOString(), observedAt: null, confidence: "recorded", project: "alpha", ...fields };
}

test("same-second events stay separate and ordered, whatever the input order", () => {
  const at = Date.parse("2026-12-22T03:00:00Z");
  const events = [event("undated", null), event("10", at, { sourceOrder: 10 }), event("9", at, { sourceOrder: 9 }),
    event("x", at, { source: "ticket", sourceOrder: 1 }), event("early", at - 1, { source: "ticket", sourceOrder: 5 })];
  const expected = ["early", "9", "10", "x", "undated"];
  assert.deepEqual(orderActivity(events).map(item => item.nativeId), expected);
  assert.deepEqual(orderActivity([...events].reverse()).map(item => item.nativeId), expected);
});

test("a repeated observation keeps one event with its earliest recorded observation", () => {
  const seen = (observedAt: string | null) => event("1", 0, { observedAt });
  const [kept, ...rest] = orderActivity([seen(null), seen("2026-12-22T05:00:00Z"), seen("2026-12-22T06:00:00+07:00")]);
  assert.equal(rest.length, 0);
  assert.equal(kept!.observedAt, "2026-12-22T06:00:00+07:00");
  assert.equal(orderActivity([seen(null), seen(null)])[0]!.observedAt, null);
});

test("zero needs complete evidence", () => {
  const coverage = (state: SourceCoverage["state"], ...reasons: SourceCoverage["reasons"]): SourceCoverage => ({ source: "registry", state, reasons, readAt: "", cutoffAt: "" });
  assert.deepEqual(countActivity(0, [coverage("complete")]), { state: "known", value: 0 });
  assert.deepEqual(countActivity(0, [coverage("complete"), coverage("unavailable", "registry-busy")]), { state: "unknown", value: null, reasons: ["registry-busy"] });
  assert.deepEqual(countActivity(2, [coverage("partial", "event-time-missing")]), { state: "partial", value: 2, reasons: ["event-time-missing"] });
  assert.equal(countActivity(0, []).value, null);
});

const terminal = (fields: Partial<RegistryEventRow>): Parameters<typeof classifySessionEnd>[0] =>
  ({ event: "completed", timestamp: "2026-12-16T08:58:00Z", status: null, summary: null, error: null, exit_code: null, fallback: 0, ...fields });
const crash = (text: string, code: number, both = true) => terminal({ event: "crashed", error: text, summary: both ? text : null, exit_code: code });

test("only actual exits place a run in a day by its end", async t => {
  const fixture = activityFixture(t);
  const began = "2026-12-06T02:00:00Z", signalAt = "2026-12-16T08:07:07.000Z";
  // Settle real records with the real commands and launcher, so a changed marker fails here.
  const quiet = { stdout: () => undefined, stderr: () => undefined };
  const command = async (...argv: string[]) => assert.equal(await runCoreCommand(argv, { binaryName: "cpa", io: quiet }), 0, argv.join(" "));
  fixture.event("d-00000a", "started", began, { runtime: "claudecode" });
  await command("registry", "sweep", "--fix");
  fixture.event("d-00000b", "started", began, { runtime: "claudecode" });
  await command("registry", "clean", "--mark-dead");
  fixture.event("d-00000c", "started", began, { runtime: "claudecode" });
  fixture.event("d-00000c", "pid", began, { pid: 2_147_483_600 });
  await runCoreCommand(["status", "d-00000c", "--wait"], { binaryName: "cpa", io: quiet });
  const finish = (id: string, extra: { exitCode: number; signal?: string }) => {
    fixture.event(id, "started", began, { runtime: "claudecode" });
    finalizeTrackedSession({ deploymentId: id, team: "builder", deployDir: fixture.root, cli: "cpa", label: "Claude Code", ...extra });
  };
  finish("d-00000d", { exitCode: 130, signal: "SIGINT" });
  finish("d-00000e", { exitCode: 0 });
  getDb().prepare("UPDATE registry_events SET timestamp = ? WHERE event IN ('completed', 'crashed')").run(signalAt);
  getDb().prepare("UPDATE deployments SET completed_at = ?").run(signalAt);

  const selected = day("2026-12-16", ZONE);
  const result = readRegistryDay(selected, new ActivityBudget());
  assert.equal(result.coverage.state, "complete");
  const ends = new Map(result.events.flatMap(row => { const end = classifySessionEnd(row); return end ? [[row.deployment_id, end] as const] : []; }));
  assert.deepEqual(ends.get("d-00000a"), { kind: "administrative", settledAt: signalAt, by: "registry-sweep" });
  assert.deepEqual(ends.get("d-00000b"), { kind: "administrative", settledAt: signalAt, by: "registry-clean" });
  assert.deepEqual(ends.get("d-00000c"), { kind: "administrative", settledAt: signalAt, by: "stale-pid" });
  const members = [...ends].filter(([, end]) => end.kind === "exit" && inLocalDay(selected, Date.parse(end.occurredAt!)));
  assert.deepEqual(members, [
    ["d-00000d", { kind: "exit", occurredAt: signalAt, cause: "signal" }],
    ["d-00000e", { kind: "exit", occurredAt: signalAt, cause: "no-completion-note" }],
  ]);
});

test("recovery markers that need a dead supervisor are administrative", () => {
  const by = (row: Parameters<typeof classifySessionEnd>[0]) => { const end = classifySessionEnd(row); return end?.kind === "administrative" ? end.by : end?.kind; };
  assert.equal(by(crash("Pi supervisor pid 12 exited before finalizing child pid 34; orphan cleanup verified: process group already absent", -1)), "supervisor-recovery");
  assert.equal(by(crash("Pi supervisor pid 12 exited before finalizing child pid unknown; stopped", -1)), "supervisor-recovery");
  assert.equal(by(crash("Pi supervisor finalization exceeded 30000ms after child pid 34 exited", -1)), "supervisor-recovery");
  assert.equal(by(crash("Codex launcher abandoned before settlement. Reconciled by the PA owner.", -1)), "codex-recovery");
  // These writers live in other modules. Fail here if their text changes.
  const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.match(source("../cli/commands/status.ts"), /`Pi supervisor pid \$\{[^}]+\} exited before finalizing child pid \$\{[^}]+\}; /);
  assert.match(source("../cli/commands/status.ts"), /`Pi supervisor finalization exceeded \$\{[^}]+\}ms after child pid \$\{[^}]+\} exited`/);
  assert.match(source("../cli/commands/registry.ts"), /"Codex launcher abandoned before settlement\. Reconciled by the PA owner\."/);
  assert.match(source("../../../pi-pa/src/deploy.ts"), /"ppa foreground session exited without a staged completion payload"/);
});

test("launcher exits are recognised for each runtime", () => {
  const cause = (row: Parameters<typeof classifySessionEnd>[0]) => { const end = classifySessionEnd(row); return end?.kind === "exit" ? end.cause : end?.kind; };
  assert.equal(cause(terminal({ status: "success", summary: "Delivered", exit_code: 0 })), "completed");
  assert.equal(cause(terminal({ status: "failed", summary: "Blocked", exit_code: 1 })), "failed");
  assert.equal(cause(terminal({ status: "partial", summary: "ppa foreground session exited without a staged completion payload", exit_code: 0 })), "no-completion-note");
  assert.equal(cause(terminal({ status: "partial", summary: "Deployment ended without an agent completion marker. CPA recorded a partial outcome.", exit_code: 0, fallback: 1 })), "no-completion-note");
  assert.equal(cause(crash("Claude Code exited with code 2", 2, false)), "failed");
  assert.equal(cause(crash("runner-timeout: Pi deployment timed out", 1)), "failed");
});

test("ambiguous and inconsistent records have an unknown end", () => {
  const rows = [
    terminal({ status: "partial", fallback: 1 }), // the flag alone
    terminal({ status: "partial", summary: "Wrapped up", fallback: 1, exit_code: 0 }),
    terminal({ status: "partial", summary: "Deployment ended without an agent completion marker. PPA recorded a partial outcome.", fallback: 1 }),
    terminal({ status: "success", summary: "Older record without an exit code" }),
    terminal({ status: "success", exit_code: 1 }),
    terminal({ status: "partial", summary: "Resolved by pa registry sweep (fallback)", exit_code: 0 }), // marker, wrong fields
    crash("status wait detected stale pid 12", 1),
    crash("lost", -1),
    terminal({ event: "crashed" }),
  ];
  for (const row of rows) assert.deepEqual(classifySessionEnd(row), { kind: "unknown", recordedAt: "2026-12-16T08:58:00.000Z" }, JSON.stringify(row));
  assert.equal(classifySessionEnd(terminal({ event: "amended" })), null);
});
