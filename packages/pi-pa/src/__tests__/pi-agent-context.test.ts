import assert from "node:assert/strict";
import test from "node:test";
import { TuiAltScreen, visibleWidth, type TUI, type Component, type OverlayOptions, type Terminal } from "@earendil-works/pi-tui";
import { AGENT_CONTEXT_COMMAND, AGENT_CONTEXT_SHORTCUT, registerAgentContextUi } from "../pi-extension/agent-context-ui.js";
import { createPiPaModules, createPiSessionLifecycle, registerPiSessionModules, type PiRuntime } from "../pi-extension/index.js";
import type { SessionViewCapture } from "../session-capture.js";
import { contextOverlayOptions } from "../pi-extension/context-overlay-layout.js";

const managed = { PA_DEPLOYMENT_ID: "d-000001", PA_PI_EXECUTION_MODE: "foreground" };
function capture(endedAt = "2026-11-29T00:00:01.000Z"): SessionViewCapture {
  const location = { session: "local", workspaceId: "w1", workspaceLabel: null, tabId: "w1:t0", tabLabel: null, paneId: "w1:p49", terminalId: "term_1" };
  return { snapshot: { schemaVersion: "ppa-sessions/v1", capture: { startedAt: "2026-11-29T00:00:00.000Z", endedAt }, filters: { all: false },
    coverage: { complete: true, reasons: [], candidatesObserved: 1, diagnosticsOmitted: 0 }, scope: "local-linux-ppa-pi-existing-launch-evidence", rows: [{
      deploymentId: "d-000001", ticket: "PAP-333", team: "team", mode: "mode", repository: "pa-platform", startedAt: null, registryStatus: "running", candidatePid: 42,
      process: { state: "verified-open", pid: 42 }, herdr: { state: "mapped", location },
    }] }, agentCoverage: "available", agentsChanged: false, agents: [
      { location, report: { label: "ppa-pi", activity: "idle", reportedFolder: "pa-platform", focused: false } },
      { location: { ...location, workspaceId: "w2", tabId: "w2:tQ", paneId: "w2:p2Q", terminalId: "term_2" }, report: { label: "ppa-pi", activity: "working", reportedFolder: "pa-platform-config", focused: true } },
    ] };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve!: (value: SessionViewCapture) => void, reject!: (error: Error) => void;
  const promise = new Promise<SessionViewCapture>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const component = (text: string): Component => ({ render: () => [text], invalidate() {} });
function host() {
  const terminal = { columns: 160, rows: 30, hideCursor() {} } as Terminal & { columns: number; rows: number };
  const tui = new TuiAltScreen(terminal);
  // Use Pi's actual overlay stack/focus semantics without writing to a terminal.
  tui.requestRender = () => {};
  const editor = component("unsent draft");
  tui.addChild(editor); tui.setFocus(editor);
  const overlays: Array<{ panel: Component; options: OverlayOptions; handle: ReturnType<TUI["showOverlay"]> }> = [];
  const original = tui.showOverlay.bind(tui);
  tui.showOverlay = (panel, options = {}) => {
    const handle = original(panel, options);
    overlays.push({ panel, options, handle });
    return handle;
  };
  const notices: string[] = [];
  let widget: (Component & { dispose?: () => void }) | undefined;
  const context = { hasUI: true, mode: "tui", ui: {
    setWidget(_key: string, make?: (value: TUI) => Component, opts?: { placement: string }) {
      widget?.dispose?.(); if (make) assert.equal(opts?.placement, "belowEditor"); widget = make?.(tui);
      if (widget) assert.deepEqual(widget.render(160), []);
    }, notify: (message: string) => notices.push(message),
  } };
  const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
  const shortcuts = new Map<string, (ctx: unknown) => unknown>();
  const events = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const pi: PiRuntime = { registerCommand: (key, def) => commands.set(key, def.handler), registerShortcut: (key, def) => shortcuts.set(key, def.handler),
    on: ((key: string, handler: (event: unknown, ctx: unknown) => unknown) => events.set(key, handler)) as PiRuntime["on"] };
  return { tui, terminal, editor, overlays, context, pi, commands, shortcuts, events, notices,
    toggle: () => commands.get(AGENT_CONTEXT_COMMAND)?.("", context),
    shortcut: () => shortcuts.get(AGENT_CONTEXT_SHORTCUT)?.(context),
    last: () => overlays.at(-1)!,
    shutdown: () => events.get("session_shutdown")?.({}, context),
  };
}

test("managed composition discovers Agent Context without replacing PA or Git commands or shortcuts", async () => {
  const previous = process.env;
  const h = host();
  try {
    process.env = { ...previous, ...managed };
    registerPiSessionModules(h.pi, createPiSessionLifecycle(() => {}), createPiPaModules([]));
    for (const command of ["pa-context", "pa-git-context", AGENT_CONTEXT_COMMAND]) assert.ok(h.commands.has(command));
    for (const key of ["alt+i", "alt+g", AGENT_CONTEXT_SHORTCUT]) assert.ok(h.shortcuts.has(key));
    await h.shutdown();
  } finally { process.env = previous; }
});

test("list navigation, selected details and Escape preserve draft and restore previous overlay focus", async () => {
  const h = host(); let calls = 0;
  registerAgentContextUi(h.pi, undefined, { env: managed, currentPiPid: 42, capture: async () => { calls++; return capture(); } });
  const git = h.tui.showOverlay(component("Git Context"));
  h.shortcut();
  const { panel, options, handle } = h.last();
  assert.equal(options.anchor, contextOverlayOptions().anchor);
  assert.equal(options.width, contextOverlayOptions().width);
  assert.ok(handle.isFocused());
  assert.match(panel.render(82).join("\n"), /Reading fresh/);
  await tick();
  const rendered = () => panel.render(82).join("\n");
  assert.match(rendered(), /\[current Pi\] pa-platform.*idle/);
  assert.match(rendered(), /pa-platform-config.*working/);
  panel.handleInput?.("\x1b[B"); // down
  panel.handleInput?.("\r"); // Enter
  assert.match(rendered(), /Details 2\/2/);
  assert.match(rendered(), /Pane: w2:p2Q\nTerminal: term_2/);
  assert.match(rendered(), /No verified deployment association/);
  assert.doesNotMatch(rendered(), /\[current Pi\]/);
  panel.handleInput?.("\x1b");
  assert.match(rendered(), /List 2\/2/);
  panel.handleInput?.("\x1b");
  assert.ok(git.isFocused());
  git.hide();
  assert.deepEqual(h.editor.render(80), ["unsent draft"]);
  h.toggle(); await tick();
  h.last().panel.handleInput?.("\x1ba");
  assert.equal(calls, 2);
});

test("cancel, rapid reopen, refresh and failure never publish stale rows, stack captures or steal a newer overlay", async () => {
  const h = host(), reads: ReturnType<typeof deferred>[] = [];
  registerAgentContextUi(h.pi, undefined, { env: managed, capture: () => { const next = deferred(); reads.push(next); return next.promise; } });
  h.toggle(); await tick();
  const previous = h.last().panel;
  previous.handleInput?.("r"); previous.handleInput?.("r");
  const newer = h.tui.showOverlay(component("PA Context"));
  h.toggle(); // close Agent Context even though another overlay has focus
  assert.ok(newer.isFocused());
  h.toggle(); await tick();
  const panel = h.last().panel;
  assert.equal(reads.length, 1);
  reads[0]!.resolve(capture("2000-01-01T00:00:00.000Z")); await tick();
  assert.equal(reads.length, 2);
  assert.doesNotMatch(panel.render(80).join("\n"), /2000-01-01/);
  reads[1]!.resolve(capture()); await tick();
  assert.match(panel.render(80).join("\n"), /Observed: 2026/);
  panel.handleInput?.("\x1b[200~r\x1b[201~"); // pasted r is not refresh
  assert.equal(reads.length, 2);
  panel.handleInput?.("r"); await tick();
  assert.match(panel.render(80).join("\n"), /Reading fresh/);
  assert.doesNotMatch(panel.render(80).join("\n"), /pa-platform/);
  reads[2]!.reject(new Error("private raw failure")); await tick();
  assert.match(panel.render(80).join("\n"), /Agent list unavailable/);
  assert.doesNotMatch(panel.render(80).join("\n"), /pa-platform|private raw/);
  h.shutdown();
  assert.ok(newer.isFocused());
  h.toggle(); await tick(); assert.equal(reads.length, 3);
});

test("narrow/short and non-TUI contexts do not collect; bounded output and overlay visibility follow terminal size", async () => {
  const h = host(); let calls = 0;
  registerAgentContextUi(h.pi, undefined, { env: {}, capture: async () => { throw new Error("unexpected capture"); } });
  registerAgentContextUi(h.pi, undefined, { env: { ...managed, PA_PI_EXECUTION_MODE: "background" } });
  assert.equal(h.commands.size, 0); assert.equal(h.shortcuts.size, 0);
  registerAgentContextUi(h.pi, undefined, { env: managed, capture: async () => { calls++; return capture(); } });
  h.commands.get(AGENT_CONTEXT_COMMAND)?.("", { ...h.context, mode: "rpc" });
  h.commands.get(AGENT_CONTEXT_COMMAND)?.("", { mode: "print", hasUI: false });
  h.terminal.columns = 119; h.toggle();
  h.terminal.columns = 160; h.terminal.rows = 11; h.toggle();
  await tick(); assert.equal(calls, 0); assert.equal(h.overlays.length, 0);
  assert.match(h.notices.join("\n"), /ppa sessions/);
  assert.match(h.notices.join("\n"), /120 columns and 12 rows/);
  h.terminal.columns = 120; h.terminal.rows = 12; h.toggle(); await tick();
  const { options, panel } = h.last();
  assert.equal(options.visible?.(119, 30), false);
  assert.equal(options.visible?.(120, 11), false);
  assert.equal(options.visible?.(120, 12), true);
  for (const width of [1, 10, 40, 80, 120, 160]) {
    const lines = panel.render(width);
    assert.ok(lines.length <= Math.floor(12 * 0.9));
    assert.ok(lines.every(line => visibleWidth(line) <= width));
  }
  panel.handleInput?.("\r");
  for (let i = 0; i < 30; i++) panel.handleInput?.("\x1b[B");
  assert.match(panel.render(80).join("\n"), /Location matched by rechecked foreground process evidence/);
});
