// Pi runtime profile for a bare Builder (PAP-406, DC-4). Data only: admission
// decisions stay in pa-core. The ids and labels are shared with Claude Code
// (BARE_BUILDER_CAPABILITY_LABELS in pa-core).
import type { BareBuilderCapabilityId } from "@pa-platform/pa-core";

export type CapabilityTier = "native" | "emulated" | "degraded" | "unsupported";

export interface CapabilityEntry {
  readonly tier: CapabilityTier;
  /** Mechanism or workaround that provides the capability. */
  readonly via: string;
  /** Residual limitation the operator should know about. */
  readonly note?: string;
}

export const PI_PROFILE_VERSION = "pi/v1";

export const piProfile: Readonly<Record<BareBuilderCapabilityId, CapabilityEntry>> = Object.freeze({
  "BB-CHECKOUT-LEASE": { tier: "native", via: "ticket-checkout lease: pa-core Builder session admission (Treehouse checkout + single-writer lease held by the ppa launcher)" },
  "BB-WRITE-GUARD": { tier: "native", via: "write guard: Pi tool_call interception calls the pa-core repository write guard in a Manager session", note: "A guardrail, not confinement: programs run from the shell are not stopped." },
  "BB-DELEGATE-HEADLESS": { tier: "unsupported", via: "delegate headless: not implemented", note: "A background Builder session was not observed working; `pa_delegate` prints the launch command and the operator starts the child." },
  "BB-PA-TOOLS": { tier: "native", via: "in-session PA tools: pa_ticket, pa_registry, pa_status, pa_bulletin, and in a Manager session pa_delegate and pa_builder_writer" },
  "BB-MANAGER-WRITE": { tier: "native", via: "Manager direct write: pa_builder_writer claim; Pi file and shell tools are not confined to the start directory" },
});

/** What the delegate and builder-writer operations may do on this runtime. */
export const piBuilderCapabilities = Object.freeze({
  headlessSupported: (): boolean => piProfile["BB-DELEGATE-HEADLESS"].tier !== "unsupported",
  managerWriteSupported: piProfile["BB-MANAGER-WRITE"].tier !== "unsupported",
});
