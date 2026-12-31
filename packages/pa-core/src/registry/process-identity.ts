import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProcessFingerprint } from "../deploy/process-fingerprint.js";
import { parseReviewEvidenceJson, readReviewEvidenceFile } from "../validation/review-contract.js";

export const PI_PROCESS_IDENTITY_FILE = "pi-process-identity.json";
const MAX_IDENTITY_BYTES = 4096;

/** Existing-only, bounded private evidence. No fallback to a freshly sampled PID. */
export function readPiProcessIdentity(deploymentId: string, deploymentDirectory: string): ProcessFingerprint {
  const path = join(deploymentDirectory, PI_PROCESS_IDENTITY_FILE);
  const stat = lstatSync(path);
  if ((stat.mode & 0o777) !== 0o600 || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error("Pi launch process identity is not private current-user evidence");
  }
  const bytes = readReviewEvidenceFile(path, MAX_IDENTITY_BYTES, "Pi launch process identity");
  const after = lstatSync(path);
  if (after.dev !== stat.dev || after.ino !== stat.ino || after.mode !== stat.mode || after.uid !== stat.uid
    || after.nlink !== stat.nlink || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
    throw new Error("Pi launch process identity changed during protected read");
  }
  const value = parseReviewEvidenceJson(bytes, "Pi launch process identity");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Pi launch process identity is malformed");
  const row = value as Record<string, unknown>;
  const fp = row["processFingerprint"];
  if (Object.keys(row).sort().join(",") !== "deploymentId,processFingerprint,schemaVersion"
    || row["schemaVersion"] !== 1 || row["deploymentId"] !== deploymentId || !fp || typeof fp !== "object" || Array.isArray(fp)) {
    throw new Error("Pi launch process identity binding is malformed");
  }
  const fingerprint = fp as Record<string, unknown>;
  if (Object.keys(fingerprint).sort().join(",") !== "bootId,pid,startTimeTicks"
    || !Number.isSafeInteger(fingerprint["pid"]) || Number(fingerprint["pid"]) <= 0
    || typeof fingerprint["startTimeTicks"] !== "string" || !/^[0-9]{1,30}$/.test(fingerprint["startTimeTicks"])
    || typeof fingerprint["bootId"] !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(fingerprint["bootId"])) {
    throw new Error("Pi launch process fingerprint is malformed");
  }
  return Object.freeze({ pid: Number(fingerprint["pid"]), startTimeTicks: fingerprint["startTimeTicks"], bootId: fingerprint["bootId"] });
}

/** Verify the launch incarnation and an open kernel state at one observation. */
export function verifyPiProcessOpen(deploymentId: string, directory: string, pid: number): boolean {
  if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    if (lstatSync(directory).isSymbolicLink()) return false;
    const launch = readPiProcessIdentity(deploymentId, directory);
    if (launch.pid !== pid) return false;
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const endName = stat.lastIndexOf(")");
    if (endName < 0 || Number(stat.slice(0, stat.indexOf(" "))) !== pid) return false;
    const fields = stat.slice(endName + 2).trim().split(/\s+/);
    return fields[0] !== undefined && /^[RSDTtKWPI]$/.test(fields[0]) &&
      fields[19] === launch.startTimeTicks &&
      readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() === launch.bootId;
  } catch {
    return false;
  }
}
