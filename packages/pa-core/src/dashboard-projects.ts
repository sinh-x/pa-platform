import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { loadReposYaml } from "./repos.js";
import { screenSessionObjective } from "./registry/session-objectives.js";
import { findSensitiveMatch, loadSensitivePatterns, type SensitivePatternSet } from "./sensitive-patterns.js";
import { maskSecrets } from "./activity/index.js";

const MAX_PROJECTS = 512;
const MAX_CONFIG_BYTES = 512 * 1024;
export const isDashboardProjectKey = (key: unknown): key is string =>
  typeof key === "string" && /^[a-z][a-z0-9._-]{0,127}$/.test(key);

export function isDashboardBranchName(value: unknown): value is string {
  return typeof value === "string" && value.length <= 120 && /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(value)
    && !value.includes("..") && !value.startsWith("-") && value !== "HEAD" && !value.endsWith(".")
    && value.split("/").every(part => !part.startsWith(".") && !part.endsWith(".lock"));
}

/** Exact ref labels are structured, not prose. In particular a PA ticket slug
 * can be longer than the opaque-token threshold used for ordinary prose. Only
 * the recognized ticket-slug shape gets the narrow exception to that heuristic;
 * full-label secret masking and configured screening still apply. */
export function screenDashboardBranchName(value: unknown, patterns: SensitivePatternSet): value is string {
  if (!isDashboardBranchName(value) || maskSecrets(value) !== value || findSensitiveMatch("content", value, patterns)) return false;
  const admitted = (part: string) => {
    const checked = screenSessionObjective(part, patterns);
    return checked.state === "available" && checked.preview === part;
  };
  if (value.split("/").every(admitted)) return true;
  return /^(?:feature|fix|hotfix|release)\/[A-Z][A-Z0-9]{0,11}-[0-9]{1,8}(?:-[a-z][a-z0-9]{0,15}){2,10}$/.test(value)
    && value.split(/[/-]/).every(admitted);
}

export type DashboardObservation<T, Reason extends string> = { capture: { startedAt: string; endedAt: string } } & (
  | { state: "complete"; data: T }
  | { state: "partial"; data: T; reasons: Reason[] }
  | { state: "unavailable"; reasons: Reason[] }
);

/** Owner-selected config only. Allow normal config symlinks (e.g. Nix), not streams. */
export function readDashboardConfig(path: string): string | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > MAX_CONFIG_BYTES) throw new Error("Dashboard config unavailable");
    const bytes = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const n = readSync(fd, bytes, length, bytes.length - length, length);
      if (!n) break;
      length += n;
    }
    const after = fstatSync(fd);
    if (length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      throw new Error("Dashboard config changed");
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
  } finally { closeSync(fd); }
}

/** Internal repository-association input, not a browser projection. No paths
 * may be serialized from this port. */
export function loadDashboardRepositoryEntries() {
  const entries = loadReposYaml(readDashboardConfig, true);
  if (Object.keys(entries).length > MAX_PROJECTS) throw new Error("Dashboard registry unavailable");
  return entries;
}

export interface DashboardProject { key: string; label: string }
export function readDashboardProjects(load = loadDashboardRepositoryEntries): DashboardObservation<DashboardProject[], "registry-unavailable" | "project-metadata-withheld"> {
  const startedAt = new Date().toISOString();
  const capture = () => ({ startedAt, endedAt: new Date().toISOString() });
  try {
    const entries = Object.entries(load());
    if (entries.length > MAX_PROJECTS) throw new Error();
    const patterns = loadSensitivePatterns(undefined, readDashboardConfig);
    const data = entries.flatMap(([key, entry]) =>
      typeof entry?.path === "string" && entry.path && isDashboardProjectKey(key) && screenSessionObjective(key, patterns).state === "available"
        ? [{ key, label: key }] : []).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    return entries.length === data.length ? { state: "complete", capture: capture(), data }
      : { state: "partial", capture: capture(), data, reasons: ["project-metadata-withheld"] };
  } catch { return { state: "unavailable", capture: capture(), reasons: ["registry-unavailable"] }; }
}
