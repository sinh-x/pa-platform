import { createHash } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, posix, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getPlatformHomeDir, getSkillsDir, getTeamsDir } from "../paths.js";
import { queryReadonlyDeploymentEvents, queryReadonlyIsolationLineage } from "../registry/index.js";
import { findSensitiveMatch, getSensitiveFilename, loadSensitivePatterns } from "../sensitive-patterns.js";
import { SecurityPolicyError } from "../security-policy.js";
import { parseReviewEvidenceJson, readReviewEvidenceFile, ReviewContractError } from "../validation/review-contract.js";
import { parseTeamYamlContent } from "../yaml-parser.js";
import type { DeployMode, RuntimeName, TeamConfig } from "../types.js";
import type { DeployRequest } from "./control.js";
import type { EffectiveRuntimeConfig } from "./runtime-config.js";
import { getDeployPaths } from "./paths.js";
import { assertRepositoryIsolationResumeAvailable, readRecordedRuntimeSession } from "./repository-isolation.js";
import { ConfigScriptDependencies, ConfigScriptDependencyError, CONFIG_RESOURCE_PREFIX, CONFIG_RESOURCE_ROOTS } from "./config-script-dependencies.js";
import { Lexer, walkTokens } from "marked";
import { agentSkillResource } from "../teams/index.js";
import { assertSessionCapabilities, sessionKind, usesLegacyGeneralSession } from "./session-kind.js";
import { ROGUE_ONE_TEAM } from "./rogue-one.js";

const VERSION = "pa-rogue-one-config/v1", FILE = "rogue-one-config.json", PREFIX = `${VERSION}:`;
const MAX_FILE = 1_048_576, MAX_TOTAL = 16 * MAX_FILE, MAX_FILES = 256, MAX_ARCHIVE = 24 * MAX_FILE;
const hash = (raw: Uint8Array) => createHash("sha256").update(raw).digest("hex");
type Cause = "selection" | "contract" | "resource" | "drift" | "snapshot" | "legacy" | "conflict" | "route" | "policy";
const reasons: Record<Cause, string> = {
  policy: "Required PA-owned security defaults are unavailable; retained configuration cannot replace current security policy.",
  route: "General sessions with retained configuration require a foreground PPA or CPA CLI launch. Background and API launch are unavailable.",
  selection: "The selected mode is missing, unknown or ambiguous.",
  contract: "General sessions support only ticket-optional, profile-free interactive configuration; configured content cannot grant native authority or change a protected team route.",
  resource: "The selected configuration resource closure is missing, unsafe, unsupported or exceeds its bounds.",
  drift: "Selected configuration changed during capture; no coherent retained configuration was established.",
  snapshot: "The original native configuration snapshot or its deployment binding cannot be verified; current PAPC is not a substitute.",
  legacy: "The retained session has no verifiable original full-configuration snapshot; it cannot be silently migrated.",
  conflict: "The continuation request conflicts with the original configuration, runtime or repository identity.",
};
const captureReasons = {
  missing: "A required configuration file is missing.",
  unsafe: "A configuration resource did not meet the required path, file identity or privacy checks.",
  unsupported: "A configuration resource has an unsupported format or dependency.",
  budget: "The required configuration exceeds a resource size or inventory limit.",
  drift: "Selected configuration changed during capture; no coherent retained configuration was established.",
  unreadable: "A required configuration resource could not be read and verified.",
  unknown: "The required configuration could not be captured; the exact cause was not established.",
} as const;
type CaptureIssue = keyof typeof captureReasons;
type CaptureDiagnostic = { issue: CaptureIssue; locator?: string };
const captureHeadline = "Deployment not started: the general session's configuration could not be retained.";
const captureCondition = "Condition: The selected configuration must be retained and verified before the runtime can start.";
/** Preserve the owning diagnostic across the CLI's argument/selection wrapper.
 * This checks presentation only; it is never used for admission. */
export function isRogueOneCaptureDiagnostic(message: string): boolean {
  return message.startsWith(`${captureHeadline}\n${captureCondition}\n`);
}
function formatCaptureDiagnostic({ issue, locator }: CaptureDiagnostic): string {
  return [captureHeadline, captureCondition, "Source: General-session configuration retention check.",
    `Reason: ${captureReasons[issue]}${locator ? ` Configuration file: ${locator}.` : ""}`,
    "Correction: Ask the configuration owner to inspect the selected input. Impact: none. Actor: agent or operator. New approval: not required to ask; repairs need their owner. Prerequisite: preserve the selection and any retained evidence.",
    "Resume Action: Retry the original deployment request after the owner confirms the required inputs are complete, supported and stable. Admission is checked again.",
  ].join("\n");
}
export class RogueOneConfigError extends Error {
  constructor(readonly cause: Cause, policy?: SecurityPolicyError, capture?: CaptureDiagnostic) {
    super(capture ? formatCaptureDiagnostic(capture) : cause === "policy" && policy instanceof SecurityPolicyError ? policy.message : `General-session configuration is blocked.\nCondition: Configuration validation must succeed before runtime start.\nSource: Native retained-configuration owner.\nReason: ${reasons[cause]}\nCorrection: Ask the runtime/configuration owner to inspect the original selection and retained evidence. Impact: none. Actor: agent or operator. New approval: not required to ask; repairs need their owner. Prerequisite: preserve the original session and partial results.\nResume Action: Recheck the same request only after owner reconciliation. Admission is checked again before any runtime start.`);
    this.name = "RogueOneConfigError";
  }
}
const fail = (cause: Cause): never => { throw new RogueOneConfigError(cause); };
function propagate(error: unknown, fallback: Cause): never {
  if (error instanceof RogueOneConfigError) throw error;
  if (error instanceof SecurityPolicyError) throw new RogueOneConfigError("policy", error);
  return fail(fallback);
}
function path(value: string, invalid = () => fail("resource")): string {
  if (typeof value !== "string" || value.length > 4096 || !/^[A-Za-z0-9_./-]+$/.test(value)
    || value.split("/").length > 16 || value.split("/").some(p => !p || p === "." || p === ".." || p.toLowerCase() === ".git")
    || !CONFIG_RESOURCE_PREFIX.test(value)) invalid();
  return value;
}
/** Only the capture owner constructs diagnostics. A withheld locator is not a
 * failed resource check and never changes what is read, retained or admitted. */
function captureFailure(root: string, issue: CaptureIssue, relative?: string): never {
  let locator: string | undefined;
  if (relative && relative.length <= 160) {
    try {
      path(relative);
      const policy = loadSensitivePatterns();
      if (!findSensitiveMatch("path", join(root, relative), policy) && !findSensitiveMatch("path", relative, policy)
        && !relative.split("/").some(part => findSensitiveMatch("filename", part, policy) || findSensitiveMatch("content", part, policy))
        && !findSensitiveMatch("content", relative, policy)) locator = relative;
    } catch { /* If disclosure cannot be verified, report only the category. */ }
  }
  throw new RogueOneConfigError(issue === "drift" ? "drift" : "resource", undefined, { issue, locator });
}
function guardOriginalPath(root: string, relative: string, unsafe = () => fail("resource")): void {
  const original = join(root, path(relative, unsafe));
  if (findSensitiveMatch("path", original) || findSensitiveMatch("filename", getSensitiveFilename(original))) unsafe();
}
function body(raw: Uint8Array, reject: (issue: "unsupported" | "unsafe") => never = () => fail("resource")): string {
  let value: string;
  try { value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw); }
  catch { return reject("unsupported"); }
  try { if (findSensitiveMatch("content", value)) reject("unsafe"); }
  catch (error) { return propagate(error, "resource"); }
  return value;
}
export function selectRogueOneMode(team: TeamConfig, requested?: string): DeployMode {
  const id = requested ?? team.default_mode, modes = team.deploy_modes?.filter(mode => mode.id === id);
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]+$/.test(id) || modes?.length !== 1 || sessionKind(team, modes[0]) !== "general") return fail("selection");
  return assertGeneralSessionMode(team, modes[0]!);
}

export function assertGeneralSessionMode(team: TeamConfig, mode: DeployMode): DeployMode {
  // General configuration cannot repurpose roles with their own admission or tooling.
  if (!/^[a-zA-Z0-9_-]{1,96}$/.test(team.name) || ["builder", "analyst", "requirements", "repo-setup"].includes(team.name.toLowerCase())) fail("contract");
  if (mode.mode_type !== "interactive" || mode.require_ticket === true || mode.document_profile !== undefined || mode.capability_policy !== undefined) fail("contract");
  if (!Array.isArray(team.agents) || new Set(team.agents.map(agent => agent.name)).size !== team.agents.length
    || mode.agents && (new Set(mode.agents).size !== mode.agents.length || mode.agents.some(name => !team.agents.some(agent => agent.name === name)))) fail("contract");
  return mode;
}
/** Literal config-owned references only. External/product/artifact links are not
 * selection authority. Bare prose references may be absent; links must resolve.
 * Static JavaScript dependencies have a separate parsing owner below. */
function references(from: string, value: string, inline = false, instruction = true,
  unsupported = () => fail("resource"), invalidPath = () => fail("resource")): { path: string; optional: boolean }[] {
  const result = new Map<string, { path: string; optional: boolean }>();
  const add = (href: string, optional = false) => {
    const target = href.split("#")[0]!;
    if (!target || /^[a-z][a-z0-9+.-]*:|^\/|^#/i.test(target)) return;
    const relative = path(CONFIG_RESOURCE_PREFIX.test(target) ? target : posix.normalize(posix.join(posix.dirname(from), target)), invalidPath);
    if (!result.has(relative) || !optional) result.set(relative, { path: relative, optional });
  };
  const prose = inline || /\.(?:md|txt|html)$/.test(from);
  if (prose) {
    walkTokens(Lexer.lex(value), token => { if (token.type === "link" || token.type === "image") add(token.href); });
  }
  // Literal config-owned locators inside commands/prose are finite supporting
  // references too; absent illustrative bare paths never become live fallbacks.
  const literal = new RegExp(`(?:^|[\\s\x60\"'(])(${CONFIG_RESOURCE_ROOTS}/[A-Za-z0-9_./-]+\\.[A-Za-z0-9]+)`, "gm");
  if (prose && instruction) for (const match of value.matchAll(literal)) add(match[1]!, true);
  if (from.endsWith(".html")) {
    if (/<script\b|\bon[a-z]+\s*=/i.test(value)) unsupported();
    for (const match of value.matchAll(/\b(?:href|src)\s*=\s*["']([^"']+)["']/gi)) add(match[1]!);
  }
  if (from.endsWith(".json")) {
    const scan = (node: unknown, depth = 0): void => {
      if (depth > 64) unsupported();
      if (!node || typeof node !== "object") return;
      for (const [key, child] of Object.entries(node)) { if (key === "$ref" && typeof child === "string") add(child); else scan(child, depth + 1); }
    };
    scan(parseReviewEvidenceJson(Buffer.from(value), "config resource"));
  }
  return [...result.values()];
}
interface Resource { path: string; sha256: string; content: string }
interface Snapshot {
  schemaVersion: typeof VERSION; deploymentId: string; runtime: RuntimeName; configRoot: string;
  /** Historical v1 archives omit this field and belong only to rogue-one. */
  team?: string;
  repoKey: string; repoRoot: string; worktreeRoot: string; ticket: string | null; mode: string;
  request: Pick<DeployRequest, "objective" | "provider" | "model" | "teamModel" | "agentModel" | "timeout" | "autonomy">;
  runtimeConfig: EffectiveRuntimeConfig; files: Resource[]; absent: string[];
}
export interface RogueOneConfigContext { deploymentId: string; runtime: RuntimeName; repoKey: string; repoRoot: string; worktreeRoot: string; ticket?: string }
function closure(team: TeamConfig, mode: DeployMode, repoKey: string, read: (relative: string, optional: boolean) => string | null,
  captureReject?: (issue: CaptureIssue, relative?: string) => never): void {
  const reject = captureReject ?? (() => fail("resource"));
  const invalidPath = (): never => reject("unsafe");
  const pending: { path: string; optional: boolean }[] = [], seen = new Set<string>();
  const scripts = new ConfigScriptDependencies(read), instructions = new Set<string>();
  const add = (relative: string) => { instructions.add(path(relative, invalidPath)); pending.push({ path: relative, optional: false }); };
  const addInline = (value: string) => { for (const reference of references(`teams/${team.name}.yaml`, value, true, true, undefined, invalidPath)) { instructions.add(reference.path); pending.push(reference); } };
  const objective = mode.objective ?? team.objective;
  if (typeof objective !== "string") fail("contract");
  const objectiveFile = !objective.includes("\n") && objective.endsWith(".md");
  if (objectiveFile) add(objective);
  for (const value of [objectiveFile ? "" : objective, team.description, team.context?.organization, team.context?.notes, ...Object.values(team.variables ?? {})]) {
    if (value) addInline(value);
  }
  for (const file of [...team.global_docs ?? [], ...mode.global_docs ?? [], ...mode.project_guides?.[repoKey] ?? []]) add(file);
  for (const agent of team.agents.filter(agent => !mode.agents || mode.agents.includes(agent.name))) {
    addInline(agent.role);
    if (agent.instruction) add(agent.instruction);
    if (agent.skill) add(agentSkillResource(agent.skill));
  }
  for (const skill of mode.skills ?? []) {
    if (!["reference", "global-skill", "shared-skill"].includes(skill["inject-as"])) fail("contract");
    add(`skills/global/${path(`skills/${skill.name}`).slice(7)}/SKILL.md`);
  }
  while (pending.length) {
    const next = pending.pop()!, key = `${next.path}:${next.optional}`;
    if (seen.has(key)) continue;
    if (seen.size >= MAX_FILES * 2) reject("budget");
    seen.add(key);
    const content = read(next.path, next.optional);
    if (content === null) { if (!next.optional) reject("missing", next.path); continue; }
    try {
      if (/\.(?:mjs|cjs|js)$/.test(next.path)) {
        for (const dependency of scripts.references(next.path, content)) add(dependency);
      } else {
        if (!/\.(?:md|txt|json|ya?ml|html)$/.test(next.path)) reject("unsupported", next.path);
        // Linked manuals/examples retain their literal links and full bytes, but
        // do not select their bare command examples as this mode's instructions.
        // Selected instructions and their actual helper imports still close fully.
        pending.push(...references(next.path, content, false, instructions.has(next.path), () => reject("unsupported", next.path), invalidPath));
      }
    } catch (error) {
      if (captureReject && error instanceof ConfigScriptDependencyError) reject("unsupported", next.path);
      if (captureReject && error instanceof ReviewContractError) reject(error.code === "REVIEW_SIZE" ? "budget" : "unsupported", next.path);
      throw error;
    }
  }
}
function physical(root: string, relative: string, unsafe: () => never): string {
  const parts = path(relative).split("/"); let at = root;
  if (realpathSync(root) !== root) unsafe();
  for (const part of parts.slice(0, -1)) {
    at = join(at, part); const stat = lstatSync(at);
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(at) !== at) unsafe();
  }
  return join(at, parts.at(-1)!);
}
const fingerprint = (file: string, unsafe: () => never) => {
  const s = lstatSync(file, { bigint: true });
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1n) unsafe();
  return [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs].join(":");
};
function directory(file: string): void {
  const s = lstatSync(file);
  if (!s.isDirectory() || s.isSymbolicLink() || realpathSync(file) !== file || (s.mode & 0o022) || s.uid !== process.getuid?.()) fail("snapshot");
}
function retainedRead(file: string, limit: number): Uint8Array {
  const s = lstatSync(file);
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || (s.mode & 0o222) || s.uid !== process.getuid?.()) fail("snapshot");
  return readReviewEvidenceFile(file, limit, "rogue-one retained configuration");
}
function put(file: string, raw: Uint8Array): void {
  try {
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o400);
    try { writeFileSync(fd, raw); fsyncSync(fd); } finally { closeSync(fd); }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  if (hash(retainedRead(file, raw.byteLength)) !== hash(raw)) fail("snapshot");
}
/** Content retention only: no native permission, caller authentication or sandbox.
 * The launcher still owns current admission, session identity and revocation. */
export class RogueOneConfig {
  private constructor(private readonly snapshot: Snapshot, private readonly raw: Uint8Array, private readonly current: () => void) {}
  get team(): TeamConfig { return parseTeamYamlContent(this.read(`teams/${this.snapshot.team ?? ROGUE_ONE_TEAM}.yaml`)); }
  get mode(): DeployMode { return selectRogueOneMode(this.team, this.snapshot.mode); }
  get runtimeConfig(): EffectiveRuntimeConfig { return Object.freeze({ ...this.snapshot.runtimeConfig }); }
  get note(): string { return `${PREFIX}${hash(this.raw)}`; }
  assertLaunchIdentity(context: RogueOneConfigContext & { team: string; mode: string }): void {
    const captured = this.snapshot;
    if (context.deploymentId !== captured.deploymentId || context.runtime !== captured.runtime
      || context.team !== (captured.team ?? ROGUE_ONE_TEAM) || context.mode !== captured.mode
      || context.repoKey !== captured.repoKey || context.repoRoot !== captured.repoRoot || context.worktreeRoot !== captured.worktreeRoot
      || (context.ticket ?? null) !== captured.ticket) fail("conflict");
  }
  get resources(): readonly Readonly<{ path: string; sha256: string }>[] {
    return Object.freeze(this.snapshot.files.map(({ path, sha256 }) => Object.freeze({ path, sha256 })));
  }
  read(relative: string): string { return this.snapshot.files.find(file => file.path === path(relative))?.content ?? fail("resource"); }
  assertCurrent(): void {
    try { this.current(); }
    catch (error) { propagate(error, "snapshot"); }
  }
  /** Classify native originals before loading the requested team's configuration.
   * Isolation keeps its existing priority; neither public labels nor live PAPC
   * can turn a Rogue-One lineage into a generic historical continuation. */
  static assertResumeTeam(request: Pick<DeployRequest, "team" | "resume">, runtime: RuntimeName): boolean {
    if (!request.resume) return false;
    let rogue = usesLegacyGeneralSession(request.team);
    let starts: ReturnType<typeof queryReadonlyDeploymentEvents>;
    let lineage: ReturnType<typeof queryReadonlyIsolationLineage>;
    try {
      const events = queryReadonlyDeploymentEvents(request.resume, true);
      rogue ||= events.some(event => usesLegacyGeneralSession(event.team) || event.rogue_one || event.note?.startsWith(PREFIX));
      starts = events.filter(event => event.event === "started");
      lineage = queryReadonlyIsolationLineage(request.resume);
      rogue ||= lineage.some(prior => (prior.team && usesLegacyGeneralSession(prior.team)) || prior.note?.startsWith(PREFIX));
    } catch {
      // Generic historical requests retain strict mode selection precedence.
      // Their existing admission still rejects unavailable lineage afterwards.
      if (!rogue) return false;
      assertRepositoryIsolationResumeAvailable(request.resume, usesLegacyGeneralSession(request.team) ? runtime : undefined);
      return fail("snapshot");
    }
    if (!rogue) return false;
    assertRepositoryIsolationResumeAvailable(request.resume, usesLegacyGeneralSession(request.team) ? runtime : undefined);
    if (starts.length !== 1) fail("snapshot");
    if (starts[0]!.team !== request.team || lineage.some(prior => prior.team !== request.team)) fail("conflict");
    return true;
  }
  static capture(context: RogueOneConfigContext, request: DeployRequest, selected: TeamConfig, runtimeConfig: EffectiveRuntimeConfig, observeResource?: (relative: string) => void): RogueOneConfig {
    try {
      const root = getPlatformHomeDir();
      if (!isAbsolute(root) || resolve(root) !== root || getTeamsDir() !== join(root, "teams") || getSkillsDir() !== join(root, "skills/global")) fail("contract");
      const reject = (issue: CaptureIssue, relative?: string) => captureFailure(root, issue, relative);
      const observed = new Map<string, { fingerprint: string; content: string }>(), absent = new Set<string>(); let total = 0;
      const unsafe = (): never => reject("unsafe");
      const read = (relative: string, optional = false, recheck = false): string | null => {
        guardOriginalPath(root, relative, unsafe);
        if (!recheck) {
          // An observer interruption is not a filesystem observation.
          try { observeResource?.(relative); } catch { return reject("unknown"); }
        }
        const previous = observed.get(relative);
        let file: string, before: string;
        try {
          file = physical(root, relative, unsafe);
          before = fingerprint(file, unsafe);
        } catch (error) {
          if (error instanceof RogueOneConfigError) throw error;
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") return reject("unreadable", relative);
          if (previous) return reject("drift", relative);
          if (!optional) return reject("missing", relative);
          if (observed.size + absent.size >= MAX_FILES) return reject("budget");
          absent.add(relative); return null;
        }
        if (absent.has(relative) || previous && previous.fingerprint !== before) return reject("drift", relative);
        let raw: Uint8Array;
        try { raw = readReviewEvidenceFile(file, MAX_FILE, "rogue-one selected configuration"); }
        catch (error) {
          return reject(error instanceof ReviewContractError && error.code === "REVIEW_SIZE" ? "budget" : "unreadable", relative);
        }
        const content = body(raw, issue => reject(issue, issue === "unsafe" ? undefined : relative));
        try { if (before !== fingerprint(file, unsafe)) return reject("drift", relative); }
        catch (error) {
          if (error instanceof RogueOneConfigError) throw error;
          return reject((error as NodeJS.ErrnoException).code === "ENOENT" ? "drift" : "unreadable", relative);
        }
        if (previous && previous.content !== content) return reject("drift", relative);
        if (!previous) {
          if (observed.size + absent.size >= MAX_FILES || total + raw.byteLength > MAX_TOTAL) return reject("budget");
          observed.set(relative, { fingerprint: before, content }); total += raw.byteLength;
        }
        return content;
      };
      if (request.team !== selected.name) fail("contract");
      const teamPath = path(`teams/${selected.name}.yaml`);
      const team = parseTeamYamlContent(read(teamPath) ?? fail("resource"));
      if (!isDeepStrictEqual(team, selected)) reject("drift", teamPath);
      const mode = selectRogueOneMode(team, request.mode);
      assertSessionCapabilities(context.runtime, team, mode);
      closure(team, mode, context.repoKey, read, reject);
      const assertCurrent = () => {
        if (getPlatformHomeDir() !== root || getTeamsDir() !== join(root, "teams") || getSkillsDir() !== join(root, "skills/global")) reject("drift");
        for (const relative of observed.keys()) read(relative, false, true);
        for (const relative of absent) {
          guardOriginalPath(root, relative, unsafe);
          try { lstatSync(physical(root, relative, unsafe)); }
          catch (error) {
            if (error instanceof RogueOneConfigError) throw error;
            if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
            reject("unreadable", relative);
          }
          reject("drift", relative);
        }
      };
      const overrides: Snapshot["request"] = {};
      for (const key of ["objective", "provider", "model", "teamModel", "agentModel", "timeout", "autonomy"] as const) if (request[key] !== undefined) Object.assign(overrides, { [key]: request[key] });
      const snapshot: Snapshot = { schemaVersion: VERSION, ...context, ticket: context.ticket ?? null, configRoot: root, mode: mode.id,
        ...(team.name === ROGUE_ONE_TEAM ? {} : { team: team.name }), request: overrides, runtimeConfig,
        files: [...observed].sort(([a], [b]) => a.localeCompare(b)).map(([path, value]) => ({ path, content: value.content, sha256: hash(Buffer.from(value.content)) })), absent: [...absent].sort() };
      assertCurrent(); const raw = Buffer.from(JSON.stringify(snapshot));
      if (raw.byteLength > MAX_ARCHIVE) reject("budget");
      return new RogueOneConfig(snapshot, raw, assertCurrent);
    } catch (error) {
      if (error instanceof RogueOneConfigError || error instanceof SecurityPolicyError) return propagate(error, "resource");
      throw new RogueOneConfigError("resource", undefined, { issue: "unknown" });
    }
  }
  /** Native immutable start anchors the bytes. A disk manifest/hash alone does
   * not establish native origin. Never accept a caller-supplied digest/note. */
  static resume(id: string, request: DeployRequest, context: Omit<RogueOneConfigContext, "deploymentId">): RogueOneConfig {
    try {
      assertRepositoryIsolationResumeAvailable(id, context.runtime);
      const session = readRecordedRuntimeSession(id, `session-id-${context.runtime}.txt`);
      if (!session) fail("snapshot");
      const starts = queryReadonlyDeploymentEvents(id, true).filter(event => event.event === "started");
      if (starts.length !== 1) fail("snapshot");
      const start = starts[0]!;
      if (!start.rogue_one || start.builder_authority || start.mode_capability_binding || start.parent_deployment_id) fail("snapshot");
      if (!start.note?.startsWith(PREFIX)) fail("legacy");
      const dir = getDeployPaths(id).deployDir; directory(dir);
      const raw = retainedRead(join(dir, FILE), MAX_ARCHIVE);
      if (start.note !== `${PREFIX}${hash(raw)}`) fail("snapshot");
      const value = parseReviewEvidenceJson(raw, "rogue-one retained configuration", MAX_ARCHIVE) as Snapshot;
      if (value.schemaVersion !== VERSION || value.deploymentId !== id || JSON.stringify(value) !== Buffer.from(raw).toString()
        || value.configRoot !== getPlatformHomeDir() || getTeamsDir() !== join(value.configRoot, "teams") || getSkillsDir() !== join(value.configRoot, "skills/global")
        || start.mode !== value.mode || start.runtime !== value.runtime || start.provider !== value.runtimeConfig.provider || start.models?.team !== value.runtimeConfig.model
        || value.runtime !== context.runtime || value.repoKey !== context.repoKey || value.repoRoot !== context.repoRoot || value.worktreeRoot !== context.worktreeRoot || value.ticket !== (context.ticket ?? null)
        || start.repo_root !== value.repoRoot || start.worktree_root !== value.worktreeRoot || (start.ticket_id ?? null) !== value.ticket) fail("snapshot");
      const retainedTeam = value.team ?? ROGUE_ONE_TEAM;
      if (start.team !== retainedTeam) fail("snapshot");
      if (request.team !== retainedTeam || request.mode !== undefined && request.mode !== value.mode) fail("conflict");
      for (const key of ["objective", "provider", "model", "teamModel", "agentModel", "timeout", "autonomy"] as const) if (request[key] !== undefined && request[key] !== value.request[key]) fail("conflict");
      if (!Array.isArray(value.files) || !Array.isArray(value.absent) || value.files.length + value.absent.length > MAX_FILES) fail("snapshot");
      const assertPolicy = () => {
        for (const file of value.files) { guardOriginalPath(value.configRoot, file.path); body(Buffer.from(file.content)); }
        for (const relative of value.absent) guardOriginalPath(value.configRoot, relative);
      };
      assertPolicy();
      const files = new Map<string, string>(); let total = 0;
      for (const file of value.files) {
        const raw = Buffer.from(file.content); total += raw.byteLength;
        if (raw.byteLength > MAX_FILE || total > MAX_TOTAL || hash(raw) !== file.sha256 || files.has(path(file.path))) fail("snapshot");
        files.set(file.path, file.content);
      }
      if (new Set(value.absent).size !== value.absent.length || value.absent.some(relative => files.has(path(relative)))) fail("snapshot");
      const read = (relative: string, optional: boolean) => files.get(relative) ?? (optional && value.absent.includes(relative) ? null : fail("snapshot"));
      const team = parseTeamYamlContent(read(path(`teams/${retainedTeam}.yaml`), false)!);
      if (team.name !== retainedTeam) fail("snapshot");
      const mode = selectRogueOneMode(team, value.mode);
      assertSessionCapabilities(context.runtime, team, mode);
      closure(team, mode, value.repoKey, read);
      return new RogueOneConfig(value, Buffer.from(raw), () => {
        assertRepositoryIsolationResumeAvailable(id, context.runtime);
        if (readRecordedRuntimeSession(id, `session-id-${context.runtime}.txt`) !== session) fail("snapshot");
        const current = queryReadonlyDeploymentEvents(id, true).filter(event => event.event === "started");
        if (current.length !== 1 || !isDeepStrictEqual(current[0], start) || hash(retainedRead(join(dir, FILE), MAX_ARCHIVE)) !== hash(raw)) fail("snapshot");
        assertPolicy();
      });
    } catch (error) { return propagate(error, "snapshot"); }
  }
  continuation(request: DeployRequest): DeployRequest {
    return { ...request, ...this.snapshot.request, mode: this.snapshot.mode };
  }
  /** A continuation gets a new native start binding, not a rewritten original. */
  forDeployment(deploymentId: string): RogueOneConfig {
    if (!/^d-[a-f0-9]{6}$/.test(deploymentId)) return fail("snapshot");
    const snapshot = { ...this.snapshot, deploymentId };
    return new RogueOneConfig(snapshot, Buffer.from(JSON.stringify(snapshot)), this.current);
  }
  /** Absent-only persistence and verified projection. Interrupted/competing
   * writes are retained, never replaced. The start note is emitted only later. */
  materialize(deploymentId: string): string {
    try {
      this.assertCurrent();
      if (deploymentId !== this.snapshot.deploymentId) fail("snapshot");
      const dir = getDeployPaths(deploymentId).deployDir; directory(dir);
      const root = join(dir, "rogue-one-config");
      try { mkdirSync(root, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      directory(root);
      for (const file of this.snapshot.files) {
        let parent = root;
        for (const part of path(file.path).split("/").slice(0, -1)) {
          parent = join(parent, part);
          try { mkdirSync(parent, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
          directory(parent);
        }
        put(join(root, file.path), Buffer.from(file.content));
      }
      put(join(dir, FILE), this.raw);
      const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { fsyncSync(fd); } finally { closeSync(fd); }
      this.assertCurrent(); return root;
    } catch (error) { return propagate(error, "snapshot"); }
  }
}
