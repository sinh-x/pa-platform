import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { PiRuntime } from "./pi-extension/index.js";
import { registerContextUiModuleWithOptions } from "./pi-extension/context-ui.js";
import { registerGitContextUiModuleWithOptions } from "./pi-extension/git-context-ui.js";

export function isStandaloneSession(env: NodeJS.ProcessEnv): boolean {
  return !env["PA_DEPLOYMENT_ID"] || env["PA_TRACK_ONLY"] === "1";
}

/** UI only, without the managed tool/permission modules or the passive recorder. */
export default function registerStandaloneContext(pi: PiRuntime, env: NodeJS.ProcessEnv = process.env, showSessionTasks = false): void {
  if (env["PA_RUN_CONTEXT"] === "0" || !isStandaloneSession(env)) return;
  // The installed worker uses the coordinator's pinned Node and SQLite binding,
  // regardless of the operator's Pi Node version. Source installs use the host.
  const packagedNode = fileURLToPath(new URL("../../../../../libexec/pa-platform-node", import.meta.url));
  registerContextUiModuleWithOptions(pi, { readOnly: true, hideTasks: !showSessionTasks,
    readerNode: existsSync(packagedNode) ? packagedNode : undefined, collector: { env } });
  registerGitContextUiModuleWithOptions(pi, { sessionReferenceOnly: true });
}
