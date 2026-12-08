import { maskSecrets } from "../activity/index.js";
import { findSensitiveMatch, loadSensitivePatterns, type SensitivePatternSet } from "../sensitive-patterns.js";
import { openReadonlyRegistryDatabase } from "./db.js";
import { SESSION_CANDIDATE_LIMIT } from "./session-inventory.js";

export type SessionObjectivePreview =
  | { state: "available"; preview: string; text: string; truncated: boolean }
  | { state: "withheld"; reason: "sensitive-or-private" | "oversized-or-structured" }
  | { state: "unavailable"; reason: "not-recorded" | "metadata-unavailable" | "screening-unavailable" };
export const OBJECTIVE_SOURCE_LIMIT = 4096;
export const OBJECTIVE_TEXT_LIMIT = 1024;
export const OBJECTIVE_PREVIEW_LIMIT = 180;
const clip = (text: string, limit: number) => text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
const controls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

type UnavailableObjective = "not-recorded" | "metadata-unavailable";
export type ProjectDashboardText = Extract<SessionObjectivePreview, { state: "available" }>
  | { state: "unavailable"; reason: UnavailableObjective | "invalid-text" };

/** Local project dashboard only. Validate the entire bounded source, then clip
 * for literal display. Do not use this for inventory, compatibility, or tools. */
export function projectDashboardText(value: unknown, multiline = false): ProjectDashboardText {
  if (value == null || value === "") return { state: "unavailable", reason: "not-recorded" };
  if (typeof value !== "string" || value.length > OBJECTIVE_SOURCE_LIMIT || /^[\s]*[\[{]/.test(value)
    || controls.test(value) || /[\uD800-\uDFFF]/u.test(value)) return { state: "unavailable", reason: "invalid-text" };
  const plain = value.replace(/\s+/g, " ").trim();
  if (!plain) return { state: "unavailable", reason: "not-recorded" };
  const source = multiline ? value : plain;
  const text = clip(source, OBJECTIVE_TEXT_LIMIT);
  return { state: "available", text, preview: clip(plain, OBJECTIVE_PREVIEW_LIMIT), truncated: source.length > text.length };
}
/** Keep the original, more conservative session objective contract. */
export function screenSessionObjective(value: unknown, patterns: SensitivePatternSet): SessionObjectivePreview {
  return screenProse(value, patterns, text => /[/\\]/.test(text));
}

/** Ticket narrative often uses slashes as punctuation. Disallow recognizable
 * locators instead, while still applying all whole-value content checks. */
export function screenDashboardTicketProse(value: unknown, patterns: SensitivePatternSet): SessionObjectivePreview {
  return screenProse(value, patterns, text =>
    /\b[a-z][a-z\d+.-]*:\/\/|\bwww\./i.test(text)
    // Absolute, home, drive, UNC and relative-dot paths. A spaced slash alone
    // or a single slash between ordinary words is not a path indicator.
    || /(?:^|[^\p{L}\p{N}_])(?:[a-z]:[/\\]|~[/\\]|\.{1,2}[/\\]|[/\\]{1,2})(?=[\p{L}\p{N}._%$~\\-])/iu.test(text)
    // Relative file names, nested lowercase directory names, and Windows paths.
    || /(?:^|[^\p{L}\p{N}_.-])[\p{L}\p{N}_.-]+(?:[/\\][\p{L}\p{N}_.-]+\.[a-z\d]{1,12}\b|\\[\p{L}\p{N}_.-]+)/u.test(text)
    || /(?:^|[^\p{L}\p{N}_.-])[a-z0-9_.-]+\/[a-z0-9_.-]+\/[a-z0-9_.-]+\b/u.test(text));
}

/** Screen the entire bounded source before clipping; no partial masking. */
function screenProse(value: unknown, patterns: SensitivePatternSet, containsLocator: (text: string) => boolean): SessionObjectivePreview {
  if (value === null || value === undefined || value === "") return { state: "unavailable", reason: "not-recorded" };
  if (typeof value !== "string") return { state: "withheld", reason: "sensitive-or-private" };
  if (value.length > OBJECTIVE_SOURCE_LIMIT || /^[\s]*[\[{]/.test(value)) return { state: "withheld", reason: "oversized-or-structured" };
  const plain = value.replace(/\s+/g, " ").trim();
  if (!plain) return { state: "unavailable", reason: "not-recorded" };
  try {
    if (containsLocator(value) || controls.test(value)
      || /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/.test(value)
      || /\b[A-Za-z0-9_-]{32,}\b/.test(value)
      || [value, plain].some(text => maskSecrets(text) !== text || findSensitiveMatch("content", text, patterns))) {
      return { state: "withheld", reason: "sensitive-or-private" };
    }
  } catch { return { state: "unavailable", reason: "screening-unavailable" }; }
  const text = clip(plain, OBJECTIVE_TEXT_LIMIT);
  return { state: "available", preview: clip(text, OBJECTIVE_PREVIEW_LIMIT), text, truncated: plain.length > text.length };
}
/** Existing-only bounded metadata read for exact captured deployments. Never
 * reads argv/environment, initializes a DB, or exports raw objective strings. */
export function readSessionObjectivePreviews(deploymentIds: string[]): Record<string, SessionObjectivePreview> {
  const ids = objectiveIds(deploymentIds);
  if (!ids.length) return {};
  let patterns: SensitivePatternSet;
  try { patterns = loadSensitivePatterns(); }
  catch { return Object.fromEntries(ids.map(id => [id, { state: "unavailable", reason: "screening-unavailable" }])); }
  return readObjectives<SessionObjectivePreview>(ids, value => screenSessionObjective(value, patterns),
    { state: "withheld", reason: "sensitive-or-private" });
}

/** For IDs from the same verified-open, project-eligible dashboard capture only. */
export function readProjectDashboardObjectives(deploymentIds: string[]): Record<string, ProjectDashboardText> {
  return readObjectives<ProjectDashboardText>(objectiveIds(deploymentIds), projectDashboardText,
    { state: "unavailable", reason: "invalid-text" });
}

function objectiveIds(ids: string[]) {
  if (!Array.isArray(ids) || ids.length > SESSION_CANDIDATE_LIMIT
    || ids.some(id => typeof id !== "string" || !/^d-[a-f0-9]{6}$/.test(id))) throw new Error("Invalid objective selection");
  return [...new Set(ids)];
}

function readObjectives<T>(ids: string[], project: (value: unknown) => T, invalid: T): Record<string, T | { state: "unavailable"; reason: UnavailableObjective }> {
  const unavailable = (reason: UnavailableObjective) => Object.fromEntries(ids.map(id => [id, { state: "unavailable" as const, reason }]));
  if (!ids.length) return {};
  try {
    const db = openReadonlyRegistryDatabase(true);
    try {
      const result: ReturnType<typeof readObjectives<T>> = unavailable("not-recorded");
      // Bound SQLite variables and stream bounded source values rather than
      // materializing all raw objectives in a single large array.
      for (let offset = 0; offset < ids.length; offset += 500) {
        const batch = ids.slice(offset, offset + 500);
        const statement = db.prepare(`SELECT deployment_id AS id, substr(CAST(objective AS BLOB), 1, ?) AS objectiveBytes
          FROM deployments WHERE runtime = 'pi' AND binary = 'ppa' AND deployment_id IN (${batch.map(() => "?").join(",")})`);
        for (const raw of statement.iterate(OBJECTIVE_SOURCE_LIMIT * 4 + 1, ...batch)) {
          const row = raw as { id: string; objectiveBytes: unknown };
          let value = row.objectiveBytes;
          if (Buffer.isBuffer(value)) {
            // SQLite text substr stops at NUL. Read bounded bytes instead so a
            // control or secret suffix cannot disappear before screening.
            try { value = new TextDecoder("utf-8", { fatal: true }).decode(value); }
            catch { result[row.id] = invalid; continue; }
          }
          result[row.id] = project(value);
        }
      }
      return result;
    } finally { db.close(); }
  } catch { return unavailable("metadata-unavailable"); }
}
