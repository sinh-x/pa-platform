import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { trackedToolDenial } from "../tracked-tool-safety.js";
import type { HookBinding } from "./release.js";
import type { NativeCall } from "./request.js";

const reasons = new Set(["invalid-call", "sensitive-policy-unavailable", "protected-path", "direct-deletion",
  "destructive-command", "arbitrary-output", "ambiguous-output", "path-traversal", "symlink-escape"]);
const unavailable = trackedToolDenial("sensitive-policy-unavailable");

export function decisionBudget(windowMs: number, setupMs: number, marginMs: number) {
  if (![windowMs, setupMs, marginMs].every(n => Number.isFinite(n) && n >= 0)) return 0;
  return Math.max(0, Math.min(2000, windowMs - setupMs - Math.max(250, marginMs)));
}

export function validate(reply: unknown) {
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) return unavailable;
  const { api, decision, reason } = reply as Record<string, unknown>;
  if (api !== "pa-tool-check/v1") return unavailable;
  const size = Object.keys(reply).length;
  if (decision === "pass" && size === 2) return;
  if (decision === "deny" && size === 3 && typeof reason === "string" && reasons.has(reason)) {
    return trackedToolDenial(reason as Parameters<typeof trackedToolDenial>[0]);
  }
  return unavailable;
}

function spawnWorker() {
  return fork(new URL("../../dist/tracked-hooks/worker.js", import.meta.url), [], {
    execArgv: [], env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "json",
  });
}

/** One owner per launch. Admission and revocation predicates are in-memory
 * snapshots supplied by the supervisor. Never run a blocking probe here. */
export function evaluator(binding: HookBinding, generation: string, eligible: () => boolean,
  spawn = spawnWorker, now = () => performance.now()) {
  let worker: ChildProcess | undefined;
  let pending: ((message?: unknown) => void) | undefined;
  let closed = false;
  let stopping = false;
  let waiting = false;
  function retire() {
    if (!worker || stopping) return;
    stopping = true;
    const child = worker;
    setImmediate(() => {
      if (child !== worker) return;
      try { child.kill("SIGKILL"); } catch { /* quarantined until close */ }
    });
  }
  function start() {
    const child = spawn();
    worker = child;
    child.on("message", message => { if (worker === child) pending ? pending(message) : retire(); });
    child.on("error", () => { if (worker === child) { pending?.(); retire(); } });
    child.once("disconnect", () => { if (worker === child) { pending?.(); retire(); } });
    child.once("close", () => {
      if (worker !== child) return;
      pending?.();
      worker = undefined;
      stopping = false;
    });
    return child;
  }
  return {
    async check(call: NativeCall, budget = 2000, entered = now()): Promise<string | undefined> {
      const deadline = entered + Math.min(binding.budget, budget);
      if (!Number.isFinite(deadline) || now() >= deadline || closed || pending || waiting) return unavailable;
      // A failed Pi worker stays quarantined until close. Give the next call
      // only its own remaining time to observe that retirement, never a retry.
      if (stopping && worker && binding.runtime === "pi") {
        waiting = true;
        const previous = worker;
        try {
          await new Promise<void>(resolve => {
            const timer = setTimeout(finish, Math.max(0, deadline - now()));
            function finish() {
              previous.off("close", finish);
              clearTimeout(timer);
              resolve();
            }
            previous.once("close", finish);
          });
        } finally { waiting = false; }
      }
      if (stopping || closed || pending || now() >= deadline) return unavailable;
      try {
        if (!eligible()) return unavailable;
        const id = randomUUID();
        const message = { id, generation, binding, call };
        if (Buffer.byteLength(JSON.stringify(message)) > 256 * 1024 || now() >= deadline) return unavailable;
        return await new Promise<string | undefined>(resolve => {
          function finish(answer?: unknown) {
            if (pending !== finish) return;
            pending = undefined;
            clearTimeout(timer);
            let reason: string | undefined = unavailable;
            try {
              const response = answer as Record<string, unknown>;
              if (!closed && response?.id === id && response.generation === generation &&
                  Object.keys(response).length === 3 && eligible() && now() < deadline) reason = validate(response.reply);
            } catch { /* invalid channel or authorization */ }
            resolve(reason);
            if (reason === unavailable || binding.runtime !== "pi") retire();
          }
          const timer = setTimeout(finish, Math.max(0, deadline - now()));
          pending = finish;
          try {
            const child = worker ?? start();
            if (now() >= deadline) return finish();
            child.send(message, error => { if (error) finish(); });
          } catch { finish(); }
        });
      } catch { return unavailable; }
    },
    dispose() { closed = true; pending?.(); retire(); },
    get drained() { return !worker; },
  };
}
