import { ACTIVE_STATUSES, TERMINAL_STATUSES, isCanonicalTicketId, isDashboardProjectKey, readDashboardProjects,
  readProjectDashboardTicket, readProjectDashboardTickets, type DashboardTicketRevision } from "@pa-platform/pa-core";
import { readProjectDashboardSessions } from "./project-dashboard-sessions.js";

export interface ProjectDashboardReaders {
  projects?: typeof readDashboardProjects;
  tickets?: typeof readProjectDashboardTickets;
  ticket?: typeof readProjectDashboardTicket;
  sessions?: (current: () => boolean) => ReturnType<typeof readProjectDashboardSessions>;
}
export const PROJECT_WORKTREES_ROUTE = "/v2/project-worktrees";

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const PROJECT_DATA_ROUTES = new Set(["/v2/projects", "/v2/project-sessions", "/v2/project-tickets", "/v2/project-ticket"]);

/** One immutable ticket revision per listener, exact registered scope only.
 * Continuations never scan the store or claim a fresh observation. */
export function projectDashboardData(readers: ProjectDashboardReaders = {}) {
  let latest: { data: DashboardTicketRevision; projects: Set<string> } | undefined;
  const projects = readers.projects ?? readDashboardProjects;
  const tickets = readers.tickets ?? readProjectDashboardTickets;
  const ticket = readers.ticket ?? readProjectDashboardTicket;
  const sessions = readers.sessions ?? (current => readProjectDashboardSessions(undefined, undefined, undefined, { current }));
  return async (path: string, query: string | undefined, current: () => boolean): Promise<{ status: number; body: unknown }> => {
    const failure = (status: number, error: string) => ({ status, body: { error } });
    if (path === "/v2/project-ticket") {
      const params = new URLSearchParams(query), keys = [...params.keys()];
      const project = params.get("project"), id = params.get("ticket");
      if (keys.length !== 2 || !isDashboardProjectKey(project) || !isCanonicalTicketId(id)
        || (query !== `project=${project}&ticket=${id}` && query !== `ticket=${id}&project=${project}`)) return failure(400, "filters");
      const scope = projects();
      if (scope.state === "unavailable") return failure(503, "ticket-unavailable");
      if (!scope.data.some(p => p.key === project)) return scope.state === "complete"
        ? failure(404, "ticket-not-found") : failure(503, "ticket-unavailable");
      const detail = ticket(project, id);
      if (detail.state === "available" && detail.data.project === project && detail.data.id === id) return { status: 200, body: detail };
      return detail.state === "not-found" ? failure(404, "ticket-not-found") : failure(503, "ticket-unavailable");
    }
    if (query !== undefined) {
      if (path !== "/v2/project-tickets") return failure(400, "filters");
      const params = new URLSearchParams(query), keys = [...params.keys()];
      const project = params.get("project"), revision = params.get("revision"), offset = params.get("offset"), group = params.get("group") ?? undefined;
      if (new Set(keys).size !== keys.length || keys.some(k => k !== "project" && k !== "revision" && k !== "offset" && k !== "group")
        || !isDashboardProjectKey(project) || !revision || !UUID.test(revision) || (offset !== null && !/^[1-9]\d{0,4}$/.test(offset))
        || (group !== undefined && group !== "active" && group !== "closed")) return failure(400, "filters");
      if (!latest || latest.data.revision !== revision) return failure(409, "revision-unavailable");
      if (!latest.projects.has(project)) return failure(404, "project-unavailable");
      const page = latest.data.page(project, offset === null ? undefined : { revision, project, offset: Number(offset), group }, group);
      return page ? { status: 200, body: page } : failure(400, "continuation");
    }
    if (path === "/v2/projects") return { status: 200, body: projects() };
    if (path === "/v2/project-sessions") return { status: 200, body: await sessions(current) };
    const scope = projects(), snapshot = tickets();
    const { state, capture } = snapshot;
    if (state === "unavailable") return { status: 200, body: { state, capture, reasons: snapshot.reasons } };
    if (scope.state === "unavailable") return { status: 200, body: { state: "unavailable", capture, reasons: ["ticket-scope-unavailable"] } };
    const keys = new Set(scope.data.map(p => p.key));
    if (current()) latest = { data: snapshot.data, projects: keys };
    return { status: 200, body: { state, capture, ...(state === "partial" && { reasons: snapshot.reasons }), data: {
      revision: snapshot.data.revision, active: ACTIVE_STATUSES, closed: TERMINAL_STATUSES,
      totals: Object.fromEntries([...keys].map(key => [key, snapshot.data.totals(key)])),
      observedOutstanding: Object.fromEntries([...keys].map(key => [key, snapshot.data.observedOutstanding(key)])),
      attention: Object.fromEntries([...keys].map(key => [key, snapshot.data.attention(key)])),
    } } };
  };
}
