#!/usr/bin/env node
// CPA bridge hook handler (PAP-405). Claude Code runs this once per hook event:
//   node hook.js <EventName>     with the event payload as JSON on stdin.
// It writes PA activity events and gates tool calls. Keep per-event imports narrow:
// the hook starts a fresh process for every call.
//
// Safety: PreToolUse is fail-closed (any error denies the call). All other events
// are fail-open (a broken logger must never block work).
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
// Built-ins only as well; decides nothing unless PA_REPOSITORY_WRITE_GUARD is set (Builder Manager).
import { evaluateRepositoryWriteGuardFromEnvironment, selectionChangesGitWorkspace } from "@pa-platform/pa-core/repository-write-guard";
import { decisionTime, freshCheck, recordActivity, type Check } from "@pa-platform/pa-core/tracked-hooks";
import { trackedToolDenial } from "@pa-platform/pa-core/tracked-tool-safety";
import { trackedSessionStart } from "@pa-platform/pa-core/tracked-session-start";
import { CPA_SELECTED_CHECKOUT_ENV, selectedFileWriteAllowed } from "./worktree-policy.js";
import { handleTaskEvent, reportTask, trackedTaskEvent } from "./tasks.js";

const MAX_BODY_CHARS = 2000;
const SOURCE = "claudecode";

interface HookPayload {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  reason?: string;
  source?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  last_assistant_message?: string;
}

export interface GateDecision { allow: boolean; reason?: string }
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** Same secret shapes as pa-core redactDiagnostic; kept local to avoid loading pa-core per tool call. */
export function redact(value: string): string {
  return value
    .replace(/bearer\s+\S+/gi, "[REDACTED]")
    .replace(/\b(?:sk|fk)-[A-Za-z0-9][A-Za-z0-9_-]{15,}\b/gi, "[REDACTED]")
    .replace(/\b(?:api[_-]?key|access[_-]?token|secret[_-]?key)\s*[:=]\s*[^\s]+/gi, "[REDACTED]");
}

export function bounded(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  const safe = redact(text);
  return safe.length > MAX_BODY_CHARS ? `${safe.slice(0, MAX_BODY_CHARS - 3)}...` : safe;
}

/**
 * Tool gate for a CPA session. PA owns worktree allocation, so Claude Code's own
 * worktree tools and `git worktree` mutations are denied. A payload from a
 * different session than the one PA launched is denied as well.
 */
export function gate(payload: HookPayload, expectedSessionId: string | undefined, env: NodeJS.ProcessEnv = {}): GateDecision {
  if (expectedSessionId && payload.session_id !== expectedSessionId) return { allow: false, reason: "This tool call does not belong to the PA-launched session." };
  const tool = payload.tool_name ?? "";
  const checkout = env[CPA_SELECTED_CHECKOUT_ENV];
  const cwd = payload.cwd ?? process.cwd();
  if (tool === "EnterWorktree" || tool === "ExitWorktree") return { allow: false, reason: "PA manages worktrees for this deployment. Work in the current directory." };
  if (tool === "Bash") {
    const command = typeof payload.tool_input?.["command"] === "string" ? payload.tool_input["command"] as string : "";
    if (checkout && payload.tool_input?.["dangerouslyDisableSandbox"] === true) return { allow: false, reason: "Command not run: the selected checkout requires sandboxed shell commands." };
    if (selectionChangesGitWorkspace(command, Boolean(checkout))) return { allow: false, reason: "Command not run: PA owns worktree and branch selection. Work on the selected branch without moving the checkout." };
    const guard = evaluateRepositoryWriteGuardFromEnvironment(env, { kind: "shell", command, cwd });
    if (!guard.allowed) return { allow: false, reason: guard.reason };
  }
  // Same decision as Pi's tool gate: file-write tools name their target in one of these fields.
  if (WRITE_TOOLS.has(tool)) {
    const targets = ["file_path", "notebook_path", "path"].map(key => payload.tool_input?.[key]).filter((value): value is string => typeof value === "string" && !!value);
    if (checkout && (!targets.length || targets.some(target => !selectedFileWriteAllowed(target, cwd, checkout, env["PA_DEPLOYMENT_DIR"])))) {
      return { allow: false, reason: "File not changed: file tools may write only inside the selected checkout or deployment output, not into protected launch or Git metadata." };
    }
    for (const target of targets) {
      const guard = evaluateRepositoryWriteGuardFromEnvironment(env, { kind: "write", path: target, cwd });
      if (!guard.allowed) return { allow: false, reason: guard.reason };
    }
  }
  return { allow: true };
}

function activity(env: NodeJS.ProcessEnv, kind: "text" | "tool_use" | "tool_result" | "error", body: string, partType: string, metadata?: Record<string, unknown>, deferred = false): void {
  const deployId = env["PA_DEPLOYMENT_ID"];
  const logPath = env["PA_ACTIVITY_LOG"];
  if (!deployId || !logPath) return;
  const line = `${JSON.stringify({ deployId, timestamp: new Date().toISOString(), kind, source: SOURCE, body, partType, ...(metadata ? { metadata } : {}) })}\n`;
  if (deferred) return recordActivity(logPath, line);
  mkdirSync(dirname(logPath), { recursive: true });
  appendFileSync(logPath, line);
}

function describeToolInput(payload: HookPayload): string {
  const input = payload.tool_input ?? {};
  const main = input["command"] ?? input["file_path"] ?? input["pattern"] ?? input["url"] ?? input["description"] ?? input["skill"];
  return bounded(`${payload.tool_name ?? "tool"}${main !== undefined ? `: ${typeof main === "string" ? main : JSON.stringify(main)}` : ""}`);
}

export function handle(event: string, payload: HookPayload, env: NodeJS.ProcessEnv, trackOnly = false, checked?: { reason?: string; deliver?: (output: string) => void }): string | undefined {
  const duties = env.PA_HOOK_DUTIES?.split(",");
  const tracking = !trackOnly || !duties || duties.includes("claudecode.launch-tracking");
  if (!tracking && event !== "PreToolUse" && event !== "PostToolUse") return;
  const observe = (kind: "text" | "error", body: string, partType: string) => activity(env, kind, body, partType);
  if (event === "PreToolUse") {
    let reason: string | undefined;
    if (trackOnly) {
      reason = checked ? checked.reason : trackedToolDenial("sensitive-policy-unavailable");
    } else {
      const safety = gate(payload, env["PA_CPA_SESSION_ID"], env);
      reason = safety.allow ? handleTaskEvent(event, payload, env, observe) : safety.reason ?? "PA denied this tool call.";
    }
    if (reason) {
      const output = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
      checked?.deliver?.(output);
      try {
        if (trackOnly) { if (tracking) activity(env, "error", reason, "tool_denied", undefined, true); }
        else activity(env, "error", bounded(`Denied ${payload.tool_name ?? "tool"}: ${reason}`), "tool_denied", { tool: payload.tool_name });
      } catch { /* the denial stands */ }
      return output;
    }
    try { if (tracking) activity(env, "tool_use", describeToolInput(payload), "tool_call", { tool: payload.tool_name }, trackOnly); } catch { /* observation only */ }
    return undefined;
  }
  if (event === "SessionStart") {
    const deployDir = env["PA_DEPLOYMENT_DIR"];
    const start = !trackOnly || trackedSessionStart(env, { runtime: SOURCE, sessionId: payload.session_id, cwd: payload.cwd });
    if (start && deployDir && payload.transcript_path) {
      // The wrapper reads this after exit to copy the transcript into the deploy dir.
      const pointer = resolve(deployDir, "claudecode", "transcript-path.txt");
      mkdirSync(dirname(pointer), { recursive: true });
      writeFileSync(pointer, `${payload.transcript_path}\n`, { mode: 0o600 });
    }
    activity(env, "text", "Claude Code session started", "session_start", { session_id: payload.session_id, start_source: payload.source });
  } else if (event === "UserPromptSubmit") activity(env, "text", bounded(payload.prompt ?? ""), "user_prompt");
  else if (event === "PostToolUse") {
    // Also in a track-only session (PAP-423): task results are recorded for `status`, and nothing is denied.
    if (!trackOnly || (!env.PA_TASK_SOCKET && (!duties || duties.includes("claudecode.accepted-task-events")))) handleTaskEvent(event, payload, env, observe);
    if (tracking) activity(env, "tool_result", bounded(payload.tool_response ?? ""), "tool_result", { tool: payload.tool_name });
  }
  else if (event === "Stop") activity(env, "text", bounded(payload.last_assistant_message ?? "turn finished"), "turn_end");
  else if (event === "SessionEnd") activity(env, "text", "Claude Code session ended", "session_end", { reason: payload.reason });
  return undefined;
}

export async function trackedPreTool(payload: HookPayload, env: NodeJS.ProcessEnv, check?: Check, deliver?: (output: string) => void, time = decisionTime(env)) {
  let reason: string | undefined;
  try {
    if (!time.expired()) reason = await (check ?? freshCheck(env, time))({
      name: payload.tool_name!, input: payload.tool_input!, cwd: payload.cwd!,
    });
  } catch { reason = trackedToolDenial("invalid-call"); }
  if (time.expired()) reason = trackedToolDenial("sensitive-policy-unavailable");
  const output = handle("PreToolUse", payload, env, true, { reason, deliver });
  if (!output && time.expired()) return handle("PreToolUse", payload, env, true,
    { reason: trackedToolDenial("sensitive-policy-unavailable"), deliver });
  return output;
}

async function main(): Promise<void> {
  const time = decisionTime(process.env);
  const event = process.argv[2] ?? "";
  // Only the launcher-generated hook command selects tracking. An environment
  // marker inherited by a nested managed deployment cannot change its hook mode.
  const trackOnly = process.argv[3] === "--track-only";
  // Tracking can observe calls without a task reader. Only a selected reader
  // can reserve a native change. Never bypass an active evaluator.
  const duties = process.env.PA_HOOK_DUTIES?.split(",");
  const tasks = trackOnly && process.env.PA_TASK_SOCKET && duties?.includes("claudecode.accepted-task-events");
  const news = trackOnly && event === "PostToolUse" && process.env.PA_TASK_SOCKET && !tasks && duties?.includes("claudecode.launch-tracking");
  const observe = trackOnly && (tasks || duties?.includes("claudecode.launch-tracking")) &&
    event === "PreToolUse" && process.argv[4] === "--observe-only" &&
    !duties?.includes("claudecode.tool-check") && !process.env.PA_HOOK_SOCKET;
  // Once stdout is flushed, a stalled observation must not hold this
  // one-shot process open through the reserved delivery margin.
  function finish(output = "") {
    process.stdout.end(output, () => setTimeout(() => process.exit(0), 100).unref());
  }
  try {
    const raw = readFileSync(0, "utf8");
    const payload = (raw.trim() ? JSON.parse(raw) : {}) as HookPayload;
    if (observe) {
      handle(event, payload, process.env, true, {});
      if (tasks && !time.expired()) await trackedTaskEvent(event, payload, process.env, time.remaining()).catch(() => {});
      finish();
      return;
    }
    if (trackOnly && event === "PreToolUse") {
      if (!await trackedPreTool(payload, process.env, undefined, finish, time)) {
        if (tasks && !time.expired()) await trackedTaskEvent(event, payload, process.env, time.remaining()).catch(() => {});
        if (time.expired()) handle(event, payload, process.env, true,
          { reason: trackedToolDenial("sensitive-policy-unavailable"), deliver: finish });
        else finish();
      }
      return;
    }
    if (tasks) await trackedTaskEvent(event, payload, process.env).catch(() => {
      activity(process.env, "error", "PA could not verify native task history. Ask the session owner to reconcile the last change.", "task_snapshot_persistence");
    });
    // If it is lost, PA's next look still shows the change.
    const told = news ? reportTask(payload, process.env).catch(() => {}) : undefined;
    const output = handle(event, payload, process.env, trackOnly);
    if (output) process.stdout.write(output);
    await told;
  } catch (error) {
    if (observe) return;
    if (event === "PreToolUse") {
      // Never log the raw payload or exception. A logging fault cannot undo a denial.
      const reason = trackOnly ? trackedToolDenial("invalid-call") : "PA safety gate could not evaluate this tool call.";
      const output = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
      if (trackOnly) finish(output);
      else process.stdout.write(output);
      if (trackOnly) try { activity(process.env, "error", reason, "tool_denied", undefined, true); } catch { /* the denial stands */ }
      return;
    }
    if (trackOnly) return;
    process.stderr.write(`cpa hook ${event}: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

// Run only as a script; tests import the pure functions.
if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) main();
