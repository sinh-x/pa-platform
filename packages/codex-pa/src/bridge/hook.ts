#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { bindCodexThread } from "../events.js";
import { fileURLToPath } from "node:url";
import { formatBoundedFiveFieldDiagnostic, getDeploymentDir } from "@pa-platform/pa-core/tracked-session-start";
import { decisionTime, freshCheck, type Check } from "@pa-platform/pa-core/tracked-hooks";
import { trackedToolDenial } from "@pa-platform/pa-core/tracked-tool-safety";

function deny(reason = trackedToolDenial("invalid-call")) {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}

async function evaluate(raw: string, env: NodeJS.ProcessEnv, check: Check) {
  const id = env.PA_DEPLOYMENT_ID;
  if (env.PA_CODEX_LAUNCH === undefined) return;
  if (!env.PA_CODEX_LAUNCH || env.PA_TRACK_ONLY !== "1" || !id || !/^d-[0-9a-f]{6}$/.test(id)) return deny();
  try {
    const dir = getDeploymentDir(id);
    if (dir !== env.PA_DEPLOYMENT_DIR) return deny();
    const launch = JSON.parse(await readFile(join(dir, "codex-launch.json"), "utf8"));
    if (launch.nonce !== env.PA_CODEX_LAUNCH) return deny();
    const event = JSON.parse(raw);
    const session = event.session_id;
    if (typeof session !== "string" || !/^[\w-]{1,128}$/.test(session)) return deny();
    const pointer = join(dir, "session-id-codex.txt");
    if (event.hook_event_name === "SessionStart") {
      if (event.cwd !== launch.cwd || !isAbsolute(event.cwd)) return;
      // Startup display publication belongs solely to status-start.
      try { bindCodexThread(dir, session); } catch { /* retain the original pointer */ }
      return;
    }
    if (event.hook_event_name !== "PreToolUse") return;
    if ((await readFile(pointer, "utf8")).trim() !== session) {
      return deny("Tool call blocked in this conversation.\n" + formatBoundedFiveFieldDiagnostic({
        condition: "The requested tool did not start", source: "PA conversation check",
        reason: "This launch is bound to a different Codex conversation",
        correction: "Check the original conversation and any work already performed. Impact: read-only. Actor: operator. Approval: none. Prerequisite: access to the original session",
        resumeAction: "Resume in the original conversation after checking its state. PA checks each call again",
      }, 1900));
    }
    if (!isAbsolute(event.cwd)) return deny();
    if (launch.check === false) return;
    const reason = await check({ name: event.tool_name, input: event.tool_input, cwd: event.cwd });
    if (reason) return deny(reason);
    // Silence preserves all other hooks and native permission decisions.
  } catch { return deny(); }
}

export async function handle(raw: string, env = process.env, check?: Check,
  deliver?: (decision: ReturnType<typeof deny>) => void | Promise<void>, time = decisionTime(env)) {
  if (env.PA_CODEX_LAUNCH === undefined) return;
  const unavailable = trackedToolDenial("sensitive-policy-unavailable");
  let timer: NodeJS.Timeout | undefined;
  let reply: ReturnType<typeof deny> | undefined;
  try {
    if (!time.expired()) reply = await Promise.race([
      evaluate(raw, env, call => time.expired() ? Promise.resolve(unavailable) : (check ?? freshCheck(env, time))(call)),
      new Promise<ReturnType<typeof deny>>(resolve => {
        timer = setTimeout(() => resolve(deny(unavailable)), time.remaining());
      }),
    ]);
  } finally { clearTimeout(timer); }
  if (time.expired()) reply = deny(unavailable);
  if (reply) await deliver?.(reply);
  const id = env.PA_DEPLOYMENT_ID;
  if (reply && "permissionDecision" in reply.hookSpecificOutput && id && /^d-[0-9a-f]{6}$/.test(id) &&
      env.PA_DEPLOYMENT_DIR === getDeploymentDir(id)) {
    // Invalidate the launch receipt even if no new marker can be allocated.
    // Never follow a replacement symlink or withhold the native denial.
    try { await unlink(join(env.PA_DEPLOYMENT_DIR, "codex-outcome")); }
    catch { /* independent marker below */ }
    try { await writeFile(join(env.PA_DEPLOYMENT_DIR, "codex-denied"), "1", { flag: "wx", mode: 0o600 }); }
    catch { /* Recording is best effort. Always return the original denial. */ }
  }
  return reply;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let delivered = false;
  try {
    const time = decisionTime(process.env);
    await handle(readFileSync(0, "utf8"), process.env, undefined, reply => new Promise<void>(resolve => {
      delivered = true;
      process.stdout.end(JSON.stringify(reply), () => {
        // Bound post-delivery receipt invalidation in this one-shot process.
        setTimeout(() => process.exit(0), 100).unref();
        resolve();
      });
    }), time);
  } catch {
    if (!delivered && process.env.PA_CODEX_LAUNCH !== undefined) process.stdout.write(JSON.stringify(deny()));
  }
}
