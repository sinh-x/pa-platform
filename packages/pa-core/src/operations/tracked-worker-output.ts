import { spawn } from "node:child_process";
import { TextDecoder } from "node:util";
import { assertNoSensitiveMatch } from "../sensitive-patterns.js";
import { parseReviewEvidenceJson } from "../validation/review-contract.js";
import type { ImplementReceipt } from "../registry/tracked-implement.js";
import type { TrackedRunner } from "../deploy/tracked-run.js";
import type { WorkerObservation } from "./tracked-implement.js";

const limit = 32768;
const text = (v: unknown, max: number): v is string => typeof v === "string" && !!v.trim() && v.length <= max && !/\p{Cc}/u.test(v);
const sha = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
export const replyContract = `Work only on the supplied assignment. You have no interactive terminal. If you need input, stop and make your final reply {"state":"waiting-for-input","question":"..."}. Otherwise make your final reply {"state":"returned","baseSha":"...","endSha":"...","checks":[{"name":"...","sha":"...","result":"passed|failed|not-run"}],"residual":["..."]}. Use one plain JSON object without fences. Keep the required session report and attachment steps. Include its relative reportRef (reports/name.html) in the reply when available. Report actual evidence, including failures. The Manager decides what happens next.`;
/** The producer is the process connected to this private stdout pipe. Neither
 * a path nor an identity in the worker's response selects another assignment. */
export function decodeWorkerReply(bytes: Buffer, receipt: ImplementReceipt): WorkerObservation {
  try {
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
    const reply = parseReviewEvidenceJson(Buffer.from(raw), "implement-reply", limit) as Record<string, unknown>;
    assertNoSensitiveMatch("content", raw);
    if (reply.state === "waiting-for-input" && text(reply.question, 1024)) {
      assertNoSensitiveMatch("content", reply.question);
      return { state: "waiting-for-input", question: reply.question };
    }
    if (reply.state !== "returned" || !sha(reply.baseSha) || !sha(reply.endSha) || !Array.isArray(reply.checks) || reply.checks.length > 128
      || !Array.isArray(reply.residual) || reply.residual.length > 64 || !reply.residual.every(v => text(v, 1024))) return { state: "uncertain" };
    const checks = reply.checks.map(c => {
      if (!c || !text(c.name, 256) || !sha(c.sha) || !["passed", "failed", "not-run"].includes(c.result)) throw new Error("invalid-check");
      assertNoSensitiveMatch("content", c.name);
      return { name: c.name as string, sha: c.sha as string, result: c.result as "passed" | "failed" | "not-run" };
    });
    for (const line of reply.residual) assertNoSensitiveMatch("content", line);
    const reportRef = typeof reply.reportRef === "string" && /^reports\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,190}\.html$/.test(reply.reportRef) ? reply.reportRef : undefined;
    if (reportRef) assertNoSensitiveMatch("path", reportRef);
    return { state: "returned", handback: { ...receipt, baseSha: reply.baseSha, endSha: reply.endSha, checks, residual: reply.residual, ...(reportRef ? { reportRef } : {}) } };
  } catch { return { state: "uncertain" }; }
}

/** A detached supervisor (not the Manager) owns this process. Never forward a
 * TTY, log arbitrary streams, or infer phase acceptance from code zero. */
export function workerRunner(receipt: ImplementReceipt, beforeSpawn: () => void, started: (pid: number) => void, finished: (outcome: WorkerObservation) => void): TrackedRunner {
  return async (binary, args, opts) => {
    beforeSpawn();
    const child = spawn(binary, [...args], { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "ignore"] });
    let size = 0, bound = false;
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk); else chunks.length = 0;
    });
    return new Promise(resolve => {
      child.once("spawn", () => {
        try { opts.onPid?.(child.pid!); started(child.pid!); bound = true; }
        catch { child.kill("SIGTERM"); }
      });
      let failed = false;
      child.once("error", () => { failed = true; });
      child.once("close", (code, signal) => {
        const exitCode = failed ? 127 : code ?? 1;
        const outcome = exitCode !== 0 ? { state: "failed" as const } : !bound || size > limit ? { state: "uncertain" as const } : decodeWorkerReply(Buffer.concat(chunks), receipt);
        try { finished(outcome); } catch { /* No verified return: observation remains uncertain. Never replay the process. */ }
        resolve({ exitCode, signal });
      });
    });
  };
}
