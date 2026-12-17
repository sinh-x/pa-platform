import type { TrackedRuntimeName } from "../types.js";

const piValues = new Set(("--model --provider --models --thinking --mode --api-key --system-prompt --append-system-prompt " +
  "--name -n --session --session-id --fork --session-dir --tools -t --exclude-tools -xt --export --extension -e " +
  "--skill --prompt-template --theme --use-theme --tui-mode").split(" "));
const claudeValues = new Set(("--model --effort --system-prompt --append-system-prompt --system-prompt-file --append-system-prompt-file " +
  "--settings --setting-sources --session-id --name -n --output-format --input-format --permission-mode --agent --agents " +
  "--json-schema --fallback-model --autocompact --debug-file --environment --max-budget-usd --max-turns " +
  "--permission-prompts --plugin-dir --plugin-url --remote-control-session-name-prefix --system-prompt-snapshot " +
  "--add-dir --allowedTools --allowed-tools --disallowedTools --disallowed-tools --betas --file --mcp-config --tools").split(" "));

/** Observe only the built-in selector syntax; the native parser still owns passthrough.
 * A required option value can itself look like a switch, and a native terminator ends all scanning. */
export function trackedNativeOptions(runtime: TrackedRuntimeName, args: readonly string[]) {
  const options = new Map<string, Array<string | undefined>>();
  if (runtime === "codex") return options; // Codex validates and rebuilds its own allowlisted tail.
  const values = runtime === "pi" ? piValues : claudeValues;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (!arg.startsWith("-")) continue;
    // Claude accepts --option=value. Pi's built-in options take separate tokens.
    const eq = runtime === "claudecode" ? arg.indexOf("=") : -1;
    const name = eq < 0 ? arg : arg.slice(0, eq);
    let value: string | undefined;
    if (eq >= 0) value = arg.slice(eq + 1);
    else if (values.has(name)) {
      const next = args[i + 1];
      const rejectsSwitch = name === "--use-theme" || name === "--tui-mode";
      if (next !== undefined && !(rejectsSwitch && next.startsWith("-"))) { value = next; i++; }
    }
    const seen = options.get(name);
    if (seen) seen.push(value);
    else options.set(name, [value]);
  }
  return options;
}
