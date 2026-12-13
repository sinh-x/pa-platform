#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getDeploymentDir } from "@pa-platform/pa-core";
import { checkTrackedToolCall, trackedToolDenial } from "@pa-platform/pa-core/tracked-tool-safety";

function deny(reason = trackedToolDenial("invalid-call")) {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}

// Patch bodies are prose. Only native file headers carry path operands.
// Reject ambiguous directives before allowing any member of the batch.
export function checkPatch(command: unknown, cwd: string): string | undefined {
  const invalid = trackedToolDenial("invalid-call");
  if (typeof command !== "string" || command.includes("\0")) return invalid;
  const lines = command.trim().split(/\r?\n/);
  if (lines.shift() !== "*** Begin Patch" || lines.pop() !== "*** End Patch") return invalid;
  let files = 0, moveAllowed = false;
  for (const line of lines) {
    const match = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/.exec(line);
    if (match) {
      if (match[1] === "Move to" && !moveAllowed) return invalid;
      moveAllowed = match[1] === "Update File";
      const path = match[2];
      if (!path.trim() || path !== path.trim()) return invalid;
      const reason = checkTrackedToolCall("edit", { path }, cwd);
      if (reason) return reason;
      files++;
    } else {
      if (!files || (!/^(?:[ +\-]|@@|\*\*\* End of File$|$)/.test(line))) return invalid;
      moveAllowed = false;
    }
  }
  return files ? undefined : invalid;
}

export function handle(raw: string, env = process.env) {
  const id = env.PA_DEPLOYMENT_ID;
  if (!env.PA_CODEX_LAUNCH || env.PA_TRACK_ONLY !== "1" || !id || !/^d-[0-9a-f]{6}$/.test(id)) return;
  try {
    const dir = getDeploymentDir(id);
    if (dir !== env.PA_DEPLOYMENT_DIR) return deny();
    const launch = JSON.parse(readFileSync(join(dir, "codex-launch.json"), "utf8"));
    if (launch.nonce !== env.PA_CODEX_LAUNCH) return deny();
    const event = JSON.parse(raw);
    const session = event.session_id;
    if (typeof session !== "string" || !/^[\w-]{1,128}$/.test(session)) return deny();
    const pointer = join(dir, "session-id-codex.txt");
    if (event.hook_event_name === "SessionStart") {
      if (event.cwd !== launch.cwd) return;
      try { writeFileSync(pointer, session + "\n", { flag: "wx", mode: 0o600 }); }
      catch { if (readFileSync(pointer, "utf8").trim() !== session) return; }
      return { hookSpecificOutput: { hookEventName: "SessionStart",
        additionalContext: `PA session ${id}. Read ${JSON.stringify(join(dir, "primer.md"))} before working. PA protection is unverified.` } };
    }
    if (event.hook_event_name !== "PreToolUse") return;
    if (readFileSync(pointer, "utf8").trim() !== session || !isAbsolute(event.cwd)) return deny();
    const reason = event.tool_name === "apply_patch"
      ? checkPatch(event.tool_input?.command, event.cwd)
      : checkTrackedToolCall(event.tool_name, event.tool_input, event.cwd);
    if (reason) return deny(reason);
    // Silence preserves all other hooks and native permission decisions.
  } catch { return deny(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const reply = handle(readFileSync(0, "utf8"));
  if (reply) process.stdout.write(JSON.stringify(reply));
}
