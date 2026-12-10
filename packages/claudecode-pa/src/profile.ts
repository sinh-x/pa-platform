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

export const CLAUDE_CODE_PROFILE_VERSION = "claudecode/v2";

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
  "RC-WORKSPACE": { tier: "native", via: "spawn cwd follows the execution plan; selection-only worktrees require the Bash sandbox and a separate file-tool write guard" },
  "RC-PROC": { tier: "native", via: "child process PID, signal forwarding, exit code" },
  "RC-UI": { tier: "emulated", via: "Claude status line and /pa:context backed by the shared PA context reader", note: "Pi overlays are not available on CPA." },
  "RC-HEADLESS": { tier: "unsupported", via: "not implemented" },
  "RC-RESUME": { tier: "unsupported", via: "by design" },
  // Bare Builder (PAP-406). Ids and labels are shared with Pi: BARE_BUILDER_CAPABILITY_LABELS in pa-core.
  "BB-CHECKOUT-LEASE": { tier: "native", via: "ticket-checkout lease: pa-core Builder session admission (Treehouse checkout + single-writer lease held by the cpa launcher)" },
  "BB-WRITE-GUARD": { tier: "native", via: "write guard: PreToolUse hook calls the pa-core repository write guard in a Manager session", note: "A guardrail, not confinement: programs run from the shell are not stopped." },
  "BB-DELEGATE-HEADLESS": { tier: "unsupported", via: "delegate headless: not implemented", note: "`cpa delegate` prints the launch command; the operator starts the child." },
  "BB-PA-TOOLS": { tier: "degraded", via: "in-session PA tools: `cpa` CLI through the shell (ticket, registry, delegate, builder-writer)", note: "No in-session PA tools; the same operations run as shell commands." },
  "BB-MANAGER-WRITE": { tier: "emulated", via: "Manager direct write: `cpa builder-writer claim` plus --add-dir for the Treehouse pool", note: "Observed with Claude Code 2.1.337. The pool directory must exist when the Manager starts." },
});

/** What `cpa delegate` and `cpa builder-writer` may do on this runtime. */
export const claudeCodeBuilderCapabilities = Object.freeze({
  headlessSupported: (): boolean => claudeCodeProfile["BB-DELEGATE-HEADLESS"]!.tier !== "unsupported",
  managerWriteSupported: claudeCodeProfile["BB-MANAGER-WRITE"]!.tier !== "unsupported",
});
