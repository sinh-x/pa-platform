import { execFileSync } from "node:child_process";
import { AutoWaitlistError } from "@pa-platform/pa-core";
import { piRegistryEnvironment } from "./native-host.js";
import { resolveSelectedPiLaunch, selectedPiEnvironment, type SelectedPiLaunch } from "./selected-pi-launch.js";

const restrictions = ["--no-tools", "--no-extensions", "--no-mcp", "--no-skills", "--no-context-files", "--no-approve", "--no-prompt-templates", "--no-session"];

/** The finite tool-less route is not a managed deployment or an OS sandbox.
 * The native bootstrap constructs its own Pi arguments; it never receives an
 * arbitrary set of Pi switches from an auxiliary producer. */
export function resolveAutoPiCommand() {
  const selected = resolveSelectedPiLaunch();
  const file = selected?.entryFile ?? "pi";
  const environment = (host: SelectedPiLaunch | undefined) => host ? selectedPiEnvironment(host, piRegistryEnvironment(process.env)) : undefined;
  const help = execFileSync(file, selected ? ["--help"] : [...restrictions, "--help"], {
    env: environment(selected), timeout: 10_000, maxBuffer: 131_072, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  });
  const required = selected ? [...restrictions, "--no-themes", "--offline"] : restrictions;
  for (const flag of required) if (!help.includes(flag)) throw new AutoWaitlistError("AUTO_UNAVAILABLE");
  return {
    invocation(provider: string, model: string, systemPrompt: string, gated: boolean): {
      file: string; args: string[]; env: NodeJS.ProcessEnv | undefined; gate: SelectedPiLaunch | undefined;
    } {
      const current = resolveSelectedPiLaunch();
      return { file: current?.entryFile ?? "pi", env: environment(current), gate: gated ? current : undefined, args: current
        ? [...(gated ? ["--pa-managed-child"] : []), "--pa-tool-less", provider, model, systemPrompt]
        : ["--print", "--mode", "text", ...restrictions, "--provider", provider, "--model", model, "--system-prompt", systemPrompt, "--"] };
    },
  };
}
