import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { recordPassiveSession, shouldRecordPassively } from "@pa-platform/pa-core/passive-recording";

// User-installed observer for plain Pi, never loaded by the PA managed extension.
export default function registerPassiveRecording(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  if (!shouldRecordPassively(env)) return;
  const observe = (phase: "start" | "end", reason: unknown, ctx: Pick<ExtensionContext, "sessionManager" | "cwd">) => {
    try {
      if (!ctx.sessionManager.getSessionFile()) return; // Respect Pi's in-memory sessions.
      recordPassiveSession("pi", phase, { sessionId: ctx.sessionManager.getSessionId(), cwd: ctx.cwd, reason }, env);
    } catch { /* observation only */ }
  };
  pi.on("session_start", (event, ctx) => { observe("start", event.reason, ctx); });
  pi.on("session_shutdown", (event, ctx) => { observe("end", event.reason, ctx); });
}
