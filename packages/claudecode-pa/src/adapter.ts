// Claude Code runtime adapter (PAP-405): foreground and dry-run only, no resume.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { clearTrackedChannels, initializeClaudeTasks, assertRepositoryGitIdentity, formatBoundedFiveFieldDiagnostic, type ActivityEvent, type HookConfig, type ResumeOpts, type RuntimeAdapter, type SpawnOpts, type SpawnResult, type ToolReference } from "@pa-platform/pa-core";
import { CLAUDE_ORDINARY_TOOLS, writeClaudeEnvelope, type ClaudeEnvelope } from "./envelope.js";
import { CPA_SELECTED_CHECKOUT_ENV } from "./bridge/worktree-policy.js";

export const CLAUDE_TASK_GUIDE = "TaskCreate accepts optional numeric metadata.parentId and metadata.estimateSeconds. Start the parent, set it to pending with TaskUpdate before starting its child, then resolve all children before closing the parent separately.";
export const CLAUDE_NO_TASK_TOOLS = "This session has no task tools, because CLAUDE_CODE_ENABLE_TODO_TOOLS switches them off. Do not call TaskCreate, TaskUpdate or TaskList. Keep the task plan and its progress on your report page.";
export const CLAUDE_SESSION_FILE = "session-id-claudecode.txt";
export const CLAUDE_TRANSCRIPT_FILE = "transcript.claudecode.jsonl";
export const CLAUDE_BINARY_ENV = "PA_CPA_CLAUDE_BIN";
export const CLAUDE_KICKOFF_PROMPT = "Begin the PA deployment described in your system prompt. Start with the startup checks it lists.";
const MAX_TRANSCRIPT_BYTES = 256 * 1024 * 1024;

export interface ClaudeChildResult { exitCode: number; signal?: NodeJS.Signals | null; errorMessage?: string }
export type ClaudeRunner = (binary: string, args: readonly string[], opts: { cwd: string; env: NodeJS.ProcessEnv; onPid?: (pid: number) => void }) => Promise<ClaudeChildResult>;

export interface ClaudeCodeAdapterOptions {
  /** Test seam: replaces the real child process. */
  run?: ClaudeRunner;
  binary?: string;
  hookScriptPath?: string;
  cwd?: string;
}

export function resumeUnsupportedDiagnostic(): string {
  return "Session not resumed: CPA sessions cannot be resumed through PA.\n" + formatBoundedFiveFieldDiagnostic({
    condition: "Session not resumed; no runtime process was started", source: "CPA runtime adapter",
    reason: "the Claude Code runtime supports fresh foreground sessions only",
    correction: "start a new session with cpa deploy (impact: none; actor: requesting user; no approval to ask; prerequisite: keep the original deployment record unchanged)",
    resumeAction: "run cpa deploy for the same team and ticket; admission will be checked again",
  });
}

/** The single place that turns a PA launch into a Claude Code command line. */
export function buildClaudeArgs(input: { sessionId: string; primerPath: string; envelope: ClaudeEnvelope; deployDir: string; model?: string; permissionMode?: string; prompt?: string; additionalDirectories?: readonly string[] }): string[] {
  const args = [
    "--session-id", input.sessionId,
    // Isolation from the operator's personal Claude Code setup (P4 evidence).
    "--restricted",
    "--tools", CLAUDE_ORDINARY_TOOLS.join(","),
    "--settings", input.envelope.settingsPath,
    "--plugin-dir", input.envelope.pluginDir,
    "--mcp-config", input.envelope.mcpConfigPath, "--strict-mcp-config",
    "--append-system-prompt-file", input.primerPath,
    // The agent writes reports and its session log under the deployment directory.
    "--add-dir", input.deployDir,
    // A Builder Manager that takes the writer claim edits in the ticket checkout, outside its start directory.
    ...(input.additionalDirectories ?? []),
  ];
  if (input.model) args.push("--model", input.model);
  if (input.permissionMode) args.push("--permission-mode", input.permissionMode);
  // `--add-dir` takes several values; `--` keeps the prompt from being read as one of them.
  args.push("--", input.prompt ?? CLAUDE_KICKOFF_PROMPT);
  return args;
}

/** Runs the child attached to this terminal and survives Ctrl-C to record the outcome. */
export const runInherited: ClaudeRunner = (binary, args, opts) => new Promise((resolveResult) => {
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(binary, [...args], { cwd: opts.cwd, env: opts.env, stdio: "inherit" });
  } catch (error) {
    resolveResult({ exitCode: 127, errorMessage: error instanceof Error ? error.message : String(error) });
    return;
  }
  // The terminal delivers Ctrl-C to the whole foreground process group, so the
  // child already receives it; the wrapper must survive to record the outcome.
  const ignore = (): void => undefined;
  const forward = (): void => { child.kill("SIGTERM"); };
  process.on("SIGINT", ignore);
  process.on("SIGTERM", forward);
  const done = (result: ClaudeChildResult): void => {
    process.off("SIGINT", ignore);
    process.off("SIGTERM", forward);
    resolveResult(result);
  };
  child.once("spawn", () => { if (child.pid !== undefined) opts.onPid?.(child.pid); });
  child.once("error", (error) => done({ exitCode: 127, errorMessage: error.message }));
  child.once("exit", (code, signal) => done({ exitCode: code ?? (signal ? 1 : 0), signal }));
});

export class ClaudeCodeAdapter implements RuntimeAdapter {
  readonly name = "claudecode" as const;
  /** Empty: when nothing selects a model, Claude Code uses its own default. */
  readonly defaultModel = "";
  readonly sessionFileName = CLAUDE_SESSION_FILE;
  private readonly run: ClaudeRunner;
  private readonly binary: string;
  private readonly hookScriptPath?: string;
  private readonly cwd?: string;

  constructor(options: ClaudeCodeAdapterOptions = {}) {
    this.run = options.run ?? runInherited;
    this.binary = options.binary ?? process.env[CLAUDE_BINARY_ENV] ?? "claude";
    this.hookScriptPath = options.hookScriptPath;
    this.cwd = options.cwd;
  }

  allocateSessionId(): string { return randomUUID(); }

  installHooks(targetDir: string, config: HookConfig): void {
    writeClaudeEnvelope({ deployDir: targetDir, plan: config.executionPlan, hookScriptPath: this.hookScriptPath });
  }

  describeTools(): ToolReference {
    return {
      runtime: "claudecode",
      markdown: [
        "Runtime: Claude Code via `cpa`.",
        "Use `cpa` in the shell for PA platform commands: `cpa ticket`, `cpa bulletin`, `cpa status`, `cpa registry`, `cpa branch`. It runs the shared pa-core command set.",
        "In a Builder Manager session, `cpa delegate` prints the command that starts the child Implement session, and `cpa builder-writer claim|release|status` manages the ticket checkout's writer lease.",
        "Use only the tools exposed in this Claude Code session. Selected PA skills are listed as `pa:<skill>`.",
        "Use TaskCreate, TaskGet, TaskList and TaskUpdate to track work. For work with two or more steps, create tasks before changing the target repository. Finish or cancel active work before switching except for a child transfer. Use TaskList if uncertain.",
        CLAUDE_TASK_GUIDE,
        "PA manages worktrees: do not create, switch or remove git worktrees in this session.",
        "This session is foreground only and cannot be resumed through PA.",
      ].join("\n"),
    };
  }

  async spawn(opts: SpawnOpts): Promise<SpawnResult> {
    const deployDir = dirname(opts.primerPath);
    const sessionId = opts.sessionId ?? this.allocateSessionId();
    const envelope = writeClaudeEnvelope({ deployDir, plan: opts.executionPlan, hookScriptPath: this.hookScriptPath });
    const args = buildClaudeArgs({ sessionId, primerPath: opts.primerPath, envelope, deployDir, model: opts.model || undefined, permissionMode: opts.autonomy, additionalDirectories: opts.additionalDirectories });
    const cwd = opts.executionPlan?.repositoryCwd ?? this.cwd ?? process.cwd();
    if (opts.mode === "dry-run") return { sessionId, exitCode: 0, logFile: opts.logFile, metadata: { binary: this.binary, args, cwd } };
    if (opts.mode !== "foreground") return { exitCode: 1, errorMessage: "CPA runs foreground sessions only" };
    const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env, PA_CPA_SESSION_ID: sessionId, CLAUDE_CODE_TASK_LIST_ID: sessionId,
      [CPA_SELECTED_CHECKOUT_ENV]: opts.executionPlan?.ticketWorktreeSelection?.worktreeRoot ?? "" };
    delete env["PA_TRACK_ONLY"];
    clearTrackedChannels(env);
    const plan = opts.executionPlan;
    if (plan?.rogue_one) {
      assertRepositoryGitIdentity(plan.repoRoot, plan.repositoryGitCommonDir, plan.repositoryGitCommonDir);
      assertRepositoryGitIdentity(plan.worktreeRoot, plan.repositoryGitDir, plan.repositoryGitCommonDir);
    } else {
      // A parent shell's historical flag is not selection evidence for CPA.
      delete env.PA_ROGUE_ONE;
    }
    initializeClaudeTasks(deployDir, opts.deployId, sessionId);
    const result = await this.run(this.binary, args, { cwd, env, onPid: opts.onPid });
    const transcript = copyClaudeTranscript(deployDir, cwd, sessionId);
    return {
      sessionId, exitCode: result.exitCode, logFile: opts.logFile,
      metadata: { ...(result.signal ? { signal: result.signal } : {}), ...(transcript ? { transcript } : {}) },
      ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
    };
  }

  resume(_opts: ResumeOpts): SpawnResult {
    throw new Error(resumeUnsupportedDiagnostic());
  }

  extractActivity(deployDir: string): ActivityEvent[] {
    const path = resolve(deployDir, "activity.jsonl");
    if (!existsSync(path)) return [];
    const events: ActivityEvent[] = [];
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try { events.push(JSON.parse(line) as ActivityEvent); } catch { /* skip a torn line */ }
    }
    return events;
  }
}

/** Where Claude Code stores a session transcript for a working directory. */
export function defaultClaudeTranscriptPath(cwd: string, sessionId: string, home = homedir()): string {
  return resolve(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
}

/**
 * Copy the conversation record into the deploy dir. Runs after every exit,
 * because SessionEnd is not guaranteed when the session is killed by a signal.
 * Returns the copied path, or undefined when no transcript was found.
 */
export function copyClaudeTranscript(deployDir: string, cwd: string, sessionId: string): string | undefined {
  const pointer = resolve(deployDir, "claudecode", "transcript-path.txt");
  const candidates = [existsSync(pointer) ? readFileSync(pointer, "utf8").trim() : "", defaultClaudeTranscriptPath(cwd, sessionId)].filter(Boolean);
  for (const source of candidates) {
    try {
      // Only a transcript named after this session is accepted.
      if (!source.endsWith(`${sessionId}.jsonl`) || !existsSync(source)) continue;
      const stat = statSync(source);
      if (!stat.isFile() || stat.size > MAX_TRANSCRIPT_BYTES) continue;
      const target = resolve(deployDir, CLAUDE_TRANSCRIPT_FILE);
      copyFileSync(source, target);
      return target;
    } catch { /* try the next candidate */ }
  }
  return undefined;
}
