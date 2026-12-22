import { isCanonicalTicketId } from "../tickets/validate.js";
// PAP-433 P1: read-only views of worktree-return state. P1 never writes these
// files. The binding recorder (P4) and the policy store (P3) own the writers;
// until they exist, absent files mean "no binding" and "empty manifest", which
// keeps every slot out of "ready" (fail closed). Present but unreadable,
// unsupported or malformed files raise a typed error: unknown never means empty.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { getDataDir } from "../paths.js";

export const WORKTREE_BINDING_SCHEMA = "pa-worktree-binding/v1";
export const MAX_STATE_BYTES = 4 * 1024 * 1024;

export type WorktreeReturnStateFile = "queue.json" | "bindings.jsonl" | "policy.json";
/** `unreadable`: the open or read failed; `unsupported-file`: symlink, FIFO, directory or
 * other non-regular file; `too-large`: over MAX_STATE_BYTES; `malformed`: content or encoding. */
export type WorktreeReturnStateProblem = "unreadable" | "unsupported-file" | "too-large" | "malformed";

/** Typed, bounded state failure. Carries only the file name, problem and line number, never content. */
export class WorktreeReturnStateError extends Error {
  constructor(readonly file: WorktreeReturnStateFile, readonly problem: WorktreeReturnStateProblem, readonly line?: number) {
    super(`${file}${line ? ` line ${line}` : ""} is ${problem}`);
  }
}

/** Ticket-to-branch and lease binding recorded while the checkout was in use. */
export interface WorktreeBinding {
  readonly repoKey: string;
  readonly ticket: string;
  readonly leaseId: string;
  readonly leaseHolder: string;
  readonly path: string;
  /** Absent until the branch is known (acquisition before the branch exists). */
  readonly branch?: string;
}

export function worktreeReturnStateDir(dataDir = getDataDir()): string {
  return join(dataDir, "worktree-return");
}

/** Bounded, nonblocking, no-follow regular-file read. Missing (ENOENT) is undefined;
 * every other failure is typed. A FIFO is opened nonblocking and rejected by fstat. */
export function readStateFile(path: string, file: WorktreeReturnStateFile, verify?: (fd: number) => void): string | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw new WorktreeReturnStateError(file, code === "ELOOP" ? "unsupported-file" : "unreadable");
  }
  try {
    let stat;
    try { stat = fstatSync(fd); } catch { throw new WorktreeReturnStateError(file, "unreadable"); }
    if (!stat.isFile()) throw new WorktreeReturnStateError(file, "unsupported-file");
    verify?.(fd);
    if (stat.size > MAX_STATE_BYTES) throw new WorktreeReturnStateError(file, "too-large");
    const buffer = Buffer.alloc(MAX_STATE_BYTES + 1);
    let length = 0;
    for (;;) {
      let read: number;
      try { read = readSync(fd, buffer, length, buffer.length - length, null); }
      catch { throw new WorktreeReturnStateError(file, "unreadable"); }
      if (read === 0) break;
      length += read;
      if (length > MAX_STATE_BYTES) throw new WorktreeReturnStateError(file, "too-large");
    }
    try { return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)); }
    catch { throw new WorktreeReturnStateError(file, "malformed"); }
  } finally {
    try { closeSync(fd); } catch { /* read already decided; nothing was written */ }
  }
}

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096 && !/[\0-\x1f\x7f]/.test(value);

/** Parses bindings.jsonl. A malformed row throws: unknown state never means "no binding". */
export function parseWorktreeBindings(content: string): WorktreeBinding[] {
  const rows: WorktreeBinding[] = [];
  content.split("\n").forEach((line, index) => {
    if (!line.trim()) return;
    const malformed = () => new WorktreeReturnStateError("bindings.jsonl", "malformed", index + 1);
    let value: Record<string, unknown>;
    try { value = JSON.parse(line) as Record<string, unknown>; }
    catch { throw malformed(); }
    if (!value || typeof value !== "object" || Array.isArray(value) || value["schema"] !== WORKTREE_BINDING_SCHEMA
      || !isCanonicalTicketId(value["ticket"]) || !["repoKey", "leaseId", "leaseHolder", "path"].every(key => text(value[key]))
      || (value["branch"] !== undefined && !text(value["branch"]))) throw malformed();
    rows.push(Object.freeze({
      repoKey: value["repoKey"] as string, ticket: value["ticket"] as string, leaseId: value["leaseId"] as string,
      leaseHolder: value["leaseHolder"] as string, path: value["path"] as string,
      ...(value["branch"] !== undefined ? { branch: value["branch"] as string } : {}),
    }));
  });
  return rows;
}

/** Latest row wins per (repoKey, leaseId). */
export function readWorktreeBindings(dataDir = getDataDir()): WorktreeBinding[] {
  const content = readStateFile(join(worktreeReturnStateDir(dataDir), "bindings.jsonl"), "bindings.jsonl");
  if (content === undefined) return [];
  const latest = new Map<string, WorktreeBinding>();
  for (const row of parseWorktreeBindings(content)) latest.set(`${row.repoKey}\0${row.leaseId}`, row);
  return [...latest.values()];
}

/** A manifest pattern is repository-relative: no leading slash, empty, `.` or `..`
 * segments, no `.git` segment, `**` only as a whole segment, printable characters. */
export function isManifestPattern(pattern: unknown): pattern is string {
  if (!text(pattern) || pattern.length > 512) return false;
  const segments = pattern.replace(/\/$/, "").split("/");
  return segments.every(segment => segment !== "" && segment !== "." && segment !== ".." && segment.toLowerCase() !== ".git"
    && (segment === "**" || !segment.includes("**")));
}

/** Generated-path manifest for one repository from policy.json; absent means empty.
 * No broad default: unconfirmed paths stay unknown and go to review. */
export function readGeneratedPathManifest(repoKey: string, dataDir = getDataDir()): string[] {
  const content = readStateFile(join(worktreeReturnStateDir(dataDir), "policy.json"), "policy.json");
  if (content === undefined) return [];
  let value: unknown;
  try { value = JSON.parse(content); }
  catch { throw new WorktreeReturnStateError("policy.json", "malformed"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new WorktreeReturnStateError("policy.json", "malformed");
  const repos = (value as { repos?: unknown }).repos;
  if (repos === undefined) return [];
  if (!repos || typeof repos !== "object" || Array.isArray(repos)) throw new WorktreeReturnStateError("policy.json", "malformed");
  const entry = Object.prototype.hasOwnProperty.call(repos, repoKey) ? (repos as Record<string, unknown>)[repoKey] : undefined;
  if (entry === undefined) return [];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new WorktreeReturnStateError("policy.json", "malformed");
  const manifest = (entry as { manifest?: unknown }).manifest;
  if (manifest === undefined) return [];
  if (!Array.isArray(manifest) || manifest.length > 1024 || !manifest.every(isManifestPattern)) throw new WorktreeReturnStateError("policy.json", "malformed");
  return [...manifest];
}

/** Anchored, repository-relative globs: `*` within one segment, `**` across segments.
 * `path` names one entry; a trailing slash marks a directory. A directory entry also
 * matches a pattern that covers its contents (`dist/**` matches `dist/`). This says
 * nothing about the directory's descendants: callers must check each of them. */
export function manifestMatches(manifest: readonly string[], path: string): boolean {
  const bare = path.replace(/\/+$/, "");
  const directory = path.endsWith("/");
  return manifest.some(pattern => {
    const regex = new RegExp(`^${pattern.replace(/\/+$/, "").split(/(\*\*|\*|\?)/).map(part =>
      part === "**" ? ".*" : part === "*" ? "[^/]*" : part === "?" ? "[^/]" : part.replace(/[.+^${}()|[\]\\]/g, "\\$&")).join("")}$`);
    return regex.test(bare) || (directory && regex.test(`${bare}/`));
  });
}
