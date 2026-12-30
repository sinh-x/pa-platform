import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getDeploymentEvents, getDeployPaths, queryDeploymentStatus, MODE_CAPABILITY_MAX_BYTES, ModeCapabilityError, modeCapabilityRouteMatches, modeCapabilitySessionMatches, parseModeCapabilityBinding, PI_PROCESS_IDENTITY_FILE, readPiProcessIdentity, readProcessFingerprint, type ProcessFingerprint } from "@pa-platform/pa-core";

export { PI_PROCESS_IDENTITY_FILE, readPiProcessIdentity };
interface PiProcessIdentity {
  readonly schemaVersion: 1;
  readonly deploymentId: string;
  readonly processFingerprint: ProcessFingerprint;
}

/** Launch-time observation only, not ownership or a capability. Never called by helpers. */
export function recordPiProcessIdentity(deploymentId: string, deploymentDirectory: string, pid: number): boolean {
  const processFingerprint = readProcessFingerprint(pid);
  // Non-Linux hosts and already-exited children cannot supply an incarnation anchor.
  // Do not manufacture one: their linked helpers will reject the absent evidence.
  if (!processFingerprint) return false;
  const path = join(deploymentDirectory, PI_PROCESS_IDENTITY_FILE);
  const temporary = `${path}.${randomUUID()}.tmp`;
  const value: PiProcessIdentity = { schemaVersion: 1, deploymentId, processFingerprint };
  const body = `${JSON.stringify(value)}\n`;
  try {
    writeFileSync(temporary, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
    chmodSync(temporary, 0o600);
    const fd = openSync(temporary, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, path);
    const directory = openSync(dirname(path), "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
    if (JSON.stringify(readPiProcessIdentity(deploymentId, deploymentDirectory)) !== JSON.stringify(processFingerprint)) {
      throw new Error("Pi launch process identity readback mismatch");
    }
    return true;
  } finally {
    try { unlinkSync(temporary); } catch { /* already published or never created */ }
  }
}

/** Bind the registry's Pi-child incarnation separately from launcher/supervisor custody. */
export function recordPiReadonlyRoleProcessIdentity(env: NodeJS.ProcessEnv, deploymentId: string, deploymentDirectory: string, pid: number): void {
  if (env.PA_DEPLOYMENT_ID !== deploymentId || env.PA_DEPLOYMENT_DIR !== deploymentDirectory
    || getDeployPaths(deploymentId).deployDir !== deploymentDirectory) return;
  const starts = getDeploymentEvents(deploymentId).filter(event => event.event === "started"), start = starts[0];
  const status = queryDeploymentStatus(deploymentId);
  // Called only at the managed launch gate with the actual admitted child PID.
  // Environment labels cannot create an anchor without an authenticated start.
  if (starts.length !== 1 || !start || !status || status.status !== "running" || start.runtime !== "pi" || start.binary !== "ppa"
    || status.runtime !== "pi" || start.team !== status.team || start.mode !== status.mode
    || start.team !== env.PA_TEAM || start.mode !== env.PA_MODE
    || start.repo !== status.repo || start.repo_root !== status.repo_root || start.worktree_root !== status.worktree_root
    || start.mode_capability_binding !== status.mode_capability_binding) return;
  if (start.mode_capability_binding !== undefined) {
    try {
      if (Buffer.byteLength(start.mode_capability_binding) > MODE_CAPABILITY_MAX_BYTES) throw new ModeCapabilityError("CAPABILITY_BINDING");
      const binding = parseModeCapabilityBinding(JSON.parse(start.mode_capability_binding));
      if (JSON.stringify(binding) !== start.mode_capability_binding
        || !modeCapabilitySessionMatches(binding, start.note) || !modeCapabilityRouteMatches(binding, start.team, start.mode)
        || !modeCapabilityRouteMatches(binding, env.PA_TEAM, env.PA_MODE) || start.runtime !== "pi" || start.binary !== "ppa") throw new ModeCapabilityError("CAPABILITY_BINDING");
    } catch { throw new ModeCapabilityError("CAPABILITY_BINDING"); }
  }
  recordPiProcessIdentity(deploymentId, deploymentDirectory, pid);
}
