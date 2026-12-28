import { constants, closeSync, fstatSync, lstatSync, openSync, realpathSync, type Stats } from "node:fs";
import type { ReaderContext } from "./readers.js";
import { scanJsonl, type UsageFs } from "./scan.js";
import { emptyScan, safeModelName, tokenCount } from "./types.js";

const schema = "pa-agy-usage/v1";
const identity = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const instant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const fields = ["schema", "source", "conversation", "generation", "sequence", "timestamp", "model", "kind", "total"];
const unpriced = "Antigravity prices are unavailable";

interface Record {
  conversation: string;
  generation: string;
  sequence: number;
  time: number;
  model: string;
  kind: "baseline" | "cumulative" | "call";
  total: number;
}
interface Copy {
  record: Record;
  fingerprint: string;
}
interface Position {
  tracked?: Copy;
  plain?: Copy;
  trackedConflict?: boolean;
  plainConflict?: boolean;
}

function parse(row: { [key: string]: unknown }): Record | "display" | undefined {
  if (row.schema !== schema || Object.keys(row).length !== fields.length || !fields.every(key => Object.hasOwn(row, key))) return;
  if (row.source !== "display" && row.source !== "tracked" && row.source !== "plain") return;
  if (typeof row.conversation !== "string" || !identity.test(row.conversation) ||
      typeof row.generation !== "string" || !identity.test(row.generation)) return;
  const model = safeModelName(row.model);
  const sequence = tokenCount(row.sequence);
  const total = tokenCount(row.total);
  if (model !== row.model || sequence === null || total === null) return;
  if (row.kind !== "baseline" && row.kind !== "cumulative" && row.kind !== "call") return;
  if (row.kind === "baseline" ? sequence !== 0 || total !== 0 : sequence === 0) return;
  if (typeof row.timestamp !== "string" || !instant.test(row.timestamp)) return;
  const time = Date.parse(row.timestamp);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== row.timestamp) return;
  if (row.source === "display") return "display";
  return { conversation: row.conversation, generation: row.generation, sequence, time, model, kind: row.kind, total };
}

/** Read only the explicitly selected metadata file; no directory or native history discovery. */
export function readAgyUsage(ctx: ReaderContext) {
  const scan = emptyScan("agy", ctx.rootSource);
  if (!ctx.root) {
    scan.rootState = "unconfigured";
    return scan;
  }
  let selected: Stats;
  try {
    selected = lstatSync(ctx.root);
    if (!selected.isFile() || realpathSync(ctx.root) !== ctx.root) {
      scan.rootState = "unreadable";
      return scan;
    }
  } catch (error) {
    scan.rootState = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
    return scan;
  }
  // Recheck the opened descriptor. A raced special file must not block or be read.
  const fs: UsageFs = {
    ...ctx.fs,
    openSync(path) {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = fstatSync(fd);
        if (!opened.isFile() || opened.dev !== selected.dev || opened.ino !== selected.ino) {
          throw new Error("Selected metadata file changed");
        }
        return fd;
      } catch (error) {
        closeSync(fd);
        throw error;
      }
    },
  };
  const groups = new Map<string, Map<number, Position>>();
  let validHeader = false;
  const result = scanJsonl(fs, ctx.root, {
    maxBytes: Math.min(ctx.limits.maxTotalBytes, 16 * 1024 * 1024),
    maxLineBytes: Math.min(ctx.limits.maxLineBytes, 2048),
    parseFirstLine: true,
    marker: Buffer.alloc(0),
  }, (row, line) => {
    if (line === 1) {
      validHeader = Object.keys(row).length === 1 && row.schema === schema;
      return;
    }
    if (!validHeader) return;
    const record = parse(row);
    if (record === "display") return;
    if (!record) {
      scan.uncountedRecords++;
      return;
    }
    const key = JSON.stringify([record.conversation, record.generation]);
    let positions = groups.get(key);
    if (!positions) {
      positions = new Map();
      groups.set(key, positions);
    }
    let position = positions.get(record.sequence);
    if (!position) {
      position = {};
      positions.set(record.sequence, position);
    }
    const source = row.source === "tracked" ? "tracked" : "plain";
    const fingerprint = JSON.stringify(record);
    const copy = position[source];
    if (copy && copy.fingerprint !== fingerprint) {
      if (source === "tracked") position.trackedConflict = true;
      else position.plainConflict = true;
    }
    position[source] ??= { record, fingerprint };
  });
  scan.filesRead = Number(!result.failed || result.bytes > 0);
  scan.rootState = scan.filesRead ? "ok" : "unreadable";
  scan.skippedLines = result.skippedLines;
  if (scan.filesRead && !validHeader) scan.uncountedRecords++;
  scan.partialFiles = Number(result.partialLast);
  scan.unreadableFiles = Number(result.failed);
  if (result.truncated) scan.limitHit = "bytes";
  function count(record: Record, total: number) {
    const date = ctx.localDate(record.time);
    if (!scan.earliestDate || date < scan.earliestDate) scan.earliestDate = date;
    if (!scan.latestDate || date > scan.latestDate) scan.latestDate = date;
    if (date < ctx.window.since || date > ctx.window.until) return;
    scan.events.push({
      runtime: "agy", date, model: record.model, input: 0, output: 0, cacheCreate: 0, cacheRead: 0,
      total, totalIncomplete: false, usd: null, unpricedReason: unpriced,
    });
    scan.unpriced.set(unpriced, (scan.unpriced.get(unpriced) ?? 0) + 1);
  }
  for (const positions of groups.values()) {
    let previous: Record | undefined;
    for (const [, position] of [...positions].sort(([a], [b]) => a - b)) {
      const { tracked, plain, trackedConflict, plainConflict } = position;
      if (trackedConflict || plainConflict || (tracked && plain && tracked.fingerprint !== plain.fingerprint)) {
        scan.ambiguousCopies++;
      }
      const record = (trackedConflict ? undefined : tracked ?? (plainConflict ? undefined : plain))?.record;
      if (!record) {
        previous = undefined;
        continue;
      }
      if (record.kind === "call") {
        count(record, record.total);
      } else if (record.kind === "cumulative") {
        if (previous && previous.kind !== "call" && previous.sequence + 1 === record.sequence &&
            previous.model === record.model && previous.time <= record.time && previous.total <= record.total) {
          count(record, record.total - previous.total);
        } else {
          scan.uncountedRecords++;
        }
      }
      previous = record;
    }
  }
  return scan;
}
