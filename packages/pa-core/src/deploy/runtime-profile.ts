import type { RuntimeName } from "../types.js";

/** Trusted runtime profile; never inferred from requested capabilities or env. */
export const RUNTIME_SESSION_PROFILES = Object.freeze({
  pi: Object.freeze({ binary: "ppa", ticketWorktree: "native" }),
  claudecode: Object.freeze({ binary: "cpa", ticketWorktree: "emulated" }),
} as const);

export function supportsTicketWorktree(runtime: RuntimeName | undefined, binary?: string): boolean {
  const profile = runtime === "pi" || runtime === "claudecode" ? RUNTIME_SESSION_PROFILES[runtime] : undefined;
  return profile?.ticketWorktree !== undefined && (binary === undefined || profile.binary === binary);
}
