// PAP-433 P1: read-only views of worktree-return state. P1 never writes these
// files. The binding recorder (P4) and the policy store (P3) own the writers;
// until they exist, absent files mean "no binding" and "empty manifest", which
// keeps every slot out of "ready" (fail closed).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getDataDir } from "../paths.js";

export const WORKTREE_BINDING_SCHEMA = "pa-worktree-binding/v1";
const MAX_STATE_BYTES = 4 * 1024 * 1024;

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

function readBounded(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const bytes = readFileSync(path);
  if (bytes.length > MAX_STATE_BYTES) throw new Error(`${path} exceeds ${MAX_STATE_BYTES} bytes`);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0");

/** Parses bindings.jsonl. A malformed row throws: unknown state never means "no binding". */
export function parseWorktreeBindings(content: string): WorktreeBinding[] {
  const rows: WorktreeBinding[] = [];
  content.split("\n").forEach((line, index) => {
    if (!line.trim()) return;
    let value: Record<string, unknown>;
    try { value = JSON.parse(line) as Record<string, unknown>; }
    catch { throw new Error(`bindings.jsonl line ${index + 1} is not JSON`); }
    if (!value || typeof value !== "object" || value["schema"] !== WORKTREE_BINDING_SCHEMA
      || !["repoKey", "ticket", "leaseId", "leaseHolder", "path"].every(key => text(value[key]))
      || (value["branch"] !== undefined && !text(value["branch"]))) throw new Error(`bindings.jsonl line ${index + 1} is not a ${WORKTREE_BINDING_SCHEMA} row`);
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
  const content = readBounded(join(worktreeReturnStateDir(dataDir), "bindings.jsonl"));
  if (content === undefined) return [];
  const latest = new Map<string, WorktreeBinding>();
  for (const row of parseWorktreeBindings(content)) latest.set(`${row.repoKey}\0${row.leaseId}`, row);
  return [...latest.values()];
}

/** Generated-path manifest for one repository from policy.json; absent means empty.
 * No broad default: unconfirmed paths stay unknown and go to review. */
export function readGeneratedPathManifest(repoKey: string, dataDir = getDataDir()): string[] {
  const content = readBounded(join(worktreeReturnStateDir(dataDir), "policy.json"));
  if (content === undefined) return [];
  const value = JSON.parse(content) as { repos?: Record<string, { manifest?: unknown }> };
  const manifest = value?.repos?.[repoKey]?.manifest;
  if (manifest === undefined) return [];
  if (!Array.isArray(manifest) || !manifest.every(text)) throw new Error(`policy.json manifest for ${repoKey} is malformed`);
  return [...manifest];
}

/** Anchored, repository-relative globs: `*` within one segment, `**` across segments. */
export function manifestMatches(manifest: readonly string[], path: string): boolean {
  const bare = path.replace(/\/+$/, "");
  return manifest.some(pattern => {
    const regex = new RegExp(`^${pattern.replace(/\/+$/, "").split(/(\*\*|\*|\?)/).map(part =>
      part === "**" ? ".*" : part === "*" ? "[^/]*" : part === "?" ? "[^/]" : part.replace(/[.+^${}()|[\]\\]/g, "\\$&")).join("")}$`);
    return regex.test(bare) || regex.test(`${bare}/`);
  });
}
