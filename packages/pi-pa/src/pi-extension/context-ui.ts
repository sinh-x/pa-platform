/*
 * Adapted from the MIT-licensed Pi 0.80.8 status-line and overlay examples:
 * examples/extensions/status-line.ts and examples/extensions/overlay-qa-tests.ts
 *
 * The PA variant uses additive status (never a custom footer) and an initially
 * hidden, responsive right-side context overlay.
 */

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { associateDeploymentTicket } from "@pa-platform/pa-core/ticket-association";
import { Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type OverlayHandle, type TUI } from "@earendil-works/pi-tui";
import type { PiExtensionModule, PiSessionLifecycle } from "./index.js";
import { readerContextOverlayOptions } from "./context-overlay-layout.js";
import { contextText, CONTEXT_VIEW_LIMIT } from "./context-text.js";
import { hasTaskOwner, observeTasks } from "@pa-platform/pa-core/task-client";
import type { TodoDetails } from "./todo.js";
import { ContextNativeReader, type ContextTicketSummary } from "./context-reader.js";
import { ContextTicketReader, type ContextTicketBinding, type ContextTicketState } from "./context-ticket.js";
import {
  CONTEXT_LOOKUP_DEADLINE_MS,
  CONTEXT_REFRESH_INTERVAL_MS,
  CONTEXT_REGISTRY_TTL_MS,
  ContextRefreshLimiter,
  collectContext,
  initialContextSnapshot,
  initialFooterContextSnapshot,
  requestDisplayCacheRefresh,
  todoContext,
  todoDetailsFromBranch,
  type ContextCollectorDependencies,
  type ContextRefreshInput,
  type PaContextSnapshot,
} from "./context-state.js";

import {
  cellWidth, collectGitDisplaySummary, describeVerificationFailure, formatContextLines as formatSessionContextLines, formatTicketLines as formatSessionTicketLines, fragmentsOfRow,
  gitStatusGroups, rowText, sessionStatusGroups, statusIdentityFromSnapshot, statusTasksFromSnapshot,
  type GitDisplaySummary, type StatusDisplayInput, type StatusGroup, type StatusKind,
} from "@pa-platform/pa-core/session-context";

export const CONTEXT_STATUS_ID = "pa-context";
/** The near-editor widget also holds session groups that exceed the status slot. */
export const CONTEXT_GIT_WIDGET_ID = "pa-context-git";
/** Pi shares the status line with other extensions; keep this much spare. */
const PI_STATUS_MARGIN = 2;

const PI_THEME: Partial<Record<StatusKind, ThemeColorName>> = {
  git: "accent", branch: "accent", add: "toolDiffAdded", del: "toolDiffRemoved", label: "dim", separator: "dim",
  untracked: "muted", warning: "warning", ticket: "accent", progress: "accent",
};
type ThemeColorName = Parameters<Theme["fg"]>[0];
type StatusStyle = (kind: StatusKind, text: string) => string;

function styledGroups(groups: StatusGroup[], style?: StatusStyle): string {
  return fragmentsOfRow({ groups }).map(({ kind, text }) => style ? style(kind, text) : text).join("");
}

/**
 * Pi already shows path, branch, usage, model and thinking level. PA adds its
 * session row and, when it fits, a labelled Git comparison; otherwise the Git
 * row moves to a near-editor widget. Values are never cut.
 */
export function piStatusLayout(snapshot: PaContextSnapshot, git: GitDisplaySummary | undefined, hideTasks: boolean | undefined, columns?: number, style?: StatusStyle): { status: string; git?: StatusGroup[] } {
  const input: StatusDisplayInput = {
    identity: statusIdentityFromSnapshot(snapshot),
    tasks: statusTasksFromSnapshot(snapshot, { hidden: !!hideTasks, available: true }),
    ...(git ? { git } : {}),
  };
  const groups = git && git.state !== "not-git" ? gitStatusGroups(input) : [];
  const gitRow: StatusGroup[] = groups.length ? [[{ text: "Git ", kind: "label" }, ...groups[0]!], ...groups.slice(1)] : [];
  const budget = columns === undefined ? undefined : Math.max(0, columns - PI_STATUS_MARGIN);
  const full = sessionStatusGroups(input);
  const combined = [...full, ...gitRow];
  if (budget === undefined || cellWidth(rowText({ groups: combined })) <= budget) return { status: styledGroups(combined, style) };
  const groupsInSlot = cellWidth(rowText({ groups: full })) <= budget
    ? full : sessionStatusGroups(input, { taskText: false });
  let end = groupsInSlot.length;
  while (end && cellWidth(rowText({ groups: groupsInSlot.slice(0, end) })) > budget) end--;
  const extra = [...groupsInSlot.slice(end), ...gitRow];
  return { status: styledGroups(groupsInSlot.slice(0, end), style), ...(extra.length ? { git: extra } : {}) };
}

/** Whole groups per line, wrapped at the widget width. */
export function piGitWidgetLines(groups: StatusGroup[], width: number, style?: StatusStyle): string[] {
  const lines: StatusGroup[][] = [[]];
  for (const group of groups) {
    if (cellWidth(rowText({ groups: [group] })) > width) {
      if (width >= 25) return ["Widen pane to see details"];
      if (width >= 14) return ["Details hidden", "Widen the pane"];
      return [width >= 10 ? "Widen pane" : width >= 5 ? "Widen" : width > 0 ? "…" : ""];
    }
    const line = lines[lines.length - 1]!;
    if (line.length && cellWidth(rowText({ groups: [...line, group] })) > width) lines.push([group]);
    else line.push(group);
  }
  return lines.filter(line => line.length).map(line => styledGroups(line, style));
}

export interface ContextUiModuleOptions {
  collector?: ContextCollectorDependencies;
  observe?: typeof observeTasks;
  limiter?: ContextRefreshLimiter;
  lifecycle?: PiSessionLifecycle;
  associateTicket?: typeof associateDeploymentTicket;
  /** Disable ticket reassociation. */
  readOnly?: boolean;
  /** Hide task state in views that don't provide a todo tool. */
  hideTasks?: boolean;
  readerNode?: string;
  /** A fixed ticket may be displayed and inspected but not reassociated here. */
  fixedTicket?: boolean;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
  ticketLookup?: (binding: ContextTicketBinding) => Promise<ContextTicketSummary | undefined>;
  /** Read-only Git summary for the PA row. Defaults to the shared collector unless a Git lookup is injected. */
  gitSummary?: (cwd: string, signal: AbortSignal) => Promise<GitDisplaySummary | undefined>;
  /** Terminal width; defaults to the TUI output's columns. */
  columns?: () => number | undefined;
}

export function registerContextUiModuleWithOptions(pi: Parameters<PiExtensionModule>[0], options: ContextUiModuleOptions = {}): void {
  const hideTasks = options.hideTasks ?? options.readOnly;
  let currentContext: ExtensionContext | undefined;
  let gitSummary: GitDisplaySummary | undefined;
  let gitWidgetGroups: StatusGroup[] | undefined;
  let gitWidgetShown = false;
  let gitWidgetTui: { requestRender(): void } | undefined;
  const readGitSummary = options.gitSummary ?? (options.collector?.gitLookup ? undefined
    : (cwd: string, signal: AbortSignal) => collectGitDisplaySummary(cwd, { signal, deadlineMs: CONTEXT_LOOKUP_DEADLINE_MS }));
  let gitController: AbortController | undefined;
  const statusStyle = (theme?: Theme): StatusStyle | undefined => {
    if (!theme?.fg || (options.collector?.env ?? process.env).NO_COLOR) return;
    return (kind, text) => PI_THEME[kind] && text.trim() ? theme.fg(PI_THEME[kind]!, text) : text;
  };
  const columns = options.columns ?? (() => process.stdout.columns);
  const onResize = () => publish();
  let resizeListening = false;
  let refreshInput: ContextRefreshInput = { cwd: process.cwd() };
  let snapshot: PaContextSnapshot;
  let sidebar: ContextSidebarComponent | undefined;
  let overlayHandle: OverlayHandle | undefined;
  let overlayHidden = true;
  let overlayDone: (() => void) | undefined;
  let periodicRefreshTimer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;
  let detailRefreshing = false;
  const detailSnapshot = (): PaContextSnapshot => detailRefreshing && snapshot.deployment.projectionAvailable
    ? { ...snapshot, deployment: { ...snapshot.deployment, projectionAvailable: false, stale: true, ticket: undefined,
      lastVerifiedTicket: snapshot.deployment.ticket }, stale: true }
    : snapshot;
  const limiter = options.limiter ?? new ContextRefreshLimiter();
  const nativeReader = options.collector?.nativeReader ?? new ContextNativeReader({ nodeExecutable: options.readerNode });
  const detailNativeReader = new ContextNativeReader({ nodeExecutable: options.readerNode });
  const collector = { ...options.collector, nativeReader, persistDisplay: true };
  const taskEnv = collector.env ?? process.env;
  const owned = taskEnv.PA_TRACK_ONLY === "1" &&
    (!!taskEnv.PA_TASK_SOCKET || !!taskEnv.PA_DEPLOYMENT_DIR && hasTaskOwner(taskEnv.PA_DEPLOYMENT_DIR));
  const observe = options.observe ?? observeTasks;
  const withheld = () => initialContextSnapshot({
    cwd: refreshInput.cwd, todo: { ...emptyTodoDetails(), notice: "Task state unavailable" },
  }, { env: {} });
  snapshot = owned ? withheld() : initialContextSnapshot(refreshInput, options.collector);
  let observationGeneration = 0;
  let refreshFlight: Promise<void> | undefined;
  let refreshPending = false;
  let forceRegistry = false;
  let registryInFlight = false;
  let lastRegistryAttempt: number | undefined;
  const now = options.collector?.now ?? Date.now;
  const ticketReader = new ContextTicketReader(options.ticketLookup ?? (async binding => {
    const result = await detailNativeReader.readResult({ kind: "ticket", ...binding });
    return result.ok ? result.value : undefined;
  }), () => sidebar?.requestRender());

  const setGitWidget = (groups: StatusGroup[] | undefined) => {
    gitWidgetGroups = groups;
    const ui = currentContext?.ui;
    if (!ui?.setWidget) return;
    if (groups && !gitWidgetShown) {
      gitWidgetShown = true;
      ui.setWidget(CONTEXT_GIT_WIDGET_ID, (tui, theme) => {
        gitWidgetTui = tui;
        return { render: (width: number) => gitWidgetGroups ? piGitWidgetLines(gitWidgetGroups, width, statusStyle(theme)) : [], invalidate() {} };
      }, { placement: "belowEditor" });
    } else if (!groups && gitWidgetShown) {
      gitWidgetShown = false;
      gitWidgetTui = undefined;
      ui.setWidget(CONTEXT_GIT_WIDGET_ID, undefined);
    } else gitWidgetTui?.requestRender();
  };

  const publish = () => {
    if (disposed) return;
    ticketReader.observe(detailSnapshot());
    if (!currentContext?.hasUI) return;
    const view = piStatusLayout(snapshot, gitSummary, hideTasks, currentContext.mode === "tui" ? columns() : undefined, statusStyle(currentContext.ui.theme));
    currentContext.ui.setStatus(CONTEXT_STATUS_ID, view.status);
    setGitWidget(view.git);
    sidebar?.requestRender();
  };

  // All observations, including command preflight, share one coalescing lane.
  const refreshNow = (force = false): Promise<void> => {
    if (disposed) return Promise.resolve();
    refreshPending = true;
    forceRegistry ||= force;
    if (refreshFlight) return refreshFlight;
    refreshFlight = (async () => {
      while (refreshPending && !disposed) {
        refreshPending = false;
        const generation = observationGeneration;
        // Never seed, collect or publish a launch projection from copied
        // environment variables. Bind both sides of a slow registry read.
        const proof = owned ? await observe(taskEnv).catch(() => undefined) : undefined;
        if (disposed || generation !== observationGeneration) continue;
        if (owned && !proof) {
          snapshot = withheld();
          gitSummary = undefined;
          lastRegistryAttempt = undefined;
          publish();
          continue;
        }
        const started = now();
        const due = detailRefreshing || forceRegistry || lastRegistryAttempt === undefined || started - lastRegistryAttempt >= CONTEXT_REGISTRY_TTL_MS
          || snapshot.repository.cwd !== refreshInput.cwd;
        forceRegistry = false;
        if (due) lastRegistryAttempt = started;
        registryInFlight = due;
        const input = { ...refreshInput, thinking: pi.getThinkingLevel?.() ?? refreshInput.thinking };
        gitController = new AbortController();
        const [next, git] = await Promise.all([
          collectContext(snapshot, input, { ...collector, skipRegistry: !due }).finally(() => { registryInFlight = false; }),
          readGitSummary?.(input.cwd, gitController.signal).catch(() => undefined),
        ]);
        if (proof && !disposed && generation === observationGeneration) {
          const result = await observe(taskEnv, proof).catch(() => undefined);
          if (disposed || generation !== observationGeneration) continue;
          if (!result) {
            snapshot = withheld();
            gitSummary = undefined;
            lastRegistryAttempt = undefined;
            publish();
            continue;
          }
          next.todo = todoContext(result?.view.state === "current" ? { ...result.view.snapshot, action: "list" }
            : { ...emptyTodoDetails(), notice: "Task state unavailable" });
        }
        if (!disposed && generation === observationGeneration) {
          // An invalidated detail read hands its refresh to the next observation.
          // Only the current generation can publish the ticket and clear the wait.
          if (due) detailRefreshing = false;
          snapshot = next;
          // A summary for another directory is never shown; an absent read is unknown.
          gitSummary = readGitSummary && refreshInput.cwd === input.cwd ? git ?? { state: "unavailable", comparison: { state: "unknown" } } : undefined;
          publish();
        }
      }
    })().finally(() => { refreshFlight = undefined; });
    return refreshFlight;
  };

  const requestRefresh = (patch: Partial<ContextRefreshInput> = {}) => {
    if (disposed) return;
    refreshInput = {
      ...refreshInput,
      ...patch,
      model: patch.model ?? refreshInput.model,
      todo: patch.todo ?? refreshInput.todo,
    };
    limiter.request(refreshNow);
  };

  const stopPeriodicRefresh = () => {
    if (periodicRefreshTimer === undefined) return;
    (options.clearInterval ?? clearInterval)(periodicRefreshTimer);
    periodicRefreshTimer = undefined;
  };

  const startPeriodicRefresh = () => {
    stopPeriodicRefresh();
    if (disposed || (!owned && !snapshot.deployment.id)) return;
    periodicRefreshTimer = (options.setInterval ?? setInterval)(requestRefresh, CONTEXT_REFRESH_INTERVAL_MS);
    periodicRefreshTimer.unref?.();
  };

  const setOverlayVisible = (visible: boolean) => {
    overlayHidden = !visible;
    overlayHandle?.setHidden(!visible);
    if (visible) overlayHandle?.focus();
    else overlayHandle?.unfocus();
    ticketReader.setOpen(visible && sidebar?.activeTab === "ticket");
    if (!visible) detailNativeReader.abort();
  };

  const ensureOverlay = (context: ExtensionContext) => {
    if (overlayHandle || context.mode !== "tui") return;
    overlayHidden = false;
    const overlayGeneration = observationGeneration;
    void context.ui.custom<void>(
      (tui, theme, _keybindings, done) => {
        if (disposed || overlayGeneration !== observationGeneration) {
          done();
          return { render: () => [], invalidate() {} };
        }
        overlayDone = () => done();
        sidebar = new ContextSidebarComponent(tui, theme, detailSnapshot, () => setOverlayVisible(false), {
          getTicketState: () => ticketReader.state,
          hideTasks,
          onTab: tab => {
            ticketReader.setOpen(!overlayHidden && tab === "ticket");
            if (tab !== "ticket") detailNativeReader.abort();
          },
          retry: () => ticketReader.retry(),
          isFocused: () => overlayHandle?.isFocused?.() ?? true,
        });
        return sidebar;
      },
      {
        overlay: true,
        overlayOptions: {
          ...readerContextOverlayOptions(),
          visible: (width, height) => {
            const visible = readerContextOverlayOptions().visible!(width, height);
            ticketReader.setOpen(visible && !overlayHidden && sidebar?.activeTab === "ticket");
            if (!visible) detailNativeReader.abort();
            return visible;
          },
        },
        onHandle: (handle) => {
          if (disposed || overlayGeneration !== observationGeneration) { handle.setHidden(true); return; }
          overlayHandle = handle;
          handle.focus();
        },
      },
    );
  };

  const toggle = (rawContext: unknown) => {
    const context = rawContext as ExtensionContext;
    if (context.mode !== "tui") {
      context.ui.notify("PA context sidebar requires TUI mode.", "warning");
      return;
    }
    currentContext = context;
    if ((!overlayHandle || overlayHidden) && (owned || snapshot.deployment.id)) {
      // Withhold current-ticket claims while opening against a live observation.
      // An already-running registry observation can serve the detail open too.
      detailRefreshing = true;
      ticketReader.observe(detailSnapshot());
      if (!registryInFlight) void refreshNow(true);
    }
    if (!overlayHandle) {
      ensureOverlay(context);
      return;
    }
    setOverlayVisible(overlayHidden);
  };

  const associateContextTicket = async (targetTicket: string, context: ExtensionContext): Promise<void> => {
    if (context.mode !== "tui") {
      context.ui.notify("PA ticket interaction is unavailable outside TUI mode.", "warning");
      return;
    }
    currentContext = context;
    refreshInput = {
      ...refreshInput,
      cwd: context.cwd,
      model: context.model ? { provider: context.model.provider, id: context.model.id } : refreshInput.model,
    };
    if (!snapshot.deployment.id) {
      context.ui.notify("PA ticket interaction requires a managed deployment.", "warning");
      return;
    }

    await refreshNow(true);
    if (disposed) return;
    if (!snapshot.deployment.projectionAvailable || snapshot.deployment.stale) {
      const message = describeVerificationFailure(snapshot.deployment.lastVerificationFailure);
      context.ui.notify([
        "Ticket association not started: Pi could not verify the current ticket.",
        "Condition: The request stopped before any input or write.",
        "Source: PA Context's read-only deployment verification.",
        `Reason: ${message}`,
        "Correction: Check the PA Context sidebar for the latest verification. Impact: read-only. Actor: operator. New approval: not required. Prerequisite: Pi TUI.",
        "Resume Action: Retry the original request only when Context shows a verified ticket or verified none. The request checks verification again before proceeding.",
      ].join("\n"), "warning");
      return;
    }

    const associationGeneration = observationGeneration;
    const deploymentId = snapshot.deployment.id;
    const currentTicket = snapshot.deployment.ticket;
    const currentLabel = currentTicket ?? "none";
    const reason = await context.ui.input(
      `Associate deployment ticket\nCurrent: ${currentLabel}\nTarget: ${targetTicket}`,
      "Required reason (1-1000 characters)",
    );
    if (reason === undefined) {
      context.ui.notify("PA ticket association cancelled; no changes were written.", "info");
      return;
    }
    if (reason.trim().length === 0) {
      context.ui.notify("PA ticket association requires a non-empty reason; no changes were written.", "warning");
      return;
    }
    if (currentTicket && currentTicket !== targetTicket) {
      const confirmed = await context.ui.confirm(
        "Replace current deployment ticket?",
        `Current: ${currentTicket}\nTarget: ${targetTicket}\nReason: ${reason.trim()}`,
      );
      if (!confirmed) {
        context.ui.notify("PA ticket association cancelled; no changes were written.", "info");
        return;
      }
    }

    if (disposed || associationGeneration !== observationGeneration) return;
    try {
      const associateTicket = options.associateTicket ?? associateDeploymentTicket;
      const operation = () => associateTicket({
        deploymentId: deploymentId!,
        ticketId: targetTicket,
        expectedTicketId: currentTicket ?? null,
        actor: deploymentActor(snapshot),
        reason,
      });
      const result = options.lifecycle
        ? await options.lifecycle.trackRegistryAccess(operation)
        : operation();
      if (disposed || associationGeneration !== observationGeneration) return;
      observationGeneration++;
      detailRefreshing = false;
      if (result.writeOccurred) requestDisplayCacheRefresh(result.deploymentId, collector.env ?? process.env);
      snapshot = {
        ...snapshot,
        deployment: {
          ...snapshot.deployment,
          ticket: result.currentTicketId,
          projectionAvailable: true,
          stale: false,
        },
        stale: snapshot.git.stale,
      };
      publish();
      context.ui.notify(
        `PA current ticket: ${result.currentTicketId} (previous: ${result.previousTicketId ?? "none"}; ${result.writeOccurred ? "association written" : "already current"}).`,
        "info",
      );
    } catch (error) {
      context.ui.notify(error instanceof Error ? error.message : String(error), "error");
    }
  };

  pi.registerCommand?.("pa-context", {
    description: options.readOnly ? "Toggle read-only PA context" : options.fixedTicket ? "Toggle PA context for this fixed ticket" : "Toggle PA context or associate a ticket with: /pa-context ticket <ticket-id>",
    handler: async (args, rawContext) => {
      const trimmed = args.trim();
      if (!trimmed) {
        toggle(rawContext);
        return;
      }
      const parts = trimmed.split(/\s+/);
      const context = rawContext as ExtensionContext;
      if (options.readOnly) {
        context.ui.notify("No ticket changed. Use /pa-context without arguments to open the read-only panel.", "info");
        return;
      }
      if (options.fixedTicket) {
        context.ui.notify("Builder Manager keeps the ticket selected at launch. Use /pa-context without arguments to inspect it.", "info");
        return;
      }
      if (parts.length !== 2 || parts[0] !== "ticket" || !parts[1]) {
        context.ui.notify("Usage: /pa-context ticket <ticket-id>", "warning");
        return;
      }
      await associateContextTicket(parts[1], context);
    },
  });
  pi.registerShortcut?.("alt+i", {
    description: "Toggle the PA context sidebar",
    handler: (context) => toggle(context),
  });

  pi.on?.("session_start", (_event, rawContext) => {
    disposed = false;
    gitController?.abort();
    observationGeneration++;
    detailRefreshing = false;
    currentContext = rawContext as ExtensionContext;
    const context = currentContext;
    refreshInput = {
      cwd: context.cwd,
      model: context.model ? { provider: context.model.provider, id: context.model.id } : undefined,
      todo: owned ? undefined : todoDetailsFromBranch(context.sessionManager.getBranch()) ?? emptyTodoDetails(),
    };
    refreshInput.thinking = pi.getThinkingLevel?.();
    snapshot = owned ? withheld() : initialFooterContextSnapshot(refreshInput, collector.env ?? process.env);
    gitSummary = undefined;
    if (context.mode === "tui" && !resizeListening && process.stdout.isTTY) { process.stdout.on("resize", onResize); resizeListening = true; }
    forceRegistry = true;
    lastRegistryAttempt = undefined;
    publish();
    requestRefresh();
    startPeriodicRefresh();
  });

  pi.on?.("model_select", (rawEvent, rawContext) => {
    currentContext = rawContext as ExtensionContext;
    const event = rawEvent as { model?: { provider?: string; id?: string } };
    requestRefresh({ model: event.model });
  });

  pi.on?.("thinking_level_select", (event, rawContext) => {
    currentContext = rawContext as ExtensionContext;
    requestRefresh({ thinking: (event as { level?: string }).level });
  });

  pi.on?.("tool_result", (rawEvent, rawContext) => {
    currentContext = rawContext as ExtensionContext;
    const event = rawEvent as { toolName?: string; details?: unknown };
    if (owned && event.toolName === "todo") { observationGeneration++; requestRefresh(); return; }
    if (event.toolName === "todo" && isTodoDetails(event.details)) requestRefresh({ todo: event.details });
  });

  if (owned) for (const event of ["session_before_tree", "session_before_switch", "session_before_fork"]) {
    pi.on?.(event, () => {
      observationGeneration++;
      gitController?.abort();
      snapshot = withheld();
      gitSummary = undefined;
      forceRegistry = true;
      publish();
    });
  }
  pi.on?.("session_tree", (_event, rawContext) => {
    currentContext = rawContext as ExtensionContext;
    if (owned) { observationGeneration++; requestRefresh(); return; }
    requestRefresh({ todo: todoDetailsFromBranch(currentContext.sessionManager.getBranch()) ?? emptyTodoDetails() });
  });

  pi.on?.("turn_end", (_event, rawContext) => {
    currentContext = rawContext as ExtensionContext;
    requestRefresh();
  });

  const cleanup = async () => {
    if (disposed) return;
    disposed = true;
    gitController?.abort();
    observationGeneration++;
    refreshPending = false;
    ticketReader.setOpen(false);
    nativeReader.abort();
    detailNativeReader.abort();
    stopPeriodicRefresh();
    const settlement = limiter.dispose();
    if (resizeListening) { process.stdout.off("resize", onResize); resizeListening = false; }
    try {
      currentContext?.ui.setStatus(CONTEXT_STATUS_ID, undefined);
      if (gitWidgetShown) currentContext?.ui.setWidget?.(CONTEXT_GIT_WIDGET_ID, undefined);
      gitWidgetShown = false;
      gitWidgetGroups = undefined;
      gitWidgetTui = undefined;
      overlayDone?.();
    } finally {
      overlayHandle = undefined;
      overlayDone = undefined;
      sidebar = undefined;
      currentContext = undefined;
      await settlement;
      await refreshFlight;
    }
  };

  if (options.lifecycle) options.lifecycle.addShutdownStep(cleanup);
  else pi.on?.("session_shutdown", cleanup);
}

export const registerContextUiModule: PiExtensionModule = (pi, lifecycle) => registerContextUiModuleWithOptions(pi, { lifecycle });

export { formatCompactContext } from "@pa-platform/pa-core/session-context";
const PI_TEXT_HINTS = { autoRetry: "Pi checks again automatically.", loading: "Reading current ticket; you can keep editing after Esc.", retry: "Ticket details unavailable. Press r to retry this read; association is unchanged." };
export const formatContextLines = (snapshot: PaContextSnapshot, hideTasks?: boolean) => formatSessionContextLines(snapshot, { ...PI_TEXT_HINTS, hideTasks });
export const formatTicketLines = (snapshot: PaContextSnapshot, state: ContextTicketState) => formatSessionTicketLines(snapshot, state, PI_TEXT_HINTS);

export interface ContextSidebarOptions {
  getTicketState?: () => ContextTicketState;
  hideTasks?: boolean;
  onTab?: (tab: "context" | "ticket") => void;
  retry?: () => void;
  isFocused?: () => boolean;
}

export class ContextSidebarComponent {
  activeTab: "context" | "ticket" = "context";
  private offsets = { context: 0, ticket: 0 };
  private pageSize = 1;
  private rowCount = 0;
  private layoutText?: string;
  private layoutWidth?: number;
  private layoutRows: string[] = [];
  private cachedWidth?: number;
  private cachedHeight?: number;
  private cachedLines?: string[];

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly getSnapshot: () => PaContextSnapshot,
    private readonly hide: () => void,
    private readonly options: ContextSidebarOptions = {},
  ) {}

  handleInput(data: string): void {
    if ((this.tui.terminal?.columns ?? 120) < 100 || (this.tui.terminal?.rows ?? 40) < 6 || this.options.isFocused?.() === false) return;
    if (matchesKey(data, Key.escape) || matchesKey(data, "alt+i")) { this.hide(); return; }
    if (matchesKey(data, Key.tab) || matchesKey(data, "shift+tab")) {
      this.activeTab = this.activeTab === "context" ? "ticket" : "context";
      this.options.onTab?.(this.activeTab);
    } else if (data === "r" && this.activeTab === "ticket") this.options.retry?.();
    else if (matchesKey(data, Key.up)) this.offsets[this.activeTab]--;
    else if (matchesKey(data, Key.down)) this.offsets[this.activeTab]++;
    else if (matchesKey(data, Key.pageUp)) this.offsets[this.activeTab] -= this.pageSize;
    else if (matchesKey(data, Key.pageDown)) this.offsets[this.activeTab] += this.pageSize;
    else if (matchesKey(data, Key.home)) this.offsets[this.activeTab] = 0;
    else if (matchesKey(data, Key.end)) this.offsets[this.activeTab] = this.rowCount;
    else return;
    this.offsets[this.activeTab] = Math.max(0, this.offsets[this.activeTab]);
    this.requestRender();
  }

  render(width: number): string[] {
    const height = Math.max(1, Math.floor((this.tui.terminal?.rows ?? 40) * 0.9));
    if (this.cachedLines && this.cachedWidth === width && this.cachedHeight === height) return this.cachedLines;
    const renderWidth = Math.max(1, width);
    const innerWidth = Math.max(1, renderWidth - 2);
    const border = (text: string) => this.theme.fg("border", text);
    const pad = (text: string) => {
      const truncated = truncateToWidth(text, innerWidth, "…");
      return truncated + " ".repeat(Math.max(0, innerWidth - visibleWidth(truncated)));
    };
    const snapshot = this.getSnapshot();
    const logical = this.activeTab === "context" ? formatContextLines(snapshot, this.options.hideTasks)
      : formatTicketLines(snapshot, this.options.getTicketState?.() ?? { status: "withheld" });
    const text = contextText(logical.join("\n"), CONTEXT_VIEW_LIMIT);
    if (this.layoutText !== text || this.layoutWidth !== innerWidth) {
      this.layoutRows = text.split("\n").flatMap(line => wrapTextWithAnsi(line, Math.max(1, innerWidth - 1)));
      this.layoutText = text;
      this.layoutWidth = innerWidth;
    }
    const rows = this.layoutRows;
    this.rowCount = rows.length;
    this.pageSize = Math.max(1, height - 4);
    this.offsets[this.activeTab] = Math.max(0, Math.min(this.offsets[this.activeTab], Math.max(0, rows.length - this.pageSize)));
    const offset = this.offsets[this.activeTab];
    const lines = [border(`╭${"─".repeat(innerWidth)}╮`)];
    const deployment = snapshot.deployment;
    const ticketLabel = deployment.projectionAvailable && !deployment.stale ? deployment.ticket ?? "none" : "unavailable";
    const tabTitle = this.activeTab === "context" ? " PA [Context] / Ticket" : ` PA Context / [Ticket] ${ticketLabel}`;
    lines.push(border("│") + pad(this.theme.fg("accent", this.theme.bold(contextText(tabTitle)))) + border("│"));
    for (const row of rows.slice(offset, offset + this.pageSize)) lines.push(border("│") + pad(` ${row}`) + border("│"));
    lines.push(border("│") + pad(this.theme.fg("dim", ` ${offset + 1}-${Math.min(rows.length, offset + this.pageSize)}/${rows.length} Tab view | ↑↓ PgUp/PgDn | r retry | Esc hide`)) + border("│"));
    lines.push(border(`╰${"─".repeat(innerWidth)}╯`));
    this.cachedWidth = width;
    this.cachedHeight = height;
    this.cachedLines = lines.map((line) => truncateToWidth(line, renderWidth));
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  requestRender(): void {
    this.invalidate();
    this.tui.requestRender();
  }
}

function deploymentActor(snapshot: PaContextSnapshot): string {
  const identity = [snapshot.deployment.team, snapshot.deployment.mode].filter(Boolean).join("/");
  return identity || `pi/${snapshot.deployment.id ?? "session"}`;
}

function isTodoDetails(value: unknown): value is TodoDetails {
  return Boolean(value && typeof value === "object" && "tasks" in value && Array.isArray(value.tasks) && "nextId" in value);
}

function emptyTodoDetails(): TodoDetails {
  return { action: "list", tasks: [], nextId: 1 };
}
