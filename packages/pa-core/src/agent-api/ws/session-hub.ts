import { resolve } from "node:path";
import { appendActivityEvent, createActivityEvent } from "../../activity/index.js";
import { getDeploymentDir } from "../../paths.js";
import { nowUtc } from "../../time.js";

export interface SessionRecord {
  id: string;
  model: string;
  status: "running";
  startedAt: string;
  deploymentId: string;
  runtime: "pi";
}

/** API registrations are display metadata, not child processes or resume authority. */
export class SessionManager {
  private readonly sessions = new Map<string, SessionRecord>();
  private nextId = 1;
  readonly limit: number;

  constructor() {
    const configured = Number.parseInt(process.env["PA_MAX_SESSIONS"] ?? "", 10);
    this.limit = Number.isFinite(configured) && configured > 0 ? configured : 3;
  }

  list(): SessionRecord[] {
    return Array.from(this.sessions.values(), session => ({ ...session }));
  }

  get(id: string): SessionRecord | undefined {
    const session = this.sessions.get(id);
    return session && { ...session };
  }

  register(deploymentId: string, model = "ollama-cloud/deepseek-v4-pro"):
    { ok: true; session: SessionRecord } | { ok: false; error: string; limit: number } {
    if (this.sessions.size >= this.limit) return { ok: false, error: "Max sessions reached", limit: this.limit };
    const id = `s${Date.now().toString(36)}-${(this.nextId++).toString(36)}`;
    const record: SessionRecord = { id, model, status: "running", startedAt: nowUtc(), deploymentId, runtime: "pi" };
    this.sessions.set(id, record);
    this.logLifecycle(record, "session_started");
    return { ok: true, session: { ...record } };
  }

  stop(id: string): { ok: true; status: "stopped" } | { ok: false; error: string } {
    const session = this.sessions.get(id);
    if (!session) return { ok: false, error: "Session not found" };
    this.logLifecycle(session, "session_stopping", "stopped");
    this.sessions.delete(id);
    return { ok: true, status: "stopped" };
  }

  cleanup(): void {
    for (const session of this.sessions.values()) this.logLifecycle(session, "session_stopping", "cleanup");
    this.sessions.clear();
  }

  private logLifecycle(record: SessionRecord, event: string, detail?: string): void {
    try {
      const activityEvent = createActivityEvent({
        deployId: record.deploymentId,
        kind: "text",
        source: "session-hub",
        body: detail ? `${event}: ${detail}` : event,
        metadata: { event, sessionId: record.id, model: record.model, ...(detail ? { detail } : {}) },
      });
      appendActivityEvent(activityEvent, resolve(getDeploymentDir(record.deploymentId), "activity.jsonl"));
    } catch {
      // Logging is best-effort; never let it crash session registration.
    }
  }
}
