import { taskCall } from "@pa-platform/pa-core/task-client";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { trackedSessionStart } from "@pa-platform/pa-core/tracked-session-start";
import { publishInitialTasks } from "../session-tools.js";

const maxBytes = 64 * 1024;

/** Observation only. Never return instructions, a tool decision or native input. */
export function observeStatusStart(raw: string, env = process.env): void | Promise<void> {
  try {
    if (Buffer.byteLength(raw) > maxBytes) return;
    const event = JSON.parse(raw);
    if (event.hook_event_name !== "SessionStart" || event.source !== "startup") return;
    const start = trackedSessionStart(env, { runtime: "codex", sessionId: event.session_id, cwd: event.cwd });
    if (start && env.PA_TASK_SOCKET) return taskCall(env, { action: "initialize" }).then(() => {}, () => {});
    if (start) publishInitialTasks(env, start.sessionId);
  } catch { /* Keep the existing footer state on malformed input or contention. */ }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes <= maxBytes) chunks.push(chunk);
    }
    if (bytes <= maxBytes) await observeStatusStart(Buffer.concat(chunks).toString("utf8"));
  } catch { /* A failed observation cannot block startup. */ }
}
