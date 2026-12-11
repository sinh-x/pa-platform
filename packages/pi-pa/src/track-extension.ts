// Pi extension for a tracked session (`ppa run`, PAP-419). It records activity
// into the deployment's activity log and decides nothing: no handler returns a
// block or changes a tool result. Node built-ins only, so it loads fast and
// cannot fail on a missing PA module. Every handler is fail-open.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const MAX_BODY_CHARS = 2000;
const SOURCE = "pi";
export const PI_SESSION_POINTER = "pi/session-file.txt";

interface TrackContext { sessionManager?: { getSessionFile?: () => unknown; getSessionId?: () => unknown } }
interface TrackPi { on(event: string, handler: (event: Record<string, unknown>, ctx: TrackContext) => unknown): void }

/** Same secret shapes as the Claude Code bridge hook. */
function redact(value: string): string {
  return value
    .replace(/bearer\s+\S+/gi, "[REDACTED]")
    .replace(/\b(?:sk|fk)-[A-Za-z0-9][A-Za-z0-9_-]{15,}\b/gi, "[REDACTED]")
    .replace(/\b(?:api[_-]?key|access[_-]?token|secret[_-]?key)\s*[:=]\s*[^\s]+/gi, "[REDACTED]");
}

function bounded(value: unknown): string {
  let text: string;
  try { text = typeof value === "string" ? value : JSON.stringify(value) ?? ""; } catch { text = String(value); }
  const safe = redact(text);
  return safe.length > MAX_BODY_CHARS ? `${safe.slice(0, MAX_BODY_CHARS - 3)}...` : safe;
}

function describeInput(event: Record<string, unknown>): string {
  const input = (event["input"] ?? {}) as Record<string, unknown>;
  const main = input["command"] ?? input["path"] ?? input["file_path"] ?? input["pattern"] ?? input["url"] ?? input["description"];
  const tool = typeof event["toolName"] === "string" ? event["toolName"] : "tool";
  return bounded(`${tool}${main !== undefined ? `: ${typeof main === "string" ? main : JSON.stringify(main)}` : ""}`);
}

export default function registerPaTrackExtension(pi: TrackPi, env: NodeJS.ProcessEnv = process.env): void {
  const deployId = env["PA_DEPLOYMENT_ID"], logPath = env["PA_ACTIVITY_LOG"], deployDir = env["PA_DEPLOYMENT_DIR"];
  if (!deployId || !logPath) return;
  const record = (kind: "text" | "tool_use" | "tool_result" | "error", body: string, partType: string, metadata?: Record<string, unknown>): void => {
    try {
      mkdirSync(dirname(logPath), { recursive: true });
      appendFileSync(logPath, `${JSON.stringify({ deployId, timestamp: new Date().toISOString(), kind, source: SOURCE, body, partType, ...(metadata ? { metadata } : {}) })}\n`);
    } catch { /* observation only */ }
  };
  const observe = (event: string, handler: (event: Record<string, unknown>, ctx: TrackContext) => void): void => {
    // Never return a value: a tracked session is not blocked or rewritten.
    pi.on(event, (payload, ctx) => { try { handler(payload ?? {}, ctx ?? {}); } catch { /* observation only */ } });
  };

  observe("session_start", (event, ctx) => {
    const file = ctx.sessionManager?.getSessionFile?.();
    if (deployDir && typeof file === "string" && file) {
      const pointer = resolve(deployDir, PI_SESSION_POINTER);
      mkdirSync(dirname(pointer), { recursive: true });
      writeFileSync(pointer, `${file}\n`, { mode: 0o600 });
    }
    record("text", "Pi session started", "session_start", { session_id: ctx.sessionManager?.getSessionId?.(), start_reason: event["reason"] });
  });
  observe("input", event => { if (typeof event["text"] === "string") record("text", bounded(event["text"]), "user_prompt"); });
  observe("tool_call", event => record("tool_use", describeInput(event), "tool_call", { tool: event["toolName"] }));
  observe("tool_result", event => record(event["isError"] === true ? "error" : "tool_result", bounded(event["content"] ?? ""), "tool_result", { tool: event["toolName"] }));
  observe("agent_settled", () => record("text", "turn finished", "turn_end"));
  observe("session_shutdown", event => record("text", "Pi session ended", "session_end", { reason: event["reason"] }));
}
