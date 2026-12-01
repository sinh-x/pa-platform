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
import type { TodoDetails, TodoTask } from "./todo.js";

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
  /** Most recent failed observation, even after recovery; never current-ticket evidence. */
  lastVerificationFailure?: Extract<ContextReadResult<never>, { ok: false }> & { observedAt: number };
  status?: string;
  projectionAvailable: boolean;
  stale: boolean;
}

export interface DeploymentProjection {
  status?: string;
  ticket?: string;
  project?: string;
  objective?: string;
}

export interface ModelContext {
  provider?: string;
  model?: string;
}

export interface RepositoryContext {
  /** Authoritative registered key for managed sessions; never path-derived. */
  key?: string;
  /** Canonical repository root, with the ordinary-session fallback retained. */
  root: string;
  /** Execution CWD supplied by Pi and used for Git lookup. */
  cwd: string;
  /** @deprecated Use root. Retained for existing context consumers. */
  identity: string;
}

export interface TodoContext {
  tasks: TodoTask[];
  total: number;
  completed: number;
  active?: TodoTask;
}

export interface PaContextSnapshot {
  deployment: DeploymentContext;
  model: ModelContext;
  repository: RepositoryContext;
  git: GitContext;
  todo: TodoContext;
  updatedAt: number;
  stale: boolean;
}

export interface ContextRefreshInput {
  cwd: string;
  model?: { provider?: string; id?: string };
  todo?: TodoDetails;
}

export interface ContextCollectorDependencies {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  gitLookup?: (cwd: string) => Promise<Omit<GitContext, "stale">>;
  deploymentLookup?: (id: string) => Promise<DeploymentProjection | undefined>;
  nativeReader?: ContextNativeReader;
  deadlineMs?: number;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
}

export function initialContextSnapshot(input: ContextRefreshInput, dependencies: ContextCollectorDependencies = {}): PaContextSnapshot {
  const env = dependencies.env ?? process.env;
  const now = dependencies.now ?? Date.now;
  return {
    deployment: deploymentFromEnvironment(env),
    model: modelContext(input.model, env),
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
  const deployment = deploymentFromEnvironment(env);

  const [gitResult, deploymentResult] = await Promise.all([
    withDeadline(
      () => (dependencies.gitLookup ?? lookupGit)(input.cwd),
      deadlineMs,
      timers,
    ),
    deployment.id ? readDeployment(deployment.id) : undefined,
  ]);
  const git: GitContext = gitResult.ok
    ? { ...gitResult.value, stale: false }
    : gitResult.timedOut && previous.git.available
      ? { ...previous.git, stale: true }
      : { available: false, stale: gitResult.timedOut };

  const sameDeployment = previous.deployment.id === deployment.id && previous.repository.cwd === input.cwd;
  const updatedAt = now();
  if (deploymentResult?.ok) {
    if (sameDeployment && previous.deployment.lastVerificationFailure) {
      deployment.lastVerificationFailure = previous.deployment.lastVerificationFailure;
    }
    deployment.status = deploymentResult.value.status;
    deployment.ticket = deploymentResult.value.ticket;
    deployment.project = deploymentResult.value.project;
    deployment.objective = deploymentResult.value.objective;
    deployment.projectionAvailable = true;
  } else if (deploymentResult) {
    deployment.lastVerificationFailure = { ...deploymentResult, observedAt: updatedAt };
    if (sameDeployment) {
      deployment.status = previous.deployment.status;
      deployment.lastVerifiedTicket = previous.deployment.ticket ?? previous.deployment.lastVerifiedTicket;
      deployment.launchTicket = previous.deployment.launchTicket;
      deployment.objective = previous.deployment.objective;
    }
    deployment.stale = true;
  }

  return {
    deployment,
    model: modelContext(input.model, env),
    repository: repositoryContext(input.cwd, env),
    git,
    todo: input.todo ? todoContext(input.todo) : previous.todo,
    updatedAt,
    stale: git.stale || deployment.stale,
  };

  async function readDeployment(deploymentId: string): Promise<ContextReadResult<DeploymentProjection>> {
    const lookup = dependencies.deploymentLookup;
    if (!lookup) {
      // The native owner supplies the deadline and the stage it actually observed.
      // A second equal-duration timer here could mask that observation.
      return (dependencies.nativeReader ?? defaultNativeReader).readResult({ kind: "deployment", deploymentId, cwd: input.cwd });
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

export function todoDetailsFromBranch(entries: unknown[]): TodoDetails | undefined {
  let latest: TodoDetails | undefined;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || !("type" in entry) || entry.type !== "message" || !("message" in entry)) continue;
    const message = entry.message;
    if (!message || typeof message !== "object" || !("role" in message) || message.role !== "toolResult") continue;
    if (!("toolName" in message) || message.toolName !== "todo" || !("details" in message)) continue;
    const details = message.details;
    if (details && typeof details === "object" && "tasks" in details && Array.isArray(details.tasks) && "nextId" in details) {
      latest = details as TodoDetails;
    }
  }
  return latest;
}

async function lookupGit(cwd: string): Promise<Omit<GitContext, "stale">> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, "status", "--porcelain=v1", "--branch"], {
      timeout: CONTEXT_LOOKUP_DEADLINE_MS,
      maxBuffer: 256 * 1024,
    });
    const [heading = "", ...changes] = stdout.split("\n");
    const branch = heading.replace(/^##\s*/, "").split("...")[0]?.trim() || undefined;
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

function modelContext(model: ContextRefreshInput["model"], env: NodeJS.ProcessEnv): ModelContext {
  return {
    provider: nonEmpty(model?.provider) ?? nonEmpty(env["PA_PROVIDER"]),
    model: nonEmpty(model?.id) ?? nonEmpty(env["PA_MODEL"]),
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

function todoContext(details: TodoDetails | undefined): TodoContext {
  const tasks = details?.tasks.map((task) => ({ ...task, dependencies: [...task.dependencies] })) ?? [];
  return {
    tasks,
    total: tasks.length,
    completed: tasks.filter((task) => task.status === "completed").length,
    active: tasks.find((task) => task.status === "in_progress"),
  };
}

function nonEmpty(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

function originalIfNonBlank(value: string | undefined): string | undefined {
  return value !== undefined && value.trim().length > 0 ? value : undefined;
}
