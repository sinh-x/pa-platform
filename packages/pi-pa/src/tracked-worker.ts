import { pathToFileURL } from "node:url";
import type { WorkerCliHost } from "@pa-platform/pa-core";
// Paired live qualification is separate from disposable process tests. No
// environment flag or request field can opt into an unqualified adapter.
const qualified = false;
export const piWorkerHost: WorkerCliHost = { runtime: "pi", ...(qualified ? { qualifiedEntry: new URL(import.meta.url) } : {}) };
if (qualified && process.send && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { serveTrackedWorker } = await import("@pa-platform/pa-core");
  const { piTrackedRuntime } = await import("./run.js");
  serveTrackedWorker(piTrackedRuntime());
}
