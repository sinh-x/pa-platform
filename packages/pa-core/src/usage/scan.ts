import * as nodeFs from "node:fs";
import { join, sep } from "node:path";
import type { ReadLimits } from "./types.js";

/** The only file-system calls the usage report makes. All are read-only. */
export type UsageFs = Pick<typeof nodeFs, "readdirSync" | "statSync" | "realpathSync" | "openSync" | "readSync" | "closeSync">;

export const realUsageFs: UsageFs = {
  readdirSync: nodeFs.readdirSync, statSync: nodeFs.statSync, realpathSync: nodeFs.realpathSync,
  openSync: nodeFs.openSync, readSync: nodeFs.readSync, closeSync: nodeFs.closeSync,
};

export interface SessionFile { path: string; name: string; mtimeMs: number; size: number }

export interface FileListing {
  state: "ok" | "missing" | "unreadable";
  files: SessionFile[];
  linksSkipped: number;
  unreadableDirs: number;
  fileLimitHit: boolean;
}

/**
 * Regular .jsonl files under `root`. Links are followed only when they resolve inside the
 * root; a file reachable twice is listed once. Non-regular files are never opened.
 */
export function listSessionFiles(fs: UsageFs, root: string, maxFiles: number): FileListing {
  const listing: FileListing = { state: "ok", files: [], linksSkipped: 0, unreadableDirs: 0, fileLimitHit: false };
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
    if (!fs.statSync(realRoot).isDirectory()) return { ...listing, state: "missing" };
    fs.readdirSync(realRoot);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return { ...listing, state: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable" };
  }
  const seenDirs = new Set([realRoot]);
  const seenFiles = new Set<string>();
  const stack = [realRoot];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: nodeFs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { listing.unreadableDirs += 1; continue; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      let path = join(dir, entry.name);
      let stat: nodeFs.Stats;
      if (entry.isSymbolicLink()) {
        try {
          const target = fs.realpathSync(path);
          if (target !== realRoot && !target.startsWith(realRoot + sep)) { listing.linksSkipped += 1; continue; }
          path = target;
        } catch { listing.linksSkipped += 1; continue; }
      } else if (!entry.isDirectory() && !entry.isFile()) continue;
      try { stat = fs.statSync(path); } catch { listing.unreadableDirs += 1; continue; }
      if (stat.isDirectory()) {
        if (!seenDirs.has(path)) { seenDirs.add(path); stack.push(path); }
      } else if (stat.isFile() && entry.name.endsWith(".jsonl")) {
        const identity = `${stat.dev}:${stat.ino}`;
        if (seenFiles.has(identity)) continue;
        seenFiles.add(identity);
        if (listing.files.length >= maxFiles) { listing.fileLimitHit = true; continue; }
        listing.files.push({ path, name: entry.name, mtimeMs: stat.mtimeMs, size: stat.size });
      }
    }
  }
  return listing;
}

export interface JsonlResult {
  bytes: number;
  /** Complete lines that are not a JSON object, plus lines over the line-size limit. */
  skippedLines: number;
  /** The last line has no newline and is not a complete record. */
  partialLast: boolean;
  /** Stopped early because the byte budget ran out. */
  truncated: boolean;
  /** The file could not be opened or read to the end. */
  failed: boolean;
}

const USAGE_MARK = Buffer.from('"usage"');
const CHUNK_BYTES = 1 << 20;

function isSpace(byte: number | undefined): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;
}

/**
 * Stream a JSONL file. Only lines containing the marker (default: '"usage"') and, on request, the first line
 * are parsed and handed to `onRecord`; every other line gets a cheap shape check so cut-off
 * records are still noticed. Nothing from a line is kept except what `onRecord` takes.
 */
export function scanJsonl(fs: UsageFs, path: string, opts: { maxBytes: number; maxLineBytes: number; parseFirstLine: boolean; marker?: Buffer }, onRecord: (record: Record<string, unknown>, lineNumber: number) => void): JsonlResult {
  const result: JsonlResult = { bytes: 0, skippedLines: 0, partialLast: false, truncated: false, failed: false };
  let fd: number;
  try { fd = fs.openSync(path, "r"); } catch { return { ...result, failed: true }; }
  let lineNumber = 0;
  let parts: Buffer[] = [];
  let partsLength = 0;
  let oversize = false;
  const handle = (line: Buffer, terminated: boolean): void => {
    lineNumber += 1;
    let start = 0;
    let end = line.length;
    while (start < end && isSpace(line[start])) start += 1;
    while (end > start && isSpace(line[end - 1])) end -= 1;
    if (start === end) return;
    const bad = (): void => { if (terminated) result.skippedLines += 1; else result.partialLast = true; };
    const wanted = (lineNumber === 1 && opts.parseFirstLine) || line.indexOf(opts.marker ?? USAGE_MARK) !== -1;
    if (!wanted) {
      if (line[start] !== 0x7b || line[end - 1] !== 0x7d) bad();
      return;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(line.toString("utf8", start, end)); } catch { bad(); return; }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) { bad(); return; }
    onRecord(parsed as Record<string, unknown>, lineNumber);
  };
  const endLine = (tail: Buffer, terminated: boolean): void => {
    if (oversize || partsLength + tail.length > opts.maxLineBytes) {
      lineNumber += 1;
      result.skippedLines += 1;
    } else if (parts.length === 0) handle(tail, terminated);
    else {
      parts.push(Buffer.from(tail));
      handle(Buffer.concat(parts, partsLength + tail.length), terminated);
    }
    parts = [];
    partsLength = 0;
    oversize = false;
  };
  try {
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
    for (;;) {
      const want = Math.min(CHUNK_BYTES, opts.maxBytes - result.bytes);
      if (want <= 0) { result.truncated = true; break; }
      const read = fs.readSync(fd, chunk, 0, want, null);
      if (read === 0) break;
      result.bytes += read;
      const view = chunk.subarray(0, read);
      let start = 0;
      for (;;) {
        const newline = view.indexOf(0x0a, start);
        if (newline === -1) break;
        endLine(view.subarray(start, newline), true);
        start = newline + 1;
      }
      if (start < read && !oversize) {
        if (partsLength + (read - start) > opts.maxLineBytes) { oversize = true; parts = []; partsLength = 0; }
        else { parts.push(Buffer.from(view.subarray(start))); partsLength += read - start; }
      }
    }
    if (!result.truncated && (partsLength > 0 || oversize)) endLine(Buffer.alloc(0), false);
  } catch {
    result.failed = true;
  } finally {
    try { fs.closeSync(fd); } catch { /* nothing to report: the file was only read */ }
  }
  return result;
}

const PEEK_BYTES = 64 * 1024;

/** First timestamp near the start of a file that is not read in full, with the Pi fork parent if present. */
export function peekSessionStart(fs: UsageFs, path: string): { timestampMs: number | null; parentSession: string | null } {
  const found = { timestampMs: null as number | null, parentSession: null as string | null };
  let fd: number;
  try { fd = fs.openSync(path, "r"); } catch { return found; }
  try {
    const buffer = Buffer.allocUnsafe(PEEK_BYTES);
    const read = fs.readSync(fd, buffer, 0, PEEK_BYTES, 0);
    const lines = buffer.toString("utf8", 0, read).split("\n");
    if (read === PEEK_BYTES) lines.pop();
    for (const line of lines) {
      let record: unknown;
      try { record = JSON.parse(line); } catch { continue; }
      if (record === null || typeof record !== "object") continue;
      const entry = record as Record<string, unknown>;
      if (found.parentSession === null && entry["type"] === "session" && typeof entry["parentSession"] === "string") found.parentSession = entry["parentSession"];
      const ms = typeof entry["timestamp"] === "string" ? Date.parse(entry["timestamp"]) : Number.NaN;
      if (Number.isFinite(ms)) { found.timestampMs = ms; break; }
    }
  } catch { /* treated as no timestamp found */ } finally {
    try { fs.closeSync(fd); } catch { /* read-only handle */ }
  }
  return found;
}

export interface TreeScan {
  state: "ok" | "missing" | "unreadable";
  filesRead: number;
  skippedLines: number;
  partialFiles: number;
  unreadableFiles: number;
  linksSkipped: number;
  limitHit: "files" | "bytes" | null;
}

/**
 * Read every session file that can hold events in the window. A file last written before
 * `mtimeFloorMs` cannot hold newer events, so it is only peeked for its start date.
 * Newest files are read first, so a byte limit drops the oldest history.
 */
export function scanSessionTree(fs: UsageFs, root: string, mtimeFloorMs: number, limits: ReadLimits, parseFirstLine: boolean, handlers: {
  marker?: Buffer;
  onFile?: (file: SessionFile) => void;
  onRecord: (file: SessionFile, record: Record<string, unknown>, lineNumber: number) => void;
  onOldFile: (file: SessionFile, start: { timestampMs: number | null; parentSession: string | null }) => void;
}): TreeScan {
  const listing = listSessionFiles(fs, root, limits.maxFiles);
  const scan: TreeScan = { state: listing.state, filesRead: 0, skippedLines: 0, partialFiles: 0, unreadableFiles: listing.unreadableDirs, linksSkipped: listing.linksSkipped, limitHit: listing.fileLimitHit ? "files" : null };
  if (listing.state !== "ok") return scan;
  let budget = limits.maxTotalBytes;
  const files = [...listing.files].sort((a, b) => b.mtimeMs - a.mtimeMs || (a.path < b.path ? -1 : 1));
  for (const file of files) {
    if (file.mtimeMs < mtimeFloorMs) { handlers.onOldFile(file, peekSessionStart(fs, file.path)); continue; }
    if (budget <= 0) { scan.limitHit = "bytes"; continue; }
    handlers.onFile?.(file);
    const result = scanJsonl(fs, file.path, { maxBytes: budget, maxLineBytes: limits.maxLineBytes, parseFirstLine, marker: handlers.marker }, (record, line) => handlers.onRecord(file, record, line));
    budget -= result.bytes;
    scan.filesRead += 1;
    scan.skippedLines += result.skippedLines;
    if (result.partialLast) scan.partialFiles += 1;
    if (result.failed) scan.unreadableFiles += 1;
    if (result.truncated) scan.limitHit = "bytes";
  }
  return scan;
}
