import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import { parseReviewEvidenceJson, readReviewEvidenceFile, ReviewContractError } from "../validation/review-contract.js";
import { ActivityBudgetError, type ActivityBudget } from "./budget.js";
import type { CoverageReason } from "./model.js";

/** Safe reads of single source files. Nothing here writes, waits on a special
 * file, or follows a link. A problem becomes a fixed reason without a path. */
export class SourceGap extends Error {
  constructor(readonly reason: CoverageReason) { super(reason); }
}

export function gapReason(error: unknown): CoverageReason {
  if (error instanceof SourceGap || error instanceof ActivityBudgetError) return error.reason;
  return (error as { code?: unknown } | null)?.code === "ENOENT" ? "source-missing" : "source-unreadable";
}

/** An instant that says its own offset. Without one, the host's zone would decide it. */
export function sourceTime(value: unknown): number | undefined {
  const at = typeof value === "string" && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:?\d\d)$/.test(value) ? Date.parse(value) : value;
  // Out of range for a date is as useless as no number at all.
  return typeof at === "number" && Math.abs(at) <= 8.64e15 ? at : undefined;
}

export const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** The real location of a PA folder. Its own parents may be links. */
export function realFolder(path: string): string {
  const real = realpathSync(path);
  if (!lstatSync(real).isDirectory()) throw new SourceGap("source-unsafe");
  return real;
}

/** The names in one folder, sorted. Every entry is charged, wanted or not. */
export function listNames(folder: string, budget: ActivityBudget): string[] {
  const directory = opendirSync(folder), names: string[] = [];
  try {
    for (let entry = directory.readSync(); entry; entry = directory.readSync()) { budget.chargeRecords(); names.push(entry.name); }
  } finally { directory.closeSync(); }
  return names.sort();
}

/** An ordinary file with one name. A second name could change it from elsewhere. */
export function inspectFile(path: string): BigIntStats {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw new SourceGap("source-unsafe");
  return stat;
}

/** Read one small file whole. */
export function readWhole(path: string, limit: number, budget: ActivityBudget): Uint8Array {
  const size = Number(inspectFile(path).size);
  if (size > limit) throw new SourceGap("source-over-limit");
  budget.chargeRecords();
  budget.chargeBytes(size);
  try { return readReviewEvidenceFile(path, size, "activity source"); }
  catch (error) { throw new SourceGap(error instanceof ReviewContractError && error.code !== "REVIEW_IO" ? "source-changed" : "source-unreadable"); }
}

/** Read one small JSON record. */
export function readRecord(path: string, limit: number, budget: ActivityBudget): Record<string, unknown> {
  const bytes = readWhole(path, limit, budget);
  let value: unknown;
  try { value = parseReviewEvidenceJson(bytes, "activity source", limit); } catch { throw new SourceGap("records-malformed"); }
  if (!isRecord(value)) throw new SourceGap("records-malformed");
  return value;
}

export interface SourceLine { row: Record<string, unknown>; bytes: Buffer; offset: number; index: number }
const CHUNK = 1024 * 1024, LONGEST_LINE = 8 * CHUNK;

function* chunks(fd: number, size: number, budget: ActivityBudget) {
  for (let position = 0; position < size;) {
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK, size - position));
    budget.chargeBytes(chunk.length);
    const count = readSync(fd, chunk, 0, chunk.length, position);
    if (!count) throw new SourceGap("source-changed");
    position += count;
    yield chunk.subarray(0, count);
  }
}

/** Stream the JSON lines that the file held when it was opened. Lines appended
 * later are left out. Returns every reason why the result may be incomplete.
 * Callers must account for gaps even after receiving lines. */
export function readLines(path: string, maxBytes: number, budget: ActivityBudget, each: (line: SourceLine) => void): CoverageReason[] {
  const reasons = new Set<CoverageReason>();
  let fd: number | undefined;
  try {
    const before = inspectFile(path), size = Number(before.size);
    if (size > maxBytes) throw new SourceGap("source-over-limit");
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino) throw new SourceGap("source-changed");

    const decoder = new TextDecoder("utf-8", { fatal: true });
    let rest: Buffer = Buffer.alloc(0), offset = 0, index = 0;
    const take = (bytes: Buffer) => {
      const line = { bytes, offset, index: index++ };
      offset += bytes.length + 1;
      if (!bytes.length) return;
      budget.chargeRecords();
      let row: unknown;
      try { row = JSON.parse(decoder.decode(bytes)); } catch { /* Reported below. */ }
      if (isRecord(row)) each({ ...line, row }); else reasons.add("records-malformed");
    };
    const original = createHash("sha256");
    for (const chunk of chunks(fd, size, budget)) {
      original.update(chunk);
      const data = Buffer.concat([rest, chunk]);
      let from = 0;
      for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, from)) { take(data.subarray(from, end)); from = end + 1; }
      rest = data.subarray(from);
      if (rest.length > LONGEST_LINE) throw new SourceGap("source-over-limit");
    }
    if (rest.length) reasons.add("records-malformed"); // The last line was not finished.
    const after = inspectFile(path);
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.size < before.size
      || (after.size === before.size && after.mtimeNs !== before.mtimeNs)) reasons.add("source-changed");
    else if (after.size > before.size) {
      // An append preserves every byte already read. Recheck only on growth,
      // under the same byte and time limits, without parsing the lines twice.
      const prefix = createHash("sha256");
      for (const chunk of chunks(fd, size, budget)) prefix.update(chunk);
      const final = inspectFile(path);
      if (final.dev !== opened.dev || final.ino !== opened.ino || final.size < after.size
        || !prefix.digest().equals(original.digest())) reasons.add("source-changed");
    }
  } catch (error) { reasons.add(gapReason(error)); }
  finally { if (fd !== undefined) closeSync(fd); }
  return [...reasons];
}
