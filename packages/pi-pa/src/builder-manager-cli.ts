import { BuilderManagerOwner, type ManagerState } from "./builder-manager-owner.js";
import { managerDiagnostic, managerTicket } from "./builder-manager.js";

export const BUILDER_MANAGER_USAGE = "Pi-only: ppa pi builder-manager status --repo <key> --ticket <ID> [--json] (read-only Manager coordination).";
const summaries: Record<ManagerState, string> = {
  unbound: "No active Manager binding was found.",
  "bound-to-caller": "This Manager owns coordination.",
  "live-contention": "A Manager is still running. Wait for it to finish before requesting coordination.",
  "proven-stale": "The previous Manager is no longer running. A foreground request must recheck ownership; this does not release any writer.",
  unknown: "Manager ownership could not be verified. Preserve the original records and ask the runtime owner to inspect them.",
};
export function runBuilderManagerStatus(args: string[], io: { stdout(value: string): void; stderr(value: string): void } = { stdout: (s: string) => process.stdout.write(`${s}\n`), stderr: (s: string) => process.stderr.write(`${s}\n`) }): number {
  if (!args.length || args.length === 1 && args[0] === "--help" || args.length === 2 && args[0] === "status" && args[1] === "--help") {
    io.stdout(BUILDER_MANAGER_USAGE); return 0;
  }
  try {
    if (args[0] !== "status") throw new Error();
    const input = new Map<string, string>();
    for (let i = 1; i < args.length; i++) {
      const key = args[i]!, value = key === "--json" ? "1" : args[++i];
      if (!value || value.startsWith("--") || !["--repo", "--ticket", "--json"].includes(key) || input.has(key)) throw new Error();
      input.set(key, value);
    }
    const repo = input.get("--repo"), ticket = input.get("--ticket");
    if (!repo || !/^[a-z][a-z0-9._-]{0,127}$/.test(repo)) throw new Error();
    const status = new BuilderManagerOwner(managerTicket(repo, ticket)).status();
    io.stdout(input.has("--json") ? JSON.stringify(status) : `${status.ticket}: ${summaries[status.state]}`);
    return 0;
  } catch { io.stderr(managerDiagnostic("launch")); return 1; }
}
