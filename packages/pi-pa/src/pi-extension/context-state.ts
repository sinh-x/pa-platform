export * from "@pa-platform/pa-core/session-context";
import type { TodoDetails } from "./todo.js";

export function todoDetailsFromBranch(entries: unknown[]): TodoDetails | undefined {
  let latest: TodoDetails | undefined;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || !("type" in entry) || entry.type !== "message" || !("message" in entry)) continue;
    const message = entry.message;
    if (!message || typeof message !== "object" || !("role" in message) || message.role !== "toolResult") continue;
    if (!("toolName" in message) || message.toolName !== "todo" || !("details" in message)) continue;
    const details = message.details;
    if (details && typeof details === "object" && "tasks" in details && Array.isArray(details.tasks) && "nextId" in details) {
      latest = details as TodoDetails;
    }
  }
  return latest;
}
