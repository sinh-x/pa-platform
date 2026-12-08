import assert from "node:assert/strict";
import test from "node:test";
import { projectDashboardText, type ProcessFingerprint } from "@pa-platform/pa-core";
import { DISPLAY_MARKUP } from "./fixtures/dashboard-display.js";
import { readProjectDashboardSessions } from "../project-dashboard-sessions.js";
import { captureSessions } from "../session-capture.js";
import { readSessionElapsedClock, sessionElapsedMinutes, type SessionElapsedClock } from "../session-elapsed.js";
import type { HerdrEndpoint, HerdrPane, HerdrSource } from "../session-herdr-source.js";
import type { InventoryHost } from "../session-inventory.js";
import { observeSessionProcess } from "../session-process.js";

const bootId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const elapsed: SessionElapsedClock = { bootId, ticksPerSecond: 100n, uptimeCentiseconds: 470_000n, compatibleProcess: () => true };
const timing = () => elapsed;
const startTimeTicks = "20000";
const fingerprint = (pid: number): ProcessFingerprint => ({ pid, bootId, startTimeTicks });
const endpoint: HerdrEndpoint = { name: "one", socketPath: "/private/socket", identity: "private inode" };
const pane = (n: number): HerdrPane => ({ paneId: `pane-${n}`, terminalId: `terminal-${n}`, workspaceId: `w-${n}`, workspaceLabel: "Engineering",
  tabId: `t-${n}`, tabLabel: "Design", reportedAgent: { label: "ppa-pi", activity: "idle", focused: false, reportedFolder: "private-folder" } });
function fixture() {
  const candidates = [42, 43, 44].map((pid, i) => ({ deploymentId: `d-00000${i}`, candidatePid: pid, repositoryRoot: "/canonical/widget-lab",
    ticket: "DEMO-24", team: "analyst", mode: "analyze", registryStatus: "running", startedAt: "2026-12-03T00:00:00Z" }));
  const host: InventoryHost = { candidates: () => ({ candidates, complete: true }),
    repositories: () => ({ "widget-lab": { path: "/canonical/widget-lab" } }), anchor: id => fingerprint(42 + Number(id.at(-1))), clock: () => 100,
    process: pid => ({ kind: "present", fingerprint: fingerprint(pid), state: "S", parentPid: 0, jobControl: { group: pid, foregroundGroup: pid, session: pid, tty: pid } }) };
  const herdr: HerdrSource = { roster: async () => ({ endpoints: [endpoint], complete: true, reasons: [] }), snapshot: async () => [pane(1), pane(2)],
    foreground: async (_endpoint, id) => [id === "pane-1" ? 42 : 43] };
  return { host, herdr };
}

test("elapsed uses compatible boot ticks and is rounded down; impossible or missing clocks stay unknown", () => {
  assert.equal(sessionElapsedMinutes(fingerprint(42), elapsed), 75);
  assert.equal(sessionElapsedMinutes({ ...fingerprint(42), startTimeTicks: "469900" }, elapsed), 0);
  for (const clock of [null, { ...elapsed, uptimeCentiseconds: 100n }, { ...elapsed, bootId: "another boot" }, { ...elapsed, compatibleProcess: () => false }]) {
    assert.equal(sessionElapsedMinutes(fingerprint(42), clock), null);
  }
});

test("scoped workspace IDs stay distinct; stable activity and elapsed are separate and private inputs are omitted", async () => {
  const { host, herdr } = fixture();
  const view = await readProjectDashboardSessions(host, herdr, timing);
  assert.equal(view.state, "complete");
  assert.equal(view.data.countsComplete, true);
  const [first, second, unplaced] = view.data.rows;
  assert.deepEqual(first?.location, { session: "one", workspaceId: "w-1", workspaceLabel: "Engineering", tabId: "t-1", tabLabel: "Design" });
  assert.equal(second?.location?.workspaceLabel, first?.location?.workspaceLabel);
  assert.equal(second?.location?.workspaceId, "w-2");
  assert.equal(first?.elapsedMinutes, 75);
  assert.deepEqual(first?.activity, { state: "idle", observedAt: "1970-01-01T00:00:00.100Z" });
  assert.equal(first?.project, "widget-lab");
  assert.equal(first?.ticket, "DEMO-24");
  assert.equal(first?.liveness, "verified-open");
  assert.equal(unplaced?.placement, "unmatched");
  assert.equal(unplaced?.activity, null);
  assert.equal(unplaced?.elapsedMinutes, 75);
  assert.doesNotMatch(JSON.stringify(view), /private|canonical|fingerprint|candidatePid|startTimeTicks|bootId|reportedFolder/);
  const legacy = await captureSessions({}, host, herdr);
  assert.equal(legacy.schemaVersion, "ppa-sessions/v1");
  assert.doesNotMatch(JSON.stringify(legacy), /elapsedMinutes|activity|reportedAgent|objective/);
});

test("objectives enrich only same-capture, project-eligible verified IDs and never replace base rows", async () => {
  const { host, herdr } = fixture(), original = host.candidates();
  const [first, second, unscoped] = original.candidates;
  const third = { ...unscoped!, repositoryRoot: "/off-catalogue/fixture" };
  host.candidates = () => ({ ...original, candidates: [first!, second!, third, { ...third, candidatePid: 45, deploymentId: "d-000003", repositoryRoot: first!.repositoryRoot }] });
  const process = host.process;
  host.process = pid => pid === 45 ? { kind: "exited" } : process(pid);
  const preview = projectDashboardText(`${DISPLAY_MARKUP} first ${"fixture ".repeat(200)}`);
  const other = projectDashboardText(`${DISPLAY_MARKUP} second`);
  const calls: string[][] = [];
  const objectives = (ids: string[]) => {
    calls.push(ids);
    return { "d-000000": preview, "d-000001": other, "d-000002": other, "d-000003": other, "d-ffffff": other };
  };
  const view = await readProjectDashboardSessions(host, herdr, timing, { objectives });
  assert.equal(view.state, "partial");
  assert.deepEqual(calls, [["d-000000", "d-000001"]]);
  assert.equal(view.data.objectives.state, "observed");
  assert.equal(view.data.rows[0]?.ticket, view.data.rows[1]?.ticket);
  assert.deepEqual(view.data.rows.map(row => row.objective), [preview, other, undefined]);
  assert.ok(preview.state === "available");
  assert.deepEqual([preview.preview.length, preview.text.length, preview.truncated], [180, 1024, true]);
  for (const options of [{ objectives: () => { throw new Error(); } }, { objectives, responseBytes: 1800 }]) {
    const limited = await readProjectDashboardSessions(host, herdr, timing, options);
    assert.equal(limited.state, "partial");
    assert.deepEqual(limited.data.objectives, { state: "unavailable" });
    assert.deepEqual(limited.data.rows, view.data.rows.map(({ objective: _, ...row }) => row));
    assert.equal(limited.data.countsComplete, view.data.countsComplete);
    assert.ok(Buffer.byteLength(JSON.stringify(limited)) <= 1800);
  }
  host.candidates = () => ({ ...original, candidates: [{ ...first!, repositoryRoot: third.repositoryRoot }, second!, third] });
  const refreshed = await readProjectDashboardSessions(host, herdr, timing, { objectives });
  assert.equal(refreshed.state, "partial");
  assert.deepEqual(calls.at(-1), ["d-000001"]);
  assert.ok(!refreshed.data.rows.find(row => row.deploymentId === "d-000000")?.objective);
  const count = calls.length;
  await readProjectDashboardSessions(host, herdr, timing, { objectives, current: () => false });
  assert.equal(calls.length, count);
});

test("changed pane, changed/missing reports and duplicate process matches do not inherit activity", async () => {
  const { host, herdr } = fixture();
  for (const change of ["terminal", "activity", "absent", "duplicate"] as const) {
    let passes = 0;
    herdr.foreground = async (_endpoint, id) => id === "pane-1" ? change === "duplicate" ? [42, 44] : [42] : [43];
    herdr.snapshot = async () => {
      const first = pane(1);
      if (passes++ === 1) {
        if (change === "terminal") first.terminalId = "replacement-terminal";
        if (change === "activity") first.reportedAgent!.activity = "working";
        if (change === "absent") delete first.reportedAgent;
      }
      return [first, pane(2)];
    };
    const view = await readProjectDashboardSessions(host, herdr, timing);
    assert.notEqual(view.state, "unavailable");
    const [first] = view.data.rows;
    assert.equal(first?.activity, null, change);
    assert.equal(first?.liveness, "verified-open", change);
    assert.equal(first?.elapsedMinutes, 75, change);
    if (change === "terminal") assert.equal(first?.placement, "unknown");
  }
});

test("final PID reuse drops stale evidence; failures do not invent a successful zero", async () => {
  const { host, herdr } = fixture();
  const original = host.process;
  let reused = false;
  host.process = pid => {
    const next = original(pid);
    if (reused && pid === 42 && next.kind === "present") next.fingerprint.startTimeTicks = "30000";
    return next;
  };
  const view = await readProjectDashboardSessions(host, herdr, () => { reused = true; return elapsed; });
  assert.notEqual(view.state, "unavailable");
  assert.deepEqual(view.data.rows.map(row => row.deploymentId), ["d-000001", "d-000002"]);
  const candidates = host.candidates;
  host.candidates = () => ({ candidates: [], complete: false });
  const limited = await readProjectDashboardSessions(host, herdr, timing);
  assert.equal(limited.state, "partial");
  assert.equal(limited.data.countsComplete, false);
  host.candidates = () => { throw new Error("private registry detail"); };
  const failed = await readProjectDashboardSessions(host, herdr, timing);
  assert.equal(failed.state, "unavailable");
  assert.doesNotMatch(JSON.stringify(failed), /private|\bdata\b/);
  host.candidates = candidates;
  host.process = original;
  const recovered = await readProjectDashboardSessions(host, herdr, () => { throw new Error(); });
  assert.equal(recovered.state, "complete");
  assert.equal(recovered.data.rows[0]?.elapsedMinutes, null);
  assert.equal(recovered.data.rows[0]?.activity?.state, "idle");
});

test("private or invalid keys cannot turn an ambiguous path into a verified project association", async () => {
  const { host, herdr } = fixture();
  host.repositories = () => ({ "widget-lab": { path: "/canonical/widget-lab" }, "WITHHELD PROJECT": { path: "/canonical/widget-lab" } });
  const view = await readProjectDashboardSessions(host, herdr, timing);
  assert.equal(view.state, "partial");
  assert.equal(view.data.countsComplete, false);
  assert.ok(view.data.rows.every(row => row.project === null));
  assert.doesNotMatch(JSON.stringify(view), /WITHHELD PROJECT/);
});

test("Linux boot-clock smoke against the actual test process (not real HerdR qualification)", t => {
  const clock = readSessionElapsedClock();
  if (!clock) { t.skip("Linux boot clock not available in this test environment"); return; }
  const observed = observeSessionProcess(process.pid);
  assert.equal(observed.kind, "present");
  assert.notEqual(sessionElapsedMinutes(observed.fingerprint, clock), null);
});
