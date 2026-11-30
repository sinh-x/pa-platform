import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, type OverlayHandle, type TUI } from "@earendil-works/pi-tui";
import { PA_PI_EXECUTION_MODE_ENV } from "@pa-platform/pa-core";
import { captureSessionView, type SessionViewCapture } from "../session-capture.js";
import { agentCoverageMessages, agentFocus, agentLocation, agentProject, agentViewRows, formatAgentDetails, type AgentViewRow } from "../session-view.js";
import { contextOverlayOptions } from "./context-overlay-layout.js";
import type { PiExtensionModule, PiSessionLifecycle } from "./index.js";

export const AGENT_CONTEXT_COMMAND = "pa-agent-context";
export const AGENT_CONTEXT_SHORTCUT = "alt+a";
const WIDGET = "pa-agent-context-overlay";
const MIN_COLUMNS = 120, MIN_ROWS = 12;
const fits = (columns: number, rows: number) => columns >= MIN_COLUMNS && rows >= MIN_ROWS;
const SHORT_DESCRIPTION = "Toggle Agent Context (read-only PPA session list)";

type CaptureState = { state: "loading" | "unavailable" } | { state: "ready"; view: SessionViewCapture; rows: AgentViewRow[] };
interface OpenPanel { context: ExtensionContext; handle?: OverlayHandle }
function hide(panel: OpenPanel) {
  const handle = panel.handle;
  panel.handle = undefined;
  handle?.hide();
}

class AgentContextPanel {
  private state: CaptureState = { state: "loading" };
  private selected = 0;
  private detailOffset: number | undefined;

  constructor(private tui: TUI, private refresh: () => void, private close: () => void) {}

  setState(state: CaptureState) {
    this.state = state;
    this.selected = 0;
    this.detailOffset = undefined;
    this.tui.requestRender();
  }

  handleInput(input: string) {
    if (matchesKey(input, AGENT_CONTEXT_SHORTCUT)) { this.close(); return; }
    if (matchesKey(input, Key.escape)) {
      if (this.detailOffset === undefined) { this.close(); return; }
      this.detailOffset = undefined;
    } else if (matchesKey(input, "r")) {
      this.refresh();
      return;
    } else if (this.state.state === "ready" && this.state.rows.length) {
      if (matchesKey(input, Key.enter)) {
        this.detailOffset = this.detailOffset === undefined ? 0 : undefined;
      } else {
        const step = matchesKey(input, Key.up) ? -1 : matchesKey(input, Key.down) ? 1 : 0;
        if (!step) return;
        if (this.detailOffset === undefined) this.selected = Math.max(0, Math.min(this.state.rows.length - 1, this.selected + step));
        else this.detailOffset = Math.max(0, Math.min(this.detailLines().length - this.contentHeight(), this.detailOffset + step));
      }
    } else return;
    this.tui.requestRender();
  }

  private contentHeight() { return Math.max(1, Math.min(24, Math.floor(this.tui.terminal.rows * 0.9) - 4)); }

  private detailLines() {
    if (this.state.state !== "ready") return [];
    const row = this.state.rows[this.selected];
    return [...(row ? formatAgentDetails(row) : []), ...agentCoverageMessages(this.state.view)];
  }

  render(width: number): string[] {
    if (width <= 0) return [];
    const lines = ["Agent Context"];
    const state = this.state;
    if (state.state === "loading") lines.push("Reading fresh PPA and HerdR observations…", "Esc close");
    if (state.state === "unavailable") lines.push("Agent list unavailable: local evidence could not be read.", "No previous rows are shown. r recheck · Esc close · ppa sessions --help");
    if (state.state === "ready") {
      const count = state.rows.length, isDetail = this.detailOffset !== undefined;
      lines[0] += count ? ` · ${isDetail ? "Details" : "List"} ${this.selected + 1}/${count}` : " · Empty";
      lines.push(`Observed: ${state.view.snapshot.capture.endedAt}`);
      if (state.view.agentCoverage === "incomplete" || !state.view.snapshot.coverage.complete) lines.push("Partial capture; missing is not proof of exit.");
      else if (state.view.agentCoverage === "no-running-sessions") lines.push("No running local HerdR sessions were found.");
      else lines.push("Activity is reported by HerdR, not task progress.");
      const space = this.contentHeight();
      if (isDetail) {
        const details = this.detailLines();
        const offset = Math.max(0, Math.min(this.detailOffset!, details.length - space));
        lines.push(...details.slice(offset, offset + space), "↑/↓ scroll · Esc list · r refresh · Alt+A close");
      } else if (!count) {
        lines.push("No agents or verified-open PPA sessions found in this capture.", ...agentCoverageMessages(state.view).slice(0, Math.max(0, space - 1)), "r refresh · Esc close");
      } else {
        const pageSize = Math.max(1, Math.floor(space / 2));
        const start = Math.floor(this.selected / pageSize) * pageSize;
        for (const [index, row] of state.rows.slice(start, start + pageSize).entries()) {
          const location = agentLocation(row);
          lines.push(`${start + index === this.selected ? ">" : " "} ${row.current ? "[current Pi] " : ""}${truncateToWidth(agentProject(row), Math.min(28, Math.max(1, width - 45)))} | ${row.agent?.report.label ?? "agent unknown"} | ${row.agent?.report.activity ?? "activity unknown"}`,
            location ? `  ${location.session} / ${location.paneId} · focus: ${agentFocus(row)}` : "  No verified HerdR location");
        }
        lines.push("↑/↓ move · Enter details · r refresh · Esc close");
      }
    }
    return lines.map(line => truncateToWidth(line, width));
  }

  invalidate() { /* No render cache. */ }
}

export interface AgentContextOptions {
  env?: NodeJS.ProcessEnv;
  capture?: () => Promise<SessionViewCapture>;
  currentPiPid?: number;
}

export function registerAgentContextUi(pi: Parameters<PiExtensionModule>[0], lifecycle?: PiSessionLifecycle, options: AgentContextOptions = {}): void {
  const env = options.env ?? process.env;
  // Availability only; neither the environment nor HerdR focus proves identity.
  if (env[PA_PI_EXECUTION_MODE_ENV] !== "foreground" || !/^d-[a-f0-9]{6}$/.test(env.PA_DEPLOYMENT_ID ?? "")) return;
  const capture = options.capture ?? captureSessionView;
  const pid = options.currentPiPid ?? process.pid;
  let active: OpenPanel | undefined;
  let flight: Promise<SessionViewCapture> | undefined;
  let disposed = false;

  const close = () => {
    const previous = active;
    active = undefined;
    if (previous) {
      hide(previous);
      previous.context.ui.setWidget(WIDGET, undefined);
    }
  };

  const toggle = (rawContext: unknown) => {
    const context = rawContext as ExtensionContext;
    if (disposed || !context?.hasUI) return;
    if (context.mode !== "tui") {
      context.ui.notify("Agent Context requires the Pi terminal UI. Use ppa sessions for a read-only list.", "info");
      return;
    }
    if (active) { close(); return; }
    const view: OpenPanel = { context };
    active = view;
    let tooSmall = false;
    try {
      // A zero-line, below-editor widget owns this non-modal overlay. Use the
      // exact TUI handle to close it: older Pi custom-overlay completion pops
      // the top overlay, which could be another panel or an operator prompt.
      context.ui.setWidget(WIDGET, (tui) => {
        const refresh = () => {
          if (active !== view || (request && flight === request)) return;
          panel.setState({ state: "loading" });
          if (flight) {
            // A closed overlay's unfinished read is discarded, not republished.
            // Wait once, without starting parallel capture or retaining old rows.
            if (!waiting) {
              waiting = true;
              void flight.then(resume, resume);
            }
            return;
          }
          const read = () => Promise.resolve().then(() => capture());
          request = lifecycle ? lifecycle.trackRegistryAccess(read) : read();
          flight = request;
          const settle = (next?: SessionViewCapture) => {
            flight = undefined;
            request = undefined;
            if (active !== view) return;
            panel.setState(next ? { state: "ready", view: next, rows: agentViewRows(next, pid) } : { state: "unavailable" });
          };
          void request.then(settle, () => settle());
        };
        const panel = new AgentContextPanel(tui, refresh, close);
        let request: Promise<SessionViewCapture> | undefined;
        let waiting = false;
        const resume = () => { waiting = false; refresh(); };
        if (!fits(tui.terminal.columns, tui.terminal.rows)) tooSmall = true;
        else {
          view.handle = tui.showOverlay(panel, { ...contextOverlayOptions(), visible: fits });
          refresh();
        }
        return { render: () => [], invalidate: () => {}, dispose: () => {
          hide(view);
          if (active === view) active = undefined;
        } };
      }, { placement: "belowEditor" });
      if (tooSmall) {
        close();
        context.ui.notify(`Agent Context needs ${MIN_COLUMNS} columns and ${MIN_ROWS} rows. Enlarge the terminal or use ppa sessions.`, "info");
      }
    } catch {
      close();
      context.ui.notify("Agent Context could not open. Use ppa sessions for a read-only list.", "warning");
    }
  };
  pi.registerCommand?.(AGENT_CONTEXT_COMMAND, { description: SHORT_DESCRIPTION, handler: (_args, ctx) => toggle(ctx) });
  pi.registerShortcut?.(AGENT_CONTEXT_SHORTCUT, { description: SHORT_DESCRIPTION, handler: toggle });
  pi.on?.("session_start", () => close());
  pi.on?.("session_shutdown", () => { disposed = true; close(); });
}

export const registerAgentContextUiModule: PiExtensionModule = (pi, lifecycle) => registerAgentContextUi(pi, lifecycle);
