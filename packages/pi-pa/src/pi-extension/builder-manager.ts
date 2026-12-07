import { Type } from "typebox";
import { authenticateManagerCaller, managerDiagnostic } from "../builder-manager.js";
import type { PiRuntime } from "./index.js";

/** Explicit-only: this route never loads canonical source tools, other extensions,
 * or MCP. The TUI session remains a coordination context, not a source grant. */
export default function registerBuilderManager(pi: PiRuntime): void {
  if (!pi.on || !pi.registerTool || !pi.setActiveTools) throw new Error(managerDiagnostic("launch"));
  const name = "pa_builder_manager";
  let active = false;
  pi.on("session_start", (_event, context) => {
    pi.setActiveTools!([]);
    active = false;
    try { authenticateManagerCaller(context); } catch { return; }
    pi.setActiveTools!([name]);
    active = true;
  });
  pi.on("session_shutdown", () => { active = false; });
  for (const event of ["session_before_switch", "session_before_fork"]) pi.on(event, () => ({ cancel: true }));
  pi.on("user_bash", () => ({ result: { output: "Shell is unavailable in Builder Manager coordination. No command was run.", exitCode: 1, cancelled: false, truncated: false } }));
  pi.on("tool_call", call => active && (call.toolName ?? call.name) === name ? undefined : { block: true, reason: managerDiagnostic("launch") });
  pi.registerTool({ name, label: "Builder Manager", executionMode: "sequential", description: "Read native Manager coordination status for this ticket. Status does not grant worktree or phase writer authority.",
    parameters: Type.Object({ action: Type.Literal("status") }, { additionalProperties: false }),
    async execute(_id, input, _signal, _update, context) {
      try {
        if (!active || input.action !== "status" || Object.keys(input).length !== 1) throw new Error();
        const caller = authenticateManagerCaller(context);
        return { content: [{ type: "text", text: JSON.stringify(caller.owner.status(caller.actor)) }], details: {} };
      } catch { return { content: [{ type: "text", text: managerDiagnostic() }], details: {}, isError: true }; }
    },
  });
}