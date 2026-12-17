import { constants, fstatSync, lstatSync, openSync, closeSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatBoundedFiveFieldDiagnostic, readProcessFingerprint, type ProcessFingerprint } from "@pa-platform/pa-core";

export interface SelectedPiLaunch {
  readonly schemaVersion: 1;
  readonly entryFile: string;
  readonly nodeFile: string;
  readonly nodeVersion: string;
  readonly piVersion: string;
  readonly packageRoot: string;
  readonly addonFile: string;
  readonly environmentNames: readonly string[];
}

// Every Nix build requires a selection. Only source development leaves this false.
const bundledPiRequired: boolean = false;
export const usesBundledPi = (): boolean => bundledPiRequired;

const launchCauses = {
  missing: "the required Pi integration or its launch record is missing",
  invalid: "the bundled Pi launch record or immutable package files could not be verified",
  startup: "the requested startup environment conflicts with the bundled Pi host contract",
  incompatible: "the bundled Pi probe did not establish the expected Pi and Node runtime",
  child: "the stopped native child could not be verified for the selected launch",
} as const;
export function selectedPiLaunchError(cause: keyof typeof launchCauses): Error {
  if (cause === "missing") {
    const headline = "Pi launch blocked. This PPA installation lacks the Pi integration.\n";
    return new Error(headline + formatBoundedFiveFieldDiagnostic({
      condition: "the requested operation has not started through a verified host contract",
      source: "PPA installation check",
      reason: launchCauses.missing,
      correction: "ask the installation owner to check the PPA pairing with pi-custom and Node 24. Impact: read-only. Actor: operator. Approval: none for inspection. Prerequisite: identify the installed PPA package",
      resumeAction: "retry after the owner restores the integration. Existing sessions require the original verified pairing",
    }, 1999 - headline.length));
  }
  const headline = "Pi request blocked: the bundled runtime could not be verified.\n";
  return new Error(headline + formatBoundedFiveFieldDiagnostic({
    condition: "the requested Pi operation was not admitted through the bundled host",
    source: "PPA bundled runtime check",
    reason: launchCauses[cause],
    correction: "ask the runtime owner to inspect the selected package and launch. Impact: none. Actor: agent or operator. New approval: not required to ask. Prerequisite: preserve original process and deployment evidence; package repair requires its owner",
    resumeAction: "retry only after the owner corrects the package or startup conflict and reconciles any uncertain operation; admission runs again and no system Pi is tried",
  }, 2000 - headline.length));
}
const launchError = () => selectedPiLaunchError("invalid");
const version = (value: unknown): value is string => typeof value === "string"
  && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(value);
const storePath = (path: unknown): path is string => typeof path === "string" && /^\/nix\/store\/[0-9abcdfghijklmnpqrsvwxyz]{32}-[^/]+(?:\/[^/]+)*$/.test(path)
  && !path.split("/").some(part => part === "." || part === "..") && !path.includes("\0");
const startupName = (name: string): boolean => /^(?:NODE_|LD_|DYLD_|OPENSSL_)/.test(name)
  || ["GCONV_PATH", "GLIBC_TUNABLES", "MALLOC_TRACE", "PI_PACKAGE_DIR", "PA_PI_START_NODE_OPTIONS", "PA_PI_PARENT_LEASE_TOKEN"].includes(name);

/** Pure record grammar, NOT build custody. The only production resolver below
 * reads a fixed sibling of its own immutable installed module; callers cannot
 * select a record path through config, argv, environment or a model tool. */
export function parseSelectedPiLaunch(value: unknown, share: string): SelectedPiLaunch {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw launchError();
  const row = value as Record<string, unknown>;
  if (Object.keys(row).sort().join(",") !== "addonFile,entryFile,environmentNames,nodeFile,nodeVersion,packageRoot,piVersion,schemaVersion"
    || row.schemaVersion !== 1 || !version(row.nodeVersion) || !version(row.piVersion) || !share.endsWith("/share/pa-platform") || !storePath(share)
    || row.entryFile !== `${share.slice(0, -"/share/pa-platform".length)}/bin/.ppa-selected-pi`
    || row.addonFile !== `${share}/native-addons/pi-node-24/better_sqlite3.node`
    || !storePath(row.nodeFile) || !row.nodeFile.endsWith("/bin/node")
    || !storePath(row.packageRoot) || !row.packageRoot.endsWith("/lib/node_modules/pi-monorepo")
    || !Array.isArray(row.environmentNames) || row.environmentNames.length > 128 || row.environmentNames.length < 1
    || new Set(row.environmentNames).size !== row.environmentNames.length
    || row.environmentNames.some(name => typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) || startupName(name))) throw launchError();
  return Object.freeze({ schemaVersion: 1, entryFile: row.entryFile, nodeFile: row.nodeFile, packageRoot: row.packageRoot,
    addonFile: row.addonFile, nodeVersion: row.nodeVersion, piVersion: row.piVersion, environmentNames: Object.freeze([...row.environmentNames]) }) as SelectedPiLaunch;
}

function immutablePath(path: string, finalDirectory = false): void {
  if (!storePath(path) || realpathSync(path) !== path) throw launchError();
  const parts = path.split("/").filter(Boolean);
  let current = "";
  const root = lstatSync("/");
  if (!root.isDirectory() || root.uid !== 0 || (root.mode & 0o022) !== 0) throw launchError();
  for (let index = 0; index < parts.length; index++) {
    const stat = lstatSync(current += `/${parts[index]}`);
    const directory = index < parts.length - 1 || finalDirectory;
    if (stat.isSymbolicLink() || stat.uid !== 0 || stat.nlink === 0 || (directory ? !stat.isDirectory() : !stat.isFile())) throw launchError();
    if (current === "/nix/store") {
      if ((stat.mode & 0o022) !== 0 && !((stat.mode & 0o1000) !== 0 && (stat.mode & 0o002) === 0)) throw launchError();
    } else if ((stat.mode & (index >= 2 ? 0o222 : 0o022)) !== 0) throw launchError();
  }
}

export function resolveSelectedPiLaunch(): SelectedPiLaunch | undefined {
  const own = fileURLToPath(import.meta.url), record = join(dirname(own), "selected-pi-launch.json");
  try { lstatSync(record); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw launchError();
    if (bundledPiRequired) throw selectedPiLaunchError("missing");
    return undefined;
  }
  // A planted record cannot select a runtime in an external/source build.
  if (!bundledPiRequired) throw launchError();
  try {
    const suffix = "/share/pa-platform/packages/pi-pa/dist/selected-pi-launch.js";
    if (!own.endsWith(suffix) || realpathSync(own) !== own) throw launchError();
    immutablePath(own); immutablePath(record);
    const fd = openSync(record, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes: Buffer;
    try {
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.size > 16384n) throw launchError();
      bytes = readFileSync(fd);
      const after = fstatSync(fd, { bigint: true }), live = lstatSync(record, { bigint: true });
      for (const key of ["dev", "ino", "uid", "gid", "mode", "nlink", "size", "mtimeNs", "ctimeNs"] as const)
        if (before[key] !== after[key] || before[key] !== live[key]) throw launchError();
      if (BigInt(bytes.length) !== before.size) throw launchError();
    } finally { closeSync(fd); }
    const share = own.slice(0, -"/packages/pi-pa/dist/selected-pi-launch.js".length);
    const selected = parseSelectedPiLaunch(JSON.parse(bytes.toString("utf8")), share);
    for (const path of [selected.entryFile, selected.nodeFile, selected.addonFile]) immutablePath(path);
    immutablePath(selected.packageRoot, true);
    return selected;
  } catch { throw launchError(); }
}

export const SELECTED_HERDR_ENVIRONMENT_NAMES = Object.freeze(["HERDR_ENV", "HERDR_PANE_ID", "HERDR_SOCKET_PATH", "PA_HERDR_LIFECYCLE"] as const);

/** Build the finite child environment without inheriting LD_LIBRARY_PATH.
 * The manifest and native entry still forbid it in the child, and all other
 * startup override checks and the fixed addon binding remain in force. */
export function selectedPiEnvironment(selected: SelectedPiLaunch, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (Object.keys(env).some(name => name !== "LD_LIBRARY_PATH" && startupName(name))) throw selectedPiLaunchError("startup");
  const output: NodeJS.ProcessEnv = {};
  for (const name of selected.environmentNames) {
    // The native entry admits these names, but only the foreground relay may
    // populate them in a managed PPA launch. Probes and helpers inherit none.
    if (name === "LD_LIBRARY_PATH" || (SELECTED_HERDR_ENVIRONMENT_NAMES as readonly string[]).includes(name)) continue;
    if (env[name] !== undefined) output[name] = env[name];
  }
  for (const name of ["PA_SQLITE_NATIVE_BINDING", "PA_PI_SQLITE_NATIVE_BINDING"]) {
    if (output[name] !== undefined && output[name] !== selected.addonFile) throw selectedPiLaunchError("startup");
    output[name] = selected.addonFile;
  }
  output.PA_REQUIRE_PI_SQLITE_NATIVE_BINDING = "1";
  return output;
}

interface NativeChildObservation {
  readonly pid: number;
  readonly fingerprint: ProcessFingerprint;
  readonly supervisor: ProcessFingerprint;
  release(): void;
}
/** Private status of a reaped native gate, not a Pi runtime exit claim. */
export const SELECTED_GATE_CLOSED = 193;
export const SELECTED_JOURNAL_ARGUMENT = "--pa-managed-child-journal";

/** A selected native child stops BEFORE Node executes. Admit its exact PID and
 * birth, not the supervisor's PID. Its later exec retains that incarnation, so
 * exact-PID setup owners and existing lineage owners keep their contracts. */
export async function awaitSelectedPiChild(selected: SelectedPiLaunch, supervisorPid: number, journalGate = false): Promise<NativeChildObservation> {
  const launchError = () => selectedPiLaunchError("child");
  const parent = readProcessFingerprint(supervisorPid);
  if (!parent) throw launchError();
  const started = performance.now();
  while (performance.now() - started < 4000) {
    try {
      if (JSON.stringify(readProcessFingerprint(supervisorPid)) !== JSON.stringify(parent)
        || realpathSync(`/proc/${supervisorPid}/exe`) !== selected.entryFile) throw launchError();
      if (journalGate) {
        const stat = readFileSync(`/proc/${supervisorPid}/stat`, "utf8");
        const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
        const command = readFileSync(`/proc/${supervisorPid}/cmdline`, "utf8").split("\0");
        if (Number(fields[1]) !== process.pid || command[0] !== selected.entryFile || command[1] !== SELECTED_JOURNAL_ARGUMENT) throw launchError();
      }
      const children = readFileSync(`/proc/${supervisorPid}/task/${supervisorPid}/children`, "utf8").trim().split(/\s+/).filter(Boolean);
      if (children.length > 1) throw launchError();
      if (children.length === 1 && /^[1-9][0-9]*$/.test(children[0]!)) {
        const pid = Number(children[0]), fingerprint = readProcessFingerprint(pid);
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
        if (fields[0] === "T" && Number(fields[1]) === supervisorPid && fingerprint
          && realpathSync(`/proc/${pid}/exe`) === selected.entryFile) {
          let released = false;
          return { pid, fingerprint, supervisor: parent, release() {
            if (released || JSON.stringify(readProcessFingerprint(pid)) !== JSON.stringify(fingerprint)
              || JSON.stringify(readProcessFingerprint(supervisorPid)) !== JSON.stringify(parent)
              || realpathSync(`/proc/${pid}/exe`) !== selected.entryFile) throw launchError();
            process.kill(pid, "SIGCONT"); released = true;
          } };
        }
      }
    } catch { if (!readProcessFingerprint(supervisorPid)) throw launchError(); }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw launchError();
}
