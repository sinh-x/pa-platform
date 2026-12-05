import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import yaml from "js-yaml";
import { assertSupportedRuntime } from "./deploy/runtime-config.js";
import { expandHome, getConfigDir, getDataDir, getPlatformHomeDir, getSkillsDir, getTeamsDir, getUserConfigPath } from "./paths.js";
import type { PlatformConfig, ProviderDefaults, RepoConfig } from "./types.js";

export interface RawRepoConfig extends RepoConfig {
  main_branch?: string;
  develop_branch?: string;
  feature_branch_pattern?: string;
  evidenceWorkspace?: unknown;
}

interface RawConfig {
  config_dir?: string;
  data_dir?: string;
  teams_dir?: string;
  skills_dir?: string;
  defaults?: PlatformConfig["defaults"];
  provider_defaults?: ProviderDefaults;
  repos?: Record<string, RawRepoConfig>;
}

function mergeProviderDefaults(base: ProviderDefaults | undefined, override: ProviderDefaults | undefined): ProviderDefaults | undefined {
  if (!base && !override) return undefined;
  if (!base) return override;
  if (!override) return base;
  return {
    default_provider: override.default_provider ?? base.default_provider,
    default_model: override.default_model ?? base.default_model,
    providers: { ...base.providers, ...override.providers },
  };
}

export type OptionalConfigReader = (path: string) => string | undefined;
export const readOptionalConfig: OptionalConfigReader = path => existsSync(path) ? readFileSync(path, "utf-8") : undefined;

export function loadConfig(configPath = getUserConfigPath(), read = readOptionalConfig, observeRepos?: (raw: unknown) => void): PlatformConfig {
  const input = read(configPath);
  const raw = input === undefined ? {} : (yaml.load(input) as RawConfig | undefined) ?? {};
  if (Object.hasOwn(raw, "repos")) observeRepos?.(raw.repos);

  if (raw.defaults && Object.hasOwn(raw.defaults, "runtime")) assertSupportedRuntime(raw.defaults.runtime);

  const homeDir = process.env["PA_PLATFORM_HOME"] ? expandHome(process.env["PA_PLATFORM_HOME"]) : raw.config_dir ? expandHome(raw.config_dir) : getPlatformHomeDir();
  const teamsDir = process.env["PA_PLATFORM_TEAMS"] ? expandHome(process.env["PA_PLATFORM_TEAMS"]) : raw.teams_dir ? expandHome(raw.teams_dir) : raw.config_dir ? resolve(homeDir, "teams") : getTeamsDir();
  const skillsDir = process.env["PA_PLATFORM_SKILLS"] ? expandHome(process.env["PA_PLATFORM_SKILLS"]) : raw.skills_dir ? expandHome(raw.skills_dir) : raw.config_dir ? resolve(homeDir, "skills/global") : getSkillsDir();

  // Merge provider_defaults from the external config repo (config_dir) if present,
  // so that provider credentials stored in the external repo
  // flow through to all adapters. The main config overrides the external config.
  let externalProviderDefaults: ProviderDefaults | undefined;
  let externalRepos: Record<string, RepoConfig> | undefined;
  if (raw.config_dir) {
    const externalConfigPath = resolve(homeDir, "config.yaml");
    const externalInput = read(externalConfigPath);
    if (externalInput !== undefined) {
      const externalRaw = yaml.load(externalInput) as RawConfig | undefined;
      if (externalRaw && Object.hasOwn(externalRaw, "repos")) observeRepos?.(externalRaw.repos);
      externalProviderDefaults = externalRaw?.provider_defaults;
      externalRepos = externalRaw?.repos;
    }
  }

  return {
    configDir: process.env["PA_PLATFORM_CONFIG"] ?? getConfigDir(),
    dataDir: process.env["PA_PLATFORM_DATA"] ?? raw.data_dir ?? getDataDir(),
    homeDir,
    teamsDir,
    skillsDir,
    repos: Object.fromEntries(Object.entries({ ...externalRepos, ...raw.repos }).map(([key, repo]) => [key, normalizeRepoConfig(repo)])),
    provider_defaults: mergeProviderDefaults(externalProviderDefaults, raw.provider_defaults),
    defaults: raw.defaults,
  };
}

export function normalizeRepoConfig(repo: RawRepoConfig): RepoConfig {
  // The named workspace consumer validates tracked assignments separately.
  const { main_branch, develop_branch, feature_branch_pattern, evidenceWorkspace: _workspace, ...canonical } = repo;
  const mainBranch = repo.mainBranch ?? main_branch;
  const developBranch = repo.developBranch ?? develop_branch;
  // Preserve invalid present policy for the admitting owner to reject; only
  // omission selects an alias/default, never a null canonical value.
  const featureBranchPattern = repo.featureBranchPattern !== undefined ? repo.featureBranchPattern : feature_branch_pattern;
  return {
    ...canonical,
    path: expandHome(repo.path),
    ...(mainBranch === undefined ? {} : { mainBranch }),
    ...(developBranch === undefined ? {} : { developBranch }),
    ...(featureBranchPattern === undefined ? {} : { featureBranchPattern }),
  };
}
