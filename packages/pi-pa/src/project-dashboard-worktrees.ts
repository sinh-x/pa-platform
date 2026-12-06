import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { findSensitiveMatch, isCanonicalTicketId, loadDashboardRepositoryEntries, loadSensitivePatterns,
  parseReviewEvidenceJson, readDashboardConfig, readDashboardProjects, readDashboardTicketIdentity,
  readReviewEvidenceFile, screenSessionObjective, type DashboardObservation } from "@pa-platform/pa-core";
import { isDashboardBranchName } from "./project-dashboard-branch-details.js";

const MAX_STATE_BYTES = 1024 * 1024;
const MAX_PROVIDER_BYTES = 128 * 1024;
const MAX_SLOTS = 128;
const MAX_TICKET_JOINS = 32;
const PROVIDER_MS = 8_000;
const ATTEMPT_MS = 10_000;
const STATES = ["available", "leased", "in-use", "dirty", "damaged", "unverified"] as const;
type Status = typeof STATES[number] | "unknown";
export type WorktreeTicket = { state: "verified"; id: string } | { state: "no-active-lease" | "unknown" };
interface WorktreeRow { slot: string; branch: string | null; detached: boolean; status: Status; ticket: WorktreeTicket }
interface WorktreesData {
  presence: "absent" | "present";
  maxTrees: number | null;
  base: string | null;
  baseOrigin: "configured" | "repository-default" | null;
  sampledCount: number | null;
  rows: WorktreeRow[];
}
type Reason = "project-unavailable" | "provider-unavailable" | "provider-timeout" | "pool-unavailable" | "pool-changed" | "pool-incomplete";
export type WorktreesObservation = DashboardObservation<WorktreesData, Reason>;

class Unavailable extends Error {
  constructor(readonly reason: Reason) { super(reason); }
}
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Unavailable("pool-unavailable");
  return value as Record<string, unknown>;
};
const exactPath = (path: unknown): path is string => typeof path === "string" && path.length <= 4096 && isAbsolute(path) && resolve(path) === path && !/[\u0000-\u001f\u007f]/.test(path);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** One fixed local status invocation. Terminate the entire child group, not
 * just Treehouse, and do not settle until the provider's pipes have closed. */
async function runProvider(root: string): Promise<Uint8Array> {
  const selected = process.env["PA_DASHBOARD_TREEHOUSE_BINARY"];
  if (!exactPath(selected)) throw new Unavailable("provider-unavailable");
  let binary: string;
  try { binary = realpathSync(selected); if (!lstatSync(binary).isFile()) throw new Error(); }
  catch { throw new Unavailable("provider-unavailable"); }
  const env = { HOME: process.env["HOME"], PATH: process.env["PATH"], XDG_CONFIG_HOME: process.env["XDG_CONFIG_HOME"],
    TREEHOUSE_ROOT: process.env["TREEHOUSE_ROOT"], TREEHOUSE_VCS: process.env["TREEHOUSE_VCS"],
    TREEHOUSE_NO_UPDATE_CHECK: "1", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["status", "--ppa-dashboard-v1"], { cwd: root, env, detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let length = 0, reason: Reason | undefined;
    const stop = (failure: Reason) => {
      reason ??= failure;
      if (child.pid !== undefined) try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
    };
    const timeout = setTimeout(() => stop("provider-timeout"), PROVIDER_MS);
    child.on("error", () => stop("provider-unavailable"));
    child.stdout.on("data", (chunk: Buffer) => {
      if (reason) return;
      length += chunk.length;
      if (length > MAX_PROVIDER_BYTES) stop("provider-unavailable"); else chunks.push(chunk);
    });
    child.once("close", code => {
      clearTimeout(timeout);
      if (reason || code !== 0 || !length) reject(new Unavailable(reason ?? "pool-unavailable"));
      else resolve(Buffer.concat(chunks, length));
    });
  });
}

export function worktreesReader(options: {
  repositories?: typeof loadDashboardRepositoryEntries;
  provider?: typeof runProvider;
  ticketIdentity?: typeof readDashboardTicketIdentity;
} = {}) {
  const repositories = options.repositories ?? loadDashboardRepositoryEntries;
  const provider = options.provider ?? runProvider;
  const ticketIdentity = options.ticketIdentity ?? readDashboardTicketIdentity;
  return async (project: string, current: () => boolean): Promise<WorktreesObservation> => {
    const startedAt = new Date().toISOString(), expiresAt = performance.now() + ATTEMPT_MS;
    const capture = () => ({ startedAt, endedAt: new Date().toISOString() });
    const live = () => current() && performance.now() < expiresAt;
    try {
      const entries = repositories(), scope = readDashboardProjects(() => entries);
      const root = Object.hasOwn(entries, project) ? entries[project]?.path : undefined;
      if (!exactPath(root) || scope.state === "unavailable" || !scope.data.some(entry => entry.key === project)
        || Object.values(entries).filter(entry => entry.path === root).length !== 1
        || realpathSync(root) !== root || !lstatSync(root).isDirectory()) throw new Unavailable("project-unavailable");
      const patterns = loadSensitivePatterns(undefined, readDashboardConfig);
      const screen = (input: unknown, label: RegExp): string | null => {
        if (typeof input !== "string" || input.length > 120 || !label.test(input) || findSensitiveMatch("content", input, patterns)) return null;
        return input.split("/").every(part => {
          const result = screenSessionObjective(part, patterns);
          return result.state === "available" && result.preview === part;
        }) ? input : null;
      };
      const branch = (input: unknown) => isDashboardBranchName(input) ? screen(input, /^[A-Za-z0-9_.\/-]+$/) : null;
      if (!live()) throw new Unavailable("provider-timeout");
      const raw = record(parseReviewEvidenceJson(await provider(root), "treehouse-dashboard", MAX_PROVIDER_BYTES));
      if (!live()) throw new Unavailable("provider-timeout");
      if (raw.schema !== "ppa-treehouse-dashboard/v1" || !Array.isArray(raw.rows) || raw.rows.length > MAX_SLOTS
        || (raw.presence !== "present" && raw.presence !== "absent")) throw new Unavailable("provider-unavailable");
      const data: WorktreesData = { presence: raw.presence, rows: [], sampledCount: null,
        maxTrees: typeof raw.maxTrees === "number" && Number.isSafeInteger(raw.maxTrees) && raw.maxTrees >= 0 ? raw.maxTrees : null,
        base: branch(raw.base), baseOrigin: null };
      if (data.base && (raw.baseOrigin === "configured" || raw.baseOrigin === "repository-default")) data.baseOrigin = raw.baseOrigin;
      const ambiguousEmpty = Object.values(entries).filter(entry => basename(entry.path) === basename(root)).length > 1;
      const scopeAgain = () => {
        const now = repositories();
        if (!Object.hasOwn(now, project) || now[project]?.path !== root || realpathSync(root) !== root
          || Object.values(now).filter(entry => entry.path === root).length !== 1) throw new Unavailable("pool-changed");
      };
      if (raw.presence === "absent") {
        scopeAgain();
        if (raw.rows.length || ambiguousEmpty) throw new Unavailable("pool-unavailable");
        return { state: "complete", capture: capture(), data };
      }
      const statePath = raw.statePath, digest = raw.stateSha256;
      if (!exactPath(statePath) || basename(statePath) !== "treehouse-state.json" || typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) {
        throw new Unavailable("provider-unavailable");
      }
      const stateBytes = () => {
        if (!live()) throw new Unavailable("provider-timeout");
        const bytes = readReviewEvidenceFile(statePath, MAX_STATE_BYTES, "treehouse-dashboard-state");
        if (sha256(bytes) !== digest) throw new Unavailable("pool-changed");
        return bytes;
      };
      const state = record(parseReviewEvidenceJson(stateBytes(), "treehouse-dashboard-state"));
      const slots = state.worktrees === null ? [] : state.worktrees;
      if (state.version !== 4 || !Array.isArray(slots) || slots.length > MAX_SLOTS || (!slots.length && ambiguousEmpty)) throw new Unavailable("pool-unavailable");
      const byName = new Map<string, Record<string, unknown>>(), leaseIds = new Map<unknown, number>(), holders = new Map<unknown, number>();
      const paths = new Set<string>();
      for (const value of slots) {
        const slot = record(value);
        if (typeof slot.name !== "string" || byName.has(slot.name) || !exactPath(slot.path) || paths.has(slot.path)) throw new Unavailable("pool-unavailable");
        byName.set(slot.name, slot); paths.add(slot.path);
        leaseIds.set(slot.lease_id, (leaseIds.get(slot.lease_id) ?? 0) + 1);
        holders.set(slot.lease_holder, (holders.get(slot.lease_holder) ?? 0) + 1);
      }
      let partial = raw.partial === true;
      const seen = new Set<string>(), matches: { row: WorktreeRow; id: string; revision: string }[] = [];
      let joins = 0;
      for (const value of raw.rows) {
        const item = record(value), name = item.name;
        const slot = typeof name === "string" ? byName.get(name) : undefined;
        if (typeof name !== "string" || seen.has(name) || !slot || slot.destroying === true) throw new Unavailable("pool-unavailable");
        seen.add(name);
        const label = screen(name, /^[A-Za-z0-9_.-]{1,64}$/);
        if (!label) { partial = true; continue; }
        const status = STATES.includes(item.status as typeof STATES[number]) ? item.status as typeof STATES[number] : "unknown";
        const row: WorktreeRow = { slot: label, status, branch: item.detached === true ? null : branch(item.branch), detached: item.detached === true, ticket: { state: "unknown" } };
        data.rows.push(row);
        const holder = slot.lease_holder, leaseId = slot.lease_id;
        const noLease = (slot.leased === undefined || slot.leased === false) && [holder, leaseId, slot.leased_at].every(field => field === undefined || field === "");
        if (noLease && status !== "leased" && status !== "unknown" && !slot.recovery_error && !slot.recovery_reason) {
          row.ticket = { state: "no-active-lease" }; continue;
        }
        if (status !== "leased" || slot.leased !== true || slot.recovery_error || slot.recovery_reason || !live()
          || typeof leaseId !== "string" || !/^[a-f0-9]{32}$/.test(leaseId) || leaseIds.get(leaseId) !== 1
          || typeof holder !== "string" || !holder.startsWith(`pa:${project}:`) || holders.get(holder) !== 1
          || typeof slot.leased_at !== "string" || !Number.isFinite(Date.parse(slot.leased_at))) continue;
        const id = holder.slice(`pa:${project}:`.length);
        if (!isCanonicalTicketId(id) || !screen(id, /^[A-Z0-9-]+$/) || joins++ >= MAX_TICKET_JOINS) continue;
        const revision = ticketIdentity(project, id);
        if (revision !== null) matches.push({ row, id, revision });
      }
      if (seen.size !== byName.size) partial = true;
      for (const { row, id, revision } of matches) {
        if (live() && ticketIdentity(project, id) === revision) row.ticket = { state: "verified", id };
      }
      scopeAgain();
      stateBytes(); // Any new lease incarnation invalidates the prior observation.
      if (partial) return { state: "partial", capture: capture(), data, reasons: ["pool-incomplete"] };
      data.sampledCount = data.rows.length;
      return { state: "complete", capture: capture(), data };
    } catch (error) {
      return { state: "unavailable", capture: capture(), reasons: [error instanceof Unavailable ? error.reason : "pool-unavailable"] };
    }
  };
}
