import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

// Retain at most one bounded JSONL record. Never copy a prompt, command,
// provider error, or native tool result to the PA activity log.
export class CodexEvents {
  private decoder = new StringDecoder("utf8");
  private pending = "";
  private state: "initial" | "ready" | "active" | "complete" = "initial";
  private thread?: string;
  private failed = false;
  private count = 0;

  constructor(private readonly directory: string, private readonly observe: (name: string) => void) {}

  push(chunk: Buffer) {
    if (this.failed) return;
    for (const part of this.decoder.write(chunk).split(/(?<=\n)/)) {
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
      const pointer = join(this.directory, "session-id-codex.txt");
      try { writeFileSync(pointer, id + "\n", { flag: "wx", mode: 0o600 }); }
      catch { if (readFileSync(pointer, "utf8").trim() !== id) throw Error(); }
      this.thread = id;
      this.state = "ready";
    } else {
      if (!this.thread || ("thread_id" in event && event.thread_id !== this.thread)) throw Error();
      if (type === "turn.started" && this.state === "ready") this.state = "active";
      else if (type === "turn.completed" && this.state === "active") this.state = "complete";
      else if (this.state === "active" && (type === "item.started" || type === "item.updated" || type === "item.completed")) {
        const item = event.item as Record<string, unknown>;
        if (typeof item.type !== "string" || typeof item.id !== "string" || item.type === "error" ||
            ["failed", "declined", "denied", "rejected"].includes(String(item.status)) ||
            item.error || (typeof item.exit_code === "number" && item.exit_code !== 0)) throw Error();
      } else throw Error();
    }
    if (++this.count <= 512) this.observe(type);
  }

  finish(): "complete" | "partial" | "failed" {
    if (this.failed || this.pending || this.decoder.end()) return "failed";
    return this.state === "complete" ? "complete" : "partial";
  }
}
