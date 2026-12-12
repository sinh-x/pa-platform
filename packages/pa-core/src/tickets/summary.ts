import { AdvisoryFiles } from "../operations/files.js";
import { getTicketsDir } from "../paths.js";
import { ACTIVE_STATUSES, TERMINAL_STATUSES, type Ticket, type TicketStatus } from "./types.js";
import { isCanonicalTicketId } from "./validate.js";

export type ContextTicketSummary = Pick<Ticket, "id" | "project" | "title" | "status" | "priority" | "assignee" | "summary" | "description">;
const statuses = new Set<TicketStatus>([...ACTIVE_STATUSES, ...TERMINAL_STATUSES]);

/** Bounded, exact, existing-file projection, without following aliases or initializing state. */
export function readContextTicketSummary(project: string, id: string, dir = getTicketsDir()): ContextTicketSummary | undefined {
  if (!isCanonicalTicketId(id)) return undefined;
  const bytes = new AdvisoryFiles(dir, 1024 * 1024).file(`${id}.json`) as Buffer;
  const raw = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
  if (!raw || raw["_alias"] || raw["id"] !== id || raw["project"] !== project) return undefined;
  const fields = ["id", "project", "title", "status", "priority", "assignee", "summary", "description"] as const;
  if (fields.some(field => raw[field] !== undefined && typeof raw[field] !== "string")) return undefined;
  if (!statuses.has(raw["status"] as TicketStatus)) return undefined;
  return Object.fromEntries(fields.map(field => [field, raw[field] ?? ""])) as ContextTicketSummary;
}
