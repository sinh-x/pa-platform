import { codexTranscript } from "../../deploy/codex-transcript.js";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { maskSecrets, readActivityEvents } from "../../activity/index.js";
import type { ActivityEvent } from "../../activity/index.js";
import {
  deploymentTaskSnapshotPath,
  NO_TASKS_IN_SESSION,
  WAITING_FOR_FIRST_TASK,
  deploymentTaskSnapshotUnavailableReason,
  formatDeploymentTaskSection,
  formatDeploymentTasksUnavailable,
} from "../../deploy/index.js";
import { humanTaskPublication } from "../../deploy/pi-task-current.js";
import { getAiUsageDir, getDeploymentDir } from "../../paths.js";
import { getDeploymentEvents, queryDeploymentStatus, queryDeploymentStatuses, reconcileTerminalRegistryEventIfAbsent } from "../../registry/index.js";
import { formatLocal, formatLocalShort, nowUtc, parseTimestamp } from "../../time.js";
import type { DeploymentStatus } from "../../types.js";
import { formatRegistryList, formatRegistryShow } from "../formatters.js";
import type { CliIo } from "../utils.js";
import { consumeJsonFlag, groupBy, isDeploymentStatus, isProcessAlive, parseLimitOnly, parseRatingOptions, printError } from "../utils.js";

export function printStatusHelp(io: Required<CliIo>): void {
  io.stdout("Usage: status [deploy-id] [options]");
  io.stdout("");
  io.stdout("Show deployment status and activity.");
  io.stdout("");
  io.stdout("Options:");
  io.stdout("  --running           Show only currently running deployments");
  io.stdout("  --today             Show deployments started today");
  io.stdout("  --wait              Wait for a deployment to finish (requires deploy-id)");
  io.stdout("  --report            Show the work report for a deployment (standalone)");
  io.stdout("  --artifacts         List workspace files for a deployment (standalone)");
  io.stdout("  --activity          Show activity timeline for a deployment");
  io.stdout("  --verbose           Include noise events in activity output (requires --activity)");
  io.stdout("  --team <name>       Filter deployments by team");
  io.stdout("  --recent <n>        Show only the N most recent deployments");
  io.stdout("");
  io.stdout("Examples:");
  io.stdout("  status");
  io.stdout("  status <deploy-id>");
  io.stdout("  status <deploy-id> --activity");
  io.stdout("  status <deploy-id> --wait");
  io.stdout("  status --running");
  io.stdout("  status --today");
  io.stdout("  status --team builder --recent 5");
}

const STATUS_WAIT_POLL_INTERVAL_SECONDS = 10;
const STATUS_WAIT_OVERRIDE_ENV = "PA_STATUS_WAIT_TIMEOUT";
const MIN_STATUS_WAIT_SECONDS = 60;
const MAX_STATUS_WAIT_SECONDS = 7200;
const PI_SUPERVISOR_FILE = "pi-supervisor.json";
const PI_SUPERVISOR_POLL_MS = 250;
/** The PA process of a tracked session records the outcome shortly after the runtime ended. */
const LAUNCHER_FINISH_MS = 30_000;
const PROCESS_CLEANUP_TIMEOUT_MS = 4_900;
const PROCESS_TERM_GRACE_MS = 250;
const PROCESS_CLEANUP_POLL_MS = 25;
const MAX_SUPERVISOR_EVIDENCE_BYTES = 16 * 1024;

interface PiSupervisorEvidence {
  schemaVersion: 1;
  deploymentId: string;
  state: "starting" | "active" | "finalizing" | "finalized" | "failed";
  ready: boolean;
  supervisorPid: number;
  childPid?: number;
  finalizationDeadlineMs: number;
}

interface StatusWaitRuntime {
  sleep: (ms: number) => Promise<void>;
  clock: () => number;
  processAlive: (pid: number) => boolean;
  processGroupAlive: (pid: number) => boolean;
  sendProcessSignal: (pid: number, signal: NodeJS.Signals) => void;
  beforePiSupervisorLivenessCheck?: (evidence: PiSupervisorEvidence) => void | Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function parseStatusArgs(argv: string[]): { deployId?: string; running?: boolean; team?: string; recent?: number; today?: boolean; wait?: boolean; report?: boolean; artifacts?: boolean; activity?: boolean; verbose?: boolean } | { error: string } {
  const opts: { deployId?: string; running?: boolean; team?: string; recent?: number; today?: boolean; wait?: boolean; report?: boolean; artifacts?: boolean; activity?: boolean; verbose?: boolean } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--running") opts.running = true;
    else if (arg === "--today") opts.today = true;
    else if (arg === "--wait") opts.wait = true;
    else if (arg === "--report") opts.report = true;
    else if (arg === "--artifacts") opts.artifacts = true;
    else if (arg === "--activity") opts.activity = true;
    else if (arg === "--verbose") opts.verbose = true;
    else if (arg === "--team") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return { error: "--team requires a value" };
      opts.team = value;
      i += 1;
    } else if (arg === "--recent") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return { error: "--recent requires a value" };
      const recent = Number(value);
      if (!Number.isInteger(recent) || recent < 1) return { error: "--recent must be a positive integer" };
      opts.recent = recent;
      i += 1;
    } else if (arg.startsWith("-")) return { error: `Unsupported status option: ${arg}` };
    else if (!opts.deployId) opts.deployId = arg;
    else return { error: `Unexpected status argument: ${arg}` };
  }
  if (opts.wait && !opts.deployId) return { error: "status --wait requires deploy-id" };
  if (opts.wait) opts.activity = true;
  if (opts.verbose && !opts.activity) return { error: "--verbose requires --activity" };
  const standaloneFlags: Array<keyof typeof opts> = ["report", "artifacts"];
  for (const flag of standaloneFlags) {
    if (opts[flag]) {
      const conflict = (["wait", "activity", "report", "artifacts"] as const).find((other) => other !== flag && opts[other]);
      if (conflict) return { error: `--${flag} is standalone and not combinable with --${conflict}` };
    }
  }
  return opts;
}

function validateTimeoutSeconds(timeout: number, label: string): string | undefined {
  if (!Number.isInteger(timeout) || timeout < MIN_STATUS_WAIT_SECONDS || timeout > MAX_STATUS_WAIT_SECONDS) {
    return `${label} must be between ${MIN_STATUS_WAIT_SECONDS} and ${MAX_STATUS_WAIT_SECONDS} seconds`;
  }
  return undefined;
}

function resolveStatusWaitTimeout(): { seconds: number | undefined } | { error: string } {
  const rawOverride = process.env[STATUS_WAIT_OVERRIDE_ENV];
  if (rawOverride !== undefined && rawOverride !== "") {
    const override = Number(rawOverride);
    const error = validateTimeoutSeconds(override, STATUS_WAIT_OVERRIDE_ENV);
    if (error) return { error };
    return { seconds: override };
  }
  // A deployment's legacy planning metadata must never bound its lifetime or
  // make the observer stop waiting. Only an explicit wait-only override applies.
  return { seconds: undefined };
}

interface WaitForDeploymentOptions {
  activity?: boolean;
  verbose?: boolean;
}

async function waitForDeployment(deployId: string, io: Required<CliIo>, runtime: StatusWaitRuntime, options?: WaitForDeploymentOptions): Promise<number> {
  ttyTailLineCount = 0;
  const initial = queryDeploymentStatus(deployId);
  if (!initial) return printError(`Deployment not found: ${deployId}`, io);
  const timeout = resolveStatusWaitTimeout();
  if ("error" in timeout) return printError(timeout.error, io);

  io.stdout(`Waiting for deployment: ${deployId}`);
  io.stdout(timeout.seconds === undefined ? "Wait timeout: none" : `Wait timeout: ${timeout.seconds}s (waiting only; deployment is not stopped)`);
  io.stdout(`Poll interval: ${STATUS_WAIT_POLL_INTERVAL_SECONDS}s`);
  io.stdout(`Override env: ${STATUS_WAIT_OVERRIDE_ENV}`);

  const startedAt = runtime.clock();
  let activityCursor: number | undefined;
  let ownedStaleSince: number | undefined;
  let launcherStaleSince: number | undefined;
  /** The caller's own time limit holds in every kind of wait below. */
  const timedOut = () => {
    if (timeout.seconds === undefined || runtime.clock() - startedAt < timeout.seconds * 1000) return false;
    io.stderr(`Timed out waiting for deployment ${deployId} after ${timeout.seconds}s`);
    return true;
  };
  while (true) {
    const deployment = queryDeploymentStatus(deployId);
    if (!deployment) return printError(`Deployment not found: ${deployId}`, io);
    const piSupervisor = deployment.status === "running" && deployment.runtime === "pi" ? readPiSupervisorEvidence(deployId) : undefined;
    const supervisorOwned = piSupervisor?.ready === true && (piSupervisor.state === "active" || piSupervisor.state === "finalizing");
    if (supervisorOwned) await runtime.beforePiSupervisorLivenessCheck?.(piSupervisor);
    if (supervisorOwned && !runtime.processAlive(piSupervisor.supervisorPid)) {
      const refreshedBeforeRecovery = queryDeploymentStatus(deployId);
      if (!refreshedBeforeRecovery) return printError(`Deployment not found: ${deployId}`, io);
      if (refreshedBeforeRecovery.status !== "running") {
        io.stdout(`${refreshedBeforeRecovery.status} - ${refreshedBeforeRecovery.summary ?? refreshedBeforeRecovery.status}`);
        return refreshedBeforeRecovery.status === "success" || refreshedBeforeRecovery.status === "partial" ? 0 : 1;
      }
      const currentSupervisor = readPiSupervisorEvidence(deployId);
      const stillOwnedByDeadSupervisor = currentSupervisor?.ready === true
        && (currentSupervisor.state === "active" || currentSupervisor.state === "finalizing")
        && currentSupervisor.supervisorPid === piSupervisor.supervisorPid
        && !runtime.processAlive(currentSupervisor.supervisorPid);
      if (!stillOwnedByDeadSupervisor) {
        await runtime.sleep(PI_SUPERVISOR_POLL_MS);
        continue;
      }
      const childPid = currentSupervisor.childPid ?? refreshedBeforeRecovery.pid;
      const cleanup = childPid && runtime.processGroupAlive(childPid)
        ? await terminateOrphanProcess(childPid, runtime)
        : "orphan cleanup verified: process group already absent";
      const reason = `Pi supervisor pid ${currentSupervisor.supervisorPid} exited before finalizing child pid ${childPid ?? "unknown"}; ${cleanup}`;
      reconcileTerminalRegistryEventIfAbsent({ deployment_id: deployId, team: refreshedBeforeRecovery.team, event: "crashed", timestamp: nowUtc(), error: reason, exit_code: -1, summary: reason });
      const refreshed = queryDeploymentStatus(deployId);
      if (!refreshed) return printError(`Deployment not found: ${deployId}`, io);
      io.stdout(`${refreshed.status} - ${refreshed.summary ?? refreshed.status}`);
      return refreshed.status === "success" || refreshed.status === "partial" ? 0 : 1;
    }
    // Codex and agy record the native child. Their launchers own settlement.
    // Its absence cannot prove abandonment. Keep observing the registry and
    // respect the wait-only timeout even while the launcher drains output.
    if (deployment.runtime !== "codex" && deployment.runtime !== "agy" && deployment.status === "running" &&
        deployment.pid !== undefined && !runtime.processAlive(deployment.pid)) {
      const launcher = trackedLauncherPid(deployId);
      if (launcher !== undefined && runtime.processAlive(launcher)) {
        launcherStaleSince ??= runtime.clock();
        if (runtime.clock() - launcherStaleSince < LAUNCHER_FINISH_MS) {
          if (options?.activity) activityCursor = showActivityTail(deployId, io, options.verbose ?? false, activityCursor);
          if (timedOut()) return 1;
          await runtime.sleep(PI_SUPERVISOR_POLL_MS);
          continue;
        }
      }
      const supervisor = piSupervisor;
      const supervisorOwnsFinalization = supervisor?.ready === true && (supervisor.state === "active" || supervisor.state === "finalizing");
      if (supervisorOwnsFinalization && runtime.processAlive(supervisor.supervisorPid)) {
        ownedStaleSince ??= runtime.clock();
        const elapsed = runtime.clock() - ownedStaleSince;
        const remaining = Math.max(0, supervisor.finalizationDeadlineMs - elapsed);
        if (remaining > 0) {
          if (options?.activity) activityCursor = showActivityTail(deployId, io, options.verbose ?? false, activityCursor);
          if (timedOut()) return 1;
          await runtime.sleep(Math.min(PI_SUPERVISOR_POLL_MS, remaining));
          continue;
        }
      }

      const reason = supervisorOwnsFinalization
        ? `Pi supervisor finalization exceeded ${supervisor!.finalizationDeadlineMs}ms after child pid ${deployment.pid} exited`
        : `status wait detected stale pid ${deployment.pid}`;
      reconcileTerminalRegistryEventIfAbsent({
        deployment_id: deployId,
        team: deployment.team,
        event: "crashed",
        timestamp: nowUtc(),
        error: reason,
        exit_code: -1,
        summary: reason,
      });
      const refreshed = queryDeploymentStatus(deployId);
      if (!refreshed) return printError(`Deployment not found: ${deployId}`, io);
      io.stdout(`${refreshed.status} - ${refreshed.summary ?? refreshed.status}`);
      return refreshed.status === "success" || refreshed.status === "partial" ? 0 : 1;
    }
    if (deployment.status !== "running") {
      if (options?.activity) {
        const flushCursor = process.stdout.isTTY ? undefined : activityCursor;
        showActivityTail(deployId, io, options.verbose ?? false, flushCursor);
        if (process.stdout.isTTY) ttyTailLineCount = 0;
      }
      io.stdout(`${deployment.status} - ${deployment.summary ?? deployment.status}`);
      return deployment.status === "success" || deployment.status === "partial" ? 0 : 1;
    }
    if (options?.activity) activityCursor = showActivityTail(deployId, io, options.verbose ?? false, activityCursor);
    if (timedOut()) return 1;
    await runtime.sleep(STATUS_WAIT_POLL_INTERVAL_SECONDS * 1000);
  }
}

/** The PA process that started a tracked session. It settles the outcome, so its record comes first. */
function trackedLauncherPid(deployId: string): number | undefined {
  try {
    const { deployment, pid } = JSON.parse(readFileSync(resolve(getDeploymentDir(deployId), "task-owner.json"), "utf8"));
    return deployment === deployId && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch { return undefined; }
}

function readPiSupervisorEvidence(deployId: string): PiSupervisorEvidence | undefined {
  const path = resolve(getDeploymentDir(deployId), PI_SUPERVISOR_FILE);
  if (!existsSync(path)) return undefined;
  try {
    const body = readFileSync(path, "utf8");
    if (Buffer.byteLength(body) > MAX_SUPERVISOR_EVIDENCE_BYTES) return undefined;
    const value = JSON.parse(body) as Partial<PiSupervisorEvidence>;
    if (value.schemaVersion !== 1 || value.deploymentId !== deployId || typeof value.state !== "string" || typeof value.ready !== "boolean" || !Number.isInteger(value.supervisorPid) || Number(value.supervisorPid) <= 0 || !Number.isInteger(value.finalizationDeadlineMs) || Number(value.finalizationDeadlineMs) <= 0 || Number(value.finalizationDeadlineMs) > 5_000) return undefined;
    return value as PiSupervisorEvidence;
  } catch {
    return undefined;
  }
}

async function terminateOrphanProcess(pid: number, runtime: StatusWaitRuntime): Promise<string> {
  const startedAt = runtime.clock();
  const deadline = startedAt + PROCESS_CLEANUP_TIMEOUT_MS;
  let killSent = false;
  try { runtime.sendProcessSignal(pid, "SIGTERM"); } catch { /* process may already be gone */ }
  while (runtime.clock() < deadline) {
    if (!runtime.processGroupAlive(pid)) return `orphan cleanup verified after ${killSent ? "SIGKILL" : "SIGTERM"}`;
    if (!killSent && runtime.clock() - startedAt >= PROCESS_TERM_GRACE_MS) {
      killSent = true;
      try { runtime.sendProcessSignal(pid, "SIGKILL"); } catch { /* process may already be gone */ }
    }
    await runtime.sleep(Math.min(PROCESS_CLEANUP_POLL_MS, Math.max(1, deadline - runtime.clock())));
  }
  if (!runtime.processGroupAlive(pid)) return `orphan cleanup verified after ${killSent ? "SIGKILL" : "SIGTERM"}`;
  return `orphan cleanup failed: process group ${pid} remained after ${PROCESS_CLEANUP_TIMEOUT_MS}ms`;
}

export function isProcessGroupAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; }
  catch { return isProcessAlive(pid); }
}

export function sendProcessGroupSignal(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); }
  catch { process.kill(pid, signal); }
}

function showDeploymentReport(deployId: string, io: Required<CliIo>): number {
  for (const dir of reportSearchDirs()) {
    if (!existsSync(dir)) continue;
    const entries = readdirSync(dir).filter((entry) => entry.endsWith(".md"));
    const filenameMatch = entries.find((entry) => entry.includes(deployId));
    if (filenameMatch) {
      io.stdout(readFileSync(resolve(dir, filenameMatch), "utf-8"));
      return 0;
    }
    for (const entry of entries) {
      const filePath = resolve(dir, entry);
      const content = readFileSync(filePath, "utf-8");
      if (content.includes(deployId)) {
        io.stdout(content);
        return 0;
      }
    }
  }
  io.stdout(`No work report found for deployment: ${deployId}`);
  return 0;
}

function showDeploymentArtifacts(deployId: string, io: Required<CliIo>): number {
  const dir = getDeploymentDir(deployId);
  if (!existsSync(dir)) {
    io.stdout(`No workspace found for deployment: ${deployId}`);
    return 0;
  }
  for (const file of listFilesRecursive(dir)) io.stdout(file);
  return 0;
}

function showDeploymentActivity(deployId: string, io: Required<CliIo>, verbose = false): number {
  const activityFile = resolve(getDeploymentDir(deployId), "activity.jsonl");
  if (!existsSync(activityFile)) {
    io.stdout(`No activity log found for deployment: ${deployId}`);
    io.stdout(`Expected: ${activityFile}`);
    return 0;
  }
  const lines = readFileSync(activityFile, "utf-8").split("\n").filter((line) => line.trim());
  if (lines.length === 0) {
    io.stdout(`Activity log is empty: ${activityFile}`);
    return 0;
  }
  const events = readActivityEvents(activityFile);
  const visible = verbose ? events : events.filter((event) => !isNoiseActivityEvent(event));
  io.stdout(`Activity timeline - ${deployId} (${visible.length}${verbose ? "" : `/${events.length}`} events${verbose ? " [verbose]" : ""})`);
  for (const [source, group] of groupBy(visible, (event) => event.source)) {
    io.stdout(`--- ${source} (${group.length}) ---`);
    for (const event of group) io.stdout(formatActivityEvent(event));
  }
  return 0;
}

const ACTIVITY_TAIL_LIMIT = 10;
const MESSAGE_PART_UPDATED_PREFIX = "message.part.updated:";
const COMPACT_TEXT_PREVIEW_LENGTH = 60;

// ttyTailLineCount is safe as module-level mutable state because this
// module is CLI-only and each invocation creates a fresh Node.js process.
// In long-lived server or concurrent contexts an instance-scoped variable
// would be required, but for a single-invocation CLI there is no risk of
// shared-state interleaving.
let ttyTailLineCount = 0;

function isMessagePartUpdatedBody(body: string): boolean {
  return body.startsWith(MESSAGE_PART_UPDATED_PREFIX);
}

interface ParsedPartUpdated {
  partType: string;
  role?: string;
  content: string;
}

function parseMessagePartUpdatedBody(body: string): ParsedPartUpdated | null {
  const match = /^message\.part\.updated:\s+part=(\S+)(?:\s+role=(\S+))?\s?(.*)$/s.exec(body);
  if (!match) return null;
  return { partType: match[1]!, role: match[2] || undefined, content: match[3]! };
}

function normalizeMessagePartType(partType: string): string {
  if (partType === "text") return "text";
  if (partType === "tool_use" || partType === "tool" || partType === "tool_result") return "tool";
  return partType;
}

function buildCompactedBody(source: string, text: string, normalizedPartType: string): string {
  if (normalizedPartType === "tool") {
    return `${source}: tool chunks received`;
  }
  const preview = text.length > COMPACT_TEXT_PREVIEW_LENGTH ? `${[...text].slice(0, COMPACT_TEXT_PREVIEW_LENGTH).join('')}...` : text;
  return `${source}: ${preview}`;
}

interface CompactGroup {
  source: string;
  partType: string;
  accumulatedText: string;
  lastEvent: ActivityEvent;
}

/**
 * Compacts consecutive same-source, same-type `message.part.updated` events
 * in a tail of activity events into a single summary event per group.
 *
 * Compaction rules:
 * - Consecutive events from the same source with the same normalized part
 *   type (`text` or `tool`) are merged: text is accumulated, the last
 *   event's timestamp/metadata is preserved, and the body is replaced with
 *   a compacted preview (truncated at 60 characters for text, or a fixed
 *   "tool chunks received" summary for tool).
 * - Empty-content events are dropped.
 * - Non-`message.part.updated` events and unparseable events pass through
 *   unchanged.
 * - A `CompactGroup` flush occurs on source/type change or non-compactable
 *   event, emitting the accumulated group as a single event.
 *
 * @param tail - Activity events to compact (typically the last N events).
 * @returns A compacted array, shorter or equal in length to the input.
 */
export function compactActivityTail(tail: ActivityEvent[]): ActivityEvent[] {
  const result: ActivityEvent[] = [];
  let group: CompactGroup | null = null;
  const flush = () => {
    if (!group) return;
    const compacted: ActivityEvent = {
      ...group.lastEvent,
      body: buildCompactedBody(group.source, group.accumulatedText, group.partType),
    };
    result.push(compacted);
    group = null;
  };
  for (const event of tail) {
    if (!isMessagePartUpdatedBody(event.body)) {
      flush();
      result.push(event);
      continue;
    }
    const parsed = parseMessagePartUpdatedBody(event.body);
    if (!parsed) {
      flush();
      result.push(event);
      continue;
    }
    const trimmed = parsed.content.trim();
    if (!trimmed) continue;
    const normalized = normalizeMessagePartType(parsed.partType);
    if (normalized !== "text" && normalized !== "tool") {
      flush();
      result.push(event);
      continue;
    }
    if (group && group.source === event.source && group.partType === normalized) {
      group.accumulatedText += parsed.content;
      group.lastEvent = event;
    } else {
      flush();
      group = { source: event.source, partType: normalized, accumulatedText: trimmed, lastEvent: event };
    }
  }
  flush();
  return result;
}

function prepareTailLines(tail: ActivityEvent[], scope: string, compact: boolean, verbose: boolean): string[] {
  const events = compact ? compactActivityTail(tail) : tail;
  const headerLine = `--- activity tail (${tail.length} new of ${scope} events${verbose ? " [verbose]" : ""}) ---`;
  const eventLines = events.flatMap((event) => formatActivityEvent(event).split("\n"));
  return [headerLine, ...eventLines];
}

function showActivityTail(deployId: string, io: Required<CliIo>, verbose: boolean, cursor?: number): number | undefined {
  const activityFile = resolve(getDeploymentDir(deployId), "activity.jsonl");
  if (!existsSync(activityFile)) return cursor;
  const events = readActivityEvents(activityFile);
  if (events.length === 0) return cursor;
  const visible = verbose ? events : events.filter((event) => !isNoiseActivityEvent(event));
  const startIndex = cursor === undefined ? Math.max(0, visible.length - ACTIVITY_TAIL_LIMIT) : cursor;
  const tail = visible.slice(startIndex);
  if (tail.length === 0) return startIndex;
  const scope = verbose ? `${visible.length}` : `${visible.length}/${events.length}`;

  if (process.stdout.isTTY) {
    const lines = prepareTailLines(tail, scope, true, verbose);
    if (ttyTailLineCount > 0) {
      process.stdout.write(`\x1b[${ttyTailLineCount}A\r\x1b[K\x1b[J`);
    }
    for (const line of lines) io.stdout(line);
    ttyTailLineCount = lines.length;
  } else {
    const lines = prepareTailLines(tail, scope, false, verbose);
    for (const line of lines) io.stdout(line);
  }

  return startIndex + tail.length;
}

// Noise prefixes match the `<event>: <summary>` body format produced by summarizePluginEvent()
// in activity/index.ts. Keep in sync with that function's `${event}${summary ? `: ${summary}` : ""}` template.
const NOISE_EVENT_PREFIXES = ["session.status", "session.diff", "file.watcher.updated", "session.updated"];

function isNoiseActivityEvent(event: ActivityEvent): boolean {
  for (const prefix of NOISE_EVENT_PREFIXES) {
    if (event.body.startsWith(`${prefix}:`) || event.body.startsWith(`${prefix} `)) {
      if (prefix === "session.diff") {
        return /\bdiff=\[\]/.test(event.body);
      }
      return true;
    }
  }
  return false;
}

function formatActivityEvent(event: ActivityEvent): string {
  const ts = formatLocalShort(event.timestamp);
  if (isReasoningEvent(event)) return formatReasoningEvent(event, ts);
  if (isToolActionEvent(event)) return formatToolActionEvent(event, ts);
  const kind = event.partType ? `${event.kind}/${event.partType}` : event.kind;
  return `${ts.padEnd(26)} ${kind.padEnd(18)} ${event.body}`.trimEnd();
}

function isReasoningEvent(event: ActivityEvent): boolean {
  return event.kind === "thinking" || event.partType === "reasoning";
}

function formatReasoningEvent(event: ActivityEvent, ts: string): string {
  const content = extractReasoningContent(event.body);
  if (!content) return `${ts.padEnd(26)} reasoning`.trimEnd();
  const indented = content.split("\n").map((line) => `    ${line}`).join("\n");
  return `${ts.padEnd(26)} reasoning\n${indented}`;
}

function extractReasoningContent(body: string): string {
  const match = /^part=(\S+)(?:\s+role=(\S+))?\s+/.exec(body);
  if (!match) return body;
  return body.slice(match[0].length);
}

function isToolActionEvent(event: ActivityEvent): boolean {
  return event.kind === "tool_use" || event.kind === "tool_result";
}

function formatToolActionEvent(event: ActivityEvent, ts: string): string {
  const meta = event.metadata;
  const tool = typeof meta?.["tool"] === "string" ? meta["tool"] : extractToolNameFromBody(event.body);
  const target = extractToolTarget(event);
  const label = event.kind === "tool_use" ? "tool" : "result";
  const summary = target ? `${tool}: ${target}` : tool;
  return `${ts.padEnd(26)} ${label.padEnd(18)} ${summary}`.trimEnd();
}

function extractToolNameFromBody(body: string): string {
  const match = /tool=(\S+)/.exec(body);
  return match?.[1] ?? "unknown";
}

function extractToolTarget(event: ActivityEvent): string {
  const meta = event.metadata;
  if (!meta) return "";
  const args = recordValue(meta["args"]);
  if (args) {
    const target = firstMetaString(args, ["command", "filePath", "file_path", "pattern", "url", "path", "description", "query"]);
    if (target) return maskSecrets(target);
  }
  const summary = typeof meta["summary"] === "string" ? meta["summary"] : "";
  if (summary) return maskSecrets(summary.slice(0, 80));
  return maskSecrets(firstMetaString(meta, ["summary", "description", "command", "error", "message"]) ?? "");
}

function firstMetaString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return maskSecrets(value.slice(0, 80));
  }
  return undefined;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function reportSearchDirs(): string[] {
  const base = getAiUsageDir();
  const dirs = [resolve(base, "sinh-inputs/inbox"), resolve(base, "sinh-inputs/done"), resolve(base, "sinh-inputs/archives")];
  const agentTeams = resolve(base, "agent-teams");
  if (!existsSync(agentTeams)) return dirs;
  for (const team of readdirSync(agentTeams, { withFileTypes: true })) {
    if (!team.isDirectory()) continue;
    dirs.push(resolve(agentTeams, team.name, "done"), resolve(agentTeams, team.name, "ongoing"), resolve(agentTeams, team.name, "artifacts"));
  }
  return dirs;
}

function listFilesRecursive(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = resolve(dir, entry.name);
    if (entry.isDirectory()) results.push(...listFilesRecursive(fullPath));
    else results.push(fullPath);
  }
  return results;
}

function localDate(timestamp: string): string {
  return parseTimestamp(timestamp).toLocaleDateString("en-CA");
}

async function formatDeploymentTaskEvidence(deployId: string, asOf: string | undefined, runtime: string | undefined, now: Date): Promise<string> {
  const path = deploymentTaskSnapshotPath(getDeploymentDir(deployId));
  try {
    const saved = await humanTaskPublication(path, deployId, runtime, !!asOf, now);
    const { snapshot, notice, frozenAt, unverifiedSave, waiting, lost, unread } = !asOf && saved.settled ? saved.settled : saved;
    if (waiting) return asOf ? WAITING_FOR_FIRST_TASK : NO_TASKS_IN_SESSION;
    return snapshot ? (unread ? notice + "\n" : "") + formatDeploymentTaskSection(snapshot, unread ? undefined : notice, {
      asOf: asOf && (frozenAt ?? asOf), interrupted: !asOf, frozen: !!frozenAt, saved: !!unverifiedSave, lost,
    }) : notice!;
  } catch (error) {
    return formatDeploymentTasksUnavailable(deploymentTaskSnapshotUnavailableReason(error));
  }
}

export async function runStatusCommand(argv: string[], io: Required<CliIo>, now: Date, runtime: StatusWaitRuntime): Promise<number> {
  if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    printStatusHelp(io);
    return 0;
  }
  const opts = parseStatusArgs(argv);
  if ("error" in opts) {
    io.stderr(opts.error);
    return 1;
  }
  if (opts.deployId) {
    const deployment = queryDeploymentStatus(opts.deployId);
    if (!deployment) {
      io.stderr(`Deployment not found: ${opts.deployId}`);
      return 1;
    }
    if (opts.wait) return waitForDeployment(opts.deployId, io, runtime, { activity: opts.activity, verbose: opts.verbose });
    if (opts.report) return showDeploymentReport(opts.deployId, io);
    if (opts.artifacts) return showDeploymentArtifacts(opts.deployId, io);
    if (opts.activity) return showDeploymentActivity(opts.deployId, io, opts.verbose);
    const events = getDeploymentEvents(deployment.deploy_id);
    const launchTicketId = events.find((event) => event.event === "started")?.ticket_id ?? null;
    const detail = formatRegistryShow(deployment, events.length, launchTicketId);
    const transcript = codexTranscript(deployment);
    const privateLog = deployment.runtime === "agy" && deployment.log_file ? `\nPrivate output: ${deployment.log_file}` : "";
    io.stdout(`${detail}${privateLog}${transcript ? `\nTranscript: ${transcript}` : ""}\n\n${await formatDeploymentTaskEvidence(deployment.deploy_id, deployment.status === "running" ? now.toISOString() : undefined, deployment.runtime ?? undefined, now)}`);
    return 0;
  }

  let deployments = queryDeploymentStatuses();
  if (opts.running) deployments = deployments.filter((deployment) => deployment.status === "running" && (deployment.runtime === "codex" || deployment.runtime === "agy" || !deployment.pid || isProcessAlive(deployment.pid)));
  if (opts.team) deployments = deployments.filter((deployment) => deployment.team === opts.team);
  if (opts.today) deployments = deployments.filter((deployment) => localDate(deployment.started_at) === localDate(nowUtc(now)));
  if (opts.recent !== undefined) deployments = deployments.slice(0, opts.recent);
  io.stdout(formatRegistryList(deployments));
  return 0;
}
