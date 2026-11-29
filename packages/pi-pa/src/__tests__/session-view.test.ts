import assert from "node:assert/strict";
import test from "node:test";
import { captureSessions, captureSessionView } from "../session-capture.js";
import { formatSessions } from "../session-cli.js";
import { parseHerdrSnapshot, type HerdrSource } from "../session-herdr-source.js";
import { agentViewRows, formatAgentDetails } from "../session-view.js";
import type { InventoryHost } from "../session-inventory.js";

const ppaPane = (n: number, location: string, cwd: string, activity: string) => ({
  agent: "ppa-pi", agent_status: activity, focused: n === 1, cwd,
  workspace_id: `w${n}`, tab_id: `w${n}:t${n === 1 ? "0" : "Q"}`, pane_id: `w${n}:p${location}`,
  terminal_id: `term_${n}`, terminal_title: "Never display /private/title\u001b",
});
const first = ppaPane(1, "49", "/home/example/tools/pa-platform", "idle");
const second = ppaPane(2, "2Q", "/home/example/tools/pa-platform-config", "working");
const parse = (panes: Array<typeof first>) => parseHerdrSnapshot({ snapshot: { protocol: 22, panes,
  workspaces: panes.map(({ workspace_id }) => ({ workspace_id })), tabs: panes.map(({ tab_id, workspace_id }) => ({ tab_id, workspace_id })),
} }, true);
const endpoint = { name: "local", socketPath: "/private/socket", identity: "private-socket-id" };
const fingerprint = (pid: number) => ({ pid, bootId: "private-boot-id", startTimeTicks: "10" });
const host = (pids: number[] = []): InventoryHost => ({
  clock: () => 0,
  repositories: () => ({ "pa-platform": { path: first.cwd } }),
  candidates: () => ({ complete: true, candidates: pids.map((pid, i) => ({ deploymentId: `d-00000${i + 1}`, candidatePid: pid,
    team: "team", mode: "mode", repositoryRoot: first.cwd, ticket: "PAP-333", startedAt: null, registryStatus: "success" })) }),
  anchor: id => fingerprint(pids[Number(id.at(-1)) - 1]!),
  process: pid => ({ kind: "present", fingerprint: fingerprint(pid), parentPid: 0, state: "S", jobControl: { group: pid, session: pid, tty: 1, foregroundGroup: pid } }),
});
const source = (): HerdrSource => ({
  roster: async () => ({ endpoints: [endpoint], complete: true, reasons: [] }),
  snapshot: async () => parse([first, second]),
  foreground: async (_endpoint, pane) => pane === first.pane_id ? [42, 43] : [],
});

test("two same-label HerdR reports survive without being promoted to verified deployments", async () => {
  const view = await captureSessionView({}, host(), source());
  const rows = agentViewRows(view, 42), text = formatSessions(view);
  assert.deepEqual(rows.map(row => [row.agent?.report.reportedFolder, row.agent?.report.label, row.agent?.report.activity, row.agent?.location.paneId]), [
    ["pa-platform", "ppa-pi", "idle", "w1:p49"], ["pa-platform-config", "ppa-pi", "working", "w2:p2Q"],
  ]);
  assert.ok(rows.every(row => !row.session && !row.current));
  assert.match(text, /2 reported by HerdR/); assert.match(text, /HerdR focus: focused/);
  assert.match(text, /workspace w1 \/ tab w1:t0 \/ pane w1:p49/);
  assert.match(text, /workspace w2 \/ tab w2:tQ \/ pane w2:p2Q/);
  assert.match(text, /No verified deployment association/);
  assert.doesNotMatch(text, /\/private|\/home|\x1b/);
});

test("verified current Pi and scoped joins require rechecked process evidence; exact filters omit report-only rows", async () => {
  const view = await captureSessionView({}, host([42]), source());
  const rows = agentViewRows(view, 42);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.session?.deploymentId, "d-000001");
  assert.equal(rows[0]?.agent?.location.terminalId, "term_1");
  assert.equal(rows[0]?.current, true);
  assert.equal(rows[1]?.current, false);
  assert.match(formatAgentDetails(rows[0]!).join("\n"), /Registry status: success\nProcess liveness: verified-open/);
  assert.ok(agentViewRows(view, 999).every(row => !row.current));
  const filtered = await captureSessionView({ repo: "pa-platform" }, host([42]), source());
  assert.deepEqual(agentViewRows(filtered).map(row => row.session?.deploymentId), ["d-000001"]);
  const machine = await captureSessions({}, host([42]), source());
  assert.deepEqual(machine, view.snapshot);
  assert.doesNotMatch(JSON.stringify(machine), /reportedAgent|reportedFolder|focused|private-/);
});

test("ambiguous matches must not attribute one agent report to multiple deployments", async () => {
  const shared = agentViewRows(await captureSessionView({}, host([42, 43]), source()));
  assert.equal(shared.filter(row => row.association === "ambiguous").length, 3);
  assert.equal(shared.filter(row => row.agent && row.session).length, 0);
  const mirrored = agentViewRows(await captureSessionView({}, host([42]), { ...source(), foreground: async () => [42] }));
  assert.equal(mirrored.find(row => row.session)?.association, "ambiguous");
  assert.equal(mirrored.filter(row => row.agent && row.session).length, 0);
});

test("refresh suppresses vanished or replaced panes and uses latest activity for the same terminal", async () => {
  for (const changed of [[], [{ ...first, terminal_id: "term_replacement" }], [{ ...first, agent: "pi" }]]) {
    let snapshots = 0;
    const view = await captureSessionView({}, host([42]), { ...source(), snapshot: async () => parse(snapshots++ ? changed : [first]) });
    assert.equal(view.agents.length, 0);
    assert.equal(view.agentsChanged, true);
    assert.match(formatSessions(view), /reports changed|could not be rechecked/);
  }
  let snapshots = 0;
  const view = await captureSessionView({}, host([42]), { ...source(), snapshot: async () => parse([snapshots++ ? { ...first, focused: false, agent_status: "working" } : first]) });
  assert.equal(agentViewRows(view)[0]?.agent?.report.activity, "working");
  assert.equal(agentViewRows(view)[0]?.agent?.report.focused, false);
  assert.equal(view.agentsChanged, false);
});

test("empty/stopped and unavailable HerdR states differ and preserve verified non-HerdR sessions", async () => {
  const stopped = { ...source(), roster: async () => ({ endpoints: [], complete: true, reasons: [] }) };
  assert.match(formatSessions(await captureSessionView({}, host(), stopped)), /No matching agents or sessions/);
  const open = await captureSessionView({}, host([42]), stopped);
  assert.match(formatSessions(open), /No running local HerdR sessions were found/);
  assert.equal(agentViewRows(open)[0]?.session?.process.state, "verified-open");
  const unavailable = { ...source(), roster: async () => { throw new Error("sensitive exception"); } };
  const text = formatSessions(await captureSessionView({}, host([42]), unavailable));
  assert.match(text, /incomplete or unavailable/); assert.match(text, /verified-open/);
  assert.doesNotMatch(text, /sensitive exception/);
  const limited = host([42]);
  const candidates = limited.candidates;
  limited.candidates = () => ({ ...candidates(), complete: false });
  const partial = formatSessions(await captureSessionView({}, limited, stopped));
  assert.match(partial, /did not cover every candidate; more PPA processes may be open/);
  assert.match(partial, /verified-open \(PID 42\)/);
});

test("hostile CWD, titles, non-PPA labels and unsupported activity cannot become display content", async () => {
  const panes = parse([{ ...first, cwd: "/private/token=do-not-show/client", agent_status: "\u001b[0munknown" }, { ...second, agent: "other\n" }]);
  assert.equal(panes[0]?.reportedAgent?.activity, "unknown");
  assert.equal(panes[0]?.reportedAgent?.reportedFolder, null);
  assert.equal(panes[1]?.reportedAgent, undefined);
  assert.doesNotMatch(JSON.stringify(panes), /title|do-not-show|client|\\u001b/);
});
