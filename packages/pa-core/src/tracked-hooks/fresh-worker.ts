import { readFileSync } from "node:fs";
import { Socket } from "node:net";
import { nativeSocket, frames } from "./channel.js";
import { evaluate } from "./provider.js";
import type { HookBinding } from "./release.js";
import type { NativeCall } from "./request.js";

function parent(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
}

process.once("disconnect", () => process.exit(1));
process.once("message", ({ id, generation, path, owner, entered, call }: {
  id: string; generation: string; path: string; owner: string; entered: number; call: NativeCall;
}) => {
  const runtime = parent(process.ppid);
  const pid = Number(owner);
  // The peer must be the launcher of this exact runtime.
  if (!(pid > 0) || parent(runtime) !== pid) throw Error();
  const fd = nativeSocket()(path, pid);
  if (!Number.isInteger(fd) || fd < 0) throw Error();
  const socket = new Socket({ fd, readable: true, writable: true });
  let phase = "opening", reply: unknown;
  socket.once("close", () => { if (phase !== "done") process.exit(1); });
  frames(socket, async message => {
    if (Object.keys(message).length !== 3 || message.id !== id || message.generation !== generation) throw Error();
    if (phase === "opening" && message.binding) {
      phase = "evaluating";
      reply = await evaluate({ generation, binding: message.binding as HookBinding, call });
      phase = "returning";
      socket.write(JSON.stringify({ id, generation, done: true }) + "\n");
    } else if (phase === "returning" && message.valid === true) {
      phase = "done";
      process.send!({ id, generation, reply });
      socket.end();
    } else throw Error();
  });
  socket.write(JSON.stringify({ id, generation, entered }) + "\n");
});
