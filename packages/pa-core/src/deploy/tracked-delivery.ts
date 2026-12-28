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
  readGuide(path: string, trigger: GuideTrigger): string;
  readWorkflow(path: string, trigger: "explicit-ticket-guidance"): string;
  readSkill(name: string): string;
}

export function createTrackedDelivery(launch: TrackedLaunch, selection: CompactSelection, readPrimer: () => string): TrackedDelivery {
  let state: "waiting" | "read" | "ready" | "failed" = "waiting";
  const verify = () => {
    try { selection.verify(); }
    catch (error) { state = "failed"; throw error; }
  };
  const requireReady = () => {
    if (state !== "ready") throw new TrackedSelectionError("delivery");
    verify();
  };
  return Object.freeze<TrackedDelivery>({
    deploymentId: launch.deploymentId, sessionId: launch.sessionId, primerPath: launch.primerPath,
    idleRole: selection.record.idleRole, index: selection.record.index, registrations: selection.record.release.registrations,
    readPrimer() {
      if (state !== "waiting") throw new TrackedSelectionError("delivery");
      try {
        verify();
        const text = readPrimer();
        state = "read";
        return text;
      } catch (error) { state = "failed"; throw error; }
    },
    confirmRole() {
      if (state !== "read") throw new TrackedSelectionError("delivery");
      try { verify(); readPrimer(); state = "ready"; }
      catch (error) { state = "failed"; throw error; }
    },
    failRole() { state = "failed"; },
    roleReady() { if (state !== "ready") return false; try { verify(); return true; } catch { state = "failed"; return false; } },
    readGuide(path, trigger) { requireReady(); return selection.readGuide(path, trigger); },
    readWorkflow(path, trigger) { requireReady(); return selection.readWorkflow(path, trigger); },
    readSkill(name) { requireReady(); return selection.readSkill(name); },
  });
}
