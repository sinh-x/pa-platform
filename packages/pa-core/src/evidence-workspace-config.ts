import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import yaml from "js-yaml";
import { expandHome, getUserConfigPath } from "./paths.js";
import { loadReposYaml, type RepoEntry } from "./repos.js";
import { CommittedConfigSource } from "./selected-config-source.js";
import { readReviewEvidenceFile } from "./validation/review-contract.js";

const MAX_CONFIG = 1024 * 1024;
const MAX_WORKSPACES = 64;
const workspaceId = /^[a-z][a-z0-9-]{0,63}$/;
const reserved = ["evidence_workspaces", "evidence_workspace_root", "evidenceWorkspace"];

export class WorkspaceConfigError extends Error {
  constructor(readonly reason: "configuration" | "root-missing" | "registry-mismatch") { super(reason); }
}
const invalid = (): never => { throw new WorkspaceConfigError("configuration"); };
type Mapping = Record<string, unknown>;
function mapping(value: unknown): Mapping {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype || Object.hasOwn(value, "<<")) return invalid();
  return value as Mapping;
}
function parse(raw: Uint8Array | null): Mapping {
  if (!raw) return {};
  if (raw.length > MAX_CONFIG) return invalid();
  // CORE_SCHEMA does not apply YAML merge keys; reject them in every mapping
  // used by this projection rather than letting the registry see other values.
  const value: unknown = yaml.load(new TextDecoder("utf-8", { fatal: true }).decode(raw), { schema: yaml.CORE_SCHEMA });
  return value === undefined ? {} : mapping(value);
}
export function isExactWorkspacePath(path: unknown): path is string {
  return typeof path === "string" && path.length <= 4096 && path !== "/" && isAbsolute(path) && resolve(path) === path
    && !/[\\\p{Cc}\p{Cf}]/u.test(path);
}
function readLocator(value: unknown): string {
  if (typeof value !== "string" || value.length > 512) return invalid();
  const parts = value.split("/");
  if (parts.length > 16 || parts.some(part => !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(part) || part.endsWith("."))) return invalid();
  return value;
}

export interface WorkspaceAssignment { readonly id: string; readonly repoRoot: string }
export interface WorkspaceConfig {
  readonly root: string | undefined;
  /** Legacy locators only; never project absolute paths into the locator check. */
  readonly workspaces: ReadonlyMap<string, string>;
  readonly absoluteWorkspaces: ReadonlyMap<string, string>;
  readonly assignments: ReadonlyMap<string, WorkspaceAssignment>;
}

/** Feature-specific projection. No workspace fields are added to registry output,
 * and the operator need not replace any repository entry to supply the root. */
export function parseWorkspaceConfig(tracked: Uint8Array | null, local: Uint8Array | null, effective: Record<string, RepoEntry>): WorkspaceConfig {
  try {
    const central = parse(tracked), operator = parse(local);
    if (reserved.some(key => key !== "evidence_workspaces" && Object.hasOwn(central, key)) ||
        reserved.some(key => key !== "evidence_workspace_root" && Object.hasOwn(operator, key))) return invalid();
    const root = operator.evidence_workspace_root;
    if (Object.hasOwn(operator, "evidence_workspace_root") && !isExactWorkspacePath(root)) return invalid();
    if (Object.hasOwn(operator, "repos")) for (const row of Object.values(mapping(operator.repos))) {
      if (reserved.some(key => Object.hasOwn(mapping(row), key))) return invalid();
    }
    const workspaces = new Map<string, string>();
    const absoluteWorkspaces = new Map<string, string>();
    if (Object.hasOwn(central, "evidence_workspaces")) {
      const definitions = Object.entries(mapping(central.evidence_workspaces));
      if (definitions.length > MAX_WORKSPACES) return invalid();
      for (const [id, value] of definitions) {
        const row = mapping(value);
        if (!workspaceId.test(id) || Object.keys(row).length !== 1) return invalid();
        if (Object.hasOwn(row, "locator")) workspaces.set(id, readLocator(row.locator));
        else if (Object.hasOwn(row, "path") && isExactWorkspacePath(row.path)) absoluteWorkspaces.set(id, row.path);
        else return invalid();
      }
    }
    const assignments = new Map<string, WorkspaceAssignment>();
    if (Object.hasOwn(central, "repos")) for (const [key, value] of Object.entries(mapping(central.repos))) {
      const repo = mapping(value);
      if (reserved.some(field => field !== "evidenceWorkspace" && Object.hasOwn(repo, field))) return invalid();
      if (!Object.hasOwn(repo, "evidenceWorkspace")) continue;
      const id = repo.evidenceWorkspace;
      if (typeof id !== "string" || !(workspaces.has(id) || absoluteWorkspaces.has(id)) || typeof repo.path !== "string") return invalid();
      const repoRoot = expandHome(repo.path);
      if (!isExactWorkspacePath(repoRoot) || !Object.hasOwn(effective, key) || effective[key]?.path !== repoRoot ||
          Object.entries(effective).some(([other, entry]) => other !== key && entry.path === repoRoot)) throw new WorkspaceConfigError("registry-mismatch");
      assignments.set(key, Object.freeze({ id, repoRoot }));
    }
    return { root: typeof root === "string" ? root : undefined, workspaces, absoluteWorkspaces, assignments };
  } catch (error) { if (error instanceof WorkspaceConfigError) throw error; return invalid(); }
}

function readOperatorConfig(path: string): Uint8Array | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0) return invalid();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return readReviewEvidenceFile(path, MAX_CONFIG, "evidence workspace operator configuration");
}
const hash = (raw: Uint8Array | null) => raw ? createHash("sha256").update(raw).digest("hex") : null;

/** Do not fall back to live/untracked YAML if selected tracked evidence is unavailable. */
export function observeWorkspaceConfig() {
  try {
    const path = getUserConfigPath();
    const local = readOperatorConfig(path);
    const selected = CommittedConfigSource.selected();
    if (selected.root === resolve(path, "..")) return invalid();
    const tracked = selected.read("config.yaml", true);
    const effective = loadReposYaml();
    const config = parseWorkspaceConfig(tracked, local, effective);
    selected.assertCurrent();
    if (hash(local) !== hash(readOperatorConfig(path))) return invalid();
    return { ...config, effective, stamp: JSON.stringify([selected.root, selected.revision, hash(tracked), path, hash(local), effective]) };
  } catch (error) { if (error instanceof WorkspaceConfigError) throw error; return invalid(); }
}
