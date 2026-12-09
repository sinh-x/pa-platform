import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { getDeployPaths, openArtifactDirectory, parseReviewEvidenceJson, readReviewEvidenceFile } from "@pa-platform/pa-core";

// Observations only. These records are never inputs to host, tool or phase admission.
const prefix = "pi-capability-startup";
const limit = 32_768;
export const isStartupDeploymentId = (value: unknown): value is string => typeof value === "string" && /^d-[0-9a-f]{6}$/.test(value);
const name = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value);
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const version = (value: unknown): value is string => typeof value === "string" && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(value);
const build = (value: unknown): value is string => typeof value === "string" && /^[0-9abcdfghijklmnpqrsvwxyz]{32}$/.test(value);
const routes = ["builder-manager", "builder-implement", "rogue-one"] as const;
export type StartupRoute = typeof routes[number];
type ToolDefault = "all-disabled" | "manager-allowlist" | "pi-settings";
const defaults: readonly ToolDefault[] = ["all-disabled", "manager-allowlist", "pi-settings"];
const omissions = ["peer-extensions", "mcp", "ambient-skills", "native-skills", "context-files", "prompt-templates", "approve"] as const;
type Omission = typeof omissions[number];
const gates = ["manager-authenticated", "manager-binding-unverified", "ordinary-composition"] as const;
export type StartupGate = typeof gates[number];
export interface StartupLaunch {
  route: StartupRoute;
  ppaVersion: string;
  piVersion: string;
  ppaBuild: string;
  piBuild: string;
  configSelectionSha256: string;
  configSource: "selected-team-mode" | "retained-rogue-one";
  toolDefault: ToolDefault;
  omissions: Omission[];
  selectedNativeSkills: string[];
  excludedTools: string[];
}
interface StartupObservation {
  gate: StartupGate;
  factoryRegistered: string[];
  sessionRegistered: string[] | null;
  active: string[] | null;
}
const filenames = { launch: `${prefix}-launch.json`, observation: `${prefix}-observation.json` } as const;
type Stage = keyof typeof filenames;
const values = <T extends string>(value: unknown, validate: (item: unknown) => item is T): T[] => {
  if (!Array.isArray(value) || value.length > 256 || !value.every(validate)) throw new Error();
  return [...new Set<T>(value)].sort();
};
function launchValue(input: unknown): StartupLaunch {
  const x = input as StartupLaunch;
  if (!x || !routes.includes(x.route) || !version(x.ppaVersion) || !version(x.piVersion) || !build(x.ppaBuild) || !build(x.piBuild)
    || !digest(x.configSelectionSha256) || x.configSource !== (x.route === "rogue-one" ? "retained-rogue-one" : "selected-team-mode") || !defaults.includes(x.toolDefault)) throw new Error();
  return { route: x.route, ppaVersion: x.ppaVersion, piVersion: x.piVersion, ppaBuild: x.ppaBuild, piBuild: x.piBuild,
    configSelectionSha256: x.configSelectionSha256, configSource: x.configSource, toolDefault: x.toolDefault,
    omissions: values(x.omissions, (item): item is Omission => omissions.includes(item as Omission)),
    selectedNativeSkills: values(x.selectedNativeSkills, name), excludedTools: values(x.excludedTools, name) };
}
function observationValue(input: unknown): StartupObservation {
  const x = input as StartupObservation;
  if (!x || !gates.includes(x.gate)) throw new Error();
  return { gate: x.gate, factoryRegistered: values(x.factoryRegistered, name),
    sessionRegistered: x.sessionRegistered === null ? null : values(x.sessionRegistered, name), active: x.active === null ? null : values(x.active, name) };
}
function directory(id: string) {
  if (!isStartupDeploymentId(id)) throw new Error();
  return getDeployPaths(id).deployDir;
}
function write(id: string, stage: Stage, payload: StartupLaunch | StartupObservation): void {
  const path = directory(id), fd = openArtifactDirectory(path, "ARTIFACT_STALE");
  const anchor = `/proc/self/fd/${fd}`, target = `${anchor}/${filenames[stage]}`, temp = `${anchor}/.${prefix}-${randomUUID()}.tmp`;
  try {
    const dir = fstatSync(fd);
    if (dir.uid !== process.getuid?.() || (dir.mode & 0o022) !== 0) throw new Error();
    const body = `${JSON.stringify({ schemaVersion: 1, deploymentId: id, payload })}\n`;
    if (Buffer.byteLength(body) > limit) throw new Error();
    const file = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      try { writeFileSync(file, body); fsyncSync(file); } finally { closeSync(file); }
      if (realpathSync(anchor) !== path) throw new Error();
      linkSync(temp, target); // no later factory, reload or launch replaces the first observation
    } finally { unlinkSync(temp); }
    fsyncSync(fd);
  } finally { closeSync(fd); }
}
function read(id: string, stage: Stage): { state: "recorded"; value: StartupLaunch | StartupObservation } | { state: "not-observed" | "unverified" } {
  const path = `${directory(id)}/${filenames[stage]}`;
  try {
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid!()) || before.nlink !== 1n || (before.mode & 0o777n) !== 0o600n) return { state: "unverified" };
    const bytes = readReviewEvidenceFile(path, limit, "Pi capability startup");
    const after = lstatSync(path, { bigint: true });
    if ((["dev", "ino", "mode", "uid", "nlink", "size", "mtimeNs", "ctimeNs"] as const).some(key => before[key] !== after[key])) return { state: "unverified" };
    const row = parseReviewEvidenceJson(bytes, "Pi capability startup", limit) as { schemaVersion?: number; deploymentId?: string; payload?: unknown };
    if (row?.schemaVersion !== 1 || row.deploymentId !== id) return { state: "unverified" };
    const value = stage === "launch" ? launchValue(row.payload) : observationValue(row.payload);
    if (`${JSON.stringify({ schemaVersion: 1, deploymentId: id, payload: value })}\n` !== Buffer.from(bytes).toString()) return { state: "unverified" };
    return { state: "recorded", value };
  } catch (error) { return { state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "not-observed" : "unverified" }; }
}
export function recordCapabilityLaunch(id: string, value: StartupLaunch): void {
  try { write(id, "launch", launchValue(value)); } catch { /* Diagnostics never change launch admission. */ }
}
export function recordCapabilityObservation(route: StartupRoute, value: StartupObservation): void {
  const id = process.env.PA_DEPLOYMENT_ID;
  if (!isStartupDeploymentId(id) || process.env.PA_DEPLOYMENT_DIR !== getDeployPaths(id).deployDir) return;
  try {
    const launch = read(id, "launch");
    if (launch.state === "recorded" && (launch.value as StartupLaunch).route === route
      && (value.gate === "ordinary-composition") === (route !== "builder-manager")) write(id, "observation", observationValue(value));
  } catch { /* No evidence is not a successful observation. */ }
}
export function inspectCapabilityStartup(id: string) {
  const launch = read(id, "launch");
  const observation = launch.state === "recorded" ? read(id, "observation") : { state: "not-observed" as const };
  return { schemaVersion: 1, deploymentId: id,
    launch: launch.state === "recorded" ? launch.value as StartupLaunch : null, launchState: launch.state,
    observation: observation.state === "recorded" ? observation.value as StartupObservation : null, observationState: observation.state,
    executionAdmitted: false as const };
}
