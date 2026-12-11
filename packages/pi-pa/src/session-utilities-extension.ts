import registerStandaloneContext, { isStandaloneSession } from "./context-extension.js";
import type { PiRuntime } from "./pi-extension/index.js";
import { registerQuestionModule } from "./pi-extension/question.js";
import { createTodoModule } from "./pi-extension/todo.js";

/** Optional tools and read-only views, independent of tracking and managed PA. */
export default function registerSessionUtilities(pi: PiRuntime, env: NodeJS.ProcessEnv = process.env): void {
  if (env["PA_RUN_UTILITIES"] === "0" || !isStandaloneSession(env)) return;
  createTodoModule({ sessionLocalOnly: true, env })(pi);
  registerQuestionModule(pi);
  registerStandaloneContext(pi, env, true);
}
