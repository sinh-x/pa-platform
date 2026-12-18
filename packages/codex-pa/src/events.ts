import { linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";

// A display-only association must never authorize a hook or transcript lookup.
export const taskThreadFile = "codex-task-thread.sha256";
export function taskThreadDigest(nonce: string, thread: string): string {
  return createHash("sha256").update(JSON.stringify(["pa-task-thread/v1", nonce, thread])).digest("hex");
}

// Publish complete bytes without replacing another writer's binding.
// SessionStart and thread.started may arrive in either order.
export function bindCodexThread(directory: string, id: string): boolean {
  if (!/^[\w-]{1,128}$/.test(id)) throw Error("Invalid thread ID");
  const pointer = join(directory, "session-id-codex.txt");
  const temporary = join(directory, ".thread-" + randomUUID());
  writeFileSync(temporary, id + "\n", { flag: "wx", mode: 0o600 });
  try {
    linkSync(temporary, pointer);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || readFileSync(pointer, "utf8").trim() !== id) throw error;
    return false;
  } finally {
    unlinkSync(temporary);
  }
}

// Retain at most one bounded JSONL record. Never copy a prompt, command,
// provider error, or native tool result to the PA activity log.
export class CodexEvents {
  private decoder = new TextDecoder("utf-8", { fatal: true });
  private pending = "";
  private state: "initial" | "ready" | "active" | "complete" = "initial";
  private thread?: string;
  private failed = false;
  private count = 0;
  private readonly activeItems = new Map<string, string>();

  constructor(private readonly directory: string, private readonly observe: (name: string) => void) {}

  push(chunk: Buffer) {
    if (this.failed) return;
    let text: string;
    try { text = this.decoder.decode(chunk, { stream: true }); }
    catch { this.failed = true; return; }
    for (const part of text.split(/(?<=\n)/)) {
      if (this.pending.length + part.length > 1024 * 1024) { this.failed = true; return; }
      this.pending += part;
      if (!part.endsWith("\n")) continue;
      try { this.record(JSON.parse(this.pending)); }
      catch { this.failed = true; }
      this.pending = "";
      if (this.failed) return;
    }
  }

  private record(event: Record<string, unknown>) {
    const type = event.type;
    if (type === "thread.started" && this.state === "initial") {
      const id = event.thread_id;
      if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id)) throw Error();
      bindCodexThread(this.directory, id);
      this.thread = id;
      this.state = "ready";
    } else {
      if (!this.thread || ("thread_id" in event && event.thread_id !== this.thread)) throw Error();
      if (type === "turn.started" && this.state === "ready") this.state = "active";
      else if (this.state === "ready" && type === "item.completed") {
        // Codex 0.177.4 emits this advisory as an error item before the
        // turn for local providers. Never relax checks on actual tool results.
        const item = event.item as Record<string, unknown>;
        if (item.type !== "error" || typeof item.id !== "string" || !item.id ||
            Object.keys(item).length !== 3 || typeof item.message !== "string" ||
            !/^Model metadata for `[a-zA-Z0-9._/-]{1,128}` not found\. Defaulting to fallback metadata; this can degrade performance and cause issues\.$/.test(item.message)) throw Error();
      } else if (type === "turn.completed" && this.state === "active") {
        if (this.activeItems.size) throw Error();
        this.state = "complete";
      }
      else if (this.state === "active" && (type === "item.started" || type === "item.updated" || type === "item.completed")) {
        const item = event.item as Record<string, unknown>;
        if (typeof item.type !== "string" || !item.type || typeof item.id !== "string" || !item.id ||
            item.type === "error" || item.error != null ||
            (item.status !== undefined && typeof item.status !== "string") ||
            ["declined", "denied", "rejected"].includes(String(item.status))) throw Error();
        // Remember only bounded identities, never tool input or output.
        if (item.id.length > 256 || item.type.length > 128) throw Error();
        const previous = this.activeItems.get(item.id);
        if (previous && previous !== item.type) throw Error();
        if (type !== "item.completed") {
          if ((previous && type === "item.started") || (!previous && this.activeItems.size >= 1024) ||
              item.exit_code != null || (item.status !== undefined && item.status !== "in_progress")) throw Error();
          this.activeItems.set(item.id, item.type);
        } else {
          this.activeItems.delete(item.id);
          if (item.type === "command_execution") {
            if (typeof item.command !== "string" || !item.command ||
                (item.status !== "failed" && (item.status !== "completed" || item.exit_code !== 0))) throw Error();
          } else if (item.exit_code != null ||
              ((item.status !== undefined || item.type === "file_change" || item.type === "mcp_tool_call") &&
               item.status !== "completed")) throw Error();
        }
        // A command such as grep can return 1 during an otherwise successful
        // turn. Only accept the native completed-command shape, and continue
        // checking the rest of the stream and the separate PA denial marker.
        if (item.status === "failed" || (item.exit_code != null && item.exit_code !== 0)) {
          if (type !== "item.completed" || item.type !== "command_execution" || item.status !== "failed" ||
              typeof item.command !== "string" || !item.command || typeof item.exit_code !== "number" ||
              !Number.isInteger(item.exit_code) || item.exit_code < 1 || item.exit_code > 255) throw Error();
          if (++this.count <= 512) this.observe("command.nonzero");
          return;
        }
      } else throw Error();
    }
    if (++this.count <= 512) this.observe(type);
  }

  finish(): "complete" | "partial" | "failed" {
    if (this.failed || this.pending) return "failed";
    try { this.decoder.decode(); } // Reject a truncated final UTF-8 sequence.
    catch { return "failed"; }
    return this.state === "complete" ? "complete" : "partial";
  }
}
