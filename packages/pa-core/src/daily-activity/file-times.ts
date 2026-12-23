import { lstatSync, opendirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { ACTIVITY_LIMITS, type ActivityBudget } from "./budget.js";
import { gapReason, SourceGap } from "./line-reader.js";
import type { CoverageReason } from "./model.js";

/** PA writes these itself, and another reader already uses the first two. A
 * session end, or a log line without a time, also changes them. */
const BOOKKEEPING = /^(?:activity\.jsonl|deployment-tasks\.json.*|pi-redaction-audit\.jsonl)$/;

export interface FileTimeRead {
  /** The newest file time inside the window. */
  at: number | null;
  /** A file was written after the window, which may have replaced a time inside it. */
  later: boolean;
  reasons: CoverageReason[];
}

/** Find the newest file change in one run's folder, from metadata only. No file
 * is opened, and no file name leaves this function. */
export function latestFileTime(folder: string, from: number, to: number, budget: ActivityBudget): FileTimeRead {
  const found: FileTimeRead = { at: null, later: false, reasons: [] };
  let newest = "", entries = 0;
  try {
    const root = lstatSync(folder), pending = [folder];
    for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
      budget.remainingMs();
      const before = lstatSync(path);
      if (!before.isDirectory()) throw new SourceGap(path === folder ? "source-unsafe" : "source-changed");
      const directory = opendirSync(path);
      try {
        for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
          if (++entries > ACTIVITY_LIMITS.metadataEntriesPerDeployment) throw new SourceGap("source-over-limit");
          if (entries % 256 === 0) budget.remainingMs();
          if (path === folder && BOOKKEEPING.test(entry.name)) continue;
          const child = join(path, entry.name), stat = lstatSync(child, { throwIfNoEntry: false });
          // Another device is a mount, not this run's folder.
          if (!stat || stat.dev !== root.dev) continue;
          if (stat.isDirectory()) { pending.push(child); continue; }
          // Links are not followed. With a second name, the change may have been made elsewhere.
          if (!stat.isFile() || stat.nlink !== 1) continue;
          const at = Math.floor(stat.mtimeMs);
          if (at >= to) found.later = true;
          else if (at >= from && (found.at === null || at > found.at)) { found.at = at; newest = child; }
        }
      } finally { directory.closeSync(); }
      const after = lstatSync(path);
      if (after.dev !== before.dev || after.ino !== before.ino) throw new SourceGap("source-changed");
    }
  } catch (error) { found.reasons.push(gapReason(error)); }
  if (found.at !== null && !unchanged(newest, found.at)) {
    found.at = null;
    found.reasons.push("source-changed");
  }
  return found;
}

/** The path still leads, without a link, to a file with this time. */
function unchanged(path: string, at: number): boolean {
  try { return realpathSync(path) === path && Math.floor(lstatSync(path).mtimeMs) === at; } catch { return false; }
}
