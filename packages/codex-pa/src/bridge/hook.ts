#!/usr/bin/env node
import { unlinkSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { bindCodexThread } from "../events.js";
import { publishInitialTasks } from "../session-tools.js";
import { fileURLToPath } from "node:url";
import { formatBoundedFiveFieldDiagnostic, getDeploymentDir, loadSensitivePatterns } from "@pa-platform/pa-core";
import { checkTrackedToolCall, trackedToolDenial } from "@pa-platform/pa-core/tracked-tool-safety";

function deny(reason = trackedToolDenial("invalid-call")) {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}

// Only a single literal invocation has an unambiguous patch and cwd.
// Never evaluate shell syntax or expand variables to derive a path.
function shellPatch(command: string): string | undefined {
  const text = command.trim();
  const literal = /^(?:apply_patch|applypatch)[ \t]+'([^']+)'$/.exec(text);
  if (literal) return literal[1];
  const lines = text.split("\n");
  const opening = /^(?:apply_patch|applypatch)[ \t]*<<[ \t]*(['"])([A-Za-z_][A-Za-z0-9_]*)\1[ \t]*$/.exec(lines.shift()!);
  if (!opening || lines.pop() !== opening[2] || lines.includes(opening[2]!)) return;
  return lines.join("\n");
}

// The session cwd can differ from the directory selected by a shell tool.
function checkNativeCall(tool: unknown, input: unknown, cwd: string) {
  if (typeof tool !== "string" || !input || typeof input !== "object" || Array.isArray(input)) return trackedToolDenial("invalid-call");
  const fields = input as Record<string, unknown>;
  const name = tool.toLowerCase().replace(/^functions\./, "");
  const shell = ["bash", "shell", "execute", "exec_command", "shell_command"].includes(name);

  // The shell grammar only loads local patterns when it encounters a path.
  // Even an operand-free command needs a working policy on this route.
  if (shell) {
    try { loadSensitivePatterns(); }
    catch { return trackedToolDenial("sensitive-policy-unavailable"); }
  }
  const dirs = ["cwd", "workdir"].filter(key => Object.hasOwn(fields, key));
  if (dirs.length > 1) return trackedToolDenial("invalid-call");
  const dir = dirs.length ? fields[dirs[0]!] : cwd;
  if (typeof dir !== "string" || !dir.trim() || dir.includes("\0")) return trackedToolDenial("invalid-call");
  // Resolve against the physical directory before processing ".." segments.
  const effective = realpathSync.native(isAbsolute(dir) ? dir : `${cwd}/${dir}`);
  if (!statSync(effective).isDirectory()) return trackedToolDenial("invalid-call");
  if (!shell && name !== "apply_patch") return checkTrackedToolCall(tool, input, effective);
  const hasCmd = Object.hasOwn(fields, "cmd");
  if (hasCmd && (!shell || Object.hasOwn(fields, "command"))) return trackedToolDenial("invalid-call");
  const command = hasCmd ? fields.cmd : fields.command;
  if (shell && typeof command === "string" && /\bapply_?patch\b|\*\*\* Begin Patch/.test(command)) {
    const patch = shellPatch(command);
    if (!patch) return trackedToolDenial("invalid-call");
    // Validate endpoints before checking the original shell request too.
    const denial = checkTrackedToolCall("apply_patch", { command: patch }, effective);
    if (denial) return denial;
  }
  return checkTrackedToolCall(shell ? "bash" : "apply_patch", { ...fields, command }, effective);
}

function evaluate(raw: string, env = process.env) {
  const id = env.PA_DEPLOYMENT_ID;
  if (env.PA_CODEX_LAUNCH === undefined) return;
  if (!env.PA_CODEX_LAUNCH || env.PA_TRACK_ONLY !== "1" || !id || !/^d-[0-9a-f]{6}$/.test(id)) return deny();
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
      if (event.cwd !== launch.cwd || !isAbsolute(event.cwd)) return;
      let first;
      try { first = bindCodexThread(dir, session); }
      catch { return; }
      if (first && launch.interactive === true) {
        try { publishInitialTasks(env); } catch { /* Absent evidence stays unavailable. */ }
      }
      return { hookSpecificOutput: { hookEventName: "SessionStart",
        additionalContext: `PA session ${id}. Read ${JSON.stringify(join(dir, "primer.md"))} before working. PA protection is unverified.` } };
    }
    if (event.hook_event_name !== "PreToolUse") return;
    if (readFileSync(pointer, "utf8").trim() !== session) {
      return deny("Tool call blocked in this conversation.\n" + formatBoundedFiveFieldDiagnostic({
        condition: "The requested tool did not start", source: "PA conversation check",
        reason: "This launch is bound to a different Codex conversation",
        correction: "Check the original conversation and any work already performed. Impact: read-only. Actor: operator. Approval: none. Prerequisite: access to the original session",
        resumeAction: "Resume in the original conversation after checking its state. PA checks each call again",
      }, 1900));
    }
    if (!isAbsolute(event.cwd)) return deny();
    const reason = checkNativeCall(event.tool_name, event.tool_input, event.cwd);
    if (reason) return deny(reason);
    // Silence preserves all other hooks and native permission decisions.
  } catch { return deny(); }
}

export function handle(raw: string, env = process.env) {
  const reply = evaluate(raw, env);
  const id = env.PA_DEPLOYMENT_ID;
  if (reply && "permissionDecision" in reply.hookSpecificOutput && id && /^d-[0-9a-f]{6}$/.test(id) &&
      env.PA_DEPLOYMENT_DIR === getDeploymentDir(id)) {
    // Invalidate the launch receipt even if no new marker can be allocated.
    // Never follow a replacement symlink or withhold the native denial.
    try { unlinkSync(join(env.PA_DEPLOYMENT_DIR, "codex-outcome")); }
    catch { /* independent marker below */ }
    try { writeFileSync(join(env.PA_DEPLOYMENT_DIR, "codex-denied"), "1", { flag: "wx", mode: 0o600 }); }
    catch { /* Recording is best effort. Always return the original denial. */ }
  }
  return reply;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let reply;
  try { reply = handle(readFileSync(0, "utf8")); }
  catch { if (process.env.PA_CODEX_LAUNCH !== undefined) reply = deny(); }
  if (reply) process.stdout.write(JSON.stringify(reply));
}
