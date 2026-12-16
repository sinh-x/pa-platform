import { isAbsolute } from "node:path";
import type { Readable } from "node:stream";
import { sanitizeDeploymentTaskText } from "../deploy/task-snapshot.js";
import { collectContext, initialContextSnapshot, type GitContext, type PaContextSnapshot } from "./context-state.js";
import { displayContextSnapshot, observeDisplayContext } from "./display-context.js";
import type { DisplayCacheRecord } from "./display-cache.js";
import { formatCompactContext } from "./render.js";

const STATUSLINE_MS = 500;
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

const clean = (value: unknown) => typeof value === "string" ? sanitizeDeploymentTaskText(value).slice(0, 512) : undefined;
const validCwd = (value: unknown): value is string => typeof value === "string" && value.length <= 4096 && isAbsolute(value) && !/[\u0000-\u001f\u007f-\u009f]/u.test(value);

function render(snapshot: PaContextSnapshot, payload: StatusInput, hideTasks: boolean): string {
  const percent = payload.context_window?.used_percentage;
  const cwd = clean(snapshot.repository.cwd) || "directory unavailable";
  const model = clean(payload.model?.display_name) || clean(payload.model?.id)
    || [clean(snapshot.model.provider), clean(snapshot.model.model)].filter(Boolean).join("/") || "model unavailable";
  const branch = clean(snapshot.git.branch) || (snapshot.git.available ? "detached" : "branch unavailable");
  const used = typeof percent === "number" && Number.isFinite(percent) && percent >= 0 && percent <= 100 ? `${Math.round(percent)}%` : "unavailable";
  const thinking = clean(snapshot.model.thinking);
  return `${cwd} > ${branch}${snapshot.git.dirty ? "*" : ""}${snapshot.git.stale ? "~" : ""} > ${model}${thinking ? ` > think:${thinking}` : ""} > ctx ${used}\n${sanitizeDeploymentTaskText(formatCompactContext(snapshot, { hideTasks, paOnly: true })).slice(0, 2048)}`;
}

export function unavailableStatusLine(): string {
  return "directory unavailable > branch unavailable > model unavailable > ctx unavailable\nPA:unavailable";
}

/** One Git command per render; no registry child. The deadline aborts stdin/Git
 * and bounds SQLite lock waiting, rather than discarding the last good output. */
export async function renderClaudeStatusLine(stdin: Readable, { explicitId, env = process.env }: { explicitId?: string; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  const deadline = performance.now() + STATUSLINE_MS;
  const controller = new AbortController();
  const selectedId = explicitId ?? env.PA_DEPLOYMENT_ID;
  const id = selectedId && /^d-[a-zA-Z0-9_-]{1,120}$/.test(selectedId) ? selectedId : undefined;
  if (selectedId && !id) return unavailableStatusLine();
  const tracked = !explicitId && env.PA_TRACK_ONLY === "1";
  let payload: StatusInput = {};
  let record: DisplayCacheRecord | undefined;
  let git: GitContext | undefined;
  const cwd = () => {
    const candidate = payload.workspace?.current_dir ?? payload.cwd;
    return (explicitId ? record?.projection.location.cwd : validCwd(candidate) ? candidate : record?.projection.location.cwd) ?? process.cwd();
  };
  const collectInput = () => {
    const level = payload.effort?.level;
    const thinking = typeof level === "string" && /^(low|medium|high|xhigh|max)$/.test(level) ? level : undefined;
    // Explicit IDs still need live verification. Never substitute the current
    // session's identity or task list for a failed explicit read.
    const launch = explicitId ? { PA_DEPLOYMENT_ID: record ? explicitId : undefined } : env;
    return displayContextSnapshot({ cwd: cwd(), thinking }, launch, record);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expired = new Promise<void>(resolve => { timer = setTimeout(resolve, STATUSLINE_MS); });
    const deployment = id ? observeDisplayContext(id, explicitId ? {} : env, deadline, controller.signal, { fallback: value => { record = value; } }) : undefined;
    const readInput = readStatusInput(stdin, controller.signal).then(value => { payload = value; });
    const gitRead = (async () => {
      await readInput;
      if (explicitId) {
        record = await deployment;
        if (!record) return;
      }
      if (controller.signal.aborted) return;
      const input = { cwd: cwd() };
      const read = await collectContext(initialContextSnapshot(input, { env: {} }), input, { env: {}, signal: controller.signal,
        deadlineMs: Math.max(1, Math.floor(deadline - performance.now())) });
      git = read.git;
    })();
    await Promise.race([Promise.all([deployment?.then(value => { record = value; }), gitRead]), expired]);
  } catch { /* fall back to launch or cached identity */ }
  finally { clearTimeout(timer); controller.abort(); }
  try {
    const { snapshot, taskSnapshotAvailable } = collectInput();
    snapshot.git = git ?? { available: false, stale: true };
    return render(snapshot, payload, !snapshot.deployment.available || (tracked && !taskSnapshotAvailable && !snapshot.todo.notice));
  } catch { return unavailableStatusLine(); }
}
