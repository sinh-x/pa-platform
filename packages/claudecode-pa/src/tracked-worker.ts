import { pathToFileURL } from "node:url";
import type { WorkerCliHost } from "@pa-platform/pa-core";
// Independent of Pi's qualification. No runtime or foreground fallback.
const qualified = false;
export const claudeWorkerHost: WorkerCliHost = { runtime: "claudecode", ...(qualified ? { qualifiedEntry: new URL(import.meta.url) } : {}) };
if (qualified && process.send && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { serveTrackedWorker } = await import("@pa-platform/pa-core");
  const { claudeTrackedRuntime } = await import("./run.js");
  serveTrackedWorker(claudeTrackedRuntime());
}
