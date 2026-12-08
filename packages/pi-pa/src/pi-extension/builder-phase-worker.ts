import { Type } from "typebox";
import { formatBoundedFiveFieldDiagnostic } from "@pa-platform/pa-core";
import { accessBuilderPhaseFile, builderPhaseWorkerEffects, openNativeBuilderPhaseWorker } from "../builder-phase-worker.js";
import type { PiRuntime, PiToolResult } from "./index.js";

const name = "pa_builder_phase";
const unavailable = "Builder phase action was not confirmed.\n" + formatBoundedFiveFieldDiagnostic({
  condition: "The exact phase action was rejected or its effect could not be verified.", source: "Protected foreground worker and original-attempt evidence.",
  reason: "Input, worker identity, source scope or current evidence could not be verified. A started effect must not be repeated blindly.",
  correction: "Ask the runtime owner to inspect the original attempt. Impact: read-only. Actor: operator. New approval: not required to inspect. Prerequisite: keep the same checkout and native records.",
  resumeAction: "Continue only after the exact original effect is known. Do not replace the worker or reset its checkout.",
});
const content = (value: Record<string, unknown>): PiToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }], details: {} });

/** An explicit-only extension for the protected selected host, not a module in
 * ordinary Pi discovery. Source authority is reread for every effect. */
export function registerBuilderPhaseWorker(pi: PiRuntime, open = openNativeBuilderPhaseWorker): void {
  if (!pi.on || !pi.registerTool || !pi.setActiveTools) throw new Error(unavailable);
  const controller = new AbortController();
  let active = false, busy = false;
  pi.on("session_start", (_event, context) => {
    active = false;
    pi.setActiveTools!([]);
    try { open(context).description(); } catch { return; }
    active = true;
    pi.setActiveTools!([name]);
  });
  pi.on("tool_call", call => (active && !controller.signal.aborted && (call.toolName ?? call.name) === name) ? undefined : { block: true, reason: unavailable });
  pi.on("session_shutdown", () => { active = false; controller.abort(); });
  for (const event of ["session_before_switch", "session_before_fork"]) pi.on(event, () => ({ cancel: true }));
  pi.on("user_bash", () => ({ result: { output: "Shell is unavailable in a protected Builder phase. No command was run.", exitCode: 1, cancelled: false, truncated: false } }));
  pi.registerTool({ name, label: "Builder phase", executionMode: "sequential",
    description: "Read or replace an assigned text file by its exact SHA-256, commit the assigned changes once, or check the exact commit. Status reads original check evidence. Use handback to save a record linking the verified commit and original checks, or read-handback to recover it without rerunning checks. No shell, custody release, or phase advancement.",
    parameters: Type.Union([
      Type.Object({ action: Type.Literal("assignment") }), Type.Object({ action: Type.Literal("commit") }),
      Type.Object({ action: Type.Literal("check") }), Type.Object({ action: Type.Literal("status") }),
      Type.Object({ action: Type.Literal("handback") }), Type.Object({ action: Type.Literal("read-handback") }),
      Type.Object({ action: Type.Literal("read"), path: Type.String({ maxLength: 240 }) }),
      Type.Object({ action: Type.Literal("write"), path: Type.String({ maxLength: 240 }), expectedSha256: Type.Union([Type.String({ pattern: "^[0-9a-f]{64}$" }), Type.Null()]), content: Type.String({ maxLength: 131072 }) }),
    ]),
    async execute(_id, input, signal, _update, context) {
      const refused = () => ({ content: [{ type: "text" as const, text: unavailable }], details: {}, isError: true });
      if (!active || busy || controller.signal.aborted || signal?.aborted || !input || typeof input !== "object") return refused();
      busy = true;
      try {
        const host = open(context), keys = Object.keys(input).sort().join(",");
        if (input.action === "read" && keys === "action,path" && typeof input.path === "string") return content(accessBuilderPhaseFile(host, input.path));
        if (input.action === "write" && keys === "action,content,expectedSha256,path" && typeof input.path === "string" && typeof input.content === "string"
          && (input.expectedSha256 === null || typeof input.expectedSha256 === "string" && /^[0-9a-f]{64}$/.test(input.expectedSha256))) {
          return content(accessBuilderPhaseFile(host, input.path, { expectedSha256: input.expectedSha256, content: input.content }));
        }
        if (keys !== "action") return refused();
        if (input.action === "assignment") return content(host.description());
        if (input.action === "commit") return content(builderPhaseWorkerEffects.commit(host));
        if (input.action === "status") return content(builderPhaseWorkerEffects.readChecks(host));
        if (input.action === "handback" || input.action === "read-handback") return content(builderPhaseWorkerEffects.handback(host, input.action === "handback"));
        if (input.action === "check") return content(await builderPhaseWorkerEffects.check(host, signal ? AbortSignal.any([signal, controller.signal]) : controller.signal));
        return refused();
      } catch { return refused(); } finally { busy = false; }
    },
  });
}

export default function register(pi: PiRuntime): void { registerBuilderPhaseWorker(pi); }
