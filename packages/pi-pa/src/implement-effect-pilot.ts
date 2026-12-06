import { spawn } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readProcessFingerprint } from "@pa-platform/pa-core";
import { checkImplementEffect, executeImplementEffect, holdImplementScope, ImplementEffectDenied, type HeldImplementScope } from "./implement-effect-executor.js";

// Fixed protocol peer for the disposable pilot. It cannot write to the host
// checkout or obtain a host command route. READY attests the read-only checkout
// and the actual directory identities seen inside its own mount namespace.
const PEER = String.raw`
  const fs = require('node:fs');
  const path = require('node:path');
  const cwd = process.cwd(), scope = process.argv[1];
  const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n').map(line => line.split(' '));
  const visible = mounts.filter(m => m[4] === cwd || m[4].startsWith(cwd + '/'));
  if (visible.length !== 1 || visible[0][4] !== cwd || !visible[0][5].split(',').includes('ro')) process.exit(2);
  const id = name => { const s = fs.lstatSync(name, { bigint: true }); if (!s.isDirectory()) process.exit(2); return s.dev + ':' + s.ino; };
  // Hold a fixed descendant from READY until DONE. Verify that its actual
  // mount is read-only without creating or truncating any checkout entry.
  const childCheck = "const fs = require('node:fs'); try { const fd = fs.openSync('.git', fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW); fs.closeSync(fd); process.exit(2); } catch (error) { if (error.code !== 'EROFS') process.exit(2); } process.stdout.write('READY\\n'); process.stdin.resume();";
  const descendant = require('node:child_process').spawn(process.execPath, ['-e', childCheck], { stdio: ['pipe', 'pipe', 'ignore'] });
  const fail = () => process.exit(2);
  descendant.on('error', fail);
  descendant.stdin.on('error', fail);
  let ready = '', finishing = false;
  descendant.once('close', (code, signal) => {
    if (!finishing || code !== 0 || signal !== null) fail();
    process.stdout.write('SETTLED\n');
  });
  descendant.stdout.setEncoding('utf8');
  descendant.stdout.on('data', chunk => {
    ready += chunk;
    if (!'READY\n'.startsWith(ready)) fail();
    if (ready !== 'READY\n') return;
    process.stdout.write('READY ' + id(cwd) + ' ' + id(path.join(cwd, scope)) + '\n');
    const lines = require('node:readline').createInterface({ input: process.stdin });
    let submitted = false;
    lines.on('line', line => {
      if (finishing || descendant.exitCode !== null || descendant.signalCode !== null) fail();
      if (!submitted && line.startsWith('REQUEST ')) { submitted = true; process.stdout.write(line + '\n'); }
      else if (line === 'DONE') {
        finishing = true;
        lines.close();
        descendant.stdin.end();
      } else fail();
    });
    lines.once('close', () => { if (!finishing) fail(); process.stdin.destroy(); });
  });
`;
const MAX_REQUEST_BYTES = 16_384;
const DEADLINE_MS = 10_000;

export interface PilotAttempt { readonly scope: string; readonly request: unknown }
/** Trusted supervisor boundary, not part of the peer protocol. */
export type PilotEffectBoundary = (effect: () => void, scope: string, request: string) => void;
export interface PilotObservation {
  readonly scope: string;
  readonly supervisorPid: number;
  readonly simultaneousReadyScopes: number;
  /** The operation request was sent to the isolated peer, not merely launched. */
  readonly dispatched: boolean;
  readonly outcome: "applied" | "denied";
  readonly denial?: ImplementEffectDenied["code"];
}

function immutableExecutable(path: string): string {
  const physical = realpathSync(path), stat = lstatSync(physical);
  if (!physical.startsWith("/nix/store/") || !stat.isFile() || stat.uid !== 0
    || (stat.mode & 0o022) || !(stat.mode & 0o111)) throw new Error("P0 pilot requires an immutable Nix executable");
  return physical;
}

function bubblewrap(): string {
  for (const directory of (process.env.PATH ?? "").split(":")) {
    if (isAbsolute(directory)) {
      try { return immutableExecutable(join(directory, "bwrap")); }
      catch { /* Unsupported candidates are not a fallback. */ }
    }
  }
  throw new Error("P0 pilot requires immutable bubblewrap");
}

export function assertDisposableImplementCheckout(worktree: string): void {
  const root = dirname(worktree);
  if (process.platform !== "linux" || basename(worktree) !== "checkout" || dirname(root) !== realpathSync(tmpdir())
    || !/^pap353-pilot-[A-Za-z0-9]+$/.test(basename(root)) || /[\s\\]/.test(worktree)
    || realpathSync(worktree) !== worktree) throw new Error("P0 pilot requires a private disposable checkout");
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new Error("P0 pilot requires a private disposable checkout");
}

// The pilot exposes only a small, plain fixture. In particular, a read-only
// mount alone would not stop connecting to a pathname socket in that mount.
function assertPlainFixture(worktree: string): void {
  // A same-device bind mount need not change st_dev. A submount could expose
  // different inputs to the supervisor than to the peer's nonrecursive bind.
  const mounts = readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n");
  if (mounts.some(line => line.split(" ")[4]?.startsWith(`${worktree}/`))) throw new Error("P0 pilot fixture contains a submount");
  const device = lstatSync(worktree).dev;
  let remaining = 4096;
  const inspect = (path: string, depth: number) => {
    if (--remaining < 0 || depth > 16) throw new Error("P0 pilot fixture exceeds bound");
    const stat = lstatSync(path);
    if (stat.dev !== device || (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1))) throw new Error("P0 pilot fixture contains an unsupported entry");
    if (stat.isDirectory()) for (const name of readdirSync(path)) inspect(join(path, name), depth + 1);
  };
  inspect(worktree, 0);
}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  // A sibling can fail before the stage that awaits this promise. Keep its
  // original rejection for the consumer without an unhandled rejection.
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

function launchPeer(scope: HeldImplementScope, request: string, bwrap: string, node: string) {
  const { worktree, directory } = scope;
  const child = spawn(bwrap, ["--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
    "--ro-bind", "/nix/store", "/nix/store", "--proc", "/proc", "--dev", "/dev", "--ro-bind", worktree.path, worktree.path,
    "--chdir", worktree.path, "--clearenv", "--", node, "-e", PEER, directory.name], { env: {}, stdio: ["pipe", "pipe", "ignore"] });
  const born = child.pid === undefined ? undefined : readProcessFingerprint(child.pid);
  const ready = deferred<void>(), received = deferred<string>();
  const identity = (d: { device: bigint; inode: bigint }) => `${d.device}:${d.inode}`;
  let phase: "ready" | "request" | "received" | "finishing" | "settled" = "ready", submitted = false, failed = false;
  let pending = "";
  const fail = () => {
    failed = true;
    const error = new Error("P0 worker channel or process identity rejected");
    ready.reject(error); received.reject(error);
  };
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once("close", (code, signal) => { if (phase !== "settled" || pending) fail(); resolve({ code, signal }); });
  });
  const assertLive = () => {
    const current = born && readProcessFingerprint(born.pid);
    if (failed || !born || !current || born.startTimeTicks !== current.startTimeTicks || born.bootId !== current.bootId
      || child.exitCode !== null || child.signalCode !== null) throw new Error("P0 worker is not the same live launch");
    const stat = readFileSync(`/proc/${born.pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    if (!["R", "S", "D", "I"].includes(state)) throw new Error("P0 worker is no longer running");
    return born.pid;
  };
  child.once("error", fail);
  child.stdin.on("error", fail);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    pending += chunk;
    if (Buffer.byteLength(pending) > MAX_REQUEST_BYTES + 128) { fail(); child.kill("SIGKILL"); return; }
    let newline: number;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
      try {
        // SETTLED can arrive buffered after exit; it matters only with a
        // clean process close, after the fixed descendant closed cleanly.
        if (phase === "finishing" && line === "SETTLED") { phase = "settled"; continue; }
        assertLive();
        if (phase === "ready" && line === `READY ${identity(worktree)} ${identity(directory)}`) {
          phase = "request"; ready.resolve();
        } else if (phase === "request" && submitted && line === `REQUEST ${request}`) {
          phase = "received"; received.resolve(line.slice("REQUEST ".length));
        } else { fail(); child.kill("SIGKILL"); }
      } catch { fail(); child.kill("SIGKILL"); }
    }
  });
  return {
    scope, ready: ready.promise, received: received.promise, closed, assertLive,
    submit() { assertLive(); if (phase !== "request" || submitted) throw new Error("P0 duplicate or early worker request"); submitted = true; child.stdin.write(`REQUEST ${request}\n`); },
    finish() {
      assertLive();
      if ((phase !== "received" && !(phase === "request" && !submitted)) || pending) throw new Error("P0 worker request did not settle");
      phase = "finishing";
      child.stdin.end("DONE\n");
    },
    cleanExit(result: Awaited<typeof closed>) { return !failed && result.code === 0 && result.signal === null; },
    cancel() { fail(); child.kill("SIGKILL"); },
  };
}

const activePilots = new Set<string>();

/** Disposable P0 demonstrator, not a registered tool or managed worker lane.
 * The trusted fixture caller is the only host-side writer and must not mutate
 * or expose the checkout until this returns. The broker is the only write path
 * for these peers: no repository write mount, host IPC, Git, or raw fallback.
 * No production ticket/lease/attempt grant or durable recovery is implied. */
export async function runImplementEffectPilot(worktree: string, attempts: readonly PilotAttempt[], withEffect: PilotEffectBoundary = effect => effect()): Promise<readonly PilotObservation[]> {
  assertDisposableImplementCheckout(worktree);
  return runIsolatedImplementPeers(worktree, attempts, withEffect);
}

export function boundedImplementRequest(request: unknown): string {
  const bytes = JSON.stringify(request);
  if (bytes === undefined || Buffer.byteLength(bytes) > MAX_REQUEST_BYTES) throw new Error("P0 worker request is not bounded JSON");
  return bytes;
}

/** Internal fixture supervisor. Callers must provide exclusive host-side
 * custody and a private, physical checkout; do not expose as a tool. */
export async function runIsolatedImplementPeers(worktree: string, attempts: readonly PilotAttempt[], withEffect: PilotEffectBoundary,
  onFenced?: () => void): Promise<readonly PilotObservation[]> {
  if (process.platform !== "linux" || /[\s\\]/.test(worktree) || realpathSync(worktree) !== worktree) throw new Error("P0 pilot requires a physical Linux worktree");
  if (attempts.length < 1 || attempts.length > 8) throw new Error("P0 pilot requires 1–8 scoped attempts");
  const scopes: (ReturnType<typeof holdImplementScope> & { request: string })[] = [];
  try {
    for (const attempt of attempts) {
      const request = boundedImplementRequest(attempt.request);
      scopes.push({ ...holdImplementScope(worktree, attempt.scope), request });
    }
    return await runHeldPilot(worktree, scopes, withEffect, onFenced);
  } finally {
    for (const scope of scopes) scope.close();
  }
}

async function runHeldPilot(worktree: string, scopes: readonly { scope: HeldImplementScope; request: string }[], withEffect: PilotEffectBoundary,
  onFenced?: () => void): Promise<readonly PilotObservation[]> {
  const inode = (d: { device: bigint; inode: bigint }) => `${d.device}:${d.inode}`;
  if (new Set(scopes.map(({ scope }) => inode(scope.directory))).size !== scopes.length) throw new Error("P0 pilot has conflicting write scopes");
  const key = inode(scopes[0]!.scope.worktree);
  if (scopes.some(({ scope }) => inode(scope.worktree) !== key) || activePilots.has(key)) throw new Error("P0 pilot worktree identity changed or is already held");
  assertPlainFixture(worktree);
  const bwrap = bubblewrap(), node = immutableExecutable(process.execPath);
  const peers: ReturnType<typeof launchPeer>[] = [];
  const timer = new AbortController();
  activePilots.add(key);
  let settled = false, closing = false;
  try {
    for (const { scope, request } of scopes) peers.push(launchPeer(scope, request, bwrap, node));
    const attempt = async () => {
      await Promise.all(peers.map(peer => peer.ready));
      // READY starts a channel, not an operation. Check the full request and
      // both effective endpoints before sending any operation over that pipe.
      const submissions = await Promise.all(peers.map(async (peer, index) => {
        const bytes = scopes[index]!.request;
        try { checkImplementEffect(peer.scope, JSON.parse(bytes)); }
        catch (error) {
          if (!(error instanceof ImplementEffectDenied)) throw error;
          return { bytes, dispatched: false as const, denial: error };
        }
        peer.submit();
        return { bytes: await peer.received, dispatched: true as const };
      }));
      const observations = peers.map((peer, index): PilotObservation => {
        const pids = peers.map(other => other.assertLive());
        const submission = submissions[index]!;
        const base = { scope: peer.scope.directory.name, supervisorPid: pids[index]!, simultaneousReadyScopes: pids.length, dispatched: submission.dispatched };
        let effectOpen = true, invoked = false, applied = false;
        let denial: ImplementEffectDenied | undefined;
        try {
          withEffect(() => {
            if (closing || !effectOpen || invoked) throw new Error("P0 effect callback is not live or was already used");
            invoked = true;
            try {
              if (!submission.dispatched) throw submission.denial;
              // The admitted request is byte-bound to the returned frame. Check
              // identity and the namespace again at the actual effect boundary.
              peer.assertLive();
              executeImplementEffect(peer.scope, JSON.parse(submission.bytes));
              applied = true;
            } catch (error) {
              if (error instanceof ImplementEffectDenied) denial = error;
              throw error;
            }
          }, peer.scope.directory.name, submission.bytes);
        } catch (error) {
          if (!denial || error !== denial) throw error;
        } finally {
          effectOpen = false;
        }
        if (denial) return { ...base, outcome: "denied", denial: denial.code };
        if (!applied) throw new Error("P0 effect callback did not settle");
        return { ...base, outcome: "applied" };
      });
      for (const peer of peers) peer.finish();
      const exits = await Promise.all(peers.map(peer => peer.closed));
      if (exits.some((exit, index) => !peers[index]!.cleanExit(exit))) throw new Error("P0 worker did not settle cleanly");
      return observations;
    };
    const deadline = delay(DEADLINE_MS, null, { signal: timer.signal }).then(() => { throw new Error("P0 worker deadline exceeded"); });
    const observations = await Promise.race([attempt(), deadline]);
    settled = true;
    return observations;
  } finally {
    closing = true;
    timer.abort();
    if (!settled) {
      for (const peer of peers) peer.cancel();
      await Promise.all(peers.map(peer => peer.closed));
    }
    // After the pipes close, no peer has any host write route and the broker
    // will not execute stale callbacks. Only the native owner may record
    // fenced effects; it may still refuse if any outcome was not observed.
    if (onFenced) onFenced();
    if (settled || onFenced) activePilots.delete(key);
  }
}
