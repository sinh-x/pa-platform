import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { readProcessFingerprint } from "../deploy/repository-admission.js";
import { launchMembership } from "./membership.js";
import { nativeSocket, receive, frames, monotonic } from "./channel.js";
import type { HookBinding, ReleaseLease } from "./release.js";
import type { NativeCall } from "./request.js";
import { evaluator } from "./supervisor.js";

export interface HeldRelease { binding: HookBinding; lease: ReleaseLease }

// Admit only the launched Pi process or a direct, reviewed Node hook child.
// A shell wrapper or an ambiguous process tree needs separate qualification.
function parentPid(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
}

function hookChild(pid: number, parent: number, runtime: string) {
  const hook = parentPid(pid);
  const worker = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
  if (worker[1] !== fileURLToPath(new URL("../../dist/tracked-hooks/fresh-worker.js", import.meta.url)) ||
      realpathSync(`/proc/${pid}/exe`) !== realpathSync(process.execPath)) return false;
  const ppid = parentPid(hook);
  const argv = readFileSync(`/proc/${hook}/cmdline`, "utf8").split("\0");
  return ppid === parent && realpathSync(`/proc/${hook}/exe`) === realpathSync(process.execPath) &&
    argv[1] === fileURLToPath(new URL(`../../../${runtime}-pa/dist/bridge/hook.js`, import.meta.url)) &&
    (runtime === "codex" || (argv[2] === "PreToolUse" && argv[3] === "--track-only"));
}

export async function serveChecks(held: HeldRelease, generation: string, cwd: string) {
  const { binding, lease } = held;
  const role = binding.runtime === "pi" ? "runtime" : "hook";
  const open = nativeSocket();
  let membership: ReturnType<typeof launchMembership> | undefined;
  const workers = new Map<Socket, { birth: NonNullable<ReturnType<typeof readProcessFingerprint>>; deadline: number }>();
  const active = new Set<Socket>();
  const service = evaluator(binding, generation, () => lease.eligible(), undefined, monotonic);
  const dir = mkdtempSync(`/tmp/pa-hook-${binding.budget}-`);
  const directory = lstatSync(dir, { bigint: true });
  let endpoint: { dev: bigint; ino: bigint } | undefined;
  const path = dir + "/peer";
  const server = createServer({ allowHalfOpen: true }, socket => {
    active.add(socket);
    socket.setTimeout(2500, () => socket.destroy());
    const attachment = membership?.attach(socket, role);
    socket.once("close", () => { active.delete(socket); attachment?.dispose(); });
    if (!attachment) { socket.destroy(); return; }
    function validEntry(value: unknown): value is number {
      const now = monotonic();
      return typeof value === "number" && value <= now && now < value + binding.budget;
    }
    if (role === "hook") {
      let entered: number | undefined;
      let callId: string | undefined;
      frames(socket, async request => {
        // Withdrawals reach a running launch. Read them for every call, both
        // before the evaluator starts and before its answer is confirmed.
        await lease.refresh?.();
        if (!attachment.valid() || !lease.eligible() || request.generation !== generation ||
            typeof request.id !== "string" || request.id.length !== 36) throw Error();
        if (!callId && Object.keys(request).length === 3 && validEntry(request.entered)) {
          entered = request.entered;
          // Healthy callbacks have independent channels. Keep expired or
          // disconnected workers quarantined until their retirement is proven.
          for (const [channel, { birth: previous, deadline }] of workers) {
            const current = readProcessFingerprint(previous.pid);
            if (current?.bootId === previous.bootId && current.startTimeTicks === previous.startTimeTicks) {
              if (channel.destroyed || channel.readableEnded || monotonic() >= deadline) throw Error();
              continue;
            }
            if (!current) {
              try { process.kill(previous.pid, 0); throw Error(); }
              catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
            }
            workers.delete(channel);
          }
          const peer = open.credentials((socket as unknown as { _handle: { fd: number } })._handle.fd);
          const birth = readProcessFingerprint(peer.pid);
          if (!birth || !attachment.valid()) throw Error();
          workers.set(socket, { birth, deadline: entered + binding.budget });
          callId = request.id;
          socket.write(JSON.stringify({ id: callId, generation, binding }) + "\n");
        } else if (validEntry(entered) && request.id === callId && request.done === true && Object.keys(request).length === 3 && socket.writable && !socket.writableEnded) {
          workers.delete(socket);
          socket.end(JSON.stringify({ id: callId, generation, valid: true }) + "\n");
        } else throw Error();
      });
      return;
    }
    receive(socket, request => {
      if (request.generation !== generation || !attachment.valid() || typeof request.id !== "string" ||
          request.id.length !== 36 || !validEntry(request.entered) || !request.call) return socket.destroy();
      const { entered } = request;
      void (async () => {
        await lease.refresh?.();
        return service.check(request.call as NativeCall, binding.budget, entered);
      })().then(async reason => {
        await lease.refresh?.();
        if (!attachment.valid() || !lease.eligible() || !validEntry(request.entered)) return socket.destroy();
        socket.end(JSON.stringify({ id: request.id, generation, reason: reason ?? null }));
      }).catch(() => socket.destroy());
    });
  });
  function close() {
    membership?.dispose();
    for (const socket of active) socket.destroy();
    service.dispose();
    server.close();
    try {
      const parent = lstatSync(dir, { bigint: true });
      if (parent.dev !== directory.dev || parent.ino !== directory.ino) return;
      const peer = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (peer && endpoint && peer.isSocket() && peer.dev === endpoint.dev && peer.ino === endpoint.ino) unlinkSync(path);
      rmdirSync(dir);
    } catch { /* preserve replaced or unverified endpoints */ }
  }
  try {
    const fd = open(path, 0);
    if (!Number.isInteger(fd) || fd < 0) throw Error();
    endpoint = lstatSync(path, { bigint: true });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ fd }, resolve);
    });
  } catch (error) { close(); throw error; }
  return {
    env: { PA_HOOK_GENERATION: generation, PA_HOOK_SOCKET: path, PA_HOOK_OWNER: String(process.pid) },
    attach(pid: number) {
      const runtime = readProcessFingerprint(pid);
      if (!runtime || membership) return;
      membership = launchMembership(generation, cwd, runtime, channel => {
        const socket = channel as Socket & { _handle?: { fd: number } };
        if (socket.destroyed || !socket._handle) return;
        const peer = open.credentials(socket._handle.fd);
        if (!peer || peer.uid !== process.getuid?.()) return;
        const birth = readProcessFingerprint(peer.pid);
        if (!birth || (role === "runtime" ? peer.pid !== pid : !hookChild(peer.pid, pid, binding.runtime))) return;
        return { channel, generation, runtime, role, process: birth, checkout: realpathSync(`/proc/${pid}/cwd`) };
      });
    },
    [Symbol.dispose]: close,
  };
}
