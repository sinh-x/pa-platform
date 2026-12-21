import { execFile } from "node:child_process";
import { CONTEXT_READ_SCRIPT, CONTEXT_READ_STAGES, CONTEXT_STAGE_PREFIX, CONTEXT_WORKER_FAILURES } from "./context-read-worker.js";
import type { ContextTicketSummary } from "../tickets/summary.js";
import type { DeploymentProjection } from "./context-state.js";

export type { ContextTicketSummary } from "../tickets/summary.js";
export type ContextReadRequest = { deploymentId: string } & (
  { kind: "deployment"; cwd: string; location?: false }
  | { kind: "deployment"; cwd?: string; location: true }
  | { kind: "ticket"; cwd: string; project: string; ticket: string }
);
export const CONTEXT_NATIVE_DEADLINE_MS = 500;
export type ContextReadStage = typeof CONTEXT_READ_STAGES[number];
export type ContextReadFailure = { reason: "deadline"; stage?: ContextReadStage } | {
  reason: typeof CONTEXT_WORKER_FAILURES[number] | "busy" | "cancelled" | "worker" | "worker-output";
};
export type ContextReadResult<T> = { ok: true; value: T; elapsedMs: number }
  | ({ ok: false; elapsedMs: number } & ContextReadFailure);

/** Each owner permits one child and no backlog; timeout/abort kills real work.
 * Keep the slot until close so repeated timeouts cannot accumulate children. */
export class ContextNativeReader {
  private busy = false;
  private cancel?: () => void;
  constructor(private readonly options: { deadlineMs?: number; moduleUrl?: string; nodeExecutable?: string } = {}) {}

  readResult(request: ContextReadRequest & { kind: "deployment" }): Promise<ContextReadResult<DeploymentProjection>>;
  readResult(request: ContextReadRequest & { kind: "ticket" }): Promise<ContextReadResult<ContextTicketSummary>>;
  readResult(request: ContextReadRequest): Promise<ContextReadResult<DeploymentProjection | ContextTicketSummary>>;
  async readResult(request: ContextReadRequest): Promise<ContextReadResult<DeploymentProjection | ContextTicketSummary>> {
    if (this.busy) return { ok: false, reason: "busy", elapsedMs: 0 };
    this.busy = true;
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    try {
      return await new Promise(resolve => {
        let stage: ContextReadStage = "startup";
        let timer: ReturnType<typeof setTimeout>;
        const child = execFile(this.options.nodeExecutable ?? process.execPath, ["--input-type=module", "-e", CONTEXT_READ_SCRIPT,
          this.options.moduleUrl ?? import.meta.resolve("@pa-platform/pa-core/context-reader"), JSON.stringify(request)],
        { killSignal: "SIGKILL", maxBuffer: 256 * 1024, encoding: "utf8" }, (error, stdout) => {
          clearTimeout(timer);
          if (error) { resolve({ ok: false, reason: "worker", elapsedMs: elapsed() }); return; }
          resolve({ ...decodeResult(request, stdout), elapsedMs: elapsed() });
        });
        // Only exact fixed progress lines are interpreted; never expose stderr.
        // A deadline reports the last observed stage, not the underlying cause.
        let tail: string | undefined = "";
        child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
          const lines = chunk.split("\n");
          for (let i = 0; i < lines.length; i++) {
            const line: string | undefined = tail === undefined ? undefined : tail + lines[i];
            if (i === lines.length - 1) {
              tail = line !== undefined && line.length <= 32 ? line : undefined;
            } else {
              stage = CONTEXT_READ_STAGES.find(candidate => line === CONTEXT_STAGE_PREFIX + candidate) ?? stage;
              tail = "";
            }
          }
        });
        const stop = (failure: ContextReadFailure) => {
          clearTimeout(timer);
          resolve({ ok: false, ...failure, elapsedMs: elapsed() });
          child.kill("SIGKILL");
        };
        this.cancel = () => stop({ reason: "cancelled" });
        timer = setTimeout(() => stop({ reason: "deadline", stage }), this.options.deadlineMs ?? CONTEXT_NATIVE_DEADLINE_MS);
        child.once("close", () => { this.busy = false; this.cancel = undefined; });
      });
    } catch {
      this.busy = false;
      return { ok: false, reason: "worker", elapsedMs: elapsed() };
    }
  }
  abort(): void { this.cancel?.(); }
}

function decodeResult(request: ContextReadRequest, stdout: string): Omit<{ ok: true; value: DeploymentProjection | ContextTicketSummary }, "elapsedMs">
  | ({ ok: false } & ContextReadFailure) {
  const invalid = { ok: false, reason: "worker-output" } as const;
  try {
    const message = JSON.parse(stdout);
    if (message?.ok === false) {
      const reason = CONTEXT_WORKER_FAILURES.find(candidate => candidate === message.reason);
      return reason ? { ok: false, reason } : invalid;
    }
    const value = message?.value;
    if (message?.ok !== true || !value || typeof value !== "object" || Array.isArray(value)) return invalid;
    if (request.kind === "ticket") {
      const fields = ["id", "project", "title", "status", "priority", "assignee", "summary", "description"] as const;
      if (value.id !== request.ticket || value.project !== request.project || fields.some(field => typeof value[field] !== "string")) return invalid;
      return { ok: true, value: Object.fromEntries(fields.map(field => [field, value[field]])) as ContextTicketSummary };
    }
    const { status, project, ticket, objective, startedAt } = value;
    if (typeof status !== "string" || !project || typeof project !== "string"
      || (ticket !== undefined && (typeof ticket !== "string" || !ticket))
      || (objective !== undefined && typeof objective !== "string")) return invalid;
    if (request.location) {
      const { location } = value;
      if (!location || typeof location !== "object" || ["cwd", "root", "team"].some(key => typeof location[key] !== "string" || !location[key])
        || ["runtime", "mode", "provider", "model", "launchTicket"].some(key => location[key] !== undefined && typeof location[key] !== "string")) return invalid;
      if (typeof startedAt !== "string" || !Number.isFinite(Date.parse(startedAt))) return invalid;
      return { ok: true, value: { status, project, ticket, objective, location, startedAt } };
    }
    return { ok: true, value: { status, project, ticket, objective } };
  } catch { return invalid; }
}
