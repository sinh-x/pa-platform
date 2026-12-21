import { basename } from "node:path";
import { priceClaudeCall, UNPRICED, type PriceTable } from "./prices.js";
import { scanSessionTree, type UsageFs } from "./scan.js";
import { emptyScan, safeModelName, tokenCount, type ReadLimits, type ReportWindow, type RootSource, type RuntimeScan, type UsageEvent } from "./types.js";

export interface ReaderContext {
  fs: UsageFs;
  root: string;
  rootSource: RootSource;
  limits: ReadLimits;
  window: ReportWindow;
  /** Files last written before this instant cannot hold events in the window. */
  mtimeFloorMs: number;
  /** Local calendar date in the report timezone. */
  localDate: (timestampMs: number) => string;
}

const UNKNOWN_MODEL_LIST_LIMIT = 8;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Tracks the saved date range and tells whether an instant falls inside the report window. */
function coverage(ctx: ReaderContext): { see: (timestampMs: number) => string | null; apply: (scan: RuntimeScan) => void } {
  let earliest = Number.POSITIVE_INFINITY;
  let latest = Number.NEGATIVE_INFINITY;
  return {
    see(timestampMs) {
      if (timestampMs < earliest) earliest = timestampMs;
      if (timestampMs > latest) latest = timestampMs;
      const date = ctx.localDate(timestampMs);
      return date >= ctx.window.since && date <= ctx.window.until ? date : null;
    },
    apply(scan) {
      if (Number.isFinite(earliest)) scan.earliestDate = ctx.localDate(earliest);
      if (Number.isFinite(latest)) scan.latestDate = ctx.localDate(latest);
    },
  };
}

function applyTree(scan: RuntimeScan, tree: ReturnType<typeof scanSessionTree>): void {
  scan.rootState = tree.state;
  scan.filesRead = tree.filesRead;
  scan.skippedLines = tree.skippedLines;
  scan.partialFiles = tree.partialFiles;
  scan.unreadableFiles = tree.unreadableFiles;
  scan.linksSkipped = tree.linksSkipped;
  scan.limitHit = tree.limitHit;
}

function noteUnpriced(scan: RuntimeScan, reason: string): void {
  scan.unpriced.set(reason, (scan.unpriced.get(reason) ?? 0) + 1);
}

/**
 * Claude Code transcripts: one API call is written once per content block, so lines are
 * grouped by message id + request id and counted once, across lines and files.
 */
export function readClaudeCodeSessions(ctx: ReaderContext, prices: PriceTable): RuntimeScan {
  const scan = emptyScan("claudecode", ctx.rootSource);
  const seen = coverage(ctx);
  const calls = new Map<string, { event: UsageEvent; output: number }>();
  const tree = scanSessionTree(ctx.fs, ctx.root, ctx.mtimeFloorMs, ctx.limits, false, {
    onOldFile: (file, start) => { seen.see(start.timestampMs ?? file.mtimeMs); },
    onRecord: (_file, record) => {
      if (record["type"] !== "assistant") return;
      const message = asRecord(record["message"]);
      const usage = asRecord(message?.["usage"]);
      if (!message || !usage) return;
      const input = tokenCount(usage["input_tokens"]) ?? 0;
      const output = tokenCount(usage["output_tokens"]) ?? 0;
      const cacheCreate = tokenCount(usage["cache_creation_input_tokens"]) ?? 0;
      const cacheRead = tokenCount(usage["cache_read_input_tokens"]) ?? 0;
      const total = input + output + cacheCreate + cacheRead;
      // Locally generated messages carry no API usage.
      if (message["model"] === "<synthetic>" && total === 0) return;
      const messageId = message["id"];
      const requestId = record["requestId"];
      const timestampMs = typeof record["timestamp"] === "string" ? Date.parse(record["timestamp"]) : Number.NaN;
      if (typeof messageId !== "string" || typeof requestId !== "string" || !Number.isFinite(timestampMs)) {
        if (total > 0) scan.uncountedRecords += 1;
        return;
      }
      const date = seen.see(timestampMs);
      if (date === null) return;
      const key = `${messageId}\u0000${requestId}`;
      const existing = calls.get(key);
      // Repeated lines of one call carry the same counts; keep the fullest if they ever differ.
      if (existing && existing.output >= output) return;
      const split = asRecord(usage["cache_creation"]);
      const model = safeModelName(message["model"]);
      const priced = priceClaudeCall({
        model, input, output, cacheRead, cacheCreate,
        cacheWrite5m: split ? tokenCount(split["ephemeral_5m_input_tokens"]) : null,
        cacheWrite1h: split ? tokenCount(split["ephemeral_1h_input_tokens"]) : null,
        speed: usage["speed"], serviceTier: usage["service_tier"], inferenceGeo: usage["inference_geo"],
      }, prices);
      const event: UsageEvent = { runtime: "claudecode", date, model, input, output, cacheCreate, cacheRead, total, totalIncomplete: false, usd: "usd" in priced ? priced.usd : null };
      if ("reason" in priced) event.unpricedReason = priced.reason;
      const tools = asRecord(usage["server_tool_use"]);
      calls.set(key, { event, output });
      if (!existing) {
        scan.webSearchRequests += tokenCount(tools?.["web_search_requests"]) ?? 0;
        scan.webFetchRequests += tokenCount(tools?.["web_fetch_requests"]) ?? 0;
      }
    },
  });
  applyTree(scan, tree);
  for (const { event } of calls.values()) {
    scan.events.push(event);
    if (event.unpricedReason) {
      noteUnpriced(scan, event.unpricedReason);
      if (event.unpricedReason === UNPRICED.unknownModel && scan.unknownModels.size < UNKNOWN_MODEL_LIST_LIMIT) scan.unknownModels.add(event.model);
    }
  }
  seen.apply(scan);
  return scan;
}

/**
 * Pi sessions: usage sits on assistant messages and on summary entries such as compaction.
 * Entry ids are short and repeat by chance across files, so a copy is recognised only when
 * id, timestamp and all counts match. It is a proven fork copy when the two files share
 * fork lineage (the session header's parentSession); otherwise it is set aside as ambiguous.
 */
export function readPiSessions(ctx: ReaderContext): RuntimeScan {
  const scan = emptyScan("pi", ctx.rootSource);
  const seen = coverage(ctx);
  const parents = new Map<string, string | null>();
  const firstSeenIn = new Map<string, string>();
  const repeats: Array<[string, string]> = [];
  const tree = scanSessionTree(ctx.fs, ctx.root, ctx.mtimeFloorMs, ctx.limits, true, {
    onFile: (file) => { parents.set(file.name, null); },
    onOldFile: (file, start) => {
      parents.set(file.name, start.parentSession === null ? null : basename(start.parentSession));
      seen.see(start.timestampMs ?? file.mtimeMs);
    },
    onRecord: (file, record, lineNumber) => {
      const type = record["type"];
      if (type === "session") {
        if (lineNumber === 1 && typeof record["parentSession"] === "string") parents.set(file.name, basename(record["parentSession"]));
        return;
      }
      const message = type === "message" ? asRecord(record["message"]) : null;
      if (type === "message" && message?.["role"] !== "assistant") return;
      const usage = asRecord(message ? message["usage"] : record["usage"]);
      if (!usage) return;
      const input = tokenCount(usage["input"]);
      const output = tokenCount(usage["output"]);
      const cacheCreate = tokenCount(usage["cacheWrite"]);
      const cacheRead = tokenCount(usage["cacheRead"]);
      const stored = tokenCount(usage["totalTokens"]);
      const known = (input ?? 0) + (output ?? 0) + (cacheCreate ?? 0) + (cacheRead ?? 0);
      const complete = input !== null && output !== null && cacheCreate !== null && cacheRead !== null;
      const total = stored ?? known;
      const timestampMs = typeof record["timestamp"] === "string" ? Date.parse(record["timestamp"]) : Number.NaN;
      if (!Number.isFinite(timestampMs)) {
        if (total > 0) scan.uncountedRecords += 1;
        return;
      }
      const date = seen.see(timestampMs);
      if (date === null) return;
      if (typeof record["id"] === "string") {
        const key = [record["id"], record["timestamp"], input, output, cacheCreate, cacheRead, stored].join("\u0000");
        const first = firstSeenIn.get(key);
        if (first !== undefined) { repeats.push([first, file.name]); return; }
        firstSeenIn.set(key, file.name);
      }
      // Summary entries name no model; do not guess the last selected one.
      const model = message ? safeModelName(typeof message["provider"] === "string" && typeof message["model"] === "string" ? `${message["provider"]}/${message["model"]}` : message["model"]) : "unattributed";
      const cost = asRecord(usage["cost"])?.["total"];
      const usd = typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : total === 0 ? 0 : null;
      const event: UsageEvent = { runtime: "pi", date, model, input: input ?? 0, output: output ?? 0, cacheCreate: cacheCreate ?? 0, cacheRead: cacheRead ?? 0, total, totalIncomplete: stored === null && !complete, usd };
      if (usd === null) { event.unpricedReason = UNPRICED.piNoCost; noteUnpriced(scan, UNPRICED.piNoCost); }
      scan.events.push(event);
    },
  });
  applyTree(scan, tree);
  const lineageRoot = (name: string): string => {
    const visited = new Set<string>();
    let current = name;
    for (;;) {
      const parent = parents.get(current);
      if (parent === null || parent === undefined || visited.has(parent)) return current;
      visited.add(current);
      current = parent;
    }
  };
  for (const [first, second] of repeats) {
    if (first !== second && lineageRoot(first) === lineageRoot(second)) scan.forkCopies += 1;
    else scan.ambiguousCopies += 1;
  }
  seen.apply(scan);
  return scan;
}

/**
 * Codex records response usage separately from cumulative turn and thread
 * totals. Forks and replays may repeat a response in another rollout.
 * Conflicting copies cannot be attributed safely in either scan order.
 */
export function readCodexSessions(ctx: ReaderContext): RuntimeScan {
  const scan = emptyScan("codex", ctx.rootSource);
  const seen = coverage(ctx);
  const calls = new Map<string, UsageEvent | null>();
  const inWindow = new Set<string>();
  // Compare checkpoints only within a rollout. Copies count once per
  // file for this check and once globally for the actual usage report.
  let keys = new Set<string>();
  let responseTotal = 0;
  let checkpoint: number | undefined;
  const checkFile = () => {
    if (checkpoint !== undefined && (!keys.size || checkpoint > responseTotal)) scan.uncountedRecords++;
    keys = new Set();
    responseTotal = 0;
    checkpoint = undefined;
  };
  const tree = scanSessionTree(ctx.fs, ctx.root, Number.NEGATIVE_INFINITY, ctx.limits, false, {
    // Include legacy token_count summaries, even when no "usage" field exists.
    marker: Buffer.from('"token_'),
    onFile: checkFile,
    onOldFile: (file, start) => { seen.see(start.timestampMs ?? file.mtimeMs); },
    onRecord: (file, record) => {
      const payload = asRecord(record["payload"]);
      if (record["type"] === "event_msg" && payload?.["type"] === "token_count" && payload["info"]) {
        const when = typeof record["timestamp"] === "string" ? Date.parse(record["timestamp"]) : NaN;
        if (!Number.isFinite(when) || seen.see(when) !== null) {
          const cumulative = asRecord(asRecord(payload["info"])?.["total_token_usage"]);
          checkpoint = Math.max(checkpoint ?? 0, tokenCount(cumulative?.["total_tokens"]) ?? 0);
        }
      }
      if (record["type"] !== "token_usage_record") return;
      const timestamp = typeof record["timestamp"] === "string" ? Date.parse(record["timestamp"]) : NaN;
      if (!Number.isFinite(timestamp)) { scan.uncountedRecords++; return; }
      // Even an older rollout outside the requested window may contradict
      // a response inside it. Project onto days only after deduplication.
      const selected = seen.see(timestamp);
      const date = selected ?? ctx.localDate(timestamp);
      const thread = payload?.["thread_id"];
      const response = payload?.["response_id"];
      const usage = asRecord(payload?.["usage"]);
      const input = tokenCount(usage?.["input_tokens"]);
      const output = tokenCount(usage?.["output_tokens"]);
      const total = tokenCount(usage?.["total_tokens"]);
      const cacheRead = tokenCount(usage?.["cached_input_tokens"] ?? 0);
      const cacheCreate = tokenCount(usage?.["cache_write_input_tokens"] ?? 0);
      const reasoning = tokenCount(usage?.["reasoning_output_tokens"] ?? 0);
      if (typeof thread !== "string" || !thread.trim() || thread.length > 256 ||
          typeof response !== "string" || !response.trim() || response.length > 256 ||
          input === null || output === null || total === null || total !== input + output ||
          cacheRead === null || cacheCreate === null || cacheRead > input ||
          reasoning === null || reasoning > output) {
        if (selected !== null) scan.uncountedRecords++;
        return;
      }
      const key = JSON.stringify([thread, response]);
      const model = safeModelName(payload?.["model"]);
      if (!keys.has(key)) {
        keys.add(key);
        responseTotal += total;
      }
      if (selected !== null) inWindow.add(key);
      const existing = calls.get(key);
      if (existing === null) return;
      if (existing) {
        if (existing.date !== date || existing.model !== model || existing.input !== input ||
            existing.output !== output || existing.cacheRead !== cacheRead || existing.cacheCreate !== cacheCreate) {
          calls.set(key, null);
        }
        return;
      }
      calls.set(key, { runtime: "codex", date, model, input, output, cacheRead, cacheCreate,
        total, totalIncomplete: false, usd: null });
    },
  });
  applyTree(scan, tree);
  checkFile();
  for (const key of inWindow) {
    const event = calls.get(key);
    if (event) scan.events.push(event);
    else scan.ambiguousCopies++;
  }
  seen.apply(scan);
  return scan;
}
