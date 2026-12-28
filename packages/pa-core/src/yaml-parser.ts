import { teamInstructionPath } from "./teams/team-instruction.js";
import { readFileSync } from "node:fs";
import yaml from "js-yaml";
import { isDeployPlanningSeconds, parseDeployPlanningSeconds } from "./deploy/planning-budget.js";
import { isRuntimeCapabilityId } from "./deploy/runtime-profile.js";
import { generalModeConflict, SessionDeclarationError } from "./deploy/session-kind.js";
import { validateReadonlyDocumentConfig } from "./readonly-document-config.js";
import { READONLY_DOCUMENT_PROFILE, MODE_CAPABILITY_MAX_BYTES, MODE_CAPABILITY_PROFILE, ModeCapabilityError, parseModeCapabilityPolicy } from "./mode-capabilities.js";
import type { Agent, DeployMode, Hierarchy, HierarchyMember, RuntimeName, SkillEntry, TeamConfig } from "./types.js";

// Ported from PA yaml-parser.ts at frozen PA source on 2026-04-26; pa-platform owns future changes.

export function parseTeamYaml(filePath: string, modelPolicy?: "tracked"): TeamConfig {
  return readTeamCandidate(filePath, modelPolicy).select();
}

export function readTeamCandidate(filePath: string, modelPolicy?: "tracked") {
  return parseCandidate(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(filePath)), modelPolicy);
}

export function parseTeamYamlContent(content: string, modelPolicy?: "tracked"): TeamConfig {
  return parseCandidate(content, modelPolicy).select();
}

function parseCandidate(content: string, modelPolicy?: "tracked") {
  let loaded = yaml.load(content);
  // Keep retained YAML semantics unchanged. New policies use JSON-schema YAML:
  // no merge-key inheritance, tags constructing executable values or implicit dates.
  const initial = loaded === undefined ? {} : asRecord(loaded, "team config");
  const readonlyProfile = Array.isArray(initial["deploy_modes"]) && initial["deploy_modes"].some(mode => mode && typeof mode === "object" && "document_profile" in mode && mode.document_profile === READONLY_DOCUMENT_PROFILE);
  const policyPresent = Array.isArray(initial["deploy_modes"]) && initial["deploy_modes"].some(mode => mode && typeof mode === "object" && Object.hasOwn(mode, "capability_policy"));
  if (policyPresent || readonlyProfile) {
    if (Buffer.byteLength(content, "utf8") > MODE_CAPABILITY_MAX_BYTES || content.includes("\uFFFD")) throw new ModeCapabilityError("CAPABILITY_POLICY_INVALID");
    // Public v2 is a bounded tree, not a YAML object-identity/merge alias graph.
    // Check before either JSON serialization can expand repeated aliases.
    if (initial["name"] === "analyst" || readonlyProfile) assertPublicPolicyTree(initial);
    loaded = yaml.load(content, { schema: yaml.JSON_SCHEMA });
    // Reject merge-key policy injection rather than silently reverting to absence.
    if (JSON.stringify(loaded) !== JSON.stringify(initial)) throw new ModeCapabilityError("CAPABILITY_POLICY_INVALID");
  }
  const raw = loaded === undefined ? {} : asRecord(loaded, "team config");
  if (readonlyProfile) validateReadonlyDocumentConfig(raw);
  rejectRemovedRuntimeConfig(raw, "runtimes");
  const agents = ((raw["agents"] as Array<Record<string, unknown>> | undefined) ?? []).map<Agent>((agent) => ({
    name: String(agent["name"] ?? ""),
    role: String(agent["role"] ?? ""),
    instruction: agent["instruction"] as string | undefined,
    skill: agent["skill"] as string | undefined,
    model: agent["model"] as Agent["model"],
  }));

  const rawModes = raw["deploy_modes"] as Array<Record<string, unknown>> | undefined;
  const exact = exactTimeoutScalars(content, raw, rawModes, policyPresent || readonlyProfile);
  const deployModes = rawModes?.map<DeployMode>((mode, index) => {
    const modeRecord = asRecord(mode, `deploy_modes[${index}]`);
    rejectRemovedRuntimeConfig(modeRecord, `deploy_modes[${index}].runtimes`);
    if (!modelPolicy) validateFlatModePair(modeRecord, index);
    const session = parseSessionDeclaration(modeRecord, index);
    const publicPolicy = modeRecord["document_profile"] === READONLY_DOCUMENT_PROFILE || raw["name"] === "analyst" && modeRecord["id"] === "analyze" && modeRecord["document_profile"] === MODE_CAPABILITY_PROFILE;
    if (modeRecord["document_profile"] !== undefined && !publicPolicy && (!["pa-document-package/v1", "pa-document-workspace/v2", "pa-document-confirmation/v3", "pa-document-interactions/v4", MODE_CAPABILITY_PROFILE].includes(String(modeRecord["document_profile"])) || raw["name"] !== "requirements" || modeRecord["id"] !== "analyze")) {
      if (policyPresent) throw new ModeCapabilityError("CAPABILITY_PROFILE");
      throw new Error("document_profile requires requirements/analyze and an exact supported document profile");
    }
    const hasPolicy = Object.hasOwn(modeRecord, "capability_policy");
    if (hasPolicy && !publicPolicy && (raw["name"] !== "requirements" || modeRecord["id"] !== "analyze" || modeRecord["document_profile"] !== MODE_CAPABILITY_PROFILE)) throw new ModeCapabilityError("CAPABILITY_PROFILE");
    if ((modeRecord["document_profile"] === MODE_CAPABILITY_PROFILE || modeRecord["document_profile"] === READONLY_DOCUMENT_PROFILE) && !hasPolicy) throw new ModeCapabilityError("CAPABILITY_POLICY_INVALID");
    const policy = hasPolicy ? parseModeCapabilityPolicy(modeRecord["capability_policy"]) : undefined;
    const modelField = modelPolicy ? trackedString : optionalString;
    const provider = modelField(modeRecord["provider"]);
    const model = modelField(modeRecord["model"]);
    const skills = (modeRecord["skills"] as Array<Record<string, string>> | undefined)?.map<SkillEntry>((skill) => ({
      name: skill["name"],
      "inject-as": skill["inject-as"] as SkillEntry["inject-as"],
    }));
    return {
      id: String(modeRecord["id"] ?? ""),
      label: String(modeRecord["label"] ?? ""),
      phone_visible: modeRecord["phone_visible"] as boolean | undefined,
      objective: modeRecord["objective"] as string | undefined,
      agents: modeRecord["agents"] as string[] | undefined,
      skills,
      mode_type: modeRecord["mode_type"] as DeployMode["mode_type"],
      ...session,
      solo: modeRecord["solo"] as boolean | undefined,
      model,
      provider,
      ...runtimePreference(modeRecord, `deploy_modes[${index}]`, modelPolicy),
      timeout: planningTimeout(modeRecord["timeout"], exact?.deploy_modes?.[index]?.timeout),
      global_docs: modeRecord["global_docs"] as string[] | undefined,
      project_guides: parseProjectGuides(modeRecord["project_guides"], index),
      require_ticket: modeRecord["require_ticket"] as boolean | undefined,
      ...(modeRecord["document_profile"] === undefined ? {} : { document_profile: modeRecord["document_profile"] as DeployMode["document_profile"] }),
      ...(policy ? { capability_policy: policy } : {}),
    };
  });

  const hierarchy = parseHierarchy(raw["hierarchy"] as Record<string, unknown> | undefined);

  const config: TeamConfig = {
    name: String(raw["name"] ?? ""),
    description: String(raw["description"] ?? ""),
    context: raw["context"] as TeamConfig["context"],
    variables: raw["variables"] as Record<string, string> | undefined,
    agents,
    objective: String(raw["objective"] ?? ""),
    model: raw["model"] as TeamConfig["model"],
    ...runtimePreference(raw, "team", modelPolicy),
    default_mode: raw["default_mode"] as string | undefined,
    deploy_modes: deployModes,
    hierarchy,
    timeout: planningTimeout(raw["timeout"], exact?.timeout),
    global_docs: raw["global_docs"] as string[] | undefined,
    terse_mode: raw["terse_mode"] as boolean | undefined,
  };
  // Evaluate every existing policy before attributing the optional field.
  // Only the matching candidate can fail selection for its instruction.
  return { config, select(): TeamConfig {
    return Object.hasOwn(raw, "instruction")
      ? { ...config, instruction: teamInstructionPath(raw["instruction"], config.name) }
      : config;
  } };
}

// Keep the original YAML pass authoritative for structure, aliases and policy
// validation. A scoped second read distinguishes a rounded float from the same
// whole number without altering any other config field or rejecting unused budgets.
class RoundedTimeoutScalar extends Number {}
const yamlFloat = (yaml as typeof yaml & { types: { float: yaml.Type } }).types.float;
const exactFloat = new yaml.Type("tag:yaml.org,2002:float", {
  kind: "scalar",
  resolve: yamlFloat.resolve,
  construct(text: string) {
    const value: unknown = yamlFloat.construct(text);
    return isDeployPlanningSeconds(value) && parseDeployPlanningSeconds(text.replace(/_/g, "")) !== value
      ? new RoundedTimeoutScalar(value) : value;
  },
});
const preciseSchemas = [yaml.DEFAULT_SCHEMA, yaml.JSON_SCHEMA].map(schema => schema.extend({ implicit: [exactFloat] }));

function exactTimeoutScalars(content: string, raw: Record<string, unknown>, modes: Array<Record<string, unknown>> | undefined, jsonSchema: boolean) {
  if (!isDeployPlanningSeconds(raw.timeout) && !(Array.isArray(modes) && modes.some(mode => isDeployPlanningSeconds(mode?.timeout)))) return undefined;
  return yaml.load(content, { schema: preciseSchemas[Number(jsonSchema)] }) as { timeout?: unknown; deploy_modes?: Array<{ timeout?: unknown }> };
}

function planningTimeout(value: unknown, exact: unknown): number | undefined {
  return exact instanceof RoundedTimeoutScalar ? NaN : value as number | undefined;
}

function assertPublicPolicyTree(root: unknown): void {
  const pending = [{ value: root, depth: 0 }], seen = new WeakSet<object>();
  let count = 0;
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (++count > 4096 || depth > 32) throw new ModeCapabilityError("CAPABILITY_POLICY_INVALID");
    if (value && typeof value === "object") {
      if (seen.has(value)) throw new ModeCapabilityError("CAPABILITY_POLICY_INVALID");
      seen.add(value);
      for (const child of Object.values(value)) pending.push({ value: child, depth: depth + 1 });
    }
  }
}

function rejectRemovedRuntimeConfig(raw: Record<string, unknown>, path: string): void {
  if (Object.prototype.hasOwnProperty.call(raw, "runtimes")) {
    throw new Error(`${path} is no longer supported; configure flat deploy_modes[].provider and deploy_modes[].model instead.`);
  }
}

/** Flat per-runtime preference keys: `runtime` and `claudecode_model`. Absent keys stay absent. */
function runtimePreference(raw: Record<string, unknown>, path: string, modelPolicy?: "tracked"): Pick<TeamConfig, "runtime" | "pi_model" | "codex_model" | "agy_model" | "agy_reasoning_effort" | "claudecode_model" | "reasoning_effort"> {
  const result: ReturnType<typeof runtimePreference> = {};
  if (Object.hasOwn(raw, "runtime")) {
    if (raw["runtime"] !== "pi" && raw["runtime"] !== "claudecode") throw new Error(`${path}.runtime must be pi or claudecode`);
    result.runtime = raw["runtime"];
  }
  if (modelPolicy) {
    // Selection happens after team/mode lookup. Keep invalid present values
    // distinct from absent; only the winning runtime and scope are validated.
    if (Object.hasOwn(raw, "agy_model")) result.agy_model = trackedString(raw.agy_model);
    if (Object.hasOwn(raw, "agy_reasoning_effort")) result.agy_reasoning_effort = trackedString(raw.agy_reasoning_effort);
    result.codex_model = trackedString(raw.codex_model);
    result.pi_model = trackedString(raw.pi_model);
    result.claudecode_model = trackedString(raw.claudecode_model);
    if (Object.hasOwn(raw, "reasoning_effort")) result.reasoning_effort = trackedString(raw.reasoning_effort);
    return result;
  }
  if (Object.hasOwn(raw, "claudecode_model")) {
    const model = raw["claudecode_model"];
    if (typeof model !== "string" || model.trim() === "" || /\s/.test(model)) throw new Error(`${path}.claudecode_model must be a non-empty model name without spaces`);
    result.claudecode_model = model;
  }
  return result;
}

function parseSessionDeclaration(mode: Record<string, unknown>, index: number): Pick<DeployMode, "session_kind" | "requires"> {
  const path = `deploy_modes[${index}]`;
  const result: Pick<DeployMode, "session_kind" | "requires"> = {};
  const kind = mode.session_kind;
  if (Object.hasOwn(mode, "session_kind")) {
    if (kind !== "general" && kind !== "managed") {
      const shown = typeof kind === "string" && /^[a-z]{1,16}$/.test(kind) ? ` (${kind})` : "";
      throw new SessionDeclarationError(`${path}.session_kind has an invalid value${shown}; expected general or managed`);
    }
    if (kind === "general") {
      const conflict = generalModeConflict(mode);
      if (conflict) throw new SessionDeclarationError(`${path}: ${conflict}`);
    }
    result.session_kind = kind;
  }
  if (Object.hasOwn(mode, "requires")) {
    if (!Array.isArray(mode.requires)) throw new SessionDeclarationError(`${path}.requires must be a list of runtime capability IDs`);
    const parsed: NonNullable<DeployMode["requires"]> = [];
    for (const value of mode.requires) {
      if (!isRuntimeCapabilityId(value)) {
        const shown = typeof value === "string" && /^RC-[A-Z]{1,16}$/.test(value) ? ` (${value})` : "";
        throw new SessionDeclarationError(`${path}.requires contains an unknown capability ID${shown}`);
      }
      if (!parsed.includes(value)) parsed.push(value);
    }
    result.requires = parsed;
  }
  return result;
}

function validateFlatModePair(mode: Record<string, unknown>, index: number): void {
  const basePath = `deploy_modes[${index}]`;
  const hasProvider = Object.prototype.hasOwnProperty.call(mode, "provider");
  const hasModel = Object.prototype.hasOwnProperty.call(mode, "model");
  const provider = mode["provider"];
  const model = mode["model"];
  if (hasProvider && (typeof provider !== "string" || provider.trim() === "")) throw new Error(`${basePath}.provider must be a non-empty string`);
  if (hasModel && (typeof model !== "string" || model.trim() === "")) throw new Error(`${basePath}.model must be a non-empty string`);
  if (hasProvider !== hasModel) {
    const missingPath = hasProvider ? `${basePath}.model` : `${basePath}.provider`;
    throw new Error(`${missingPath} is required when configuring a deploy mode pair; deploy_modes[].provider and deploy_modes[].model must both be present or both be absent.`);
  }
}

function trackedString(value: unknown): string | undefined {
  return value === undefined || typeof value === "string" ? value : "";
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function parseProjectGuides(value: unknown, index: number): DeployMode["project_guides"] {
  if (value === undefined) return undefined;
  const guides = asRecord(value, `deploy_modes[${index}].project_guides`);
  const parsed: Record<string, string[]> = {};
  for (const [repoKey, paths] of Object.entries(guides)) {
    if (!repoKey.trim() || !Array.isArray(paths) || paths.some((path) => typeof path !== "string" || path.trim() === "")) {
      throw new Error(`deploy_modes[${index}].project_guides.${repoKey || "<empty>"} must be an array of non-empty paths`);
    }
    parsed[repoKey] = paths.map((path) => (path as string).trim());
  }
  return parsed;
}

function parseHierarchy(raw: Record<string, unknown> | undefined): Hierarchy | undefined {
  if (!raw) return undefined;
  const parseMember = (member: Record<string, unknown>): HierarchyMember => ({
    role: member["role"] as string | undefined,
    participates_in: member["participates_in"] as HierarchyMember["participates_in"],
  });
  const teamManager = raw["team-manager"] as Record<string, unknown> | undefined;
  const agents = raw["agents"] as Array<Record<string, unknown>> | undefined;
  return {
    ...(teamManager ? { "team-manager": parseMember(teamManager) } : {}),
    ...(agents ? { agents: agents.map((agent) => ({ name: String(agent["name"] ?? ""), ...parseMember(agent) })) } : {}),
  };
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${path} must be a mapping`);
  return value as Record<string, unknown>;
}
