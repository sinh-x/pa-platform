/*
 * Adapted from the MIT-licensed Pi 0.80.8 status-line example:
 * examples/extensions/status-line.ts
 *
 * PA additions collect deployment, repository/Git, model, freshness, and todo
 * context with explicit rate and query deadlines.
 */

import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import { ContextNativeReader, type ContextReadResult } from "./context-reader.js";
import { CONTEXT_STARTED_AT_ENV, openDisplayCache } from "./display-cache.js";
import type { TodoDetails, TodoTask } from "../deploy/task-store.js";
import { activeDeploymentTask } from "../deploy/task-snapshot.js";

const defaultNativeReader = new ContextNativeReader();
const execFileAsync = promisify(execFile);
export const CONTEXT_REFRESH_INTERVAL_MS = 2_000;
export const CONTEXT_LOOKUP_DEADLINE_MS = 500;
export const PA_CANONICAL_REPO_ROOT_ENV = "PA_REPO_ROOT";
export const PA_REPO_KEY_ENV = "PA_REPO_KEY";

export interface GitContext {
  available: boolean;
  branch?: string;
  dirty?: boolean;
  stale: boolean;
}

export interface DeploymentContext {
  available: boolean;
  id?: string;
  team?: string;
  mode?: string;
  /** Verified current ticket only; never a launch fallback. */
  ticket?: string;
  /** Immutable process-start ticket evidence. */
  launchTicket?: string;
  objective?: string;
  project?: string;
  lastVerifiedTicket?: string;
  /** A previous verified read explicitly found no current ticket. */
  lastVerifiedNone?: true;
  /** Most recent failed observation, even after recovery; never current-ticket evidence. */
  lastVerificationFailure?: Extract<ContextReadResult<never>, { ok: false }> & { observedAt: number };
  status?: string;
  projectionAvailable: boolean;
  stale: boolean;
}

export interface DeploymentProjection {
  startedAt?: string;
  status?: string;
  ticket?: string;
  project?: string;
  objective?: string;
  location?: { cwd: string; root: string; runtime?: string; team: string; mode?: string; provider?: string; model?: string; launchTicket?: string };
}

export interface ModelContext {
  provider?: string;
  model?: string;
  thinking?: string;
}

export interface RepositoryContext {
  /** Authoritative registered key for managed sessions; never path-derived. */
  key?: string;
  /** Canonical repository root, with the ordinary-session fallback retained. */
  root: string;
  /** Execution CWD supplied by the adapter and used for Git lookup. */
  cwd: string;
  /** @deprecated Use root. Retained for existing context consumers. */
  identity: string;
}

export interface TodoContext {
  notice?: string;
  frozenAt?: string;
  /** PAP-456 R9: frozen at an unconfirmed Pi save. */
  unverifiedSave?: true;
  /** PA looks at the list and has not seen a task yet. */
  waiting?: true;
  /** Open tasks with an unknown end. */
  lost?: number[];
  tasks: TodoTask[];
  total: number;
  completed: number;
  active?: TodoTask;
}

export interface PaContextSnapshot {
  deployment: DeploymentContext;
  model: ModelContext;
  /** Session-static fallback for a Pi footer; live runtime model still wins. */
  displayModel?: Pick<ModelContext, "provider" | "model">;
  repository: RepositoryContext;
  git: GitContext;
  todo: TodoContext;
  updatedAt: number;
  stale: boolean;
}

export interface ContextRefreshInput {
  cwd: string;
  model?: { provider?: string; id?: string };
  thinking?: string;
  todo?: TodoDetails;
}

export interface ContextCollectorDependencies {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  gitLookup?: (cwd: string) => Promise<Omit<GitContext, "stale">>;
  deploymentLookup?: (id: string) => Promise<DeploymentProjection | undefined>;
  nativeReader?: ContextNativeReader;
  /** Display refresh only. Detail and preflight callers must read live. */
  skipRegistry?: boolean;
  /** Mirror a live, location-verified footer observation to the display cache. Never read it here. */
  persistDisplay?: boolean;
  deadlineMs?: number;
  signal?: AbortSignal;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
}

export function initialContextSnapshot(input: ContextRefreshInput, dependencies: ContextCollectorDependencies = {}): PaContextSnapshot {
  const env = dependencies.env ?? process.env;
  const now = dependencies.now ?? Date.now;
  return {
    deployment: deploymentFromEnvironment(env),
    model: modelContext(input, env),
    repository: repositoryContext(input.cwd, env),
    git: { available: false, stale: false },
    todo: todoContext(input.todo),
    updatedAt: now(),
    stale: false,
  };
}

export async function collectContext(
  previous: PaContextSnapshot,
  input: ContextRefreshInput,
  dependencies: ContextCollectorDependencies = {},
): Promise<PaContextSnapshot> {
  const env = dependencies.env ?? process.env;
  const now = dependencies.now ?? Date.now;
  const deadlineMs = dependencies.deadlineMs ?? CONTEXT_LOOKUP_DEADLINE_MS;
  const timers = { setTimer: dependencies.setTimer ?? setTimeout, clearTimer: dependencies.clearTimer ?? clearTimeout };
  const launch = deploymentFromEnvironment(env);
  const sameDeployment = previous.deployment.id === launch.id && previous.repository.cwd === input.cwd;
  const deployment = dependencies.skipRegistry && sameDeployment ? { ...previous.deployment } : launch;

  const [gitResult, deploymentResult] = await Promise.all([
    withDeadline(
      () => dependencies.gitLookup ? dependencies.gitLookup(input.cwd) : lookupGit(input.cwd, deadlineMs, dependencies.signal),
      deadlineMs,
      timers,
    ),
    deployment.id && !dependencies.skipRegistry ? readDeployment(deployment.id) : undefined,
  ]);
  const git: GitContext = gitResult.ok
    ? { ...gitResult.value, stale: false }
    : gitResult.timedOut && previous.git.available
      ? { ...previous.git, stale: true }
      : { available: false, stale: gitResult.timedOut };

  const updatedAt = now();
  const location = deploymentResult?.ok ? deploymentResult.value.location : undefined;
  if (deploymentResult?.ok) {
    if (sameDeployment && previous.deployment.lastVerificationFailure) {
      deployment.lastVerificationFailure = previous.deployment.lastVerificationFailure;
    }
    deployment.status = deploymentResult.value.status;
    deployment.ticket = deploymentResult.value.ticket;
    deployment.project = deploymentResult.value.project;
    deployment.objective = deploymentResult.value.objective;
    if (location) {
      deployment.team = location.team;
      deployment.mode = location.mode;
      deployment.launchTicket = location.launchTicket;
    }
    deployment.projectionAvailable = true;
  } else if (deploymentResult) {
    deployment.lastVerificationFailure = { ...deploymentResult, observedAt: updatedAt };
    if (sameDeployment) {
      deployment.status = previous.deployment.status;
      deployment.lastVerifiedTicket = previous.deployment.ticket ?? previous.deployment.lastVerifiedTicket;
      if (!deployment.lastVerifiedTicket && (previous.deployment.projectionAvailable || previous.deployment.lastVerifiedNone)) deployment.lastVerifiedNone = true;
      deployment.team = previous.deployment.team;
      deployment.mode = previous.deployment.mode;
      deployment.launchTicket = previous.deployment.launchTicket;
      deployment.objective = previous.deployment.objective;
    }
    deployment.stale = true;
  }

  const repo = location ? repositoryContext(input.cwd, { ...env, PA_REPO_ROOT: location.root, PA_REPO_KEY: deployment.project })
    : sameDeployment ? previous.repository : repositoryContext(input.cwd, env);
  const displayModel = dependencies.persistDisplay && location ? { provider: location.provider, model: location.model }
    : sameDeployment ? previous.displayModel : undefined;
  const modelEnv = displayModel ? { ...env, PA_PROVIDER: env.PA_PROVIDER || displayModel.provider, PA_MODEL: env.PA_MODEL || displayModel.model } : env;
  return {
    deployment,
    model: modelContext(input, modelEnv),
    ...(displayModel ? { displayModel } : {}),
    repository: repo,
    git,
    todo: input.todo ? todoContext(input.todo, sessionEnded(deployment)) : previous.todo,
    updatedAt,
    stale: git.stale || deployment.stale,
  };

  async function readDeployment(deploymentId: string): Promise<ContextReadResult<DeploymentProjection>> {
    const lookup = dependencies.deploymentLookup;
    if (!lookup) {
      // The native owner supplies the deadline and the stage it actually observed.
      // A second equal-duration timer here could mask that observation.
      const reader = dependencies.nativeReader ?? defaultNativeReader;
      if (!dependencies.persistDisplay) return reader.readResult({ kind: "deployment", deploymentId, cwd: input.cwd });
      const attemptedAt = Date.now();
      const result = await reader.readResult({ kind: "deployment", deploymentId, cwd: input.cwd, location: true });
      const cache = openDisplayCache(deploymentId, env);
      if (result.ok) {
        const { location, project, status, startedAt, ticket, objective } = result.value;
        if (location && project && status && startedAt) {
          const projection = { location: { ...location, runtime: location.runtime, mode: location.mode, provider: location.provider, model: location.model, launchTicket: location.launchTicket },
            project, status, startedAt, ticket, objective };
          if ((env[CONTEXT_STARTED_AT_ENV] && startedAt !== env[CONTEXT_STARTED_AT_ENV]) || (cache && !cache.matchesLaunch(projection))) {
            return { ok: false, reason: "identity", elapsedMs: result.elapsedMs };
          }
          cache?.write({ readAt: attemptedAt, attemptedAt, projection });
        }
      } else {
        const prior = cache?.read(attemptedAt);
        if (prior) cache?.write({ ...prior, attemptedAt, refreshRequested: undefined });
      }
      return result;
    }
    const start = performance.now();
    const result = await withDeadline(() => lookup(deploymentId), deadlineMs, timers);
    const elapsedMs = Math.round(performance.now() - start);
    if (result.ok && result.value) return { ok: true, value: result.value, elapsedMs };
    return { ok: false, reason: result.timedOut ? "deadline" : "worker", elapsedMs };
  }
}

export type DeadlineResult<T> =
  | { ok: true; value: T; timedOut: false }
  | { ok: false; timedOut: boolean; error?: unknown };

export async function withDeadline<T>(
  operation: () => Promise<T>,
  deadlineMs: number,
  timers: { setTimer: typeof setTimeout; clearTimer: typeof clearTimeout } = { setTimer: setTimeout, clearTimer: clearTimeout },
): Promise<DeadlineResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<DeadlineResult<T>>((resolve) => {
    timer = timers.setTimer(() => resolve({ ok: false, timedOut: true }), deadlineMs);
  });
  const work = Promise.resolve()
    .then(operation)
    .then<DeadlineResult<T>>((value) => ({ ok: true, value, timedOut: false }))
    .catch<DeadlineResult<T>>((error: unknown) => ({ ok: false, timedOut: false, error }));
  const result = await Promise.race([work, timeout]);
  if (timer !== undefined) timers.clearTimer(timer);
  return result;
}

export class ContextRefreshLimiter {
  private lastRunAt: number | undefined;
  private pending: (() => void | Promise<void>) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly inFlight = new Set<Promise<void>>();
  private running = false;
  private disposed = false;

  constructor(
    private readonly intervalMs = CONTEXT_REFRESH_INTERVAL_MS,
    private readonly now: () => number = Date.now,
    private readonly setTimer: typeof setTimeout = setTimeout,
    private readonly clearTimer: typeof clearTimeout = clearTimeout,
  ) {}

  request(refresh: () => void | Promise<void>): void {
    if (this.disposed) return;
    this.pending = refresh;
    this.schedulePending();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.pending = undefined;
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
    await Promise.allSettled([...this.inFlight]);
  }

  private schedulePending(): void {
    if (this.disposed || !this.pending) return;
    const elapsed = this.lastRunAt === undefined ? this.intervalMs : this.now() - this.lastRunAt;
    if (!this.running && elapsed >= this.intervalMs) {
      if (this.timer !== undefined) this.clearTimer(this.timer);
      this.timer = undefined;
      this.runPending();
      return;
    }
    if (this.timer === undefined && elapsed < this.intervalMs) {
      this.timer = this.setTimer(() => {
        this.timer = undefined;
        this.schedulePending();
      }, this.intervalMs - elapsed);
      this.timer.unref?.();
    }
  }

  private runPending(): void {
    if (this.disposed || this.running || !this.pending) return;
    const refresh = this.pending;
    this.pending = undefined;
    this.lastRunAt = this.now();
    this.running = true;
    let result: void | Promise<void>;
    try {
      result = refresh();
    } catch (error) {
      result = Promise.reject(error);
    }
    if (result === undefined) {
      this.running = false;
      this.schedulePending();
      return;
    }
    const tracked = Promise.resolve(result).then(() => undefined, () => undefined);
    this.inFlight.add(tracked);
    void tracked.finally(() => {
      this.inFlight.delete(tracked);
      this.running = false;
      this.schedulePending();
    });
  }
}

async function lookupGit(cwd: string, timeout: number, signal?: AbortSignal): Promise<Omit<GitContext, "stale">> {
  try {
    const { stdout } = await execFileAsync("git", ["--no-optional-locks", "-C", cwd, "status", "--porcelain=v1", "--branch"], {
      timeout, signal, killSignal: "SIGKILL",
      maxBuffer: 256 * 1024,
    });
    const [heading = "", ...changes] = stdout.split("\n");
    const branch = heading.replace(/^##\s*/, "").replace(/^No commits yet on /, "").split("...")[0]?.trim() || undefined;
    return { available: true, branch, dirty: changes.some(Boolean) };
  } catch {
    return { available: false };
  }
}

function deploymentFromEnvironment(env: NodeJS.ProcessEnv): DeploymentContext {
  const id = nonEmpty(env["PA_DEPLOYMENT_ID"]);
  if (!id) return { available: false, projectionAvailable: false, stale: false };
  const launchTicket = nonEmpty(env["PA_TICKET_ID"]);
  return {
    available: true,
    id,
    team: nonEmpty(env["PA_TEAM"]),
    mode: nonEmpty(env["PA_MODE"]),
    launchTicket,
    projectionAvailable: false,
    stale: false,
  };
}

function modelContext(input: ContextRefreshInput, env: NodeJS.ProcessEnv): ModelContext {
  const thinking = nonEmpty(input.thinking) ?? nonEmpty(env["PA_THINKING"]);
  return {
    provider: nonEmpty(input.model?.provider) ?? nonEmpty(env["PA_PROVIDER"]),
    model: nonEmpty(input.model?.id) ?? nonEmpty(env["PA_MODEL"]),
    ...(thinking ? { thinking } : {}),
  };
}

function repositoryContext(cwd: string, env: NodeJS.ProcessEnv): RepositoryContext {
  const root = nonEmpty(env[PA_CANONICAL_REPO_ROOT_ENV]) ?? nonEmpty(env["PA_REPO"]) ?? (basename(cwd) || cwd);
  return {
    key: originalIfNonBlank(env[PA_REPO_KEY_ENV]),
    root,
    cwd,
    identity: root,
  };
}

/** Only a verified record proves the end. */
export function sessionEnded({ projectionAvailable, stale, status }: DeploymentContext): boolean {
  return projectionAvailable && !stale && !!status && status !== "running";
}

export function todoContext(saved: TodoDetails | undefined, ended = false): TodoContext {
  const details = ended && saved?.settled ? saved.settled : saved;
  const tasks = details?.tasks.map((task) => ({ ...task, dependencies: [...task.dependencies] })) ?? [];
  return {
    tasks,
    ...(details?.notice ? { notice: details.notice, frozenAt: details.frozenAt, ...(details.unverifiedSave ? { unverifiedSave: true as const } : {}) } : {}),
    total: tasks.length,
    completed: tasks.filter((task) => task.status === "completed").length,
    ...(details?.waiting ? { waiting: true as const } : {}),
    ...(details?.lost ? { lost: [...details.lost] } : {}),
    active: details?.notice ? undefined : activeDeploymentTask(tasks, details?.lost, task => task.id === details?.latest ? 1 : undefined),
  };
}

function nonEmpty(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

function originalIfNonBlank(value: string | undefined): string | undefined {
  return value !== undefined && value.trim().length > 0 ? value : undefined;
}
