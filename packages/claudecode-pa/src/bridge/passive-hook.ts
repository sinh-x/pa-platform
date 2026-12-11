#!/usr/bin/env node
import { readSync } from "node:fs";
import { recordPassiveSession, shouldRecordPassively } from "@pa-platform/pa-core/passive-recording";

// Distinct from the managed bridge: no permission decisions or session environment changes.
if (shouldRecordPassively(process.env)) {
  try {
    const data = Buffer.alloc(64 * 1024 + 1);
    let size = 0, count: number;
    while (size < data.length && (count = readSync(0, data, size, data.length - size, null)) > 0) size += count;
    if (size < data.length) {
      const input = JSON.parse(data.toString("utf8", 0, size)) as Record<string, unknown>;
      if (input["agent_id"] === undefined) {
        const sessionId = input["session_id"], cwd = input["cwd"];
        if (input["hook_event_name"] === "SessionStart") recordPassiveSession("claudecode", "start", { sessionId, cwd, reason: input["source"] });
        else if (input["hook_event_name"] === "SessionEnd") recordPassiveSession("claudecode", "end", { sessionId, cwd, reason: input["reason"] });
      }
    }
  } catch { /* Claude receives no output and no blocking exit status. */ }
}
