import type { TrackedOperationOwner, TrackedOperationSession } from "./tracked-operation.js";
import type { TrackedRoleState } from "./tracked-session.js";
import type { HeadlessDetacher, TrackedLaunch, TrackedRunner } from "./tracked-run.js";
import { TrackedSelectionError, type CompactSelection, type GuideTrigger, type TrackedSelectionOwner } from "./tracked-selection/index.js";

export interface TrackedDeliveryCapabilities {
  readonly references: boolean;
  readonly passiveRole: boolean;
  readonly initializationTurn: boolean;
  readonly codex?: { readonly autoReview: boolean; readonly dedicatedProcess: boolean; readonly json: boolean; readonly config: boolean };
}

/** PA-owned inert transport only; not an installation attestation or a native permission.
 * Its process and supervisor callbacks must not delegate to the installed runners. */
export interface TrackedDeliveryOwner {
  readonly selection: TrackedSelectionOwner;
  readonly run: (input: TrackedDelivery & { readonly binary: string; readonly args: readonly string[]; readonly options: Parameters<TrackedRunner>[2] }) => ReturnType<TrackedRunner>;
  readonly detach?: (input: TrackedDelivery & Parameters<HeadlessDetacher>[0] & { readonly binary: string; readonly args: readonly string[] }) => ReturnType<HeadlessDetacher>;
  /** Separate-process inert supervisor. Restoration is by original deployment,
   * not by following selection paths or rebuilding from the current default. */
  readonly handoff?: HeadlessDetacher;
  /** The owner must independently retain any original leases past launcher exit. */
  retain?(deploymentId: string, selection: CompactSelection): void;
  restore?(deploymentId: string): CompactSelection | undefined;
  readonly operations?: TrackedOperationOwner;
  capabilities(launch: Pick<TrackedLaunch, "request" | "effort" | "executable">): TrackedDeliveryCapabilities | undefined;
}

export interface TrackedDelivery {
  readonly deploymentId: string;
  readonly sessionId: string;
  readonly primerPath: string;
  readonly idleRole: CompactSelection["record"]["idleRole"];
  readonly index: CompactSelection["record"]["index"];
  readonly registrations: CompactSelection["record"]["release"]["registrations"];
  /** The host confirms application separately from reading bytes; input is never queued. */
  readPrimer(): string;
  confirmRole(): void;
  failRole(): void;
  roleReady(): boolean;
  /** Reopen confirmed startup state without a new primer delivery or user turn. */
  resume(): TrackedDelivery;
  readonly operations?: TrackedOperationSession;
  readGuide(path: string, trigger: GuideTrigger): string;
  readWorkflow(path: string, trigger: "explicit-ticket-guidance"): string;
  readSkill(name: string): string;
}

export function createTrackedDelivery(launch: Pick<TrackedLaunch, "deploymentId" | "sessionId" | "primerPath">, selection: CompactSelection,
    readPrimer: () => string, state: TrackedRoleState, verifyBinding: () => void, operations?: TrackedOperationOwner): TrackedDelivery {
  const verify = () => { selection.verify(); verifyBinding(); };
  const requireReady = () => {
    if (!state.is("ready")) throw new TrackedSelectionError("delivery");
    try { verify(); } catch { throw new TrackedSelectionError("delivery"); }
  };
  const fail = () => { try { state.fail(); } catch { /* An unusable journal cannot admit work. */ } };
  return Object.freeze<TrackedDelivery>({
    deploymentId: launch.deploymentId, sessionId: launch.sessionId, primerPath: launch.primerPath,
    idleRole: selection.record.idleRole, index: selection.record.index, registrations: selection.record.release.registrations,
    readPrimer() {
      state.advance("offered", "reading");
      try {
        verify();
        const text = readPrimer();
        state.advance("reading", "read");
        return text;
      } catch (error) { fail(); throw error; }
    },
    confirmRole() {
      if (!state.is("read")) throw new TrackedSelectionError("delivery");
      try { verify(); }
      catch (error) { fail(); throw error; }
      state.advance("read", "ready");
    },
    failRole: fail,
    roleReady() { try { requireReady(); return true; } catch { return false; } },
    resume() { requireReady(); return createTrackedDelivery(launch, selection, readPrimer, state, verifyBinding, operations); },
    ...(operations ? { operations: operations.bind(Object.freeze({ deploymentId: launch.deploymentId, sessionId: launch.sessionId, selection: selection.record }), requireReady) } : {}),
    readGuide(path, trigger) { requireReady(); return selection.readGuide(path, trigger); },
    readWorkflow(path, trigger) { requireReady(); return selection.readWorkflow(path, trigger); },
    readSkill(name) { requireReady(); return selection.readSkill(name); },
  });
}
