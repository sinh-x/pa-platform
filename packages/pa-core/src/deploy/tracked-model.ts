// Tracked run only. These preferences must not feed managed deploy or runtime dispatch.
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import yaml from "js-yaml";
import { expandHome, getUserConfigPath } from "../paths.js";
import type { DeployMode, RuntimeName, TrackedRuntimeName, TeamConfig } from "../types.js";
import { trackedNativeOptions } from "./tracked-native-options.js";

type Mapping = Record<string, unknown>;
type Intent = { provider?: string; model?: string };
type ModelSource = "PA --model" | "PA --provider" | "native --model" | "native selector" | "mode" | "team"
  | "local defaults" | "external defaults" | "Codex default" | "native default";
export class ModelChoiceError extends Error {
  constructor(reason: string, readonly correction: string) { super(reason); }
}
function invalid(): never {
  throw new ModelChoiceError("the selected model configuration is incomplete or invalid", "Check the selected runtime's model group and alias mappings");
}
function mapping(value: unknown): Mapping {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) invalid();
  return value as Mapping;
}
function field(obj: unknown, key: string): unknown {
  if (obj === undefined) return undefined;
  const map = mapping(obj);
  return Object.hasOwn(map, key) ? map[key] : undefined;
}
function token(value: unknown, kind: "name" | "model"): string {
  const pattern = kind === "name" ? /[^A-Za-z0-9._-]/ : /[^A-Za-z0-9._/:\[\]-]/;
  if (typeof value !== "string" || value.length > 128 || !/^[A-Za-z0-9]/.test(value) || pattern.test(value)) invalid();
  return value;
}
function read(path: string): Mapping {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 1024 * 1024) invalid();
    return mapping(yaml.load(readFileSync(path, "utf8")) ?? {});
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new ModelChoiceError("the selected PA configuration could not be read as YAML", "Check the selected config.yaml file");
  }
}
export function trackedModelConfig() {
  const local = read(getUserConfigPath());
  const root = process.env.PA_PLATFORM_HOME || local.config_dir;
  if (root !== undefined && typeof root !== "string") invalid();
  return { local, external: root ? read(resolve(expandHome(root), "config.yaml")) : {} };
}
type Config = ReturnType<typeof trackedModelConfig>;
export function trackedPairDefaults(config: Config, runtime: TrackedRuntimeName | "agy") {
  const setting = (key: string) => {
    const local = field(config.local.defaults, key);
    return local !== undefined ? local : field(config.external.defaults, key);
  };
  const required = setting("require_tracked_pair");
  if (required !== undefined && typeof required !== "boolean") {
    throw new ModelChoiceError("the tracked pair policy is invalid", "Set defaults.require_tracked_pair to true or false in config.yaml");
  }
  return { required: required === true, effort: setting(`${runtime}_reasoning_effort`) };
}
export function agyModelDefault(config: Config): unknown {
  const local = field(config.local.defaults, "agy_model");
  return local !== undefined ? local : field(config.external.defaults, "agy_model");
}
function group(config: Config, section: string, runtime: TrackedRuntimeName) {
  const local = field(config.local[section], runtime);
  return local !== undefined ? local : field(config.external[section], runtime);
}
interface Alias { provider: string; name: string; model: string }
function catalog(config: Config, runtime: TrackedRuntimeName): Alias[] {
  const value = group(config, "model_aliases", runtime);
  const entries: Alias[] = [];
  if (value === undefined) return entries;
  for (const [provider, aliases] of Object.entries(mapping(value))) {
    token(provider, "name");
    if (runtime === "claudecode" && provider !== "anthropic") invalid();
    for (const [name, model] of Object.entries(mapping(aliases))) {
      token(name, "name");
      if (`${provider}/${name}`.length > 128 || entries.length >= 256) invalid();
      entries.push({ provider, name, model: token(model, "model") });
    }
  }
  return entries;
}
export function modelCandidates(config: Config, runtime: TrackedRuntimeName, provider?: string) {
  const all = catalog(config, runtime);
  return all.filter(a => !provider || a.provider === provider).map(a => {
    const qualify = !provider && all.some(b => b.name === a.name && b.provider !== a.provider);
    return `${qualify ? a.provider + "/" : ""}${a.name}\t${a.provider}: ${a.model}`;
  });
}
function qualified(model: string): { provider?: string; model: string } {
  const slash = model.indexOf("/");
  return slash < 0 ? { model } : { provider: token(model.slice(0, slash), "name"), model: token(model.slice(slash + 1), "model") };
}
function explicit(config: Config, runtime: TrackedRuntimeName, model: string, provider?: string): Intent {
  const choice = qualified(token(model, "model"));
  if ((provider && choice.provider && choice.provider !== provider) || (runtime === "claudecode" && choice.provider && choice.provider !== "anthropic")) {
    throw new ModelChoiceError("the model names a different provider", "Select a model from the intended provider");
  }
  const selected = provider ?? choice.provider;
  const named = catalog(config, runtime).filter(a => a.name === choice.model);
  const matches = named.filter(a => !selected || a.provider === selected);
  if (matches.length > 1) throw new ModelChoiceError("more than one provider has that model alias", "Use --model provider/alias to name the intended provider");
  if (named.length && !matches.length) throw new ModelChoiceError("the selected provider has no such alias", "Use an alias configured for that provider or pass a native selector after --");
  const match = matches[0];
  if (runtime === "codex" && !match) return { model };
  return { model: match?.model ?? choice.model, ...(runtime === "pi" ? { provider: match?.provider ?? selected } : {}) };
}
function nativeSelector(runtime: RuntimeName, args: readonly string[]) {
  const options = trackedNativeOptions(runtime, args);
  return options.has("--model") || runtime === "pi" && (options.has("--provider") || options.has("--models"));
}
function scoped(runtime: RuntimeName, scope?: TeamConfig | DeployMode): Intent | undefined {
  if (!scope) return;
  if (runtime === "claudecode") {
    if (scope.claudecode_model !== undefined) return claudeModel(scope.claudecode_model);
  } else if (scope.pi_model !== undefined) {
    return piModel(scope.pi_model);
  } else if ("id" in scope && (scope.provider !== undefined || scope.model !== undefined)) {
    const provider = token(scope.provider, "name");
    const native = provider === "openai" ? "openai-codex" : provider;
    const pair = qualified(token(scope.model, "model"));
    if (pair.provider && pair.provider !== provider && pair.provider !== native) invalid();
    return { provider: native, model: pair.model };
  }
}
function piModel(value: unknown): Intent {
  const pair = qualified(token(value, "model"));
  if (!pair.provider) invalid();
  return pair;
}
function claudeModel(value: unknown): Intent {
  const pair = qualified(token(value, "model"));
  if (pair.provider && pair.provider !== "anthropic") invalid();
  return { model: pair.model };
}
export function resolveTrackedModel(runtime: TrackedRuntimeName, request: Intent & { nativeModel?: string; passthrough: readonly string[] }, team?: TeamConfig, mode?: DeployMode, config = trackedModelConfig()): Intent & { source: ModelSource; nativeSelector?: true } {
  if (runtime === "codex") {
    if (request.provider !== undefined) invalid();
    if (request.nativeModel) return { model: token(request.nativeModel, "model"), source: "native --model" };
    if (request.model !== undefined) {
      const selected = explicit(config, runtime, request.model);
      return { ...selected, source: "PA --model" };
    }
    if (mode?.codex_model !== undefined) return { model: token(mode.codex_model, "model"), source: "mode" };
    if (team?.codex_model !== undefined) return { model: token(team.codex_model, "model"), source: "team" };
    for (const [source, layer] of [["local defaults", config.local], ["external defaults", config.external]] as const) {
      const value = field(layer.defaults, "codex_model");
      if (value !== undefined) return { model: token(value, "model"), source };
    }
    return { source: "Codex default" };
  }
  if (nativeSelector(runtime, request.passthrough)) {
    if (request.model || request.provider) throw new ModelChoiceError("both PA and native options select the model", "Keep the model selection on one side of --");
    return { nativeSelector: true, source: "native selector" };
  }
  if (request.provider !== undefined) token(request.provider, "name");
  if (request.model !== undefined) return { ...explicit(config, runtime, request.model, request.provider), source: "PA --model" };
  if (request.provider !== undefined) return { provider: request.provider, source: "PA --provider" };
  for (const [source, scope] of [["mode", mode], ["team", team]] as const) {
    const preference = scoped(runtime, scope);
    if (preference) return { ...preference, source };
  }
  for (const [source, layer] of [["local defaults", config.local], ["external defaults", config.external]] as const) {
    const value = field(layer.defaults, `${runtime}_model`);
    if (value !== undefined) return { ...(runtime === "pi" ? piModel(value) : claudeModel(value)), source };
    const legacy = field(layer.defaults, runtime);
    if (legacy === undefined) continue;
    const model = field(legacy, "model");
    if (runtime === "claudecode") return { ...claudeModel(model), source };
    const provider = token(field(legacy, "provider"), "name");
    const pair = qualified(token(model, "model"));
    if (pair.provider && pair.provider !== provider) invalid();
    return { provider, model: pair.model, source };
  }
  return { source: "native default" };
}
