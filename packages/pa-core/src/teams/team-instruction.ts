import { lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { CONFIG_RESOURCE_PREFIX } from "../deploy/config-script-dependencies.js";
import { modeResourcePath } from "../mode-capabilities.js";
import { getPlatformHomeDir } from "../paths.js";
import { formatBoundedFiveFieldDiagnostic } from "../repos.js";
import { findSensitiveMatch, loadSensitivePatterns } from "../sensitive-patterns.js";
import type { TeamConfig } from "../types.js";
import { readReviewEvidenceFile } from "../validation/review-contract.js";

const limit = 1_048_576;
const reasons = {
  field: "The instruction field requires a relative Markdown path under a supported configuration folder",
  home: "The instruction requires a physical configuration folder without symbolic links",
  missing: "The team instruction file is missing",
  unsafe: "The instruction failed the file identity or privacy checks",
  size: "The instruction exceeds the 1 MiB file limit",
  read: "The instruction could not be read as a stable file",
  encoding: "The instruction is not valid UTF-8",
  blank: "The instruction contains no text",
};

export function safeTeamLabel(value: string): string | undefined {
  return safeLabel(value);
}

function safeLabel(value: string, path = false): string | undefined {
  if (!value || value.length > (path ? 160 : 64) || !(path ? /^[\w./-]+$/ : /^[\w-]+$/).test(value)
    || /secret|credential|password|token|api[-_]?key|private/i.test(value)) return;
  try {
    const policy = loadSensitivePatterns();
    if (!findSensitiveMatch("path", value, policy) && !findSensitiveMatch("content", value, policy)
      && !value.split("/").some(part => findSensitiveMatch("filename", part, policy) || findSensitiveMatch("content", part, policy))) return value;
  } catch { /* Withhold labels when privacy cannot be established. */ }
}

const recovery = {
  launch: ["The tracked session did not start.", "After the owner corrects the problem, retry the original request. PA checks admission again"],
  validate: ["Team configuration validation failed.", "Repeat the same validation after the owner corrects the problem"],
  "list-modes": ["PA could not list the deploy modes.", "After the owner corrects the field, retry --list-modes for the same team"],
  "schedule-preview": ["Schedule preview failed.", "After the owner corrects the field, repeat the same schedule preview"],
  schedule: ["Timer setup did not start.", "After the owner corrects the field, request the same timer setup. PA checks the team configuration again"],
} as const;

export class TeamInstructionError extends Error {
  readonly source: string;
  readonly team: string;
  readonly reference?: string;
  constructor(readonly kind: keyof typeof reasons, name: string, path?: string) {
    const team = safeLabel(name) ?? "selected";
    const reference = path && safeLabel(path, true);
    const source = `Team ${team}, instruction${reference ? " " + reference : ""}`;
    super(`${source}. ${reasons[kind]}. Required instructions are unavailable.`);
    this.source = source;
    this.team = team;
    this.reference = reference;
  }

  diagnostic(action: keyof typeof recovery = "launch"): string {
    const [headline, resumeAction] = recovery[action];
    return headline + "\n" + formatBoundedFiveFieldDiagnostic({
      condition: action === "launch" ? "PA stopped before starting the selected session" : "PA could not verify the selected team configuration",
      source: this.source,
      reason: action === "launch" || action === "validate" ? reasons[this.kind] + ", so PA cannot include the required instructions" : reasons[this.kind],
      correction: "Ask the team configuration owner to check the instruction field and file. Impact: none. Actor: operator. Approval: none to ask. Prerequisite: keep the original selection",
      resumeAction,
    }, 1900);
  }
}

export function teamInstructionPath(value: unknown, team: string): string {
  try {
    const path = modeResourcePath(value);
    if (CONFIG_RESOURCE_PREFIX.test(path) && path.endsWith(".md")) return path;
  } catch { /* Never expose a rejected value. */ }
  throw new TeamInstructionError("field", team);
}

export interface TeamInstruction { readonly path: string; readonly body: string }

// Reference validation stops at metadata. Only a launch reads the body.
export function checkInstructionFile(team: string, path: string, root: string) {
  teamInstructionPath(path, team);
  const home = resolve(root);
  try {
    if (realpathSync(home) !== home) throw new Error();
  } catch { throw new TeamInstructionError("home", team, path); }
  const file = join(home, path);
  try {
    const policy = loadSensitivePatterns();
    if (findSensitiveMatch("path", file, policy) || findSensitiveMatch("path", path, policy)
      || path.split("/").some(part => findSensitiveMatch("filename", part, policy))) throw new TeamInstructionError("unsafe", team);
    let parent = home;
    for (const part of path.split("/").slice(0, -1)) {
      parent = join(parent, part);
      if (!lstatSync(parent).isDirectory()) throw new TeamInstructionError("unsafe", team, path);
    }
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) throw new TeamInstructionError("unsafe", team, path);
    if (stat.size > limit) throw new TeamInstructionError("size", team, path);
    return { file, stat };
  } catch (error) {
    if (error instanceof TeamInstructionError) throw error;
    throw new TeamInstructionError((error as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "read", team, path);
  }
}

export function captureTeamInstruction(team: TeamConfig, source?: { read(path: string): string } | { root: string }): TeamInstruction | undefined {
  if (team.instruction === undefined) return;
  const path = teamInstructionPath(team.instruction, team.name);
  const fail = (kind: keyof typeof reasons): never => { throw new TeamInstructionError(kind, team.name, path); };
  let body: string;
  if (source && "read" in source) {
    // The snapshot owner retains its own denial and integrity diagnostics.
    body = source.read(path);
  } else {
    const { file, stat } = checkInstructionFile(team.name, path, source ? source.root : getPlatformHomeDir());
    let bytes: Uint8Array;
    try {
      bytes = readReviewEvidenceFile(file, limit, "team.instruction");
      const after = lstatSync(file, { bigint: true });
      if (after.dev !== stat.dev || after.ino !== stat.ino || after.ctimeNs !== stat.ctimeNs || after.nlink !== 1n) return fail("read");
    } catch { return fail("read"); }
    try { body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { return fail("encoding"); }
  }
  if (Buffer.byteLength(body) > limit) return fail("size");
  if (!body.trim()) return fail("blank");
  let sensitive;
  try { sensitive = findSensitiveMatch("content", body); }
  catch { return fail("unsafe"); }
  if (sensitive) return fail("unsafe");
  return { path, body };
}
