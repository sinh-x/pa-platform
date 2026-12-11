import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const SESSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const REASONS = new Set(["startup", "resume", "new", "clear", "fork", "compact", "reload", "quit", "logout", "prompt_input_exit", "other"]);

type Runtime = "claudecode" | "pi";

export function shouldRecordPassively(env: NodeJS.ProcessEnv): boolean {
  return !env["PA_DEPLOYMENT_ID"] && env["PA_TRACK_ONLY"] !== "1";
}

function privateDirectory(path: string, uid: number): void {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) throw new Error("Not a private recording directory");
}

/** Observation only. Does not read transcript files, run gates, or bind a deployment. */
export function recordPassiveSession(runtime: Runtime, event: "start" | "end", input: {
  sessionId: unknown; cwd?: unknown; reason?: unknown;
}, env: NodeJS.ProcessEnv = process.env): void {
  try {
    if (!shouldRecordPassively(env) || (runtime !== "pi" && runtime !== "claudecode") || (event !== "start" && event !== "end")) return;
    if (typeof input.sessionId !== "string" || input.sessionId.length !== 36 || !SESSION_ID.test(input.sessionId)) return;
    const uid = process.getuid?.();
    if (uid === undefined) return;
    const configured = env["PA_AI_USAGE_HOME"];
    const home = env["HOME"] || homedir();
    const root = !configured ? join(home, "Documents", "ai-usage") : configured === "~" ? home
      : configured.startsWith("~/") ? join(home, configured.slice(2)) : configured;
    if (!isAbsolute(root)) return;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const dir = join(root, "passive-sessions"), runtimeDir = join(dir, runtime);
    privateDirectory(dir, uid);
    privateDirectory(runtimeDir, uid);
    const sessionId = input.sessionId.toLowerCase();
    const row = {
      schemaVersion: "pa-passive-session/v1", runtime, sessionId, event, timestamp: new Date().toISOString(),
      ...(typeof input.cwd === "string" && input.cwd.length <= 4096 && isAbsolute(input.cwd) && !/[\u0000-\u001f\u007f]/u.test(input.cwd) ? { cwd: input.cwd } : {}),
      ...(typeof input.reason === "string" && REASONS.has(input.reason) ? { reason: input.reason } : {}),
    };
    const fd = openSync(join(runtimeDir, `${sessionId}.jsonl`), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) return;
      writeSync(fd, `${JSON.stringify(row)}\n`);
    } finally { closeSync(fd); }
  } catch { /* Unavailable recording must not affect the runtime. */ }
}
