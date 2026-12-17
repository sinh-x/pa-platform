import assert from "node:assert/strict";
import test from "node:test";
import { ContextRefreshLimiter, initialContextSnapshot, type GitDisplaySummary } from "@pa-platform/pa-core/session-context";
import { CONTEXT_GIT_WIDGET_ID, CONTEXT_STATUS_ID, piGitWidgetLines, piStatusLayout, registerContextUiModuleWithOptions } from "../pi-extension/context-ui.js";

const git: GitDisplaySummary = {
  state: "ok", branch: "feature/PAP-456-ui", head: "a".repeat(40),
  comparison: { state: "ok", base: "develop", ahead: 3, behind: 1 },
  committed: { state: "ok", files: 8, additions: 126, deletions: 34 },
  local: { state: "ok", files: 3, additions: 42, deletions: 8, untracked: 1, linesKnown: true },
};
const env = { PA_DEPLOYMENT_ID: "d-456def", PA_TEAM: "analyst", PA_MODE: "analyze" };

function snapshot() {
  const value = initialContextSnapshot({ cwd: "/repo", todo: { action: "list", nextId: 5, tasks: [
    { id: 1, text: "Done", status: "completed", order: 1, dependencies: [] },
    { id: 2, text: "Compare layouts", status: "in_progress", order: 2, dependencies: [], startedAt: new Date(Date.now() - 125_000).toISOString() },
    { id: 3, text: "Later", status: "pending", order: 3, dependencies: [] },
    { id: 4, text: "Later", status: "pending", order: 4, dependencies: [] },
  ] } }, { env });
  Object.assign(value.deployment, { projectionAvailable: true, ticket: "PAP-456", status: "running" });
  return value;
}

test("wide Pi status carries the session row and the labelled Git comparison, without repeating native fields", () => {
  const view = piStatusLayout(snapshot(), git, false, 200);
  assert.match(view.status, /^analyst\/analyze · d-456def · PAP-456 · 1\/4 · #2 Compare layouts · 2m \d+s · Git ↑3 ↓1 vs develop · C 8f \+126 -34 · L 3f \+42 -8 1u$/);
  assert.equal(view.git, undefined);
  assert.doesNotMatch(view.status, /feature\/PAP-456-ui|think|\/repo/);
});

test("narrow Pi status moves Git to the near-editor widget and keeps both totals whole", () => {
  const view = piStatusLayout(snapshot(), git, false, 56);
  assert.match(view.status, /^analyst\/analyze · d-456def · PAP-456 · 1\/4/);
  assert.ok(view.git);
  assert.deepEqual(piGitWidgetLines(view.git!, 56), ["Git ↑3 ↓1 vs develop · C 8f +126 -34 · L 3f +42 -8 1u"]);
  // Narrower still: whole groups wrap rather than being cut.
  assert.deepEqual(piGitWidgetLines(view.git!, 30), ["Git ↑3 ↓1 vs develop", "C 8f +126 -34 · L 3f +42 -8 1u"]);
  const styled = piGitWidgetLines(view.git!, 56, (kind, text) => kind === "add" ? `<${text}>` : text);
  assert.match(styled[0]!, /< \+126>/);
});

test("outside Git or without a summary, Pi shows only the session row", () => {
  assert.doesNotMatch(piStatusLayout(snapshot(), { state: "not-git", comparison: { state: "unknown" } }, false, 200).status, /Git|L /);
  assert.doesNotMatch(piStatusLayout(snapshot(), undefined, false, 200).status, /Git/);
  assert.doesNotMatch(piStatusLayout(snapshot(), git, true, 200).status, /1\/4|Compare/);
});

test("the Git widget follows the width, refreshes in place and is removed on shutdown", async () => {
  const events = new Map<string, (event: unknown, context: unknown) => unknown>();
  let columns = 200;
  const statuses: Array<string | undefined> = [];
  const widgets: Array<[string, unknown, unknown]> = [];
  const colors = { ...env, NO_COLOR: "" };
  let lastGitRead: AbortSignal | undefined;
  let shutdown: ((event: unknown, context: unknown) => unknown) | undefined;
  let renders = 0;
  registerContextUiModuleWithOptions({
    on: ((name: string, handler: (event: unknown, context: unknown) => unknown) => events.set(name, handler)) as never,
    registerCommand: () => {},
  }, {
    limiter: new ContextRefreshLimiter(0),
    setInterval: (() => ({ unref() {} })) as unknown as typeof setInterval,
    clearInterval: (() => {}) as typeof clearInterval,
    lifecycle: { addShutdownStep(step) { shutdown = step; }, trackRegistryAccess: async access => await access(), shutdown: async () => {} },
    collector: { env: colors, deploymentLookup: async () => ({ status: "running", ticket: "PAP-456" }) },
    gitSummary: async (_, signal) => { lastGitRead = signal; return git; },
    columns: () => columns,
  });
  const context = { mode: "tui", hasUI: true, cwd: "/repo", sessionManager: { getBranch: () => [] }, ui: {
    theme: { fg: (color: string, text: string) => color === "toolDiffAdded" ? `<${text}>` : text },
    setStatus: (id: string, value: string | undefined) => { assert.equal(id, CONTEXT_STATUS_ID); statuses.push(value); },
    setWidget: (id: string, content: unknown, options: unknown) => widgets.push([id, content, options]),
    notify() {}, custom: async () => {},
  } };
  const until = async (ready: () => boolean) => {
    for (let i = 0; i < 200 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(ready(), "refresh did not publish");
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  events.get("session_start")!({}, context);
  await until(() => /Git/.test(statuses.at(-1) ?? ""));
  assert.match(statuses.at(-1)!, /Git ↑3 ↓1 vs develop/);
  assert.match(statuses.at(-1)!, /< \+126>/);
  colors.NO_COLOR = "1";
  events.get("turn_end")!({}, context);
  await until(() => statuses.at(-1)?.includes("C 8f +126 -34") === true);
  assert.equal(widgets.length, 0);

  columns = 56;
  events.get("turn_end")!({}, context);
  await until(() => widgets.length > 0);
  assert.doesNotMatch(statuses.at(-1)!, /Git/);
  assert.equal(widgets.length, 1);
  const [id, factory, options] = widgets[0]!;
  assert.equal(id, CONTEXT_GIT_WIDGET_ID);
  assert.deepEqual(options, { placement: "belowEditor" });
  const component = (factory as (tui: unknown, theme: unknown) => { render(width: number): string[] })(
    { requestRender: () => { renders++; } }, context.ui.theme);
  assert.deepEqual(component.render(56), ["No task added yet · Git ↑3 ↓1 vs develop · C 8f +126 -34", "L 3f +42 -8 1u"]);
  events.get("turn_end")!({}, context);
  await settle(); await settle();
  assert.equal(widgets.length, 1, "an open widget refreshes in place");
  assert.ok(renders > 0);

  assert.equal(lastGitRead?.aborted, false);
  await shutdown!({}, context);
  assert.equal(lastGitRead?.aborted, true);
  assert.equal(statuses.at(-1), undefined);
  assert.deepEqual(widgets.at(-1)?.slice(0, 2), [CONTEXT_GIT_WIDGET_ID, undefined]);
});

test("a long identity keeps the empty-list group visible even without Git", () => {
  const value = initialContextSnapshot({ cwd: "/repo", todo: { action: "list", nextId: 1, tasks: [] } },
    { env: { ...env, PA_TEAM: "rogue-one", PA_MODE: "rogue-one" } });
  Object.assign(value.deployment, { projectionAvailable: true, ticket: "PAP-456", status: "running" });
  for (const summary of [undefined, git]) {
    const view = piStatusLayout(value, summary, false, 56);
    assert.equal(view.status, "rogue-one/rogue-one · d-456def · PAP-456");
    assert.ok(view.git);
    const rows = piGitWidgetLines(view.git, 56);
    assert.match(rows.join("\n"), /No task added yet/);
    if (summary) assert.match(rows.join("\n"), /L 3f \+42 -8 1u/);
    assert.ok(rows.every(row => row.length <= 56));
    assert.match(piStatusLayout(value, summary, false, 150).status, /No task added yet/);
  }
  const tiny = piStatusLayout(value, git, false, 18);
  assert.ok(tiny.status.length <= 16);
  assert.deepEqual(piGitWidgetLines(tiny.git!, 18), ["Details hidden", "Widen the pane"]);
});
