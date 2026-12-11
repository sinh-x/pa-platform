import { isAbsolute } from "node:path";
import type { Readable } from "node:stream";
import { ContextNativeReader, type ContextTicketSummary } from "../../context/context-reader.js";
import { collectContext, initialContextSnapshot, type PaContextSnapshot } from "../../context/context-state.js";
import type { ContextTicketState } from "../../context/context-ticket.js";
import { collectGitContext, type GitContextState } from "../../context/git-context-state.js";
import { formatCompactContext, formatContextLines, formatTicketLines } from "../../context/render.js";
import { formatGitContextLines } from "../../context/render-git.js";
import { contextText, CONTEXT_VIEW_LIMIT } from "../../context/context-text.js";
import { deploymentTaskSnapshotPath, readDeploymentTaskSnapshot, sanitizeDeploymentTaskText } from "../../deploy/task-snapshot.js";
import { getDeployPaths } from "../../deploy/paths.js";
import { formatBoundedFiveFieldDiagnostic } from "../../repos.js";
import { parseFlagPairs, type CliIo } from "../utils.js";

const VIEWS = ["context", "ticket", "git"] as const;
type View = typeof VIEWS[number];
const STATUSLINE_MS = 500;
const LIMIT = 32 * 1024;

interface ContextResult extends PaContextSnapshot {
  taskSnapshotAvailable: boolean;
  ticket?: ContextTicketSummary;
  gitComparison?: GitContextState;
}

function readStatusInput(input: Readable, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const cleanup = () => {
      input.off("data", onData).off("end", onEnd).off("error", onError);
      signal.removeEventListener("abort", onError);
      input.pause();
    };
    const onError = () => { cleanup(); reject(new Error("Status input unavailable")); };
    const onData = (chunk: Buffer | string) => {
      const buffer = Buffer.from(chunk);
      length += buffer.length;
      if (length > LIMIT) onError();
      else chunks.push(buffer);
    };
    const onEnd = () => {
      cleanup();
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { reject(new Error("Invalid status input")); }
    };
    input.on("data", onData).once("end", onEnd).once("error", onError);
    signal.addEventListener("abort", onError, { once: true });
  });
}

function statusLine(snapshot: PaContextSnapshot, input: unknown, hideTasks = false): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid status input");
  const payload = input as { cwd?: unknown; workspace?: { current_dir?: unknown }; model?: { display_name?: unknown; id?: unknown }; context_window?: { used_percentage?: unknown } };
  const clean = (value: unknown) => typeof value === "string" ? sanitizeDeploymentTaskText(value).slice(0, 512) : undefined;
  const percent = payload.context_window?.used_percentage;
  const cwd = clean(payload.workspace?.current_dir) || clean(payload.cwd) || clean(snapshot.repository.cwd);
  const model = clean(payload.model?.display_name) || clean(payload.model?.id) || clean(snapshot.model.model) || "model unavailable";
  const used = typeof percent === "number" && Number.isFinite(percent) && percent >= 0 && percent <= 100 ? `${Math.round(percent)}%` : "unavailable";
  return `${cwd} > ${clean(snapshot.git.branch) || "branch unavailable"} > ${model} > ctx ${used}\n${sanitizeDeploymentTaskText(formatCompactContext(snapshot, { hideTasks })).slice(0, 2048)}`;
}

async function localStatus(input: unknown, deadline: number): Promise<PaContextSnapshot> {
  const payload = input as { cwd?: unknown; workspace?: { current_dir?: unknown } } | undefined;
  const cwd = payload?.workspace?.current_dir ?? payload?.cwd;
  if (typeof cwd !== "string" || cwd.length > 4096 || !isAbsolute(cwd) || /[\u0000-\u001f\u007f-\u009f]/u.test(cwd)) throw new Error("Invalid local status directory");
  return collectContext(initialContextSnapshot({ cwd }, { env: {} }), { cwd }, { env: {}, deadlineMs: Math.max(1, Math.floor(deadline - performance.now())) });
}

async function loadContext(id: string, view: View, options: { deadline?: number; signal?: AbortSignal } = {}): Promise<{ result: ContextResult; ticketState: ContextTicketState } | undefined> {
  const remaining = () => Math.max(1, Math.floor(options.deadline === undefined ? 2_000 : options.deadline - performance.now()));
  const reader = new ContextNativeReader({ deadlineMs: remaining() });
  const abort = () => reader.abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    const observed = await reader.readResult({ kind: "deployment", deploymentId: id, location: true });
    if (!observed.ok || !observed.value.location || options.signal?.aborted) return;
    const { location, project, ticket } = observed.value;
    const env = { PA_DEPLOYMENT_ID: id, PA_TEAM: location.team, PA_MODE: location.mode, PA_PROVIDER: location.provider,
      PA_MODEL: location.model, PA_TICKET_ID: location.launchTicket, PA_REPO_KEY: project, PA_REPO_ROOT: location.root, PA_REPO: location.cwd };
    let todo;
    try { todo = { action: "list" as const, ...readDeploymentTaskSnapshot(deploymentTaskSnapshotPath(getDeployPaths(id).deployDir), id) }; }
    catch { /* no task evidence, not an empty verified task list */ }
    const input = { cwd: location.cwd, todo };
    const snapshot = await collectContext(initialContextSnapshot(input, { env }), input, { env, deadlineMs: remaining(), deploymentLookup: async () => observed.value });
    const result: ContextResult = { ...snapshot, taskSnapshotAvailable: todo !== undefined };
    let ticketState: ContextTicketState = ticket ? { status: "unavailable" } : { status: "none" };
    if (view === "ticket" && ticket && project) {
      // Use another reader: the first child may still be closing even after delivering its result.
      const detail = await new ContextNativeReader({ deadlineMs: remaining() }).readResult({ kind: "ticket", deploymentId: id, cwd: location.cwd, project, ticket });
      if (detail.ok) {
        result.ticket = detail.value;
        ticketState = { status: "ready", ticket: detail.value, readAt: Date.now() };
      }
    } else if (view === "git") {
      result.gitComparison = await collectGitContext(undefined, { cwd: location.cwd });
      result.stale ||= result.gitComparison.stale;
    }
    return { result, ticketState };
  } finally { options.signal?.removeEventListener("abort", abort); }
}

export async function runContextCommand(argv: string[], io: Required<CliIo>, binary = "pa", stdin: Readable = process.stdin): Promise<number> {
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0]!)) {
    io.stdout(`Usage: ${binary} context [--deployment <id>] [--view context|ticket|git] [--json]\n       ${binary} context --view git [--local] [--json]\nShow read-only deployment context, or inspect Git in the current directory.\nWhen no deployment is selected, the Git view is local. Use --local to force that view inside a deployment.`);
    return 0;
  }
  const parsed = parseFlagPairs(argv, new Set(["--deployment", "--view", "--json", "--statusline", "--local"]), new Set(["--json", "--statusline", "--local"]));
  const statusline = argv.includes("--statusline");
  const unavailable = (reason: string) => {
    if (statusline) { io.stdout("PA:unavailable"); return 0; }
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
    if (statusline) {
      const controller = new AbortController();
      const deadline = performance.now() + STATUSLINE_MS;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const expired = new Promise<undefined>(resolve => { timer = setTimeout(() => { resolve(undefined); controller.abort(); }, STATUSLINE_MS); });
        const input = readStatusInput(stdin, controller.signal);
        const tracked = explicitId === undefined && process.env["PA_TRACK_ONLY"] === "1";
        // A thin run need not have a registered checkout. Prepare the local
        // footer in parallel, but prefer verified PA context when available.
        const localRead = tracked || id === undefined ? input.then(value => localStatus(value, deadline)).catch(() => undefined) : undefined;
        const snapshot = id === undefined ? localRead : loadContext(id, view, {
          deadline: tracked ? deadline - Math.floor(STATUSLINE_MS * 0.25) : deadline, signal: controller.signal,
        }).then(loaded => loaded?.result ?? localRead);
        const ready = await Promise.race([Promise.all([input, snapshot]), expired]);
        if (!ready?.[1] || performance.now() >= deadline) return unavailable("");
        io.stdout(statusLine(ready[1], ready[0], id === undefined || tracked));
        return 0;
      } finally { clearTimeout(timer); controller.abort(); }
    }
    const loaded = await loadContext(id!, view);
    if (!loaded) return unavailable("the deployment could not be verified in the registry. Check its ID and repository registration.");
    const { result, ticketState } = loaded;
    if (parsed.booleans.has("--json")) io.stdout(JSON.stringify(result, null, 2));
    else {
      const lines = view === "ticket" ? formatTicketLines(result, ticketState)
        : view === "git" && result.gitComparison ? formatGitContextLines(result.gitComparison, result.repository.cwd)
          : [...formatContextLines(result), ...(!result.taskSnapshotAvailable ? ["Task snapshot unavailable; task counts are unverified."] : [])];
      io.stdout(contextText(lines.join("\n"), CONTEXT_VIEW_LIMIT));
    }
    return 0;
  } catch { return unavailable("could not read deployment context. The session was not changed."); }
}
