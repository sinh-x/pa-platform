import { evaluate } from "./provider.js";
import type { HookBinding } from "./release.js";
import { type NativeCall } from "./request.js";

interface Message { id: string; generation: string; binding: HookBinding; call: NativeCall }

let busy = false;
process.on("message", async ({ id, generation, binding, call }: Message) => {
  if (busy) process.exit(1);
  busy = true;
  try {
    const reply = await evaluate({ generation, binding, call });
    process.send!({ id, generation, reply });
  } catch {
    process.send!({ id, generation, reply: null });
  } finally { busy = false; }
});
process.once("disconnect", () => process.exit(0));
