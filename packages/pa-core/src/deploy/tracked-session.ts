import { join, isAbsolute } from "node:path";
import { bindTrackedExecutable } from "./tracked-effort.js";
import { createLifecycleStore, lifecycleTransaction, requireLifecycle } from "./tracked-lifecycle/store.js";
import { sha } from "./tracked-selection/source.js";

export const TRACKED_SESSION_VERSION = "pa-inert-session/v1";
const journalName = "compact-session.sqlite";
type RoleState = "prepared" | "offered" | "reading" | "read" | "ready" | "failed";

export interface TrackedSessionSeal {
  version: typeof TRACKED_SESSION_VERSION;
  journal: string;
  environment: string;
  primer: string;
  executable: string;
}

export function trackedEnvironment(env: NodeJS.ProcessEnv) {
  // Transport markers are introduced after sealing. No other variable is
  // excluded; values (including credentials) never go into this journal.
  return sha(JSON.stringify(Object.entries(env).filter(([key, value]) => value !== undefined &&
    key !== "PA_RUN_HEADLESS_SUPERVISOR" && key !== "PA_HEADLESS_DIGEST").sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
}

function executableStamp(binary: string) {
  requireLifecycle(isAbsolute(binary));
  const executable = bindTrackedExecutable(binary, "/", {}, false);
  requireLifecycle(executable?.path === binary);
  return executable.stamp;
}

export function sealTrackedSession(deployDir: string, binary: string, env: NodeJS.ProcessEnv, primer: string): TrackedSessionSeal {
  const version = TRACKED_SESSION_VERSION;
  const executable = executableStamp(binary);
  const journal = createLifecycleStore(join(deployDir, journalName), db => {
    db.exec("CREATE TABLE startup (slot INTEGER PRIMARY KEY CHECK (slot = 1), version TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('prepared','offered','reading','read','ready','failed')))");
    db.prepare("INSERT INTO startup VALUES (1, ?, 'prepared')").run(version);
  });
  return Object.freeze({ version, journal, environment: trackedEnvironment(env), primer, executable });
}

export function verifyTrackedCommand(seal: TrackedSessionSeal, binary: string, env: NodeJS.ProcessEnv) {
  requireLifecycle(seal.version === TRACKED_SESSION_VERSION && trackedEnvironment(env) === seal.environment && executableStamp(binary) === seal.executable);
}

/** The caller first checks the independent registry start receipt, which binds
 * this journal's identity to the exact deployment and final launch tuple. */
export function trackedRoleState(deployDir: string, seal: TrackedSessionSeal) {
  requireLifecycle(seal.version === TRACKED_SESSION_VERSION);
  const access = <T>(apply: (state: RoleState, change: (to: RoleState) => void) => T) =>
    lifecycleTransaction(join(deployDir, journalName), seal.journal, db => {
      const row = db.prepare("SELECT version, state FROM startup WHERE slot = 1").get() as { version: string; state: RoleState } | undefined;
      requireLifecycle(row?.version === seal.version && ["prepared", "offered", "reading", "read", "ready", "failed"].includes(row.state));
      return apply(row.state, to => { requireLifecycle(db.prepare("UPDATE startup SET state = ? WHERE slot = 1 AND state = ?").run(to, row.state).changes === 1); });
    });
  return Object.freeze({
    is(state: RoleState) { return access(actual => actual === state); },
    advance(from: RoleState, to: RoleState) { access((state, set) => { requireLifecycle(state === from); set(to); }); },
    fail() { access((state, set) => { if (state !== "failed") set("failed"); }); },
  });
}

export type TrackedRoleState = ReturnType<typeof trackedRoleState>;
