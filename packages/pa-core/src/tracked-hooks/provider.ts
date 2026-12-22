import { pathToFileURL } from "node:url";
import { checkedContext, type HookBinding } from "./release.js";
import { mapRequest, type NativeCall } from "./request.js";

let active: { generation: string; context: unknown; evaluate: (call: unknown, context: unknown) => unknown };

export async function evaluate({ generation, binding, call }: { generation: string; binding: HookBinding; call: NativeCall }) {
  const { entry, options } = checkedContext(binding);
  if (!active) {
    const provider = await import(pathToFileURL(entry).href);
    if (provider.api !== "pa-tool-check/v1") throw Error();
    active = { generation, context: provider.createContext(options), evaluate: provider.evaluate };
  }
  if (active.generation !== generation) throw Error();
  return active.evaluate(mapRequest(binding, call), active.context);
}
