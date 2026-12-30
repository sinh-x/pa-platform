import { getDeploymentDir } from "../paths.js";
import { readPublishedTodo } from "../deploy/task-store.js";
import { deploymentTaskSnapshotPath } from "../deploy/task-snapshot.js";
import { initialContextSnapshot, sessionEnded, todoContext, type ContextRefreshInput } from "./context-state.js";
import { CONTEXT_REGISTRY_TTL_MS, CONTEXT_STARTED_AT_ENV, openDisplayCache, type DisplayCacheRecord } from "./display-cache.js";

export async function observeDisplayContext(
  id: string, env: NodeJS.ProcessEnv, deadline: number, signal?: AbortSignal,
  options: { loadReader?: () => Promise<typeof import("../context-reader.js")>; fallback?: (record: DisplayCacheRecord) => void } = {},
): Promise<DisplayCacheRecord | undefined> {
  const cache = openDisplayCache(id, env);
  const now = Date.now();
  const previous = cache?.read(now);
  cache?.reap();
  if (previous && !previous.refreshRequested && now - previous.attemptedAt < CONTEXT_REGISTRY_TTL_MS) {
    options.fallback?.(previous);
    return previous;
  }
  if (previous) options.fallback?.({ ...previous, attemptedAt: now });
  try {
    const { observeContextDeployment } = await (options.loadReader?.() ?? import("../context-reader.js"));
    const remaining = Math.floor(deadline - performance.now());
    if (signal?.aborted || remaining <= 0) throw new Error();
    const projection = observeContextDeployment({ deploymentId: id }, undefined, Math.min(remaining, 100));
    if ((env[CONTEXT_STARTED_AT_ENV] && projection.startedAt !== env[CONTEXT_STARTED_AT_ENV]) || (cache && !cache.matchesLaunch(projection))) return;
    if (signal?.aborted || performance.now() >= deadline) throw new Error();
    const readAt = Date.now();
    const record = { readAt, attemptedAt: readAt, projection };
    cache?.write(record);
    return record;
  } catch {
    if (!previous) return;
    const record = { ...previous, attemptedAt: now, refreshRequested: undefined };
    cache?.write(record);
    return record;
  }
}

/** Pi re-verifies on session start. This seed is deliberately stale and cannot
 * bind the detail reader or ticket association while the worker is pending. */
export function initialFooterContextSnapshot(input: ContextRefreshInput, env: NodeJS.ProcessEnv) {
  const id = env.PA_DEPLOYMENT_ID;
  const now = Date.now();
  const record = id ? openDisplayCache(id, env)?.read(now) : undefined;
  const seed = record?.projection.location.cwd === input.cwd ? record : undefined;
  return displayContextSnapshot(input, env, seed ? { ...seed, refreshRequested: true } : undefined, true).snapshot;
}

export function displayContextSnapshot(input: ContextRefreshInput, env: NodeJS.ProcessEnv, record?: DisplayCacheRecord, hideTasks = false) {
  const projection = record?.projection, location = projection?.location;
  const resolved = location ? { ...env, PA_TEAM: location.team, PA_MODE: location.mode,
    PA_REPO_KEY: projection.project, PA_REPO_ROOT: location.root, PA_TICKET_ID: location.launchTicket,
    PA_MODEL: env.PA_MODEL || location.model, PA_PROVIDER: env.PA_PROVIDER || location.provider } : env;
  let todo = input.todo;
  const id = resolved.PA_DEPLOYMENT_ID;
  if (!hideTasks && id && /^d-[a-zA-Z0-9_-]{1,120}$/.test(id)) {
    try { todo = readPublishedTodo(deploymentTaskSnapshotPath(getDeploymentDir(id)), id, location?.runtime); }
    catch { /* no current task snapshot */ }
  }
  const refreshInput = { ...input, todo };
  const snapshot = initialContextSnapshot(refreshInput, { env: resolved });
  if (record) {
    const stale = record.refreshRequested || record.attemptedAt > record.readAt;
    Object.assign(snapshot.deployment, { status: record.projection.status, project: record.projection.project, objective: record.projection.objective,
      projectionAvailable: !stale, stale, ...(stale ? { lastVerifiedTicket: record.projection.ticket, lastVerifiedNone: record.projection.ticket ? undefined : true } : { ticket: record.projection.ticket }) });
    snapshot.stale = stale;
    if (todo?.settled) snapshot.todo = todoContext(todo, sessionEnded(snapshot.deployment));
  }
  return { snapshot, input: refreshInput, env: resolved, taskSnapshotAvailable: !!todo && (!todo.notice || !!todo.frozenAt) };
}
