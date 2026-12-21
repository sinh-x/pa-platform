import { operatorTerminal, type OperatorTerminal } from "../operator-terminal.js";

/** The production terminal checks unmanaged origin and a real TTY on every step. */
export async function confirmOperatorAction(description: string, key: string,
  terminal: Pick<OperatorTerminal, "assertAvailable" | "display" | "confirm"> = operatorTerminal()): Promise<boolean> {
  terminal.assertAvailable();
  terminal.display(description + "\n");
  return terminal.confirm(`Type ${key} to confirm: `, key);
}
