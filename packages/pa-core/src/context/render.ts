import { NO_TASKS_IN_SESSION, WAITING_FOR_FIRST_TASK, deploymentTaskDurationMs, formatTaskRows, formatTaskSeconds, sanitizeDeploymentTaskText, type TaskClock } from "../deploy/task-snapshot.js";
import type { ContextReadFailure, ContextReadStage } from "./context-reader.js";
import { sessionEnded, type PaContextSnapshot } from "./context-state.js";
import type { ContextTicketState } from "./context-ticket.js";
import { contextText } from "./context-text.js";

interface ContextViewOptions { hideTasks?: boolean; paOnly?: boolean }
interface ContextTextHints extends ContextViewOptions { autoRetry?: string; loading?: string; retry?: string }

export function contextClock({ deployment, todo, updatedAt }: PaContextSnapshot): TaskClock {
  // Ordinary Pi sessions have a branch-local list and no registry projection.
  const local = !deployment.available && !deployment.id;
  const verified = deployment.projectionAvailable && !deployment.stale;
  if (sessionEnded(deployment)) return { interrupted: true };
  if (todo.frozenAt) return { asOf: todo.frozenAt, frozen: true, ...(todo.unverifiedSave ? { saved: true } : {}), ...(todo.lost ? { lost: todo.lost } : {}) };
  if (local || (verified && deployment.status === "running")) return { asOf: new Date(updatedAt).toISOString(), ...(todo.lost ? { lost: todo.lost } : {}) };
  return {};
}

export function taskSegment(todo: PaContextSnapshot["todo"], clock: TaskClock): string {
  if (todo.waiting) return clock.interrupted ? NO_TASKS_IN_SESSION : WAITING_FOR_FIRST_TASK;
  if (todo.notice) return todo.notice;
  const count = `todo:${todo.completed}/${todo.total}`;
  const task = todo.active;
  const { asOf } = clock;
  if (!task || !asOf) return count;
  const name = sanitizeDeploymentTaskText(task.text);
  const letters = Array.from(name.slice(0, 80));
  const short = letters.length > 28 ? letters.slice(0, 27).join("") + "…" : name;
  const path = task.parentId ? `#${task.parentId} › ` : "";
  const ms = deploymentTaskDurationMs(task, asOf);
  const elapsed = ms === undefined ? "" : " · " + formatTaskSeconds(ms / 1000);
  const estimate = task.estimateSeconds ? " / est " + formatTaskSeconds(task.estimateSeconds) : "";
  return `${count} ${path}#${task.id}${task.parentId || elapsed || estimate ? " " : ":"}${short}${elapsed}${estimate}`;
}

export function formatCompactContext(snapshot: PaContextSnapshot, options: ContextViewOptions = {}): string {
  const parts: string[] = [];
  if (snapshot.deployment.available) {
    const d = snapshot.deployment;
    const identity = [d.id, d.team, d.mode].filter(Boolean).join("/") || "available";
    const ticket = d.projectionAvailable ? `${d.ticket ?? "ticket:none"}${d.stale ? "~" : ""}`
      : d.lastVerifiedTicket ? `${d.lastVerifiedTicket}~` : d.lastVerifiedNone ? "ticket:none~" : undefined;
    parts.push(`PA:${identity}${ticket ? `/${ticket}` : d.stale ? "?/ticket:unavailable" : "?"}`);
  } else {
    parts.push("PA:unavailable");
  }
  const model = [snapshot.model.provider, snapshot.model.model].filter(Boolean).join("/");
  if (!options.paOnly) {
    if (model) parts.push(model);
    if (snapshot.model.thinking) parts.push(`think:${snapshot.model.thinking}`);
  }
  if (snapshot.deployment.available) parts.push(`repo:${normalizeCompactRepositoryValue(snapshot.repository.key ?? "unavailable")}`);
  if (!options.paOnly) {
    parts.push(snapshot.deployment.available ? `cwd:${normalizeCompactRepositoryValue(snapshot.repository.cwd)}` : snapshot.repository.identity);
    if (snapshot.git.available) parts.push(`git:${snapshot.git.branch ?? "detached"}${snapshot.git.dirty ? "*" : ""}${snapshot.git.stale ? "~" : ""}`);
    else parts.push(`git:unavailable${snapshot.git.stale ? "~" : ""}`);
  }
  if (!options.hideTasks) {
    const segment = taskSegment(snapshot.todo, contextClock(snapshot));
    // Pi truncates the right edge of its additive status slot. Keep a timed
    // active task together on narrow displays, retaining the other fields.
    if (!options.paOnly && snapshot.todo.active?.startedAt && segment.includes(" · ")) parts.unshift(segment);
    else parts.push(segment);
  }
  return normalizeCompactRepositoryValue(parts.join(" • "));
}

export function formatContextLines(snapshot: PaContextSnapshot, hints: ContextTextHints = {}): string[] {
  const deployment = snapshot.deployment.available
    ? [
        `Deployment: ${snapshot.deployment.id ?? "unavailable"}${snapshot.deployment.stale ? " (stale)" : !snapshot.deployment.projectionAvailable ? " (launch environment; not verified)" : ""}`,
        `Team / mode: ${snapshot.deployment.team ?? "unavailable"} / ${snapshot.deployment.mode ?? "unavailable"}`,
        `Current ticket: ${snapshot.deployment.projectionAvailable && !snapshot.deployment.stale ? `${snapshot.deployment.ticket ?? "none"} (registry)` : `unavailable${snapshot.deployment.lastVerifiedTicket || snapshot.deployment.lastVerifiedNone ? ` (last verified: ${snapshot.deployment.lastVerifiedTicket ?? "none"}; stale)` : ""}`}`,
        ...verificationLines(snapshot.deployment, hints),
        `Launch ticket (environment): ${snapshot.deployment.launchTicket ?? "none"}`,
        `Deployment status: ${snapshot.deployment.status ?? "unavailable"}`,
        `Launch objective: ${contextText(snapshot.deployment.objective ?? "unavailable (not recorded or not yet verified)")}`,
      ]
    : ["Deployment: unavailable"];
  const taskLines = snapshot.todo.tasks.length > 0
    ? [...formatTaskRows(snapshot.todo.tasks, contextClock(snapshot), 256).map(line => contextText(line)),
        ...(snapshot.todo.tasks.length > 256 ? ["[task list truncated after 256 tasks]"] : [])]
    : ["No session tasks"];
  const taskSection = snapshot.todo.waiting || (snapshot.todo.notice && !snapshot.todo.frozenAt)
    ? [taskSegment(snapshot.todo, contextClock(snapshot))]
    : [...(snapshot.todo.notice ? [snapshot.todo.notice] : []), `Tasks: ${snapshot.todo.completed}/${snapshot.todo.total} completed`, ...taskLines];
  return [
    ...deployment,
    `Provider / model: ${snapshot.model.provider ?? "unavailable"} / ${snapshot.model.model ?? "unavailable"}`,
    `Repository: ${snapshot.repository.root}`,
    `Path: ${snapshot.repository.cwd}`,
    `Git: ${snapshot.git.available ? `${snapshot.git.branch ?? "detached"}${snapshot.git.dirty ? " (dirty)" : " (clean)"}` : "unavailable"}${snapshot.git.stale ? " (stale)" : ""}`,
    `Freshness: ${new Date(snapshot.updatedAt).toISOString()}${snapshot.stale ? " (stale)" : ""}`,
    ...(hints.hideTasks ? [] : taskSection),
  ];
}

export function describeVerificationFailure(failure?: ContextReadFailure): string {
  const stages: Record<ContextReadStage, string> = {
    startup: "starting the reader",
    registry: "reading the deployment registry",
    identity: "verifying the deployment and repository",
    ticket: "reading the ticket record",
  };
  switch (failure?.reason) {
    case "deadline": return `The check ran out of time.${failure.stage ? ` Last observed step: ${stages[failure.stage]}.` : ""}`;
    case "registry": return "The reader could not read the deployment registry.";
    case "identity": return "The reader could not match this deployment and checkout to a registered repository.";
    case "ticket": return "The reader could not read the ticket record.";
    case "worker": return "The reader did not complete successfully.";
    case "worker-output": return "The reader returned an unusable result.";
    case "busy": return "The previous read is still closing.";
    case "cancelled": return "The check was cancelled.";
    default: return "The result of the verification check is unknown.";
  }
}

function verificationLines(d: PaContextSnapshot["deployment"], hints: ContextTextHints): string[] {
  const failure = d.lastVerificationFailure;
  if (!failure) return [];
  const label = d.projectionAvailable && !d.stale ? "Last failed verification" : "Verification failed";
  const line = `${label}: ${describeVerificationFailure(failure)} (${new Date(failure.observedAt).toISOString()}, ${failure.elapsedMs} ms)`;
  return d.projectionAvailable && !d.stale ? [line] : [line, ...(hints.autoRetry ? [hints.autoRetry] : [])];
}

export function formatTicketLines(snapshot: PaContextSnapshot, state: ContextTicketState, hints: ContextTextHints = {}): string[] {
  const d = snapshot.deployment;
  const identity = d.projectionAvailable && !d.stale ? d.ticket ?? "none" : "unavailable";
  const lines = [`Current ticket: ${identity}`, ...verificationLines(d, hints), `Project: ${d.project ?? "unavailable"}`];
  if (!d.available) return [...lines, "Ticket details require a managed deployment."];
  if (!d.projectionAvailable || d.stale || state.status === "withheld") return [...lines, "Details withheld until current-ticket verification returns."];
  if (!d.ticket || state.status === "none") return [...lines, "No associated ticket. No action is required."];
  if (state.status === "loading") return [...lines, hints.loading ?? "Reading current ticket."];
  if (state.status !== "ready" || state.ticket.id !== d.ticket || state.ticket.project !== d.project)
    return [...lines, hints.retry ?? "Ticket details unavailable. Association is unchanged."];
  const t = state.ticket;
  return [...lines, `Read at: ${new Date(state.readAt).toISOString()}`, `Title: ${t.title}`, `Status: ${t.status}`,
    `Priority: ${t.priority}`, `Assignee: ${t.assignee || "unassigned"}`, `Summary:\n${t.summary || "(empty)"}`,
    `Description:\n${t.description || "(empty)"}`];
}

function normalizeCompactRepositoryValue(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, "?");
}
