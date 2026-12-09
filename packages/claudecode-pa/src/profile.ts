// Claude Code runtime profile (PAP-405). See docs/runtime-session-wrapper-architecture.md §2 and §10.2.
// Data only: admission decisions stay in pa-core. Tiers reflect what was observed
// with Claude Code 2.1.337 (plans/2026-12-09-PAP-405-cpa-runtime-restore/p4-claude-capability-evidence.md).

export type CapabilityTier = "native" | "emulated" | "degraded" | "unsupported";

export interface CapabilityEntry {
  readonly tier: CapabilityTier;
  /** Mechanism or workaround that provides the capability. */
  readonly via: string;
  /** Residual limitation the operator should know about. */
  readonly note?: string;
}

export const CLAUDE_CODE_PROFILE_VERSION = "claudecode/v1";

export const claudeCodeProfile: Readonly<Record<string, CapabilityEntry>> = Object.freeze({
  "RC-ID": { tier: "native", via: "--session-id <uuid> allocated before launch" },
  "RC-PRIMER": { tier: "native", via: "--append-system-prompt-file <deploy dir>/primer.md" },
  "RC-TOOLS": { tier: "degraded", via: "`cpa` CLI through the shell", note: "No in-session PA tools yet; the MCP server is a later phase." },
  "RC-GATE": { tier: "native", via: "PreToolUse hook (bridge/hook.js), fail-closed" },
  "RC-TOOLSET": { tier: "emulated", via: "--tools allowlist at launch", note: "The tool set cannot change during a session." },
  "RC-LIFE": { tier: "native", via: "SessionStart/SessionEnd hooks", note: "SessionEnd on a signal is unverified; the wrapper always copies the transcript after exit." },
  "RC-OBS": { tier: "native", via: "UserPromptSubmit, PostToolUse, Stop hooks write activity.jsonl" },
  "RC-TRANSCRIPT": { tier: "native", via: "transcript_path from hooks, copied into the deploy dir after exit" },
  "RC-COMPLETE": { tier: "emulated", via: "`cpa registry complete` stages runtime completion in the deploy dir" },
  "RC-ISOLATE": { tier: "native", via: "--restricted + --settings + --plugin-dir + --strict-mcp-config", note: "Claude Code's bundled skills remain available." },
  "RC-SKILLS": { tier: "native", via: "selected skills copied into the per-launch plugin (listed as pa:<skill>)" },
  "RC-AGENTS": { tier: "degraded", via: "primer roster only", note: "--agents materialization is a later phase." },
  "RC-MODEL": { tier: "degraded", via: "--model", note: "Anthropic models only; a mode pinned to another provider falls back to the CPA default with a warning." },
  "RC-WORKSPACE": { tier: "native", via: "spawn cwd = plan.repositoryCwd; --restricted confines file tools; worktree tools denied" },
  "RC-PROC": { tier: "native", via: "child process PID, signal forwarding, exit code" },
  "RC-UI": { tier: "degraded", via: "none yet", note: "pa-context and pa-git-context views are a later phase." },
  "RC-HEADLESS": { tier: "unsupported", via: "not implemented" },
  "RC-RESUME": { tier: "unsupported", via: "by design" },
});
