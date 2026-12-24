import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { trackedToolDenial } from "../tracked-tool-safety.js";
import { validate } from "./supervisor.js";
import { decisionTime, type Check } from "./channel.js";

const unavailable = trackedToolDenial("sensitive-policy-unavailable");

/** Fresh native entries own exactly one child. The child obtains the launch
 * snapshot directly from the supervisor, never from argv or a profile. */
export function freshCheck(env: NodeJS.ProcessEnv, time = decisionTime(env)): Check {
  return async call => {
    const { entered } = time;
    const id = randomUUID();
    const { PA_HOOK_GENERATION: generation, PA_HOOK_SOCKET: path, PA_HOOK_OWNER: owner } = env;
    const message = { id, generation, path, owner, entered, call };
    try {
      if (!generation || !path || !owner || Buffer.byteLength(JSON.stringify(message)) > 256 * 1024 ||
          time.expired()) return unavailable;
      const child = fork(new URL("../../dist/tracked-hooks/fresh-worker.js", import.meta.url), [], {
        execArgv: [], env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      return await new Promise<string | undefined>(resolve => {
        let settled = false;
        function finish(reason: string | undefined) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(reason);
          setImmediate(() => {
            child.unref();
            if (child.connected) child.disconnect();
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          });
        }
        const timer = setTimeout(() => finish(unavailable), time.remaining());
        child.on("error", () => finish(unavailable));
        child.once("disconnect", () => finish(unavailable));
        child.once("close", () => finish(unavailable));
        child.once("message", message => {
          const answer = message as Record<string, unknown>;
          if (answer?.id !== id || answer.generation !== generation || Object.keys(answer).length !== 3 ||
              time.expired()) return finish(unavailable);
          finish(validate(answer.reply));
        });
        if (time.expired()) return finish(unavailable);
        try { child.send(message, error => { if (error) finish(unavailable); }); }
        catch { finish(unavailable); }
      });
    } catch { return unavailable; }
  };
}
