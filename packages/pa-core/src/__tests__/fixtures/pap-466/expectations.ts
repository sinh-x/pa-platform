// Test-side oracle: PAPC-138 launch-guide-pairs-v1 (entry table), team YAML
// (tickets/defaults), and PAP-463 v2 (feature routes). Not launcher output.
export const hosts = ["pi", "claudecode", "codex"] as const;
export const launches = ["interactive", "headless"] as const;
export type Host = typeof hosts[number];
export type Launch = typeof launches[number];
export const selection = ["shared-task-duty", "tracked-hook-policy", "ticket-guidance"];
export const modeRules = {
  "analyst/analyze": { gate: "analyst-intake", launch: "interactive", page: "analyst", default: true },
  "builder/implement": { gate: "verified-builder-assignment", launch: "both", page: "builder", default: true, ticket: true, holdHosts: ["codex"] },
  "builder/manager": { gate: "verified-manager-intake", launch: "interactive", page: "builder", ticket: true },
  "coordinator/coordinate": { gate: "coordinator-intake", launch: "interactive", page: "common", default: true },
  "coordinator/goal-run": { gate: "picker-grant", launch: "interactive", page: "common" },
  "instruction-lab/develop": { gate: "lab-scope", launch: "interactive", page: "common", default: true },
  "reviewer/auto": { gate: "independent-review-intake", launch: "interactive", page: "reviewer", default: true, ticket: true },
  "reviewer/manual": { gate: "independent-review-intake", launch: "interactive", page: "reviewer", ticket: true },
  "reviewer/analysis": { gate: "cycle-analysis-binding", launch: "headless", page: "common", ticket: true, excludeHosts: ["codex"], opening: "cycle" },
  "reviewer/development": { gate: "cycle-development-binding", launch: "headless", page: "common", ticket: true, excludeHosts: ["codex"], opening: "cycle" },
  "reviewer/distill": { gate: "authorized-learning-input", launch: "both", page: "common" },
  "reviewer/express": { gate: "sinh-learning-input", launch: "interactive", page: "common" },
  "rogue-one/rogue-one": { gate: "ordinary-request", launch: "both", default: true },
  "rollout/rollout": { gate: "coordinator-and-approved-sha", launch: "interactive", page: "common", ticket: true, default: true },
} as const;

// Each tuple is [duty suffix, adapter, optional non-default provider]. Exact
// identities/order matter: another omission of the same size does not pass.
export const hookRules = {
  pi: [
    ["launch-tracking", "pi.track@1"],
    ["tool-check", "pi.track@1", "shared.tool-check"],
    ["utilities", "pi.utilities@1"],
    ["context-view", "pi.utilities@1"],
  ],
  claudecode: [
    ["launch-tracking", "claudecode.tracking-bridge@1"],
    ["tool-check", "claudecode.tracking-bridge@1", "shared.tool-check"],
    ["accepted-task-events", "claudecode.tracking-bridge@1"],
    ["context-view", "claudecode.status@1"],
  ],
  codex: [
    ["tool-check", "codex.security-bridge@1", "shared.tool-check"],
    ["context-view", "codex.footer@1"],
    ["startup-observation", "codex.status-start@1"],
  ],
} as const;
export const pocketCatalog = {
  A: { trusted: true, required: false, adapter: "fixture@1", replace: [] as string[] },
  B: { trusted: true, required: false, adapter: "fixture@1", replace: [] as string[] },
  policy: { trusted: true, required: true, adapter: "native-owner", replace: [] as string[] },
  display: { trusted: true, required: false, adapter: "fixture@1", replace: [] as string[], disable: true },
};
