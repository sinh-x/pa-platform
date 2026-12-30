// `cpa run` (PAP-419): the Claude Code side of the thin tracked launch. The shared
// behaviour lives in pa-core `deploy/tracked-run`; this file only builds the
// Claude Code command line and names the transcript.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runTrackedSession, type TrackedEffortEvidenceReader, type TrackedRunDependencies, type TrackedRuntime } from "@pa-platform/pa-core";
import { CLAUDE_NO_TASK_TOOLS, CLAUDE_TASK_GUIDE, CLAUDE_BINARY_ENV, CLAUDE_SESSION_FILE } from "./adapter.js";
import { writeClaudeEnvelope } from "./envelope.js";
import { claudeTaskFolder, claudeTaskList } from "./task-list.js";

/** Internal Claude Code switch (read from 2.1.337, not documented): recheck after Claude Code upgrades. */
export const CLAUDE_TASK_TOOLS_ENV = "CLAUDE_CODE_ENABLE_TODO_TOOLS";

/** Claude Code reads only these values as yes. Any other value, also an empty one, counts as no. PA sets 1 when there is none. */
const taskToolsOff = (env: NodeJS.ProcessEnv) => !/^\s*(1|true|yes|on)\s*$/i.test(env[CLAUDE_TASK_TOOLS_ENV] ?? "1");

export interface ClaudeRunDependencies extends TrackedRunDependencies {
  binary?: string; hookScriptPath?: string;
  effortEvidence?: TrackedEffortEvidenceReader;
}

// https://code.claude.com/docs/en/model-config#set-the-effort-level
// Opus/Sonnet 4.6 on the direct API run xhigh as high. Keep this known-build case
// narrow: do not apply it to aliases, a caller-only executable, or alternate routing.
const directClaudeEffort: TrackedEffortEvidenceReader = ({ executable, env, model, nativeArgs }) => {
  if (!/^\/nix\/store\/[0-9a-z]{32}-claude-code-2\.1\.348\/bin\/claude$/.test(executable.path) ||
      env.ANTHROPIC_BASE_URL !== "https://api.anthropic.com" ||
      Object.keys(env).some(key => key.startsWith("CLAUDE_CODE_USE_") && env[key])) return;
  if (nativeArgs.length && !(nativeArgs.length === 2 && nativeArgs[0] === "--model" && nativeArgs[1] === model.model ||
      nativeArgs.length === 1 && nativeArgs[0] === `--model=${model.model}`)) return;
  if (model.model && /^claude-(?:opus|sonnet)-4-6(?:\[1m\])?$/.test(model.model) && model.provider === "anthropic") {
    return { executable, model: { id: model.model, provider: "anthropic", levels: ["low", "medium", "high", "max"] } };
  }
};

export function claudeTrackedRuntime(deps: ClaudeRunDependencies = {}): TrackedRuntime {
  const env = deps.env ?? process.env;
  const binary = deps.binary ?? env[CLAUDE_BINARY_ENV] ?? "claude";
  return {
    runtime: "claudecode", cli: "cpa", label: "Claude Code", defaultModel: "claude-code-default", provider: "anthropic", sessionFileName: CLAUDE_SESSION_FILE,
    sessionHelpers: taskToolsOff(env) ? CLAUDE_NO_TASK_TOOLS : CLAUDE_TASK_GUIDE,
    effort: { binary, evidence: deps.effortEvidence ?? directClaudeEffort },
    compactDelivery: {},
    helpNotes: ["Adds the read-only PA status line for this launch. Set PA_RUN_CONTEXT=0 to keep your profile's status line."],
    command(launch) {
      // Use per-call safety, not the managed sandbox, task gate or MCP replacement.
      // Compact skills stay in the admitted reader, never in the copied plugin tree.
      const envelope = writeClaudeEnvelope({ deployDir: launch.deployDir, plan: launch.inertDelivery ? undefined : { skills: launch.skills.map(skill => ({ ...skill, injectAs: "global-skill" as const })) },
        hookScriptPath: deps.hookScriptPath, trackOnly: true, trackStatusLine: launch.hooks.selected.has("claudecode.context-view"),
        trackedRoute: launch.hooks.valid, tracking: launch.hooks.selected.has("claudecode.launch-tracking"),
        check: launch.hooks.selected.has("claudecode.tool-check"), tasks: launch.hooks.selected.has("claudecode.accepted-task-events") });
      // Claude's variadic --add-dir must end at the next flag, before any positional prompt.
      const args = ["--add-dir", launch.deployDir, "--session-id", launch.sessionId, "--settings", envelope.settingsPath, "--plugin-dir", envelope.pluginDir,
        "--append-system-prompt-file", launch.primerPath,
        ...(launch.request.model ? ["--model", launch.request.model] : []),
        ...(launch.effort ? ["--effort", launch.effort.level] : []),
        ...launch.request.passthrough, ...(launch.prompt ? ["--", launch.prompt] : [])];
      // Claude Code hides its Task tools on newer models unless this is set (PAP-423). The operator's own value wins.
      const taskTools: Record<string, string> = env[CLAUDE_TASK_TOOLS_ENV] === undefined ? { [CLAUDE_TASK_TOOLS_ENV]: "1" } : {};
      return { binary: launch.executable?.path ?? binary, args, env: { PA_CPA_SESSION_ID: launch.sessionId, CLAUDE_CODE_TASK_LIST_ID: launch.sessionId, ...taskTools } };
    },
    taskList: (session, childEnv, cwd) => taskToolsOff(childEnv) ? "off" : claudeTaskList(claudeTaskFolder(session, childEnv, cwd)),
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
