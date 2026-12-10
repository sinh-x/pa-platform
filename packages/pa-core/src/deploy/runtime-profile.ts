import type { RuntimeName } from "../types.js";
import { formatBoundedFiveFieldDiagnostic } from "../repos.js";

export type CapabilityTier = "native" | "emulated" | "degraded" | "unsupported";
export interface CapabilityEntry {
  readonly tier: CapabilityTier;
  readonly via: string;
  readonly note?: string;
}

export const CLAUDE_CODE_PROFILE_VERSION = "claudecode/v2";

// CPA tiers reflect the implemented adapter, not the full architecture target.
const claudeCodeCapabilities = Object.freeze({
  "RC-ID": { tier: "native", via: "--session-id <uuid> allocated before launch" },
  "RC-PRIMER": { tier: "native", via: "--append-system-prompt-file <deploy dir>/primer.md" },
  "RC-TOOLS": { tier: "degraded", via: "`cpa` CLI through the shell", note: "No in-session PA tools yet; the MCP server is a later phase." },
  "RC-GATE": { tier: "degraded", via: "PreToolUse hook checks worktree changes and session identity", note: "PA does not apply its general command or file-path policy in CPA yet (PAP-414)." },
  "RC-TOOLSET": { tier: "emulated", via: "--tools allowlist at launch", note: "The tool set cannot change during a session." },
  "RC-LIFE": { tier: "native", via: "SessionStart/SessionEnd hooks", note: "SessionEnd on a signal is unverified; the wrapper always copies the transcript after exit." },
  "RC-OBS": { tier: "native", via: "UserPromptSubmit, PostToolUse, Stop hooks write activity.jsonl" },
  "RC-TRANSCRIPT": { tier: "native", via: "transcript_path from hooks, copied into the deploy dir after exit" },
  "RC-COMPLETE": { tier: "emulated", via: "`cpa registry complete` stages runtime completion in the deploy dir" },
  "RC-ISOLATE": { tier: "native", via: "--restricted + --settings + --plugin-dir + --strict-mcp-config", note: "Claude Code's bundled skills remain available." },
  "RC-SKILLS": { tier: "native", via: "selected skills copied into the per-launch plugin (listed as pa:<skill>)" },
  "RC-AGENTS": { tier: "degraded", via: "primer roster only", note: "--agents materialization is a later phase." },
  "RC-MODEL": { tier: "degraded", via: "--model", note: "Anthropic models only; a mode pinned to another provider falls back to the CPA default with a warning." },
  "RC-WORKSPACE": { tier: "degraded", via: "planned cwd, Claude Code restrictions and worktree denials", note: "No general PA shell or file-path containment." },
  "RC-PROC": { tier: "native", via: "child process PID, signal forwarding, exit code" },
  "RC-UI": { tier: "emulated", via: "Claude Code status line and /pa:context backed by the shared PA context reader" },
  "RC-TICKET-WORKTREE": { tier: "emulated", via: "authenticated Treehouse selection, Claude Code sandbox and a selected-checkout file-tool policy" },
  "RC-HEADLESS": { tier: "unsupported", via: "not implemented" },
  "RC-RESUME": { tier: "unsupported", via: "by design" },
} satisfies Record<string, CapabilityEntry>);

export type RuntimeCapabilityId = keyof typeof claudeCodeCapabilities;
export const claudeCodeProfile: Readonly<Record<RuntimeCapabilityId, CapabilityEntry>> = claudeCodeCapabilities;

const piProfile: Readonly<Record<RuntimeCapabilityId, CapabilityEntry>> = Object.freeze({
  "RC-ID": { tier: "native", via: "preallocated session ID" },
  "RC-PRIMER": { tier: "native", via: "launch primer file" },
  "RC-TOOLS": { tier: "native", via: "Pi extension tools" },
  "RC-GATE": { tier: "native", via: "tool_call and user_bash hooks" },
  "RC-TOOLSET": { tier: "native", via: "setActiveTools" },
  "RC-LIFE": { tier: "native", via: "Pi session events" },
  "RC-OBS": { tier: "native", via: "extension events and Pi JSON output" },
  "RC-TRANSCRIPT": { tier: "native", via: "Pi session file and JSON output" },
  "RC-COMPLETE": { tier: "native", via: "pa_registry completion staging" },
  "RC-ISOLATE": { tier: "degraded", via: "selected skills", note: "Ordinary sessions retain operator extension discovery." },
  "RC-SKILLS": { tier: "native", via: "explicit skill selection" },
  "RC-AGENTS": { tier: "emulated", via: "PA delegation and peers" },
  "RC-MODEL": { tier: "native", via: "provider and model options" },
  "RC-WORKSPACE": { tier: "native", via: "planned cwd and tool hooks" },
  "RC-PROC": { tier: "native", via: "child PID, signals and pre-exec gate" },
  "RC-UI": { tier: "native", via: "Pi UI and shortcuts" },
  "RC-TICKET-WORKTREE": { tier: "native", via: "authenticated selection of a linked ticket checkout" },
  "RC-HEADLESS": { tier: "native", via: "Pi JSON mode and background runner" },
  "RC-RESUME": { tier: "unsupported", via: "separately governed outside the capability contract" },
});

const profiles: Readonly<Record<RuntimeName, Readonly<Record<RuntimeCapabilityId, CapabilityEntry>>>> = { pi: piProfile, claudecode: claudeCodeProfile };
const names: Record<RuntimeName, string> = { pi: "Pi (ppa)", claudecode: "Claude Code (cpa)" };
const runtimes = ["pi", "claudecode"] as const;

export function isRuntimeCapabilityId(value: unknown): value is RuntimeCapabilityId {
  return typeof value === "string" && Object.hasOwn(claudeCodeProfile, value);
}

const provides = (tier: CapabilityTier): boolean => tier === "native" || tier === "emulated";

export function supportsTicketWorktree(runtime: RuntimeName | undefined, binary?: string): boolean {
  if (runtime !== "pi" && runtime !== "claudecode") return false;
  return (binary === undefined || binary === (runtime === "pi" ? "ppa" : "cpa"))
    && provides(profiles[runtime]["RC-TICKET-WORKTREE"].tier);
}

export function missingRuntimeCapabilities(runtime: RuntimeName, requires: readonly RuntimeCapabilityId[] = []): RuntimeCapabilityId[] {
  return [...new Set(requires)].filter(id => !provides(profiles[runtime][id].tier));
}

export class RuntimeCapabilityError extends Error {
  constructor(runtime: RuntimeName, missing: readonly RuntimeCapabilityId[]) {
    const headline = "Deployment not started: the selected runtime lacks required capabilities.\n";
    // List every gap, including requirements that neither runtime currently provides.
    const reason = missing.map(id => {
      const available = runtimes.filter(other => provides(profiles[other][id].tier)).map(other => names[other]);
      return `${id} is ${profiles[runtime][id].tier}${available.length ? `; provided by ${available.join(", ")}` : "; neither runtime provides it"}`;
    }).join(" / ");
    super(headline + formatBoundedFiveFieldDiagnostic({
      condition: `the mode cannot start on ${names[runtime]}`,
      source: "runtime capability check against the mode's requires list",
      reason,
      correction: "select a runtime that provides all listed requirements, if available. Impact: none. Actor: operator. New approval: not required to select. Prerequisite: the runtime must be installed",
      resumeAction: "retry only with a matching runtime and mode; launch admission is checked again",
    }, 2000 - headline.length));
    this.name = "RuntimeCapabilityError";
  }
}

export function assertRuntimeCapabilities(runtime: RuntimeName, requires?: readonly RuntimeCapabilityId[]): void {
  const missing = missingRuntimeCapabilities(runtime, requires);
  if (missing.length) throw new RuntimeCapabilityError(runtime, missing);
}
