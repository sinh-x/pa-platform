import { hasTaskOwner, observeTasks } from "../../tracked-hooks/task-client.js";
import type { Readable } from "node:stream";
import { ContextNativeReader, type ContextTicketSummary } from "../../context/context-reader.js";
import { collectContext, initialContextSnapshot, todoContext, type PaContextSnapshot } from "../../context/context-state.js";
import { humanTaskPublication } from "../../deploy/pi-task-current.js";
import type { ContextTicketState } from "../../context/context-ticket.js";
import { collectGitContext, type GitContextState } from "../../context/git-context-state.js";
import { contextClock, formatContextLines, formatTicketLines, taskSegment } from "../../context/render.js";
import { formatGitContextLines } from "../../context/render-git.js";
import { contextText, CONTEXT_VIEW_LIMIT } from "../../context/context-text.js";
import { renderClaudeStatusLine, unavailableStatusLine } from "../../context/statusline.js";
import { displayContextSnapshot, observeDisplayContext } from "../../context/display-context.js";
import { readPublishedTodo } from "../../deploy/task-store.js";
import { deploymentTaskSnapshotPath } from "../../deploy/task-snapshot.js";
import { getDeployPaths } from "../../deploy/paths.js";
import { formatBoundedFiveFieldDiagnostic } from "../../repos.js";
import { parseFlagPairs, type CliIo } from "../utils.js";

const VIEWS = ["context", "ticket", "git"] as const;
type View = typeof VIEWS[number];

interface ContextResult extends PaContextSnapshot {
  taskSnapshotAvailable: boolean;
  ticket?: ContextTicketSummary;
  gitComparison?: GitContextState;
}

// Task timing and publication notices belong to the human display. Preserve
// the existing JSON task shape for all context views, including the active row.
function contextJson(result: ContextResult): string {
  const { tasks, completed, total, active, notice, waiting, frozenAt, unverifiedSave } = result.todo;
  const project = ({ id, text, status, order, dependencies }: typeof tasks[number]) =>
    ({ id, text, status, order, dependencies });
  return JSON.stringify({ ...result, todo: {
    tasks: tasks.map(project), total, completed, active: active && project(active),
    // A launch owner can prove that its save is stale or unavailable. Say so,
    // or a machine reader would take these rows as current. An older Pi save
    // keeps its existing JSON shape.
    // After the end nothing waits any more, so this is the sentence of the text views.
    ...(notice && !unverifiedSave ? { notice: waiting ? taskSegment(result.todo, contextClock(result)) : notice, frozenAt } : {}),
  } }, null, 2);
}

// Resolve at the end of context collection, just before the human text render.
// No JSON, footer, Git or ticket read enters this path.
async function confirmPiClock(snapshot: PaContextSnapshot, id: string, runtime: string | undefined, deadline: number) {
  const d = snapshot.deployment;
  if (runtime !== "pi" || !snapshot.todo.unverifiedSave || !d.projectionAvailable || d.stale ||
      d.status !== "running" || d.id !== id || performance.now() >= deadline) return;
  try {
    const now = new Date();
    const result = await humanTaskPublication(deploymentTaskSnapshotPath(getDeployPaths(id).deployDir), id, runtime, true, now, deadline);
    if (result.snapshot && !result.notice) {
      snapshot.todo = todoContext({ ...result.snapshot, action: "list" });
      snapshot.updatedAt = now.getTime();
    }
  } catch { /* Keep the original saved observation. */ }
}

async function loadContext(id: string, view: View, humanDeadline?: number): Promise<{ result: ContextResult; ticketState: ContextTicketState } | undefined> {
  const reader = new ContextNativeReader({ deadlineMs: 2_000 });
  const observed = await reader.readResult({ kind: "deployment", deploymentId: id, location: true });
  if (!observed.ok || !observed.value.location) return;
  const { location, project, ticket } = observed.value;
  const env = { PA_DEPLOYMENT_ID: id, PA_TEAM: location.team, PA_MODE: location.mode, PA_PROVIDER: location.provider,
    PA_MODEL: location.model, PA_TICKET_ID: location.launchTicket, PA_REPO_KEY: project, PA_REPO_ROOT: location.root, PA_REPO: location.cwd };
  let todo;
  try { todo = readPublishedTodo(deploymentTaskSnapshotPath(getDeployPaths(id).deployDir), id, location.runtime); }
  catch { /* no task evidence, not an empty verified task list */ }
  const input = { cwd: location.cwd, todo };
  const snapshot = await collectContext(initialContextSnapshot(input, { env }), input, { env, deadlineMs: 2_000, deploymentLookup: async () => observed.value });
  const result: ContextResult = { ...snapshot, taskSnapshotAvailable: !!todo && (!todo.notice || !!todo.frozenAt) };
  if (view === "context" && humanDeadline !== undefined) await confirmPiClock(result, id, location.runtime, humanDeadline);
  let ticketState: ContextTicketState = ticket ? { status: "unavailable" } : { status: "none" };
  if (view === "ticket" && ticket && project) {
    // Use another reader: the first child may still be closing even after delivering its result.
    const detail = await new ContextNativeReader({ deadlineMs: 2_000 }).readResult({ kind: "ticket", deploymentId: id, cwd: location.cwd, project, ticket });
    if (detail.ok) {
      result.ticket = detail.value;
      ticketState = { status: "ready", ticket: detail.value, readAt: Date.now() };
    }
  } else if (view === "git") {
    result.gitComparison = await collectGitContext(undefined, { cwd: location.cwd });
    result.stale ||= result.gitComparison.stale;
  }
  return { result, ticketState };
}

export async function runContextCommand(argv: string[], io: Required<CliIo>, binary = "pa", stdin: Readable = process.stdin): Promise<number> {
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0]!)) {
    io.stdout(`Usage: ${binary} context [--deployment <id>] [--view context|ticket|git] [--json]\n       ${binary} context --view git [--local] [--json]\nShow read-only deployment context, or inspect Git in the current directory.\nWhen no deployment is selected, the Git view is local. Use --local to force that view inside a deployment.`);
    return 0;
  }
  const parsed = parseFlagPairs(argv, new Set(["--deployment", "--view", "--json", "--statusline", "--local"]), new Set(["--json", "--statusline", "--local"]));
  const statusline = argv.includes("--statusline");
  const unavailable = (reason: string) => {
    if (statusline) { io.stdout(unavailableStatusLine()); return 0; }
    io.stderr(`Context unavailable: ${reason}`); return 1;
  };
  if ("error" in parsed) return unavailable("use --help for context options.");
  const view = VIEWS.find(value => value === (parsed.values["--view"] ?? "context"));
  if (!view || (statusline && (view !== "context" || parsed.booleans.has("--json")))) return unavailable("choose context, ticket or git with --view (status-line output uses context only).");
  const explicitId = parsed.values["--deployment"];
  const id = explicitId ?? (process.env["PA_DEPLOYMENT_ID"] || undefined);
  const local = parsed.booleans.has("--local");
  if (local && (view !== "git" || explicitId !== undefined || statusline)) {
    if (statusline) return unavailable("");
    io.stderr("Local Git context not opened: incompatible context options.\n" + formatBoundedFiveFieldDiagnostic({
      condition: "The Git read did not start.", source: "Context option check.",
      reason: "--local works only with the Git view and without a named deployment.",
      correction: `Use ${binary} context --view git --local. Impact: read-only. Actor: operator. New approval: not required. Prerequisite: run it from the directory you want to inspect.`,
      resumeAction: "Retry with those options; the option check runs again.",
    }));
    return 1;
  }
  const localGit = view === "git" && (local || id === undefined);
  if (!localGit && ((id === undefined && !statusline) || (id !== undefined && !/^d-[a-zA-Z0-9_-]{1,120}$/.test(id)))) return unavailable("pass a deployment ID with --deployment or run inside a PA session.");
  try {
    if (localGit) {
      const cwd = process.cwd();
      const gitComparison = await collectGitContext(undefined, { cwd, fallbackToActive: true });
      if (parsed.booleans.has("--json")) io.stdout(JSON.stringify({ scope: "local", cwd, gitComparison }, null, 2));
      else io.stdout(contextText(formatGitContextLines(gitComparison, cwd).join("\n"), CONTEXT_VIEW_LIMIT));
      return 0;
    }
    const proof = !statusline && !explicitId && id && (process.env.PA_TASK_SOCKET || hasTaskOwner(getDeployPaths(id).deployDir))
      ? await observeTasks(process.env) : undefined;
    if (statusline) {
      io.stdout(await renderClaudeStatusLine(stdin, { explicitId }));
      return 0;
    }
    const deadline = performance.now() + 2_000;
    if (view === "context" && !explicitId && !parsed.booleans.has("--json")) {
      const record = await observeDisplayContext(id!, process.env, deadline);
      const cwd = record?.projection.location.cwd ?? process.cwd();
      const current = displayContextSnapshot({ cwd }, process.env, record);
      const snapshot = await collectContext(current.snapshot, current.input, { env: current.env, skipRegistry: true });
      await confirmPiClock(snapshot, id!, record?.projection.location.runtime, deadline);
      const lines = [...formatContextLines(snapshot), ...(!current.taskSnapshotAvailable && !snapshot.todo.notice ? ["Task snapshot unavailable; task counts are unverified."] : [])];
      if (proof) await observeTasks(process.env, proof);
      io.stdout(contextText(lines.join("\n"), CONTEXT_VIEW_LIMIT));
      return 0;
    }
    const loaded = await loadContext(id!, view, parsed.booleans.has("--json") ? undefined : deadline);
    if (!loaded) return unavailable("the deployment could not be verified in the registry. Check its ID and repository registration.");
    const { result, ticketState } = loaded;
    if (proof) await observeTasks(process.env, proof);
    if (parsed.booleans.has("--json")) io.stdout(contextJson(result));
    else {
      const lines = view === "ticket" ? formatTicketLines(result, ticketState)
        : view === "git" && result.gitComparison ? formatGitContextLines(result.gitComparison, result.repository.cwd)
          : [...formatContextLines(result), ...(!result.taskSnapshotAvailable && !result.todo.notice ? ["Task snapshot unavailable; task counts are unverified."] : [])];
      io.stdout(contextText(lines.join("\n"), CONTEXT_VIEW_LIMIT));
    }
    return 0;
  } catch { return unavailable("could not read deployment context. The session was not changed."); }
}
