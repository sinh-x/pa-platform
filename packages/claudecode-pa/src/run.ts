// `cpa run` (PAP-419): the Claude Code side of the thin tracked launch. The shared
// behaviour lives in pa-core `deploy/tracked-run`; this file only builds the
// Claude Code command line and names the transcript.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { initializeClaudeTasks, runTrackedSession, type TrackedRunDependencies, type TrackedRuntime } from "@pa-platform/pa-core";
import { CLAUDE_TASK_GUIDE, CLAUDE_BINARY_ENV, CLAUDE_SESSION_FILE } from "./adapter.js";
import { writeClaudeEnvelope } from "./envelope.js";

/** Internal Claude Code switch (read from 2.1.337, not documented): recheck after Claude Code upgrades. */
export const CLAUDE_TASK_TOOLS_ENV = "CLAUDE_CODE_ENABLE_TODO_TOOLS";

export interface ClaudeRunDependencies extends TrackedRunDependencies { binary?: string; hookScriptPath?: string }

export function claudeTrackedRuntime(deps: ClaudeRunDependencies = {}): TrackedRuntime {
  const env = deps.env ?? process.env;
  return {
    runtime: "claudecode", cli: "cpa", label: "Claude Code", defaultModel: "claude-code-default", provider: "anthropic", sessionFileName: CLAUDE_SESSION_FILE,
    sessionHelpers: CLAUDE_TASK_GUIDE,
    helpNotes: ["Adds the read-only PA status line for this launch. Set PA_RUN_CONTEXT=0 to keep your profile's status line."],
    command(launch) {
      if (!launch.request.dryRun) initializeClaudeTasks(launch.deployDir, launch.deploymentId, launch.sessionId);
      // Use per-call safety, not the managed sandbox, task gate or MCP replacement.
      const envelope = writeClaudeEnvelope({ deployDir: launch.deployDir, plan: { skills: launch.skills.map(skill => ({ ...skill, injectAs: "global-skill" as const })) },
        hookScriptPath: deps.hookScriptPath, trackOnly: true, trackStatusLine: env["PA_RUN_CONTEXT"] !== "0" });
      // Claude's variadic --add-dir must end at the next flag, before any positional prompt.
      const args = ["--add-dir", launch.deployDir, "--session-id", launch.sessionId, "--settings", envelope.settingsPath, "--plugin-dir", envelope.pluginDir,
        "--append-system-prompt-file", launch.primerPath,
        ...(launch.request.model ? ["--model", launch.request.model] : []), ...launch.request.passthrough,
        ...(launch.prompt ? ["--", launch.prompt] : [])];
      // Claude Code hides its Task tools on newer models unless this is set (PAP-423). The operator's own value wins.
      const taskTools: Record<string, string> = env[CLAUDE_TASK_TOOLS_ENV] === undefined ? { [CLAUDE_TASK_TOOLS_ENV]: "1" } : {};
      return { binary: deps.binary ?? env[CLAUDE_BINARY_ENV] ?? "claude", args, env: { PA_CPA_SESSION_ID: launch.sessionId, CLAUDE_CODE_TASK_LIST_ID: launch.sessionId, ...taskTools } };
    },
    transcript(launch) {
      // Written by the bridge hook at session start. The transcript is not copied.
      const pointer = resolve(launch.deployDir, "claudecode", "transcript-path.txt");
      return existsSync(pointer) ? readFileSync(pointer, "utf8").trim() || undefined : undefined;
    },
  };
}

export function runTrackedClaude(argv: readonly string[], deps: ClaudeRunDependencies = {}): Promise<number> {
  return runTrackedSession(argv, claudeTrackedRuntime(deps), deps);
}
