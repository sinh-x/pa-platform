// Narrow entry point shared by the bounded Pi worker and one-shot Claude status line.
// This projection is display evidence, not an admission or custody read.
import { loadReposYaml } from "./repos.js";
import { queryReadonlyContextRows } from "./registry/readonly-context.js";
import { contextText } from "./context/context-text.js";
import { parseTimestamp } from "./time.js";

export { readContextTicketSummary } from "./tickets/summary.js";
export { contextText } from "./context/context-text.js";

const text = (value: unknown) => typeof value === "string" && value.length ? value : undefined;

export function observeContextDeployment(
  request: { deploymentId: string; cwd?: string },
  enter: (phase: "registry" | "identity") => void = () => {},
  busyTimeoutMs = 100,
) {
  enter("registry");
  const { row, start } = queryReadonlyContextRows(request.deploymentId, busyTimeoutMs);
  const startedAt = row && parseTimestamp(String(row.started_at ?? "")).toISOString();
  const startAt = start && parseTimestamp(String(start.timestamp ?? "")).toISOString();
  enter("identity");
  const cwd = text(start?.worktree_root) ?? text(start?.repo);
  const root = text(start?.repo_root);
  if (!row || !start || row.deployment_id !== request.deploymentId || !root || row.repo_root !== root || !startedAt || startedAt !== startAt
    || !cwd || (text(row.worktree_root) ?? text(row.repo)) !== cwd || (request.cwd !== undefined && cwd !== request.cwd)) throw new Error("Context identity not verified");
  const matches = Object.entries(loadReposYaml()).filter(([, repo]) => repo.path === root);
  if (matches.length !== 1) throw new Error("Context repository not verified");
  let model: string | undefined;
  try { model = text(JSON.parse(String(row.models))?.team); } catch { /* optional label */ }
  return {
    startedAt, status: String(row.status), ticket: text(row.ticket_id), project: matches[0]![0],
    objective: text(start.objective) === undefined ? undefined : contextText(String(start.objective)),
    location: { cwd, root, runtime: text(row.runtime), team: String(row.team), mode: text(row.mode), provider: text(row.provider), model, launchTicket: text(start.ticket_id) },
  };
}
