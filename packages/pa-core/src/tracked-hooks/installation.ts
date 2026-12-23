import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readProcessFingerprint } from "../deploy/process-fingerprint.js";
import { closureFiles, installationOwner, verifyClosure, type HookBinding, type InstallationAuthority, type ReleaseLease } from "./release.js";

// The build or the installer writes this file beside the compiled code. No
// argument, environment value, profile or project can name another authority.
const locationFile = fileURLToPath(new URL("../../dist/tracked-hooks/installation.json", import.meta.url));
const packages = fileURLToPath(new URL("../../..", import.meta.url));
const digest = /^[0-9a-f]{64}$/;
export const generationName = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const launchName = /^[0-9a-f-]{36}$/;
const limit = 1024 * 1024;

export type Purpose = "installation" | "isolated-trial";
export interface Location { schema: "pa-hook-location/v1"; authority: string; purpose: Purpose }
export interface Capabilities {
  api: string; catalog: string; routes: string[]; modules: Record<string, string[]>;
}
export interface Dispatcher { root: string; files: Record<string, string> }
export interface ReleaseRecord {
  schema: "pa-hook-release/v1";
  generation: string;
  files: Record<string, string>;
  capabilities: Capabilities;
  dispatchers: Dispatcher[];
  timing?: Record<string, NonNullable<ReleaseLease["timing"]>>;
  origin: string;
}
export interface Ledger {
  schema: "pa-hook-ledger/v1";
  purpose: Purpose;
  revision: number;
  current: string | null;
  releases: Record<string, string>;
  reviewed: string[];
  withdrawn: { generation?: string; closure: string }[];
}

export const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1).map(([key, item]) => [key, canonical(item)]));
}
export const identityOf = (value: unknown) => sha256(JSON.stringify(canonical(value)));

/** The PID namespace that gives this account's process numbers their meaning. */
export function pidNamespace() {
  try { return readlinkSync("/proc/self/ns/pid"); } catch { return undefined; }
}

function owned(stat: { uid: number; mode: number }) {
  return (stat.uid === 0 || stat.uid === process.getuid?.()) && !(stat.mode & 0o022);
}

/** Another account must not be able to replace any part of the path. A sticky
 * directory such as /tmp or the Nix store protects entries it does not own. */
export function trustedDirectory(path: string) {
  if (!isAbsolute(path) || realpathSync(path) !== path) throw Error();
  const stat = lstatSync(path);
  if (!stat.isDirectory() || !owned(stat)) throw Error();
  for (let dir = path; dir !== dirname(dir);) {
    dir = dirname(dir);
    const parent = lstatSync(dir);
    if (!owned(parent) && !(parent.mode & 0o1000)) throw Error();
  }
}

function regular(stat: ReturnType<typeof lstatSync> & object) {
  if (!stat.isFile() || Number(stat.size) > limit || !owned({ uid: Number(stat.uid), mode: Number(stat.mode) })) throw Error();
}
function privateFile(path: string) {
  regular(lstatSync(path));
  return readFileSync(path);
}

export function parseLedger(bytes: Uint8Array): Ledger {
  const ledger = JSON.parse(Buffer.from(bytes).toString("utf8")) as Ledger;
  if (ledger.schema !== "pa-hook-ledger/v1" || !["installation", "isolated-trial"].includes(ledger.purpose) ||
      !Number.isSafeInteger(ledger.revision) || !(ledger.current === null || generationName.test(ledger.current)) ||
      !ledger.releases || !Array.isArray(ledger.reviewed) || !Array.isArray(ledger.withdrawn) ||
      Object.entries(ledger.releases).some(([name, id]) => !generationName.test(name) || !digest.test(id)) ||
      [...ledger.reviewed, ...ledger.withdrawn.map(item => item?.closure)].some(id => typeof id !== "string" || !digest.test(id))) throw Error();
  return ledger;
}
export const readLedger = (authority: string) => parseLedger(privateFile(join(authority, "ledger.json")));

export function parseRecord(bytes: Uint8Array): ReleaseRecord {
  const record = JSON.parse(Buffer.from(bytes).toString("utf8")) as ReleaseRecord;
  if (record.schema !== "pa-hook-release/v1" || !generationName.test(record.generation) ||
      record.capabilities.api !== "pa-tool-check/v1" || record.capabilities.catalog !== record.files[closureFiles[0]!] ||
      !Array.isArray(record.capabilities.routes) || !Array.isArray(record.dispatchers) ||
      JSON.stringify(Object.keys(record.files).sort()) !== JSON.stringify([...closureFiles].sort()) ||
      Object.values(record.files).some(id => !digest.test(id))) throw Error();
  return record;
}

/** Withdrawal follows the bytes. A new name for the same closure stays withdrawn. */
export function admitted(ledger: Ledger, record: ReleaseRecord, id: string, purpose: Purpose) {
  const closure = identityOf(record.files);
  return ledger.purpose === purpose && ledger.releases[record.generation] === id &&
    ledger.reviewed.includes(identityOf(record.capabilities)) &&
    !ledger.withdrawn.some(item => item.closure === closure || item.generation === record.generation);
}

/** Compare the running PA files with the reviewed target before any handler import. */
export function verifyDispatcher(record: ReleaseRecord, root = realpathSync(packages)) {
  const target = record.dispatchers.find(item => item.root === root);
  if (!target || !Object.keys(target.files).length) throw Error();
  for (const [name, id] of Object.entries(target.files)) {
    const path = join(root, name);
    if (realpathSync(path) !== path || sha256(readFileSync(path)) !== id) throw Error();
  }
}

export function openAuthority({ schema, authority, purpose }: Location, root?: string): InstallationAuthority {
  if (schema !== "pa-hook-location/v1") throw Error();
  const leases = join(authority, "leases", String(process.getuid?.()));

  function load(generation: string) {
    const bytes = privateFile(join(authority, "releases", generation + ".json"));
    const record = parseRecord(bytes);
    if (record.generation !== generation) throw Error();
    return { record, id: sha256(bytes) };
  }

  function hold(generation: string, preview: boolean): ReleaseLease | undefined {
    trustedDirectory(authority);
    const { record, id } = load(generation);
    const allowed = () => admitted(readLedger(authority), record, id, purpose);
    let reference: string | undefined;
    function dispose() {
      if (reference) try { unlinkSync(reference); } catch { /* already released */ }
      reference = undefined;
    }
    if (!preview) {
      // Publish the reference before the eligibility check. Retirement removes
      // eligibility before it looks for references, so one side sees the other.
      trustedDirectory(leases);
      reference = join(leases, randomUUID() + ".lease");
      // Retirement keeps a reference whose process it cannot identify.
      const holder = { ...readProcessFingerprint(process.pid), pidNamespace: pidNamespace() };
      try { writeFileSync(reference, JSON.stringify({ generation, holder }), { flag: "wx", mode: 0o600 }); }
      catch (error) { dispose(); throw error; }
    }
    let snapshot: { allowed: boolean; at: number } | undefined;
    try {
      if (!allowed()) { dispose(); return; }
      verifyDispatcher(record, root);
    } catch (error) { dispose(); throw error; }
    return {
      generation, pins: record.files, unavailable: new Set(), timing: undefined,
      root: join(authority, "closures", identityOf(record.files)),
      // Launch preparation reads the ledger directly. An active check uses
      // only the snapshot that refresh took for that call.
      eligible() {
        if (snapshot) return snapshot.allowed && performance.now() - snapshot.at < 2000;
        try { return allowed(); } catch { return false; }
      },
      async refresh() {
        const at = performance.now();
        let current = false;
        try {
          const path = join(authority, "ledger.json");
          regular(await lstat(path));
          current = admitted(parseLedger(await readFile(path)), record, id, purpose);
        } catch { /* unreadable eligibility denies the call */ }
        if (!snapshot || snapshot.at <= at) snapshot = { allowed: current, at };
      },
      dispose,
    };
  }

  const offerPath = (launch: string) => {
    if (!launchName.test(launch)) throw Error();
    return join(leases, launch + ".offer");
  };
  return {
    acquire(route, preview) {
      trustedDirectory(authority);
      const ledger = readLedger(authority);
      if (ledger.purpose !== purpose) throw Error();
      if (!ledger.current) return;
      const { record } = load(ledger.current);
      if (!record.capabilities.routes.includes(route)) return;
      const lease = hold(ledger.current, preview);
      return lease && { ...lease, timing: record.timing?.[route] };
    },
    offer(launch, lease, binding) {
      writeFileSync(offerPath(launch), JSON.stringify({ generation: lease.generation, binding }), { flag: "wx", mode: 0o600 });
    },
    cancel(launch) {
      try { unlinkSync(offerPath(launch)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    },
    claim(launch) {
      const path = offerPath(launch);
      // The rename makes a claim single use. Until the new reference exists
      // the renamed offer still holds the release.
      const claimed = path + ".claimed";
      renameSync(path, claimed);
      const { generation, binding } = JSON.parse(privateFile(claimed).toString()) as { generation: string; binding: HookBinding };
      if (!generationName.test(generation)) throw Error();
      const lease = hold(generation, false);
      if (!lease) return;
      unlinkSync(claimed);
      return { binding, lease };
    },
  };
}

/** The release owner for a packaged command. An installation without a
 * location file has no owner and selects no hooks. */
export function installedRelease(file = locationFile, root?: string) {
  let bytes: Buffer;
  try { bytes = privateFile(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    return installationOwner(broken);
  }
  try { return installationOwner(openAuthority(JSON.parse(bytes.toString()) as Location, root)); }
  catch { return installationOwner(broken); }
}
const refuse = () => { throw Error("Hook installation unavailable"); };
const broken: InstallationAuthority = { acquire: refuse, offer: refuse, cancel: refuse, claim: refuse };

export { closureFiles, verifyClosure };
