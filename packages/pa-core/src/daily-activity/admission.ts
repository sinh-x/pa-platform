import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDashboardProjectKey, loadDashboardRepositoryEntries } from "../dashboard-projects.js";
import { screenDashboardTicketProse, screenSessionObjective } from "../registry/session-objectives.js";
import type { SensitivePatternSet } from "../sensitive-patterns.js";
import { readReviewEvidenceFile } from "../validation/review-contract.js";
import { ActivityBudgetError, WORKTREE_SHARE, type ActivityBudget } from "./budget.js";
import { listNames, sourceTime } from "./line-reader.js";
import type { CoverageReason } from "./model.js";

/** Internal: holds private paths. Only `key` may reach a viewer. */
export interface EligibleRepository { key: string; root: string; worktrees: string[]; aliases: string[] }

export interface Admission {
  repositories: EligibleRepository[];
  /** Says that something was left out, never what. */
  reasons: CoverageReason[];
  /** Registered paths, including valid aliases, to their canonical project. */
  readonly paths: ReadonlyMap<string, string>;
  /** Registered project names, including aliases, to their canonical project and ticket prefix. */
  readonly projects: ReadonlyMap<string, { key: string; prefix: string | undefined }>;
}

/** Derive eligible repositories from the current registration. Call it again for
 * every observation and every replay: a saved result never grants eligibility. */
export function admitRepositories(budget: ActivityBudget, load = loadDashboardRepositoryEntries): Admission {
  const repositories: EligibleRepository[] = [], reasons: CoverageReason[] = [];
  const paths = new Map<string, string>(), projects = new Map<string, { key: string; prefix: string | undefined }>();
  const admission = { repositories, reasons, paths, projects };
  let entries: [string, { path: string; prefix?: string }][];
  try { entries = Object.entries(load()).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0); }
  catch { reasons.push("repositories-unavailable"); return admission; }

  const remaining: typeof entries = [];
  let withheld = false;
  budget.chargeRecords(entries.length);
  for (const [key, entry] of entries) {
    if (!isDashboardProjectKey(key) || typeof entry?.path !== "string" || !isAbsolute(entry.path)) { withheld = true; continue; }
    if (paths.has(entry.path) || !isPrimaryRoot(entry.path)) { remaining.push([key, entry]); continue; }
    let worktrees: string[] = [];
    // A repository with too many worktrees still counts, and says that runs in them may be missing.
    try { worktrees = linkedWorktrees(entry.path, budget.share(WORKTREE_SHARE)); }
    catch (error) {
      if (!(error instanceof ActivityBudgetError)) throw error;
      if (!reasons.includes(error.reason)) reasons.push(error.reason);
    }
    repositories.push({ key, root: entry.path, worktrees, aliases: [] });
    for (const path of [entry.path, ...worktrees]) paths.set(path, key);
    projects.set(key, { key, prefix: entry.prefix });
  }
  // Any other entry must lead, right now, to a repository admitted above.
  for (const [key, entry] of remaining) {
    let target: string | undefined;
    try { target = paths.get(realpathSync(entry.path)); } catch { /* A broken alias exposes nothing. */ }
    const canonical = target === undefined ? undefined : projects.get(target);
    // A different prefix means the alias now leads to another project.
    if (!canonical || (entry.prefix !== undefined && entry.prefix !== canonical.prefix)) { withheld = true; continue; }
    repositories.find(repository => repository.key === canonical.key)!.aliases.push(key);
    paths.set(entry.path, canonical.key);
    projects.set(key, canonical);
  }
  if (withheld) reasons.push("repository-withheld");
  return admission;
}

type RecordedPaths = { repo_root: string | null; worktree_root: string | null; repo: string | null };

/** The project of a run, or undefined when any recorded path disagrees. A
 * worktree that no longer exists cannot disagree: PA returns them after use.
 * `repo` is the folder where the run started, which can lie deeper. */
export function admitDeployment(admission: Admission, row: RecordedPaths): string | undefined {
  const root = row.repo_root ?? row.repo;
  const key = root === null ? undefined : admission.paths.get(root);
  if (key === undefined) return undefined;
  const agrees = (path: string | null) => path === null || admission.paths.get(path) === key || isAbsent(path);
  return agrees(row.worktree_root) && (agrees(row.repo) || projectAround(admission, row.repo!) === key) ? key : undefined;
}

/** True when the folder of a run is gone, so that nothing shows its project any more. */
export function lostRoot(admission: Admission, row: RecordedPaths): boolean {
  const root = row.repo_root ?? row.repo;
  return root !== null && isAbsolute(root) && !admission.paths.has(root) && isAbsent(root);
}

/** Compact Facts can use an admitted registry-backed ticket when the recorded
 * checkout genuinely vanished. Existing conflicting or unverified paths always deny it. */
export function admitCompactDeployment(admission: Admission, row: RecordedPaths, project?: string): string | undefined {
  const direct = admitDeployment(admission, row);
  if (direct !== undefined) return project === undefined || direct === project ? direct : undefined;
  if (project === undefined || !admission.repositories.some(repository => repository.key === project) ||
      !lostRoot(admission, row)) return undefined;
  const paths = [row.repo_root, row.worktree_root, row.repo];
  return paths.every(path => path === null || (isAbsolute(path) &&
      (admission.paths.get(path) === project || projectAround(admission, path) === project || isAbsent(path))))
    ? project : undefined;
}

/** The registered repository or worktree that holds a folder, unless another repository lies between. */
function projectAround(admission: Admission, path: string): string | undefined {
  try {
    for (let folder = realpathSync(path); ; folder = dirname(folder)) {
      if (admission.paths.has(folder) || existsSync(join(folder, ".git")) || folder === dirname(folder)) return admission.paths.get(folder);
    }
  } catch { return undefined; }
}

/** The project of a ticket, when its record, its ID and the registration agree. */
export function admitTicket(admission: Admission, ticket: { id: string; project: string }): string | undefined {
  const project = admission.projects.get(ticket.project);
  return project?.prefix && TICKET_ID.test(ticket.id) && ticket.id.startsWith(`${project.prefix}-`) ? project.key : undefined;
}

function isAbsent(path: string): boolean {
  try { return lstatSync(path, { throwIfNoEntry: false }) === undefined; } catch { return false; }
}

function isPrimaryRoot(path: string): boolean {
  try { return realpathSync(path) === path && lstatSync(join(path, ".git")).isDirectory() && lstatSync(join(path, ".git", "HEAD")).isFile(); }
  catch { return false; }
}

/** Worktrees that Git records for this repository and that point back to it. The
 * same proof as repository resolution uses, without starting Git per project. */
function linkedWorktrees(root: string, budget: ActivityBudget): string[] {
  const common = join(root, ".git"), records = join(common, "worktrees");
  let names: string[];
  try { names = listNames(records, budget); }
  catch (error) { if (error instanceof ActivityBudgetError) throw error; return []; }
  return names.flatMap(name => {
    try {
      const record = join(records, name);
      const pointer = (file: string) => {
        const bytes = readReviewEvidenceFile(file, 4096, "worktree record");
        budget.chargeRecords();
        budget.chargeBytes(bytes.length);
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
      };
      const marker = resolve(record, pointer(join(record, "gitdir")));
      const worktree = dirname(marker);
      const back = pointer(marker);
      if (realpathSync(worktree) !== worktree || !back.startsWith("gitdir:")) return [];
      if (realpathSync(resolve(worktree, back.slice("gitdir:".length).trim())) !== record) return [];
      return realpathSync(resolve(record, pointer(join(record, "commondir")))) === common ? [worktree] : [];
    } catch (error) {
      if (error instanceof ActivityBudgetError) throw error;
      return []; // Stale or removed worktrees are normal.
    }
  });
}

// ---- Fields ----

export const DEPLOYMENT_ID = /^d-[a-f0-9]{6}$/;
const TICKET_ID = /^[A-Z][A-Z0-9]{0,11}-\d{1,8}$/;

type Rule = "deployment" | "ticket" | "sha" | "time" | "number" | "label" | "actor" | "prose" | "ticket-prose";
/** The only fields that may leave each kind of record. Links to other runs are
 * left out: the other run needs its own admission first. */
const FIELDS = {
  session: { deployment_id: "deployment", team: "label", mode: "label", runtime: "label", provider: "label", status: "label", started_at: "time", ticket_id: "ticket", objective: "prose" },
  "session-event": { event: "label", timestamp: "time", status: "label", exit_code: "number", summary: "prose", error: "prose", ticket_id: "ticket", previous_ticket_id: "ticket", actor: "label", reason: "prose" },
  ticket: { id: "ticket", status: "label", priority: "label", type: "label", title: "ticket-prose", summary: "ticket-prose", createdAt: "time", updatedAt: "time", resolvedAt: "time" },
  "ticket-change": { ticket_id: "ticket", action: "label", actor: "actor", timestamp: "time" },
  commit: { sha: "sha", timestamp: "time", message: "ticket-prose" },
  tag: { name: "label" },
} as const satisfies Record<string, Record<string, Rule>>;

export type AdmittedField = { state: "available"; value: string | number; truncated?: true } | { state: "withheld" } | { state: "not-recorded" };

export interface FieldContext { admission: Admission; project: string; patterns: SensitivePatternSet }
export const textOf = (field: AdmittedField): string | null => field.state === "available" ? String(field.value) : null;

/** Copy the permitted fields of one record that already belongs to `project`.
 * Prose is screened whole, then clipped, so clipping cannot hide a secret. */
export function admitFields<Kind extends keyof typeof FIELDS>(kind: Kind, record: Readonly<Record<string, unknown>>, context: FieldContext): Record<keyof (typeof FIELDS)[Kind], AdmittedField> {
  const prefix = context.admission.projects.get(context.project)?.prefix;
  const accept = (rule: Rule, value: string | number): AdmittedField => {
    const available: AdmittedField = { state: "available", value }, withheld: AdmittedField = { state: "withheld" };
    if (rule === "number") return Number.isSafeInteger(value) ? available : withheld;
    if (typeof value !== "string") return withheld;
    switch (rule) {
      case "deployment": return DEPLOYMENT_ID.test(value) ? available : withheld;
      case "ticket": return prefix && TICKET_ID.test(value) && value.startsWith(`${prefix}-`) ? available : withheld;
      case "sha": return /^[a-f0-9]{40}$/.test(value) ? available : withheld;
      case "time": { const at = sourceTime(value); return at === undefined ? withheld : { state: "available", value: new Date(at).toISOString() }; }
      case "label": return /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(value) && screenSessionObjective(value, context.patterns).state === "available" ? available : withheld;
      // A person, or a team and its role, such as builder/team-manager.
      case "actor": return value.split("/").length <= 2 && value.split("/").every(part => accept("label", part).state === "available") ? available : withheld;
      default: {
        const screened = rule === "prose" ? screenSessionObjective(value, context.patterns) : screenDashboardTicketProse(value, context.patterns);
        return screened.state === "available" ? { state: "available", value: screened.text, ...(screened.truncated ? { truncated: true } : {}) } : withheld;
      }
    }
  };
  return Object.fromEntries(Object.entries(FIELDS[kind]).map(([name, rule]) => {
    const value = record[name];
    return [name, value === null || value === undefined || value === "" ? { state: "not-recorded" } : accept(rule, value as string | number)];
  })) as Record<keyof (typeof FIELDS)[Kind], AdmittedField>;
}
