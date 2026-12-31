import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getAiUsageDir, getConfigDir, getDataDir, parseReviewEvidenceJson } from "@pa-platform/pa-core";

export type Operation = "create" | "refresh-today" | "finalize-past";
export interface Selection {
  version: "pa-facts-selection/v1";
  date: string;
  visitAt: string;
  operation: Operation;
  expectedVersion: string | null;
  requestId: string;
}
const reasons = ["busy", "invalid", "unsafe", "unsupported", "unavailable"] as const;
export type FailureReason = typeof reasons[number];
export type CollectionResult =
  | { state: "saved"; version: string; observedAt: string }
  | { state: "reused"; observedAt: string }
  | { state: "failed"; reason?: FailureReason }
  | { state: "conflict" | "unconfirmed" }
  | { state: "unresolved"; groupExited?: () => boolean };
export type Collector = (request: Selection, signal: AbortSignal) => Promise<CollectionResult>;

const unknown = { state: "unconfirmed" } as const;
const exact = (value: object, keys: string) => Object.keys(value).sort().join(",") === keys;

/** A successful process exit alone cannot authorize a queued replacement. */
export function collectionResult(input: Buffer, exit: number | null, request: Selection): CollectionResult {
  try {
    const row = parseReviewEvidenceJson(input, "Daily Facts", 4096) as Record<string, unknown>;
    if (!row || row.version !== "pa-facts-ensure/v1" || row.date !== request.date) return unknown;
    if (exit === 1 && row.saved === false && row.reason === row.outcome &&
        exact(row, "date,outcome,reason,saved,version")) {
      if (row.reason === "conflict") return { state: "conflict" };
      const reason = reasons.find(value => value === row.reason);
      if (reason) return { state: "failed", reason };
      return unknown;
    }
    const observedAt = row.observedAt;
    if (exit !== 0 || typeof observedAt !== "string" || new Date(observedAt).toISOString() !== observedAt) return unknown;
    if (row.outcome === "reused" && row.saved === false && request.operation === "create" &&
        exact(row, "date,observedAt,outcome,saved,version")) return { state: "reused", observedAt };
    const receipt = row.publication as Record<string, unknown>;
    if (!exact(row, "date,observedAt,outcome,publication,saved,version") || row.saved !== true ||
        row.outcome !== (request.operation === "create" ? "created" : "refreshed") ||
        observedAt < request.visitAt || !receipt || !exact(receipt, "operation,requestId,version") ||
        receipt.requestId !== request.requestId || receipt.operation !== request.operation ||
        typeof receipt.version !== "string" || !/^[a-f0-9]{64}$/.test(receipt.version)) return unknown;
    return { state: "saved", version: receipt.version, observedAt };
  } catch { return unknown; }
}

// The listener and pa must come from the same immutable installation. In
// particular never use a PATH lookup or a browser-provided command or root.
function installedCommand() {
  const here = realpathSync(fileURLToPath(import.meta.url));
  const root = /^(\/nix\/store\/[a-z0-9]{32}-pa-platform-[\w.+-]+)\/share\/pa-platform\/packages\/pi-pa\/dist\/daily-facts-runner\.js$/.exec(here)?.[1];
  if (!root) throw Error("Unpackaged listener");
  for (const name of ["pa", "ppa", "cpa"]) {
    const path = root + "/bin/" + name;
    if (realpathSync(path) !== path) throw Error("Unverified launcher");
    accessSync(path, constants.X_OK);
  }
  accessSync(root + "/share/pa-platform/packages/pa-core/dist/daily-facts.node", constants.R_OK);
  return root + "/bin/pa";
}

export const collectWithPa: Collector = async (request, signal) => {
  let command: string;
  try { command = installedCommand(); } catch { return { state: "failed", reason: "unsupported" }; }
  return supervisePa(command, request, signal);
};

// The listener always supplies the verified installed command above. Keep
// command selection and time controls out of the HTTP and selection schemas.
export async function supervisePa(command: string, request: Selection, signal: AbortSignal,
  deadlineMs = 600_000, graceMs = 2000): Promise<CollectionResult> {
  if (signal.aborted) return { state: "failed" };
  const env: NodeJS.ProcessEnv = {
    HOME: process.env.HOME, LANG: "C.UTF-8", NO_COLOR: "1",
    PA_AI_USAGE_HOME: getAiUsageDir(), PA_PLATFORM_DATA: getDataDir(), PA_PLATFORM_CONFIG: getConfigDir(),
  };
  if (process.env.PA_REGISTRY_DB) env.PA_REGISTRY_DB = process.env.PA_REGISTRY_DB;
  return new Promise<CollectionResult>(resolve => {
    const child = spawn(command, ["facts", "ensure", "--date", request.date, "--json", "--selection-stdin"],
      { env, shell: false, detached: true, stdio: "pipe" });
    const chunks: Buffer[] = [];
    let stdout = 0, stderr = 0, aborted = false, closed = false;
    let grace: ReturnType<typeof setTimeout> | undefined, limit: typeof grace;
    const gone = () => {
      if (!child.pid) return true;
      try { process.kill(-child.pid, 0); return false; }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
    };
    const finish = (result: CollectionResult) => {
      closed = true;
      clearTimeout(timeout);
      clearTimeout(grace);
      clearTimeout(limit);
      signal.removeEventListener("abort", stop);
      resolve(result);
    };
    const stop = () => {
      if (aborted || closed) return;
      aborted = true;
      const terminate = (sig: NodeJS.Signals) => {
        if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
        try { process.kill(-child.pid, sig); } catch { /* retain the slot until close */ }
      };
      terminate("SIGTERM");
      grace = setTimeout(() => {
        if (!gone()) terminate("SIGKILL");
      }, graceMs);
      // A reaped leader is no longer a safe signal target. If a descendant
      // retains pipes or the group survives, block further dispatch.
      limit = setTimeout(() => {
        // Pipes may close before the last group member exits. Never
        // signal a reaped leader or use the timeout as proof of exit.
        finish(gone() ? unknown : { state: "unresolved", groupExited: gone });
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }, graceMs * 2 + 100);
    };
    const timeout = setTimeout(stop, deadlineMs);
    signal.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", (bytes: Buffer) => {
      if ((stdout += bytes.length) <= 4096) chunks.push(bytes);
      else stop();
    });
    child.stderr.on("data", (bytes: Buffer) => { if ((stderr += bytes.length) > 4096) stop(); });
    for (const stream of [child, child.stdin, child.stdout, child.stderr]) stream.on("error", stop);
    child.once("close", (code, reason) => {
      if (closed) return;
      if (!gone()) { stop(); return; }
      finish(aborted || reason ? unknown : collectionResult(Buffer.concat(chunks), code, request));
    });
    child.stdin.end(JSON.stringify(request));
  });
}
