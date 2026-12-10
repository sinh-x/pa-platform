import { claudeCodeProfile as runtimeCapabilities, type CapabilityEntry } from "@pa-platform/pa-core";
export { CLAUDE_CODE_PROFILE_VERSION, type CapabilityEntry, type CapabilityTier } from "@pa-platform/pa-core";

// Runtime admission uses the shared RC tiers. The separate BB catalogue is
// shown here but remains owned by the native Bare Builder route.
export const claudeCodeProfile: Readonly<Record<string, CapabilityEntry>> = Object.freeze({
  ...runtimeCapabilities,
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
