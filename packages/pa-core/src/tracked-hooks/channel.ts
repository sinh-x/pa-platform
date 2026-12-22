import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import { trackedToolDenial } from "../tracked-tool-safety.js";
import type { NativeCall } from "./request.js";

const unavailable = trackedToolDenial("sensitive-policy-unavailable");
const limit = 256 * 1024;
// Resolve before the native event starts. A missing addon must not prevent
// a managed or standalone consumer from loading its own controls.
const connector = (() => {
  try { return createRequire(import.meta.url)("../../dist/pi-task-peer.node"); }
  catch { return undefined; }
})();
export function nativeSocket() {
  if (typeof connector !== "function" || typeof connector.credentials !== "function") throw Error();
  return connector;
}

export function receive(socket: Socket, accept: (value: Record<string, unknown>) => void, maximum = limit) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  socket.on("error", () => socket.destroy());
  socket.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > maximum) socket.destroy();
    else chunks.push(chunk);
  });
  socket.once("end", () => {
    try { if (bytes <= maximum) accept(JSON.parse(Buffer.concat(chunks).toString())); }
    catch { socket.destroy(); }
  });
}

export { freshCheck } from "./fresh.js";

/** Ordered, bounded exchange for a fresh worker. Unexpected frames close
 * the channel instead of being applied to the next call. */
export function frames(socket: Socket, accept: (message: Record<string, unknown>) => Promise<void>) {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("error", () => socket.destroy());
  socket.on("data", (part: string) => {
    buffer += part;
    if (Buffer.byteLength(buffer) > limit) { socket.destroy(); return; }
    if (!buffer.includes("\n")) return;
    if (buffer.indexOf("\n") !== buffer.length - 1) { socket.destroy(); return; }
    try { void accept(JSON.parse(buffer)).catch(() => socket.destroy()); }
    catch { socket.destroy(); }
    buffer = "";
  });
}

// Linux hrtime shares a monotonic origin across the launcher and its children.
export const monotonic = () => Number(process.hrtime.bigint()) / 1e6;

// The address encodes the outer timer hint. Changing it cannot reach the
// bound socket. The server independently applies the retained launch budget.
export function decisionTime(env: NodeJS.ProcessEnv, entered = monotonic(), now = monotonic) {
  const match = /^\/tmp\/pa-hook-(\d{1,4})-[a-zA-Z0-9]+\/peer$/.exec(env.PA_HOOK_SOCKET ?? "");
  const deadline = entered + (match ? Math.min(2000, Number(match[1])) : env.PA_HOOK_SOCKET ? 0 : 2000);
  return { entered, deadline, expired: () => !(now() < deadline), remaining: () => Math.max(0, deadline - now()) };
}
export type DecisionTime = ReturnType<typeof decisionTime>;

// Serialize observations without making the tool decision wait for disk.
// A stalled sink can occupy one operation and a bounded backlog only.
let tail = Promise.resolve();
let queued = 0;
export function recordActivity(path: string, line: string) {
  if (queued >= 256) return;
  queued++;
  tail = tail.then(async () => {
    await mkdir(dirname(path), { recursive: true });
    const file = await open(path, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY |
      constants.O_NONBLOCK | constants.O_NOFOLLOW, 0o600);
    try { if ((await file.stat()).isFile()) await file.writeFile(line); }
    finally { await file.close(); }
  }).catch(() => {}).finally(() => { queued--; });
}
export function activityDrained() { return tail; }

export type Check = (call: NativeCall) => Promise<string | undefined>;

/** One request per connection. The launch supervisor owns the worker even
 * when the native callback process is torn down immediately after a denial. */
export function callback(env: NodeJS.ProcessEnv, time = decisionTime(env)): Check {
  return async call => {
    const { entered } = time;
    const generation = env.PA_HOOK_GENERATION;
    const path = env.PA_HOOK_SOCKET;
    const pid = Number(env.PA_HOOK_OWNER);
    if (!path?.startsWith("/tmp/pa-hook-") || !generation || !Number.isSafeInteger(pid) || pid <= 0) return unavailable;
    try {
      const id = randomUUID();
      const message = JSON.stringify({ id, generation, entered, call });
      if (Buffer.byteLength(message) > limit || time.expired()) return unavailable;
      const fd = nativeSocket()(path, pid);
      if (!Number.isInteger(fd) || fd < 0) return unavailable;
      const socket = new Socket({ fd, readable: true, writable: true, allowHalfOpen: true });
      return await new Promise<string | undefined>(resolve => {
        const timer = setTimeout(() => finish(unavailable), time.remaining());
        function finish(reason: string | undefined) {
          clearTimeout(timer);
          resolve(reason);
          setImmediate(() => socket.destroy());
        }
        socket.once("close", () => finish(unavailable));
        receive(socket, reply => {
          if (reply.id !== id || reply.generation !== generation || time.expired() ||
              Object.keys(reply).length !== 3) return finish(unavailable);
          finish(reply.reason === null ? undefined :
            typeof reply.reason === "string" && reply.reason.length > 0 && reply.reason.length <= 2000 ? reply.reason : unavailable);
        });
        if (time.expired()) return finish(unavailable);
        socket.end(message);
      });
    } catch { return unavailable; }
  };
}
