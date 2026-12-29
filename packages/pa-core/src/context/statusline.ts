import { getDeploymentDir } from "../paths.js";
import { hasTaskOwner, observeTasks, type TaskDelivery } from "../tracked-hooks/task-client.js";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import type { Readable } from "node:stream";
import type { PaContextSnapshot } from "./context-state.js";
import { displayContextSnapshot, observeDisplayContext } from "./display-context.js";
import type { DisplayCacheRecord } from "./display-cache.js";
import { collectGitDisplaySummary, type GitDisplaySummary } from "./git-summary.js";
import { layoutStatusLine, statusIdentityFromSnapshot, statusLayoutAnsi, statusLayoutLines, statusTasksFromSnapshot } from "./status-layout.js";

// Leave 100 ms outside lookup for startup, output and exit.
const LOOKUP_MS = 400;
/** Reserved for formatting and teardown inside the host's 500 ms budget. */
const RENDER_RESERVE_MS = 90;
/** Reserved, within the lookup budget, for the owner's closing recheck. */
const RECHECK_RESERVE_MS = 45;
/** The owner answers within a few milliseconds. Its saved list is read when it does not. */
const OWNER_MS = 100;
/** Claude Code cuts a line with an ellipsis unless it is this much narrower than COLUMNS. */
const CLAUDE_WIDTH_MARGIN = 4;
const INPUT_LIMIT = 32 * 1024;

interface StatusInput {
  cwd?: unknown;
  workspace?: { current_dir?: unknown };
  model?: { display_name?: unknown; id?: unknown };
  effort?: { level?: unknown };
  context_window?: { used_percentage?: unknown };
}

function readStatusInput(input: Readable, signal: AbortSignal): Promise<StatusInput> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const cleanup = () => {
      input.off("data", onData).off("end", onEnd).off("error", onError);
      signal.removeEventListener("abort", onError);
      input.pause();
    };
    const onError = () => { cleanup(); resolve({}); };
    const onData = (chunk: Buffer | string) => {
      const buffer = Buffer.from(chunk);
      length += buffer.length;
      if (length > INPUT_LIMIT) onError();
      else chunks.push(buffer);
    };
    const onEnd = () => {
      cleanup();
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(value && typeof value === "object" && !Array.isArray(value) ? value : {});
      } catch { resolve({}); }
    };
    input.on("data", onData).once("end", onEnd).once("error", onError);
    signal.addEventListener("abort", onError, { once: true });
  });
}

const validCwd = (value: unknown): value is string => typeof value === "string" && value.length <= 4096 && isAbsolute(value) && !/[\u0000-\u001f\u007f-\u009f]/u.test(value);

const EFFORT = /^(low|medium|high|xhigh|max)$/;

function usableWidth(env: NodeJS.ProcessEnv): number | undefined {
  const columns = Number(env.COLUMNS);
  return Number.isInteger(columns) && columns > CLAUDE_WIDTH_MARGIN && columns < 10_000 ? columns - CLAUDE_WIDTH_MARGIN : undefined;
}

/**
 * Model and effort come from the live status payload only; a launch default
 * is not proof of the current setting (PAP-456 R7).
 */
function render(snapshot: PaContextSnapshot, payload: StatusInput, git: GitDisplaySummary | undefined, tasks: { hidden: boolean; available: boolean },
  env: NodeJS.ProcessEnv): string {
  const percent = payload.context_window?.used_percentage;
  const level = payload.effort?.level;
  const width = usableWidth(env);
  const layout = layoutStatusLine({
    model: { name: typeof payload.model?.display_name === "string" ? payload.model.display_name : typeof payload.model?.id === "string" ? payload.model.id : undefined,
      effort: typeof level === "string" && EFFORT.test(level) ? level : undefined },
    cwd: snapshot.repository.cwd, home: homedir(),
    git: git ?? { state: "unavailable", comparison: { state: "unknown" } },
    ...(typeof percent === "number" ? { contextPercent: percent } : {}),
    identity: statusIdentityFromSnapshot(snapshot),
    tasks: statusTasksFromSnapshot(snapshot, tasks),
  }, { width, maxRows: 3 });
  const styled = env.NO_COLOR === undefined || env.NO_COLOR === "";
  return (styled ? statusLayoutAnsi(layout, width) : statusLayoutLines(layout, width)).join("\n");
}

export function unavailableStatusLine(): string {
  return "model ? · directory ? · git ?\nPA unavailable";
}

/** Bounded Git reads only; no registry child. The deadline aborts stdin/Git
 * and bounds SQLite lock waiting, rather than discarding the last good output. */
export async function renderClaudeStatusLine(stdin: Readable, { explicitId, env = process.env, entered = performance.now() }: { entered?: number; explicitId?: string; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  const deadline = entered + LOOKUP_MS;
  const remainingMs = () => deadline - performance.now();
  if (remainingMs() <= 0) return unavailableStatusLine();
  const controller = new AbortController();
  const selectedId = explicitId ?? env.PA_DEPLOYMENT_ID;
  const id = selectedId && /^d-[a-zA-Z0-9_-]{1,120}$/.test(selectedId) ? selectedId : undefined;
  if (selectedId && !id) return unavailableStatusLine();
  const tracked = !explicitId && env.PA_TRACK_ONLY === "1";
  let proof: TaskDelivery | undefined;
  // The Git summary needs this module. Load it before the Git clock starts, or
  // its synchronous evaluation uses most of the separately limited Git window.
  const repositories = import("../repos.js").catch(() => undefined);
  try {
    if (!explicitId && id && (env.PA_TASK_SOCKET || hasTaskOwner(getDeploymentDir(id)))) proof = await observeTasks(env, undefined, Math.min(env.PA_CPA_SESSION_ID ? OWNER_MS : 150, remainingMs()));
  } catch { return unavailableStatusLine(); }
  let payload: StatusInput = {};
  let record: DisplayCacheRecord | undefined;
  let git: GitDisplaySummary | undefined;
  const cwd = () => {
    const candidate = payload.workspace?.current_dir ?? payload.cwd;
    return (explicitId ? record?.projection.location.cwd : validCwd(candidate) ? candidate : record?.projection.location.cwd) ?? process.cwd();
  };
  const collectInput = () => {
    // Explicit IDs still need live verification. Never substitute the current
    // session's identity or task list for a failed explicit read.
    const launch = explicitId ? { PA_DEPLOYMENT_ID: record ? explicitId : undefined } : env;
    return displayContextSnapshot({ cwd: cwd() }, launch, record);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expired = new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(1, deadline - performance.now() - RENDER_RESERVE_MS - (proof ? RECHECK_RESERVE_MS : 0))); });
    const deployment = id ? observeDisplayContext(id, explicitId ? {} : env, deadline, controller.signal, { fallback: value => { record = value; } }) : undefined;
    const readInput = readStatusInput(stdin, controller.signal).then(value => { payload = value; });
    const gitRead = (async () => {
      await readInput;
      if (explicitId) {
        record = await deployment;
        if (!record) return;
      }
      await repositories;
      const budget = Math.min(100, Math.floor(entered + 350 - performance.now()));
      if (controller.signal.aborted || budget <= 0) return;
      git = await collectGitDisplaySummary(cwd(), { signal: controller.signal,
        deadlineMs: budget });
    })();
    await Promise.race([Promise.all([deployment?.then(value => { record = value; }), gitRead]), expired]);
  } catch { /* fall back to launch or cached identity */ }
  finally { clearTimeout(timer); controller.abort(); }
  try {
    if (remainingMs() <= 0) return unavailableStatusLine();
    const { snapshot, taskSnapshotAvailable } = collectInput();
    if (proof) {
      const remaining = deadline - performance.now() - RENDER_RESERVE_MS;
      if (remaining <= 0) return unavailableStatusLine();
      await observeTasks(env, proof, remaining);
    }
    if (remainingMs() <= 0) return unavailableStatusLine();
    // A tracked launch without a task file has no task surface; elsewhere a
    // missing or unreadable list is unavailable, never an empty one.
    const hidden = !snapshot.deployment.available || (tracked && !taskSnapshotAvailable && !snapshot.todo.notice);
    return render(snapshot, payload, git, { hidden, available: taskSnapshotAvailable }, env);
  } catch { return unavailableStatusLine(); }
}
