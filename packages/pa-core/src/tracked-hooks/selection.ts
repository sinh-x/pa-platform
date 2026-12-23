import { createHash } from "node:crypto";
import type { TrackedRuntimeName } from "../types.js";

// Reviewed PA registrations. Only the catalog can activate a registration.
// The adapter also identifies the physical resource shared by several duties.
const adapters = {
  "pi.launch-tracking": "pi.track@1",
  "pi.tool-check": "pi.track@1",
  "pi.utilities": "pi.utilities@1",
  "pi.context-view": "pi.utilities@1",
  "claudecode.launch-tracking": "claudecode.tracking-bridge@1",
  "claudecode.tool-check": "claudecode.tracking-bridge@1",
  "claudecode.accepted-task-events": "claudecode.tracking-bridge@1",
  "claudecode.context-view": "claudecode.status@1",
  "codex.tool-check": "codex.security-bridge@1",
  "codex.context-view": "codex.footer@1",
  "codex.startup-observation": "codex.status-start@1",
} as const;

type Feature = keyof typeof adapters;
type Registration = { id: string; feature: Feature };
const features = Object.keys(adapters) as Feature[];
const registrations = features.map(feature => ({ id: feature, feature }));
type Origin = "catalog" | "adapter";
type Cause = "package" | "adapter" | "unknown";
export interface HookInputs {
  catalog: Uint8Array;
  unavailable: ReadonlySet<string>;
  registrations?: readonly Registration[];
}

export function selectHooks(runtime: TrackedRuntimeName, headless: boolean, env: NodeJS.ProcessEnv,
  input?: HookInputs, absent: Cause = "package") {
  const route = runtime + (headless ? ".headless" : ".interactive");
  const applicable = features.filter(id => id.startsWith(runtime + ".") &&
    !(headless && (id.endsWith(".context-view") || id.endsWith(".startup-observation"))));
  const requested = applicable.filter(id => {
    if (id === "pi.utilities" || id === "pi.context-view") if (env.PA_RUN_UTILITIES === "0") return false;
    if (id.endsWith(".context-view")) return env.PA_RUN_CONTEXT !== "0";
    if (id === "codex.startup-observation") return env.PA_RUN_CONTEXT !== "0" && env.PA_RUN_SESSION_START !== "0";
    return true;
  });
  const causes = new Set<Cause>();
  const selected = new Map<Feature, { adapter: string; provider: "pa" | "shared.tool-check"; dependency?: Feature }>();
  const claims: (Registration & { origin: Origin; route: string; adapter: string;
    provider: "pa" | "shared.tool-check"; dependency?: Feature })[] = [];
  const conflicts = new Set<string>();
  let valid = false;
  try {
    // The v2 interface is fixed at the reviewed D02 bytes. This also rejects
    // duplicate keys, invalid encodings and structurally legal route swaps.
    if (!input || createHash("sha256").update(input.catalog).digest("hex") !==
      "7bec40d20d52761e05e0426ae7a90c6d11d01892b4dcce57b5254f84e24822a9") throw Error();
    const catalog = JSON.parse(Buffer.from(input.catalog).toString("utf8"));
    const row: Feature[] = catalog.routes[route];
    const duties = new Map<string, Feature>();
    function claim(origin: Origin, { id, feature }: Registration) {
      if (!row.includes(feature)) return;
      const { handler, adapter, dependsOn } = catalog.features[feature];
      claims.push({ origin, id, feature, route, adapter, provider: handler ?? "pa", dependency: dependsOn });
      if (duties.has(id) && duties.get(id) !== feature) conflicts.add(id);
      duties.set(id, feature);
    }
    for (const feature of row) claim("catalog", { id: feature, feature });
    for (const registration of input.registrations ?? registrations) claim("adapter", registration);
    if (conflicts.size) causes.add("adapter");
    valid = true;
    for (const id of row) {
      if (!requested.includes(id) || conflicts.has(id)) continue;
      const { adapter, handler, dependsOn } = catalog.features[id];
      if (adapter !== adapters[id] || input.unavailable.has(adapter)) { causes.add("adapter"); continue; }
      if (handler && input.unavailable.has(handler)) { causes.add("package"); continue; }
      selected.set(id, { adapter, provider: handler ?? "pa", dependency: dependsOn });
    }
    for (const [id, binding] of selected) {
      // v2 has only single-edge dependencies.
      if (binding.dependency && !selected.has(binding.dependency)) selected.delete(id);
    }
  } catch {
    selected.clear();
    valid = false;
    causes.add(input ? "unknown" : absent);
  }
  function disposition(display?: { footer: boolean; statusStart: boolean }) {
    if (display && runtime === "codex") {
      if (!display.footer && selected.delete("codex.context-view")) causes.add("adapter");
      if ((!display.footer || !display.statusStart) && selected.delete("codex.startup-observation")) causes.add("adapter");
    }
    const resources = [...new Set([...selected.values()].map(binding => binding.adapter))];
    const lost: string[] = requested.filter(id => !selected.has(id));
    if (!valid && runtime === "claudecode") {
      lost.push("/pa:context");
      if (env.CLAUDE_CODE_ENABLE_TODO_TOOLS === undefined) lost.push("PA task tool default");
    }
    const owner = causes.size !== 1 || causes.has("unknown") ? "PA integration" : causes.has("adapter") ? "PA adapter" : "PAPC installation";
    const labels: Record<string, string> = {
      "launch-tracking": "session activity tracking", "tool-check": "the tool check",
      utilities: "utilities including Todo and Question", "context-view": "the context view",
      "accepted-task-events": "accepted task updates", "startup-observation": "the startup display update",
    };
    const omissions = lost.map(id => labels[id.slice(runtime.length + 1)] ?? id);
    const warning = !causes.size ? undefined : !lost.length
      ? "PA skipped conflicting extra registrations. All selected features remain available. No action is required for this session."
      : [
        "PA will continue with native permissions.",
        "Unavailable for this launch: " + omissions.join(", ") + ".",
        conflicts.size ? "Two registrations use the same ID." : "",
        lost.includes(runtime + ".tool-check") ? "PA tool protection is unavailable." : "",
        lost.includes("claudecode.accepted-task-events") ? "Use Claude Code's own task list. PA cannot confirm its updates or cancellations."
          : lost.includes("pi.utilities") ? "PA task continuity is unverified." : "",
        `If you need these features, stop and ask the ${owner} owner to ${conflicts.size ? "correct the conflicting registration" : "verify the approved package and adapters"} before a new launch.`,
      ].filter(Boolean).join(" ");
    return { route, valid, selected, resources, lost, warning, claims, conflicts, causes };
  }
  return { ...disposition(), disposition };
}
