import { realpathSync, statSync } from "node:fs";
import { readProcessFingerprint, type ProcessFingerprint } from "../deploy/repository-admission.js";

export type PeerRole = "runtime" | "hook" | "tasks" | "display";
export interface RuntimePeer {
  readonly process: ProcessFingerprint;
  readonly runtime: ProcessFingerprint;
  readonly role: PeerRole;
  readonly checkout: string;
  readonly generation: string;
  readonly channel: object;
}

function same(a: ProcessFingerprint | undefined, b: ProcessFingerprint) {
  return a?.pid === b.pid && a.startTimeTicks === b.startTimeTicks && a.bootId === b.bootId;
}
function checkout(path: string) {
  const canonical = realpathSync(path);
  const { dev, ino } = statSync(canonical, { bigint: true });
  return JSON.stringify([canonical, String(dev), String(ino)]);
}

/** Peer evidence comes from the transport owner, never the request body.
 * A delayed reply must use the same attachment, including after X → Y → X. */
export function launchMembership(generation: string, cwd: string, runtime: ProcessFingerprint,
  authenticate: (channel: object) => RuntimePeer | undefined, birth = readProcessFingerprint) {
  const root = checkout(cwd);
  const attachments = new Map<object, RuntimePeer>();
  let disposed = false;
  function current(channel: object, role: PeerRole) {
    if (disposed) return;
    try {
      const peer = authenticate(channel);
      if (peer && peer.channel === channel && peer.generation === generation && peer.role === role &&
          same(peer.runtime, runtime) && same(birth(runtime.pid), runtime) && same(birth(peer.process.pid), peer.process) &&
          checkout(peer.checkout) === root && checkout(cwd) === root) return peer;
    } catch { /* no proof */ }
  }
  return {
    attach(channel: object, role: PeerRole, launch?: { generation: string; cwd: string }) {
      if (launch && (launch.generation !== generation || launch.cwd !== cwd)) return;
      const peer = current(channel, role);
      if (!peer || attachments.has(channel)) return;
      const attached = { ...peer, process: { ...peer.process } };
      attachments.set(channel, attached);
      return {
        valid() {
          const live = current(channel, role);
          return !!live && attachments.get(channel) === attached && same(live.process, attached.process);
        },
        dispose() {
          if (attachments.get(channel) === attached) attachments.delete(channel);
        },
      };
    },
    dispose() { disposed = true; attachments.clear(); },
  };
}
