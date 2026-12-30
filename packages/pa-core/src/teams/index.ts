import { checkInstructionFile, TeamInstructionError } from "./team-instruction.js";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { getAgentTeamsDir, getPlatformHomeDir, getSkillsDir, getTeamsDir } from "../paths.js";
import { queryDeploymentStatuses } from "../registry/index.js";
import { parseTeamYaml, readTeamCandidate } from "../yaml-parser.js";
import type { Agent, DeployMode, TeamConfig } from "../types.js";

export interface TeamConfigSummary {
  name: string;
  description: string;
  model?: TeamConfig["model"];
  default_mode?: string;
  timeout?: number;
  agents: Array<Pick<Agent, "name" | "role" | "model">>;
  deploy_modes: Array<Pick<DeployMode, "id" | "label" | "phone_visible" | "mode_type" | "model" | "provider" | "timeout" | "solo" | "agents">>;
  filePath: string;
}

export interface AgentTeamWorkspace {
  name: string;
  path: string;
  folders: string[];
  inbox_count: number;
  ongoing_count: number;
  waiting_for_response_count: number;
}

export interface TeamRuntimeStatus {
  name: string;
  model: string;
  runningDeployments: string[];
}

export interface MissingTeamSkillReference {
  team: string;
  context: string;
  reference: string;
  resolvedPath: string;
  teamConfigPath: string;
  kind: "objective" | "instruction" | "global_doc" | "agent_skill" | "shared_skill";
}

export function listTeamConfigFiles(teamsDir = getTeamsDir()): string[] {
  if (!existsSync(teamsDir)) return [];
  return readdirSync(teamsDir)
    .filter((name) => name.endsWith(".yaml") && name !== "example.yaml")
    .map((name) => resolve(teamsDir, name))
    .filter((path) => statSync(path).isFile())
    .sort();
}

export function loadTeamConfig(team: string, teamsDir = getTeamsDir(), modelPolicy?: "tracked"): TeamConfig {
  return loadTeamCandidate(team, teamsDir, modelPolicy).select();
}

export class TeamNotFoundError extends Error {}

export function loadTeamCandidate(team: string, teamsDir = getTeamsDir(), modelPolicy?: "tracked") {
  const candidates = [resolve(teamsDir, `${team}.yaml`), ...listTeamConfigFiles(teamsDir)];
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    const candidate = readTeamCandidate(filePath, modelPolicy);
    if (candidate.config.name === team || filePath.endsWith(`/${team}.yaml`)) return { ...candidate, filePath };
  }
  throw new TeamNotFoundError(`Team not found: ${team}`);
}

export function listTeamConfigs(teamsDir = getTeamsDir()): TeamConfigSummary[] {
  const seen = new Set<string>();
  const teams: TeamConfigSummary[] = [];
  for (const filePath of listTeamConfigFiles(teamsDir)) {
    try {
      const config = parseTeamYaml(filePath);
      if (!config.name || seen.has(config.name)) continue;
      seen.add(config.name);
      teams.push({
        name: config.name,
        description: config.description ?? "",
        model: config.model,
        default_mode: config.default_mode,
        timeout: config.timeout,
        agents: config.agents.map((agent) => ({ name: agent.name, role: agent.role, model: agent.model })),
        deploy_modes: (config.deploy_modes ?? []).filter((mode) => mode.phone_visible !== false).map((mode) => ({ id: mode.id, label: mode.label, phone_visible: mode.phone_visible, mode_type: mode.mode_type, model: mode.model, provider: mode.provider, timeout: mode.timeout, solo: mode.solo, agents: mode.agents })),
        filePath,
      });
    } catch {
      // skip malformed team YAML
    }
  }
  return teams.sort((a, b) => a.name.localeCompare(b.name));
}

export function listAgentTeamWorkspaces(agentTeamsDir = getAgentTeamsDir()): AgentTeamWorkspace[] {
  if (!existsSync(agentTeamsDir)) return [];
  return readdirSync(agentTeamsDir)
    .filter((name) => !name.startsWith("."))
    .map((name) => workspaceFromDir(agentTeamsDir, name))
    .filter((workspace): workspace is AgentTeamWorkspace => !!workspace)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function getTeamModel(teamName: string, teamsDir = getTeamsDir()): string {
  try {
    return loadTeamConfig(teamName, teamsDir).model ?? "-";
  } catch {
    return "-";
  }
}

export function getRunningDeploymentsForTeam(teamName: string): string[] {
  return queryDeploymentStatuses()
    .filter((deployment) => deployment.team === teamName && deployment.status === "running" && (deployment.runtime === "codex" || !deployment.pid || isProcessAlive(deployment.pid)))
    .map((deployment) => deployment.deploy_id);
}

export function getTeamRuntimeStatus(teamName: string, teamsDir = getTeamsDir()): TeamRuntimeStatus {
  return { name: teamName, model: getTeamModel(teamName, teamsDir), runningDeployments: getRunningDeploymentsForTeam(teamName) };
}

export function validateTeamSkillReferences(teamsDir = getTeamsDir(), platformHomeDir = getPlatformHomeDir(), skillsDir = getSkillsDir(), selected?: ReturnType<typeof loadTeamCandidate>): MissingTeamSkillReference[] {
  const missing: MissingTeamSkillReference[] = [];
  for (const teamConfigPath of selected ? [selected.filePath] : listTeamConfigFiles(teamsDir)) {
    let candidate;
    try { candidate = selected ?? readTeamCandidate(teamConfigPath); }
    catch { continue; } // Preserve malformed YAML inventory behavior.
    const config = candidate.config;
    try {
      const { instruction } = candidate.select();
      if (instruction) checkInstructionFile(config.name, instruction, platformHomeDir);
    } catch (error) {
      if (!(error instanceof TeamInstructionError) || selected) throw error;
      missing.push({ team: error.team, context: "team instruction", kind: "instruction",
        reference: error.reference ?? "instruction", resolvedPath: error.reference ? resolve(platformHomeDir, error.reference) : "",
        teamConfigPath });
    }

    for (const reference of collectTeamFileReferences(config)) {
      const resolvedPath = resolve(platformHomeDir, reference.reference);
      if (!existsSync(resolvedPath)) {
        missing.push({
          team: config.name,
          context: reference.context,
          reference: reference.reference,
          resolvedPath,
          teamConfigPath,
          kind: reference.kind,
        });
      }
    }

    for (const reference of collectSharedSkillReferences(config)) {
      const resolvedPath = resolve(skillsDir, reference.reference, "SKILL.md");
      if (!existsSync(resolvedPath)) {
        missing.push({
          team: config.name,
          context: reference.context,
          reference: reference.reference,
          resolvedPath,
          teamConfigPath,
          kind: "shared_skill",
        });
      }
    }
  }
  return missing;
}

function workspaceFromDir(agentTeamsDir: string, name: string): AgentTeamWorkspace | undefined {
  const path = join(agentTeamsDir, name);
  try {
    if (!statSync(path).isDirectory()) return undefined;
    const folders = readdirSync(path).filter((entry) => statSync(join(path, entry)).isDirectory());
    return { name, path, folders, inbox_count: countFiles(join(path, "inbox")), ongoing_count: countFiles(join(path, "ongoing")), waiting_for_response_count: countFiles(join(path, "waiting-for-response")) };
  } catch {
    return undefined;
  }
}

function countFiles(path: string): number {
  if (!existsSync(path)) return 0;
  try {
    return readdirSync(path).filter((entry) => statSync(join(path, entry)).isFile()).length;
  } catch {
    return 0;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Existing agent skill names and explicit config-owned Markdown paths share
 * one content locator. Resource owners still validate membership and paths. */
export function agentSkillResource(skill: string): string {
  return skill.endsWith(".md") ? skill : `skills/global/${skill}/SKILL.md`;
}

function collectTeamFileReferences(teamConfig: TeamConfig): Array<{ context: string; reference: string; kind: MissingTeamSkillReference["kind"] }> {
  const refs: Array<{ context: string; reference: string; kind: MissingTeamSkillReference["kind"] }> = [];

  if (isManagedFileReference(teamConfig.objective)) refs.push({ context: "team objective", reference: teamConfig.objective, kind: "objective" });
  for (const [index, doc] of (teamConfig.global_docs ?? []).entries()) {
    if (isManagedFileReference(doc)) refs.push({ context: `team global_docs[${index}]`, reference: doc, kind: "global_doc" });
  }

  for (const agent of teamConfig.agents) {
    if (isManagedFileReference(agent.instruction)) refs.push({ context: `agent ${agent.name} instruction`, reference: agent.instruction, kind: "instruction" });
    if (isManagedFileReference(agent.skill)) refs.push({ context: `agent ${agent.name} skill`, reference: agent.skill, kind: "agent_skill" });
  }

  for (const mode of teamConfig.deploy_modes ?? []) {
    if (isManagedFileReference(mode.objective)) refs.push({ context: `mode ${mode.id} objective`, reference: mode.objective, kind: "objective" });
    for (const [index, doc] of (mode.global_docs ?? []).entries()) {
      if (isManagedFileReference(doc)) refs.push({ context: `mode ${mode.id} global_docs[${index}]`, reference: doc, kind: "global_doc" });
    }
    for (const [repoKey, guides] of Object.entries(mode.project_guides ?? {})) {
      for (const [index, guide] of guides.entries()) {
        refs.push({ context: `mode ${mode.id} project_guides.${repoKey}[${index}]`, reference: guide, kind: "global_doc" });
      }
    }
  }

  return refs;
}

function collectSharedSkillReferences(teamConfig: TeamConfig): Array<{ context: string; reference: string }> {
  const refs: Array<{ context: string; reference: string }> = [];
  for (const mode of teamConfig.deploy_modes ?? []) {
    for (const skill of mode.skills ?? []) {
      refs.push({ context: `mode ${mode.id} shared skill ${skill.name}`, reference: skill.name });
    }
  }
  return refs;
}

function isManagedFileReference(value: string | undefined): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\n")) return false;
  return trimmed.startsWith("skills/") || trimmed.startsWith("teams/") || trimmed.startsWith("docs/");
}
