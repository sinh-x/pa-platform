import registerStandaloneContext, { isStandaloneSession } from "./context-extension.js";
import { registerAgentContextUi } from "./pi-extension/agent-context-ui.js";
import { registerTrackedEditors } from "./pi-extension/bundled-editors.js";
import type { PiRuntime } from "./pi-extension/index.js";
import { captureTrackedAgentContext, registerRunDataTools } from "./run-data-tools.js";
import { registerQuestionModule } from "./pi-extension/question.js";
import { createTodoModule } from "./pi-extension/todo.js";

/** Optional tools and read-only views, independent of tracking and managed PA. */
export default function registerSessionUtilities(pi: PiRuntime, env: NodeJS.ProcessEnv = process.env): void {
  if (env["PA_RUN_UTILITIES"] === "0" || !isStandaloneSession(env)) return;
  // A tracked `pa run` publishes its tasks for `status` (PAP-423); plain Pi keeps them in its own session.
  const tracked = env["PA_TRACK_ONLY"] === "1" && !!env["PA_DEPLOYMENT_ID"]?.trim() && !!env["PA_DEPLOYMENT_DIR"]?.trim();
  createTodoModule({ sessionLocalOnly: true, publishSnapshot: tracked, env })(pi);
  registerQuestionModule(pi);
  registerStandaloneContext(pi, env, true);
  if (env["PA_TRACK_ONLY"] !== "1") return;
  registerRunDataTools(pi, env);
  if (env["PA_RUN_CONTEXT"] !== "0") registerAgentContextUi(pi, undefined, { env, capture: () => captureTrackedAgentContext(env) });
  registerTrackedEditors(pi, env);
}
