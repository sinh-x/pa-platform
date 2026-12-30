import { isCanonicalTicketId } from "../tickets/validate.js";

const values = ["team", "mode", "ticket", "objective", "model", "effort", "result", "result-ref"] as const;
const switches = ["dry-run", "headless", "ticket-worktree", "tracking-only", "dangerously-skip-permissions"] as const;
export type AgyOptions = Partial<Record<typeof values[number], string> & Record<typeof switches[number], true>>;

export function parseAgyOptions(args: readonly string[]): AgyOptions | undefined {
  const options: AgyOptions = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const flag = switches.find(key => arg === "--" + key);
    if (flag) {
      if (options[flag]) return;
      options[flag] = true;
      continue;
    }
    const key = values.find(key => arg === "--" + key || arg.startsWith("--" + key + "="));
    if (!key || Object.hasOwn(options, key)) return;
    const value = arg.includes("=") ? arg.slice(key.length + 3) : args[++i];
    if (!value?.trim() || value.startsWith("-")) return;
    if (key !== "objective" && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) return;
    options[key] = value;
  }
  return options;
}

export function validContext(options: AgyOptions, inherited: string | undefined, required: boolean): boolean {
  const ticket = options.ticket ?? (inherited || undefined);
  return (!options["ticket-worktree"] || !!options.ticket) &&
    (ticket === undefined ? !required : isCanonicalTicketId(ticket)) &&
    (!options.mode || !!options.team) && (!options.headless || !!options.team || !!options.objective);
}

// Only a trusted assignment owner can supply this check. There is no CLI
// or environment source for it. Production references stay disabled until P4.
export interface DeclarationOwner {
  verify(request: Readonly<AgyOptions>): "pair" | "answer" | "undeclared" | undefined;
}

export const undeclared = "No result declared. This run cannot report success. A normal exit without failure will be partial.";
export function resultNotice(options: AgyOptions, owner?: DeclarationOwner): string | undefined {
  const ref = options["result-ref"];
  if (options.result && (ref || options.result !== "answer-only")) return;
  const intent = ref ? "pair" : options.result ? "answer" : "undeclared";
  if (owner ? owner.verify(Object.freeze({ ...options })) !== intent : ref) return;
  return intent === "pair" ? "Required results: 2" : intent === "answer" ? "Result: answer only" : undeclared;
}
