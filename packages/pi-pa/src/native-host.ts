import { constants, accessSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { auditPiValueFromEnvironment } from "./diagnostics.js";
import { resolveSelectedPiLaunch, selectedPiEnvironment, selectedPiLaunchError, type SelectedPiLaunch } from "./selected-pi-launch.js";

export const PI_REGISTRY_ADDON_ENV = "PA_PI_SQLITE_NATIVE_BINDING";
export const REGISTRY_NATIVE_BINDING_ENV = "PA_SQLITE_NATIVE_BINDING";
export const REQUIRE_PI_REGISTRY_ADDON_ENV = "PA_REQUIRE_PI_SQLITE_NATIVE_BINDING";
const HOST_PROBE_TIMEOUT_MS = 10_000;
const HOST_DIAGNOSTIC_MAX = 2_000;
const WRAPPER_MAX_BYTES = 64 * 1024;

export interface PiNativeHostEvidence {
  nodePath: string;
  node: string;
  modules: string;
  v8: string;
  addonPath: string;
  registryQuery: "PRAGMA user_version";
  close: "explicit";
}

export interface PiManagedToolSmokeEvidence {
  nodePath: string;
  node: string;
  modules: string;
  tools: Array<{ name: string; status: "passed" }>;
  extension: {
    factories: string[];
    commands: string[];
    shortcuts: string[];
    handlers: string[];
    guards: { destructiveCommand: "passed"; sensitivePath: "passed" };
    outputBounds: { maxBytes: number; maxLines: number; status: "passed" };
    todo: { registrations: 1; add: "passed"; list: "passed"; activeBranchRestore: "passed" };
  };
}

export function piRegistryEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const addonPath = env[PI_REGISTRY_ADDON_ENV]?.trim();
  return addonPath ? { ...env, [REGISTRY_NATIVE_BINDING_ENV]: addonPath } : env;
}

export function configurePiRegistryBinding(env: NodeJS.ProcessEnv = process.env): void {
  const addonPath = env[PI_REGISTRY_ADDON_ENV]?.trim();
  if (addonPath) env[REGISTRY_NATIVE_BINDING_ENV] = addonPath;
}

export function probePiNativeRegistryAddon(
  env: NodeJS.ProcessEnv = process.env,
  secretValues: string[] = [],
): PiNativeHostEvidence | undefined {
  const selected = resolveSelectedPiLaunch();
  const addonPath = selected?.addonFile ?? env[PI_REGISTRY_ADDON_ENV]?.trim();
  const required = selected !== undefined || env[REQUIRE_PI_REGISTRY_ADDON_ENV] === "1";
  if (!addonPath) {
    if (!required) return undefined;
    throw nativeLoadError("Pi registry addon path is not configured", env, secretValues);
  }
  if (!existsSync(addonPath)) throw nativeLoadError(`Pi registry addon is missing: ${addonPath}`, env, secretValues);

  const nodePath = selected?.nodeFile ?? resolveHostOrThrow(env, secretValues);
  const result = runPiHost(nodePath, ["native", addonPath], env, selected);
  if (result.status !== 0) {
    const failure = nativeLoadError(result.stderr || result.error?.message || result.stdout || "Pi host rejected the registry addon", env, secretValues);
    throw selected ? selectedPiLaunchError("incompatible") : failure;
  }
  const evidence = parseJsonLine<Omit<PiNativeHostEvidence, "nodePath">>(result.stdout, "native-load: Pi host returned malformed addon evidence");
  if (selected && (evidence.node !== `v${selected.nodeVersion}` || evidence.addonPath !== selected.addonFile)) throw selectedPiLaunchError("incompatible");
  return { nodePath, ...evidence };
}

export function runPiManagedToolSmoke(env: NodeJS.ProcessEnv = process.env): PiManagedToolSmokeEvidence {
  const selected = resolveSelectedPiLaunch();
  const addonPath = selected?.addonFile ?? env[PI_REGISTRY_ADDON_ENV]?.trim();
  if (!addonPath) throw nativeLoadError("Pi registry addon path is not configured", env, []);
  if (!existsSync(addonPath)) throw nativeLoadError(`Pi registry addon is missing: ${addonPath}`, env, []);
  const nodePath = selected?.nodeFile ?? resolveHostOrThrow(env, []);
  const result = runPiHost(nodePath, ["tools", addonPath], env, selected);
  if (result.status !== 0) {
    const failure = nativeLoadError(result.stderr || result.error?.message || result.stdout || "managed tool smoke failed", env, []);
    throw selected ? selectedPiLaunchError("incompatible") : failure;
  }
  const evidence = parseJsonLine<Omit<PiManagedToolSmokeEvidence, "nodePath">>(result.stdout, "native-load: Pi host returned malformed tool smoke evidence");
  if (selected && evidence.node !== `v${selected.nodeVersion}`) throw selectedPiLaunchError("incompatible");
  return { nodePath, ...evidence };
}

export function resolvePiNodeHost(env: NodeJS.ProcessEnv = process.env): string {
  const selected = resolveSelectedPiLaunch();
  if (selected) return selected.nodeFile;
  let current = realpathSync(resolveExternalCommand("pi", env));
  for (let depth = 0; depth < 6; depth += 1) {
    const body = readBoundedWrapper(current);
    const targets = [...body.matchAll(/"([^"\n]+\/bin\/(?:node|\.pi-wrapped))"/g)].map((match) => match[1]!);
    const target = targets.at(-1);
    if (target) {
      if (target.endsWith("/bin/node")) return realpathSync(target);
      current = realpathSync(target);
      continue;
    }
    const shebangNode = resolveShebangNode(body, env);
    if (shebangNode) return realpathSync(shebangNode);
    break;
  }
  throw new Error(`native-load: Could not resolve the Pi Node host from ${current}`);
}

function resolveHostOrThrow(env: NodeJS.ProcessEnv, secretValues: string[]): string {
  try {
    return resolvePiNodeHost(env);
  } catch (error) {
    throw nativeLoadError(error instanceof Error ? error.message : String(error), env, secretValues);
  }
}

function runPiHost(nodePath: string, args: string[], env: NodeJS.ProcessEnv, selected?: SelectedPiLaunch): SpawnSyncReturns<string> {
  const scriptPath = fileURLToPath(new URL("pi-host-smoke.js", import.meta.url));
  // These are dedicated Node/ABI probes, not a Pi launch or a reader grant.
  // The coordinator has its own Node 22 registry binding; use the Pi addon in this child.
  const environment = selected
    ? selectedPiEnvironment(selected, { ...env, [REGISTRY_NATIVE_BINDING_ENV]: env[PI_REGISTRY_ADDON_ENV] })
    : piRegistryEnvironment(env);
  return spawnSync(nodePath, [scriptPath, ...args], {
    encoding: "utf8",
    env: environment,
    timeout: HOST_PROBE_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
  });
}

function resolveShebangNode(body: string, env: NodeJS.ProcessEnv): string | undefined {
  const firstLine = body.split("\n", 1)[0] ?? "";
  const direct = firstLine.match(/^#!\s*(\/[^\s]+\/node)(?:\s|$)/)?.[1];
  if (direct && isExecutable(direct)) return direct;
  if (/^#!\s*\/usr\/bin\/env(?:\s+-S)?\s+node(?:\s|$)/.test(firstLine)) {
    const resolved = resolveExternalCommand("node", env);
    return isExecutable(resolved) ? resolved : undefined;
  }
  return undefined;
}

function resolveExternalCommand(command: string, env: NodeJS.ProcessEnv): string {
  const candidates = (env.PATH ?? "").split(delimiter).filter(Boolean).map((directory) => resolve(directory, command)).filter(isExecutable);
  return candidates.find((candidate) => !candidate.includes("/node_modules/")) ?? candidates[0] ?? command;
}

function isExecutable(path: string): boolean {
  try { accessSync(path, constants.X_OK); return true; } catch { return false; }
}

function readBoundedWrapper(path: string): string {
  const body = readFileSync(path);
  if (body.byteLength > WRAPPER_MAX_BYTES) throw new Error(`native-load: Pi host wrapper exceeds ${WRAPPER_MAX_BYTES} bytes`);
  return body.toString("utf8");
}

function nativeLoadError(message: string, env: NodeJS.ProcessEnv, secretValues: string[]): Error {
  const diagnostic = `native-load: ${message.replace(/^native-load:\s*/, "")}`;
  const bounded = diagnostic.length > HOST_DIAGNOSTIC_MAX ? `${diagnostic.slice(0, HOST_DIAGNOSTIC_MAX - 3)}...` : diagnostic;
  const error = new Error(bounded);
  auditPiValueFromEnvironment(env, "native-host-diagnostic", bounded, secretValues);
  return error;
}

function parseJsonLine<T>(output: string, failure: string): T {
  try {
    const line = output.trim().split("\n").at(-1);
    if (!line) throw new Error("empty output");
    return JSON.parse(line) as T;
  } catch {
    throw new Error(failure);
  }
}
