import { parseReviewEvidenceJson } from "../validation/review-contract.js";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { performance } from "node:perf_hooks";
import { MAX_TREEHOUSE_JSON_BYTES, TREEHOUSE_TIMEOUT_MS } from "../deploy/treehouse.js";

interface ObserverInvocation {
  readonly executable: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

type ObserverResult =
  | { ok: true; exitCode: 0 | 2; payload: unknown }
  | { ok: false };

const failure = Object.freeze({ ok: false } as const);

/** Internal only. The caller verifies the binary, primary checkout and read environment
 * before invoking, and validates the envelope before using either exit code. */
export async function runObserver(
  input: ObserverInvocation,
  // Isolated process tests may shorten, never extend, the production deadline.
  timeoutMs = TREEHOUSE_TIMEOUT_MS,
): Promise<ObserverResult> {
  const deadline = performance.now() + timeoutMs;
  try {
    if (!isAbsolute(input.executable) || !isAbsolute(input.cwd) || !input.env ||
        !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > TREEHOUSE_TIMEOUT_MS) return failure;

    // Node otherwise propagates ambient coverage even with an explicit env.
    const env = Object.assign(Object.create(null), input.env, { NODE_V8_COVERAGE: undefined });
    // A detached sweep has a surviving group supervisor. Never create
    // a second session that can outlive the shorter launch deadline.
    const supervised = process.connected && process.platform === "linux" &&
      readFileSync("/proc/self/stat", "utf8").split(") ").at(-1)?.split(" ")[3] === String(process.pid);
    const child = spawn(input.executable, ["--json"], {
      cwd: input.cwd, env, detached: !supervised, shell: false, stdio: ["ignore", "pipe", "pipe"],
    });
    return await new Promise<ObserverResult>((resolve) => {
      let settled = false;
      let exited = false;
      const chunks: Buffer[] = [];
      let bytes = 0;
      const timer = setTimeout(fail, Math.max(1, deadline - performance.now()));

      function fail(): void {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const pid = child.pid;
        // A detached Linux child leads a fresh session. Its group survives while
        // descendants hold pipes. Never retry a signal against a recycled ID.
        if (pid && pid > 1 && pid !== process.pid && !(exited && existsSync(`/proc/${pid}`))) {
          try { process.kill(supervised ? pid : -pid, "SIGKILL"); } catch { /* Already gone or cleanup unavailable. */ }
        }
        child.stdout.destroy();
        child.stderr.destroy();
        resolve(failure);
      }

      child.on("error", fail);
      child.stdout.on("error", fail);
      child.stderr.on("error", fail);
      child.stderr.once("data", fail);
      child.stdout.on("data", (chunk: Buffer) => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > MAX_TREEHOUSE_JSON_BYTES || performance.now() >= deadline) return fail();
        chunks.push(chunk);
      });
      child.once("exit", (code) => {
        exited = true;
        if (code !== 0 && code !== 2) fail();
      });
      // Wait for both pipes even when the leader has already returned.
      child.once("close", (code) => {
        if (settled) return;
        if ((code !== 0 && code !== 2) || performance.now() >= deadline) return fail();
        try {
          // A provider that leaves background workers after closing both pipes
          // has not completed a clean observation.
          if (!child.pid || existsSync(`/proc/${child.pid}`)) return fail();
          try {
            process.kill(-child.pid, 0);
            return fail();
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") return fail();
          }
          const limit = code === 2 ? 4096 : MAX_TREEHOUSE_JSON_BYTES;
          if (bytes > limit) return fail();
          const raw = Buffer.concat(chunks, bytes);
          const payload = parseReviewEvidenceJson(raw, "observer", limit);
          // Go emits unsigned decimal integers here. Reject fractional and
          // exponent tokens before a rounded JS number can stand for zero.
          for (const [token] of raw.toString("utf8").matchAll(/"(?:[^"\\]|\\.)*"|[-+0-9.eE]+/g)) {
            if (/^[-0-9]/.test(token) && !/^\d+$/.test(token)) return fail();
          }
          if (performance.now() >= deadline) return fail();
          settled = true;
          clearTimeout(timer);
          resolve({ ok: true, exitCode: code, payload });
        } catch {
          fail();
        }
      });
    });
  } catch {
    return failure;
  }
}
