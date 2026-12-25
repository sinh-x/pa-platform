import { taskJournal, type NativeSource, type JournalView, type Projection, type Outcome } from "../deploy/task-journal.js";
import { requireProof, type TaskRequest } from "../deploy/task-history.js";
import type { launchMembership } from "./membership.js";
import { verifyStart, type LaunchReceipt } from "./start.js";

export type { NativeSource, Outcome, Projection, TaskRequest };
export type { TaskChange } from "../deploy/task-history.js";

// Only the supervisor supplies the receipt and membership owner. A wire
// request has no directory, launch identity, peer role or validation callback.
export function launchTasks(receipt: LaunchReceipt, membership: ReturnType<typeof launchMembership>,
  channel: object, role: "tasks" | "display") {
  const launch = structuredClone(receipt);
  const attachment = membership.attach(channel, role, launch);
  if (!attachment) return;
  const journal = taskJournal(launch.deployDir, launch.deploymentId, launch.generation, () => {
    verifyStart(launch);
    requireProof(attachment.valid());
  });
  return {
    valid: attachment.valid,
    dispose: attachment.dispose,
    read: journal.read,
    submit: role === "tasks" ? journal.submit : undefined,
    reserveNative: role === "tasks" ? journal.reserveNative : undefined,
    reconcile: role === "tasks" ? journal.reconcile : undefined,
    apply(request: TaskRequest, native?: NativeSource): Outcome {
      if (role !== "tasks") return { state: "unavailable" };
      return journal.apply(request, native);
    },
    publication: taskPublication(journal.readState),
  };
}

// Each display selection owns its own closure. The consumer must dispose
// the attachment on a switch, including before returning to the same peer.
export function taskPublication(read: () => JournalView) {
  let sequence = 0;
  return () => {
    const selected = ++sequence;
    const observed = read();
    return (): JournalView => {
      if (selected !== sequence || observed.state === "unavailable") return { state: "unavailable" };
      const current = read();
      if (selected !== sequence || current.state !== observed.state ||
          ("token" in current && (!("token" in observed) || current.token !== observed.token)) ||
          (current.state === "stale" && observed.state === "stale" && current.reason !== observed.reason)) {
        return { state: "unavailable" };
      }
      return current;
    };
  };
}
