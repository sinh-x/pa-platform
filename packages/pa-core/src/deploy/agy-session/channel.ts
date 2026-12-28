import { realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getAiUsageDir, getConfigDir, getRegistryDbPath } from "../../paths.js";
import { getDb } from "../../registry/db.js";
import { getDeploymentEvents, queryDeploymentStatus } from "../../registry/index.js";
import { loadReposYaml } from "../../repos.js";
import { parseReviewEvidenceJson } from "../../validation/review-contract.js";
import { assertNoSensitiveMatch } from "../../sensitive-patterns.js";
import { requireProof } from "../task-history.js";

const fields = {
  status: [], frame: [], display: ["enabled"], terse: ["enabled"],
  tasks: [], task: ["change"], ask: ["question"], reply: [], registry: [], bulletins: [],
  create: ["title"], associate: ["ticket", "version"], ticket: [],
  comment: ["content", "version"], setStatus: ["status", "version"],
  reports: [], resolve: ["path"], preflight: ["path"], attach: ["path", "version", "sha256"],
};
export type Action = keyof typeof fields;
export type Payload = Record<string, unknown> & { action: Action };

export function parse(raw: string): Payload {
  requireProof(typeof raw === "string" && raw.length <= 32768);
  const row = parseReviewEvidenceJson(Buffer.from(raw), "agy", 32768) as Payload;
  requireProof(typeof row.action === "string" && Object.hasOwn(fields, row.action));
  const keys = fields[row.action];
  requireProof(Object.keys(row).length === keys.length + 1);
  for (const key of keys) {
    requireProof(Object.hasOwn(row, key));
    const value = row[key];
    if (key === "enabled") requireProof(typeof value === "boolean");
    else if (key !== "change") requireProof(typeof value === "string" && value.trim() && value.length <= 4096);
  }
  for (const value of Object.values(row)) if (typeof value === "string") assertNoSensitiveMatch("content", value);
  assertNoSensitiveMatch("content", JSON.stringify(row));
  return row;
}

// Only the trusted transport supplies these values. A process fingerprint
// includes the process start identity, not just a reusable PID.
export interface Binding {
  deploymentId: string;
  generation: string;
  processFingerprint: string;
  conversation: string;
  checkout: string;
  repoRoot: string;
  project: string;
  team: string;
  mode: string;
  launchTicket: string | null;
  startedAt: string;
}
export interface Event {
  peer: object;
  turn: string;
  sequence: number;
  intent: string;
}
export interface Evidence {
  observedAt: number;
  model?: string;
  contextTokens?: number;
  usageTokens?: number;
  related: { deploymentId: string; relation: "child" | "related"; alive?: boolean }[];
}
export interface Host {
  // Exclusive, pre-created fixture roots and one channel per launch. The
  // owner authenticates the connection, ancestry and intent outside JSON.
  root: string;
  binding: Binding;
  peer: object;
  selected: readonly Action[];
  resources: readonly string[];
  print: boolean;
  terse: boolean;
  display: boolean;
  observe(): { binding: Binding; turn: string; active: boolean } | undefined;
  authorize(event: Event, action: Action, ticket: string | null, input: Readonly<Payload>): boolean;
  evidence(): Evidence | undefined;
  ask(id: string, question: string): void;
  response(): { id: string; turn: string; answer: string } | undefined;
  // Reject unsafe output before any part reaches the private transport.
  allowDelivery(action: Action, result: unknown): boolean;
}

export function channel(host: Host) {
  const binding = structuredClone(host.binding);
  const { peer, root } = host;
  const { deploymentId, checkout, repoRoot, project, startedAt, team, mode } = binding;
  const directory = join(root, "deployments", deploymentId);
  requireProof(/^d-[a-f0-9]{6}$/.test(deploymentId) && peer && typeof peer === "object");
  for (const value of [binding.conversation, binding.generation, binding.processFingerprint, project, team, mode])
    requireProof(typeof value === "string" && value.trim() && value.length <= 256);

  function current(event: Event) {
    requireProof(event.peer === peer && typeof event.turn === "string" && event.turn.trim());
    const live = host.observe();
    requireProof(live?.active === true && live.turn === event.turn && isDeepStrictEqual(binding, live.binding));
    // PA's legacy owners resolve these paths internally. Pin every lookup
    // to the private host's fixture before calling any of them.
    requireProof(getAiUsageDir() === root && getConfigDir() === join(root, "config") &&
      getRegistryDbPath() === join(root, "registry.db"));
    for (const path of [directory, checkout, repoRoot, getRegistryDbPath(), getConfigDir(),
      join(root, "tickets"), join(root, "bulletins")]) requireProof(realpathSync(path) === path);
    requireProof(getDb().name === getRegistryDbPath() && loadReposYaml()[project]?.path === repoRoot);
    const row = queryDeploymentStatus(deploymentId);
    const starts = getDeploymentEvents(deploymentId).filter(e => e.event === "started");
    const start = starts[0];
    requireProof(starts.length === 1 && start.runtime === "agy" && start.team === team &&
      start.mode === mode && start.timestamp === startedAt && start.repo_root === repoRoot &&
      (start.worktree_root ?? start.repo_root) === checkout && start.repo === checkout &&
      (start.ticket_id ?? null) === binding.launchTicket);
    requireProof(row?.runtime === "agy" && row.status === "running" && row.started_at === startedAt && row.team === team &&
      row.mode === mode && row.repo === checkout && row.repo_root === repoRoot && (row.worktree_root ?? row.repo_root) === checkout);
    return row.ticket_id ?? null;
  }
  return { binding, current, directory };
}
