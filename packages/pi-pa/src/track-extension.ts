// Pi extension for `ppa run`. Only tool_call can block execution; activity
// recording is best effort and never changes tool results.
import { activityDrained, callback, decisionTime, recordActivity, type Check } from "@pa-platform/pa-core/tracked-hooks";
import { trackedToolDenial } from "@pa-platform/pa-core/tracked-tool-safety";
import { trackedSessionStart } from "@pa-platform/pa-core/tracked-session-start";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const MAX_BODY_CHARS = 2000;
const SOURCE = "pi";
export const PI_SESSION_POINTER = "pi/session-file.txt";

interface TrackContext { cwd?: string; sessionManager?: { getSessionFile?: () => unknown; getSessionId?: () => unknown } }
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

// Native Pi file tools expand these spellings before opening the file. Pass
// both the declared operand and the expanded path; don't mutate the event.
const nativePathTools = new Set(["read", "edit", "write", "find", "grep", "ls"]);
function policyInput(event: Record<string, unknown>): unknown {
  const input = event.input;
  if (typeof event.toolName !== "string" || !nativePathTools.has(event.toolName.replace(/^functions\./, ""))
    || !input || typeof input !== "object" || !("path" in input) || typeof input.path !== "string") return input;
  const raw = input.path;
  let path = raw.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").replace(/^@/, "");
  if (path === "~") path = homedir();
  else if (path.startsWith("~/")) path = join(homedir(), path.slice(2));
  else if (path.startsWith("file://")) path = fileURLToPath(path);
  return path === raw ? input : { ...input, path: [raw, path] };
}

export default function registerPaTrackExtension(pi: TrackPi, env: NodeJS.ProcessEnv = process.env, check?: Check, clock = decisionTime): void {
  const deployId = env["PA_DEPLOYMENT_ID"], logPath = env["PA_ACTIVITY_LOG"];
  if (!deployId) return;
  const duties = env.PA_HOOK_DUTIES?.split(",");
  const tracking = duties?.includes("pi.launch-tracking") ?? false;
  const checking = duties?.includes("pi.tool-check") ?? false;
  const record = (kind: "text" | "tool_use" | "tool_result" | "error", body: string, partType: string, metadata?: Record<string, unknown>): void => {
    if (!tracking || !logPath) return;
    try {
      recordActivity(logPath, `${JSON.stringify({ deployId, timestamp: new Date().toISOString(), kind, source: SOURCE, body, partType, ...(metadata ? { metadata } : {}) })}\n`);
    } catch { /* observation only */ }
  };
  const observe = (event: string, handler: (event: Record<string, unknown>, ctx: TrackContext) => void): void => {
    if (!tracking) return;
    // Observational handlers cannot block or rewrite an event.
    pi.on(event, (payload, ctx) => { try { handler(payload ?? {}, ctx ?? {}); } catch { /* observation only */ } });
  };

  observe("session_start", (event, ctx) => {
    const file = ctx.sessionManager?.getSessionFile?.();
    const sessionId = ctx.sessionManager?.getSessionId?.();
    const start = trackedSessionStart(env, { runtime: SOURCE, sessionId, cwd: ctx.cwd });
    if (start && typeof file === "string" && file) {
      const pointer = resolve(start.dir, PI_SESSION_POINTER);
      mkdirSync(dirname(pointer), { recursive: true });
      writeFileSync(pointer, `${file}\n`, { mode: 0o600 });
    }
    record("text", "Pi session started", "session_start", { session_id: sessionId, start_reason: event["reason"] });
  });
  observe("input", event => { if (typeof event["text"] === "string") record("text", bounded(event["text"]), "user_prompt"); });
  if (checking || tracking) pi.on("tool_call", async (event, ctx) => {
    const time = clock(env);
    let reason: string | undefined;
    try {
      if (checking && !time.expired()) reason = await (check ?? callback(env, time))({
        name: event.toolName as string, input: policyInput(event) as Record<string, unknown>, cwd: ctx?.cwd as string,
      });
    }
    catch { reason = trackedToolDenial("invalid-call"); }
    if (checking && time.expired()) reason = trackedToolDenial("sensitive-policy-unavailable");
    if (reason) {
      record("error", reason, "tool_denied");
      return { block: true, reason };
    }
    try { record("tool_use", describeInput(event), "tool_call", { tool: event.toolName }); } catch { /* observation only */ }
    return checking && time.expired() ? { block: true, reason: trackedToolDenial("sensitive-policy-unavailable") } : undefined;
  });
  observe("tool_result", event => record(event["isError"] === true ? "error" : "tool_result", bounded(event["content"] ?? ""), "tool_result", { tool: event["toolName"] }));
  observe("agent_settled", () => record("text", "turn finished", "turn_end"));
  if (tracking) pi.on("session_shutdown", async event => {
    // The host may exit as soon as handlers settle. Allow a bounded flush,
    // without adding disk latency to tool decisions or holding a stuck exit.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      record("text", "Pi session ended", "session_end", { reason: event?.reason });
      await Promise.race([activityDrained(), new Promise<void>(resolve => { timer = setTimeout(resolve, 500); })]);
    } catch { /* best effort */ }
    finally { clearTimeout(timer); }
  });
}
