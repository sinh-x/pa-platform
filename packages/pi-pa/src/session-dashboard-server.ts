import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Socket } from "node:net";
import { dashboardFactsWorker, validDashboardDay, isDashboardProjectKey, readSessionObjectivePreviews, localTime, resolveLocalDay, NO_TICKET, SESSION_OUTCOMES, ACTIVITY_LIMITS,
  type ActivityDayView, type ActivityFilters, type LocalDay } from "@pa-platform/pa-core";
import { dailyFactsController, type DailyFactsOptions } from "./daily-facts-controller.js";
import { DAILY_CSS, DAILY_SCRIPT, dailyFactsPage } from "./project-dashboard-facts.js";
import { ACTIVITY_CSS, ACTIVITY_HTML, ACTIVITY_SCRIPT } from "./activity-dashboard-page.js";
import { addDashboardObjectives } from "./session-dashboard-capture.js";
import { captureSessions } from "./session-capture.js";
import { DASHBOARD_RESPONSE_BYTES } from "./project-dashboard-sessions.js";
import { parseSessionsArgs } from "./session-cli.js";
import { projectDashboardData, PROJECT_DATA_ROUTES, PROJECT_WORKTREES_ROUTE, type ProjectDashboardReaders } from "./project-dashboard-data.js";
import { worktreesReader } from "./project-dashboard-worktrees.js";
import { branchDetailsReader, parseBranchSelection, PROJECT_BRANCH_ROUTE } from "./project-dashboard-branch-details.js";
import { PROJECT_HTML, PROJECT_HTML_WITH_ACTIVITY, PROJECT_SCRIPT, PROJECT_CSS } from "./project-dashboard-page.js";
import type { SessionFilters } from "./session-inventory.js";

export const DASHBOARD_LIMITS = { sockets: 16, headerBytes: 8192, headerMs: 2000, overallMs: 15_000, responseBytes: DASHBOARD_RESPONSE_BYTES } as const;
export interface ActivitySelection { day: LocalDay; filters: ActivityFilters }
export type ActivityReader = (selection: ActivitySelection, current: () => boolean) => Promise<ActivityDayView>;
export interface DashboardServerOptions {
  /** Zero is test-only; the CLI requires an explicit port from 1 through 65535. */
  port: number;
  capture?: typeof captureSessions;
  objectivePreviews?: typeof readSessionObjectivePreviews;
  projectReaders?: ProjectDashboardReaders;
  worktrees?: ReturnType<typeof worktreesReader>;
  branchDetails?: ReturnType<typeof branchDetailsReader>;
  /** Without a reader, the Daily activity page and its routes do not exist. */
  activity?: ActivityReader;
  dailyFacts?: DailyFactsOptions;
  /** Test seams can shorten, never extend production deadlines. */
  deadlines?: { headerMs?: number; overallMs?: number };
}
export function parseDashboardQuery(raw: string): (SessionFilters & { all: boolean }) | null {
  const params = new URLSearchParams(raw), args: string[] = [], seen = new Set<string>();
  for (const [key, value] of params) {
    if (seen.has(key)) return null; seen.add(key);
    if (key === "all" && ["true", "false"].includes(value)) { if (value === "true") args.push("--all"); }
    else if (["deployment", "ticket", "repo"].includes(key)) args.push(`--${key}`, value);
    else return null;
  }
  const parsed = parseSessionsArgs(args);
  if (!parsed || parsed === "help") return null;
  const { json: _json, ...filters } = parsed;
  return filters;
}
const ACTIVITY_SELECTORS: Record<string, (value: string) => boolean> = {
  project: isDashboardProjectKey,
  repo: isDashboardProjectKey,
  ticket: value => value === NO_TICKET || /^[A-Z][A-Z0-9]{0,11}-\d{1,8}$/.test(value),
  team: value => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value),
  runtime: value => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value),
  outcome: value => (SESSION_OUTCOMES as readonly string[]).includes(value),
};
/** Without a date, the day is today in the requested zone. The zone is always
 * required: the host's own zone must never decide what belongs to a day. */
export function parseActivityQuery(raw: string, now = new Date()): ActivitySelection | "date" | "timezone" | "filters" {
  const values: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(raw)) {
    if (Object.hasOwn(values, key)) return "filters";
    if (key !== "date" && key !== "timezone" && !(Object.hasOwn(ACTIVITY_SELECTORS, key) && ACTIVITY_SELECTORS[key]!(value))) return "filters";
    values[key] = value;
  }
  const { date, timezone, ...filters } = values;
  if (!timezone || !/^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/.test(timezone)) return "timezone";
  let resolved: ReturnType<typeof resolveLocalDay>;
  try { resolved = resolveLocalDay({ date: date ?? localTime(now.getTime(), timezone).date, timezone, now }); } catch { return "timezone"; }
  if (!resolved.ok) return resolved.reason.startsWith("zone") ? "timezone" : "date";
  return { day: resolved.day, filters };
}
function headers(request: IncomingMessage, key: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < request.rawHeaders.length; i += 2) if (request.rawHeaders[i]!.toLowerCase() === key) values.push(request.rawHeaders[i + 1]!);
  return values;
}
function deadline(value: number | undefined, maximum: number): number {
  if (value === undefined) return maximum;
  if (!Number.isInteger(value) || value < 1 || value > maximum) throw new Error("Invalid dashboard deadline");
  return value;
}
const SECURITY_HEADERS = {
  "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY", "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
/** Dedicated transport, not the Agent API. Worktrees status and Daily Facts
 * collection require separately guarded POST requests.
 * Trusts local OS processes; browser-origin guards are not user authentication. */
export async function startSessionDashboard(options: DashboardServerOptions): Promise<Server> {
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) throw new Error("Invalid dashboard port");
  const headerMs = deadline(options.deadlines?.headerMs, DASHBOARD_LIMITS.headerMs);
  const overallMs = deadline(options.deadlines?.overallMs, DASHBOARD_LIMITS.overallMs);
  const capture = options.capture ?? captureSessions;
  const projectData = projectDashboardData(options.projectReaders);
  const worktrees = options.worktrees ?? worktreesReader();
  const branchDetails = options.branchDetails ?? branchDetailsReader();
  const sockets = new Set<Socket>();
  const expiresAt = new WeakMap<Socket, number>();
  let factsActive = false, active = false, worktreesActive = false, branchActive = false, activityActive = false;
  const server = createServer({ maxHeaderSize: DASHBOARD_LIMITS.headerBytes, headersTimeout: headerMs, requestTimeout: headerMs, keepAliveTimeout: 1 });
  const daily = dailyFactsController(options.dailyFacts);
  server.once("close", daily.close);
  server.maxHeadersCount = 0;
  server.maxRequestsPerSocket = 1;
  server.on("connection", socket => {
    if (sockets.size >= DASHBOARD_LIMITS.sockets) { socket.destroy(); return; }
    sockets.add(socket);
    expiresAt.set(socket, performance.now() + overallMs);
    const timer = setTimeout(() => socket.destroy(), overallMs);
    const headerTimer = setTimeout(() => socket.destroy(), headerMs);
    // Each connection admits one request. Even a dribbling peer has an absolute deadline.
    socket.once("dashboard-request", () => clearTimeout(headerTimer));
    socket.on("error", () => socket.destroy());
    socket.once("close", () => { clearTimeout(timer); clearTimeout(headerTimer); sockets.delete(socket); });
  });
  server.on("request", (request, response) => {
    request.socket.emit("dashboard-request");
    request.on("error", () => request.socket.destroy());
    response.on("error", () => request.socket.destroy());
    const send = (status: number, body: string, type = "application/json; charset=utf-8", extra?: { Location: "/projects" }) => {
      if (response.destroyed || response.headersSent) return;
      // Synchronous local reads can delay timers; never publish their late result.
      if (performance.now() >= (expiresAt.get(request.socket) ?? 0)) { request.socket.destroy(); return; }
      response.writeHead(status, { ...SECURITY_HEADERS, ...extra, "Content-Type": type, "Content-Length": Buffer.byteLength(body), Connection: "close" });
      response.end(body);
    };
    const reject = (status: number, code: string) => send(status, JSON.stringify({ error: code }));
    const address = server.address();
    if (!address || typeof address === "string") { reject(503, "unavailable"); return; }
    const host = `127.0.0.1:${address.port}`, origin = `http://${host}`;
    const exact = (key: string, value: string) => { const list = headers(request, key); return list.length === 1 && list[0] === value; };
    if (!exact("host", host)) { reject(400, "host"); return; }
    if ((headers(request, "origin").length && !exact("origin", origin))
      || (headers(request, "sec-fetch-site").length && !["same-origin", "none"].some(value => exact("sec-fetch-site", value)))) { reject(403, "origin"); return; }
    if (["authorization", "proxy-authorization", "transfer-encoding", "trailer", "expect", "upgrade", "content-encoding"].some(key => headers(request, key).length)
      || (headers(request, "content-length").length && !exact("content-length", "0"))) { reject(400, "headers"); return; }
    const raw = request.url ?? "";
    if (raw.length > 1024 || !raw.startsWith("/") || raw.startsWith("//") || raw.includes("#")) { reject(400, "route"); return; }
    const split = raw.indexOf("?"), path = split === -1 ? raw : raw.slice(0, split);
    const worktreesRoute = path === PROJECT_WORKTREES_ROUTE;
    const dailyRoute = /^[/]v2[/]daily-facts[/](clock|selection|collect|status)$/.exec(path)?.[1];
    if (request.method !== (worktreesRoute || dailyRoute === "collect" ? "POST" : "GET")) { reject(405, "method"); return; }
    // Browsers share cookies across ports on 127.0.0.1. Static assets contain
    // no inventory and ignore ambient cookies; never use, reflect or persist them.
    const projectRoute = PROJECT_DATA_ROUTES.has(path), branchRoute = path === PROJECT_BRANCH_ROUTE;
    const activity = options.activity, activityRoute = activity !== undefined && path === "/v2/activity";
    if (!dailyRoute && path !== "/v2/daily-facts" && !worktreesRoute && !projectRoute && !branchRoute && !activityRoute && path !== "/v1/sessions" && path !== "/v1/dashboard") {
      if (split !== -1) { reject(404, "route"); return; }
      if (path === "/" || path === "/projects") send(200, activity ? PROJECT_HTML_WITH_ACTIVITY : PROJECT_HTML, "text/html; charset=utf-8");
      else if (path === "/sessions-legacy") send(302, "", "text/plain; charset=utf-8", { Location: "/projects" });
      else if (path === "/projects.js") send(200, PROJECT_SCRIPT, "text/javascript; charset=utf-8");
      else if (path === "/projects.css") send(200, PROJECT_CSS, "text/css; charset=utf-8");
      else if (path === "/daily-facts") send(200, dailyFactsPage(daily.today(), !!activity), "text/html; charset=utf-8");
      else if (path === "/daily-facts.js") send(200, DAILY_SCRIPT, "text/javascript; charset=utf-8");
      else if (path === "/daily-facts.css") send(200, DAILY_CSS, "text/css; charset=utf-8");
      else if (activity && path === "/activity") send(200, ACTIVITY_HTML, "text/html; charset=utf-8");
      else if (activity && path === "/activity.js") send(200, ACTIVITY_SCRIPT, "text/javascript; charset=utf-8");
      else if (activity && path === "/activity.css") send(200, ACTIVITY_CSS, "text/css; charset=utf-8");
      else reject(404, "route");
      return;
    }
    // The data route keeps its cookie-free contract; the bundled fetch omits credentials.
    if (headers(request, "cookie").length) { reject(400, "headers"); return; }
    if (!exact("x-ppa-sessions", "1")) { reject(403, "request-header"); return; }
    const query = split === -1 ? undefined : raw.slice(split + 1);
    const current = () => !response.destroyed && !request.socket.destroyed && performance.now() < (expiresAt.get(request.socket) ?? 0);
    if (dailyRoute) {
      if ((dailyRoute === "collect" && !exact("origin", origin)) ||
          ["purpose", "sec-purpose", "x-moz"].some(key => headers(request, key).length) ||
          (headers(request, "sec-fetch-mode").length && !["cors", "same-origin"].some(v => exact("sec-fetch-mode", v))) ||
          (headers(request, "sec-fetch-dest").length && !exact("sec-fetch-dest", "empty"))) {
        reject(403, "origin"); return;
      }
      const fields = ["x-pa-visit", "x-pa-retry", "x-pa-page"].map(key => headers(request, key));
      if (fields.some(values => values.length > 1 || values.some(value => !/^[a-f0-9-]{36}$/.test(value)))) {
        reject(400, "headers"); return;
      }
      void daily.handle(dailyRoute, query, fields[0][0], fields[1][0], fields[2][0]).then(result => {
        const body = JSON.stringify(result.body);
        if (Buffer.byteLength(body) > 2 * 1024 * 1024) reject(413, "size");
        else send(result.status, body);
      }).catch(() => reject(503, "busy"));
      return;
    }
    if (path === "/v2/daily-facts") {
      const date = query?.slice(5);
      if (query !== undefined && (!query.startsWith("date=") || !date || !validDashboardDay(date))) {
        reject(400, "filters"); return;
      }
      if (factsActive) { reject(503, "busy"); return; }
      factsActive = true;
      const remaining = (expiresAt.get(request.socket) ?? 0) - performance.now();
      void dashboardFactsWorker(date, Math.max(1, remaining - 100)).then(body => {
        if (!current()) return;
        if (Buffer.byteLength(body) > 2 * 1024 * 1024) { reject(413, "Summary too large"); return; }
        const { error } = JSON.parse(body);
        send(error === "Day missing" ? 404 : error ? 422 : 200, body);
      }).catch(() => reject(503, "busy")).finally(() => { factsActive = false; });
      return;
    }
    if (worktreesRoute) {
      // Empty body and a single canonical key; no path, options or indirect selector.
      if (!exact("origin", origin)) { reject(403, "origin"); return; }
      const project = query?.startsWith("project=") ? query.slice(8) : undefined;
      if (!isDashboardProjectKey(project)) { reject(400, "filters"); return; }
      if (worktreesActive) { reject(503, "busy"); return; }
      worktreesActive = true;
      void (async () => {
        try {
          const observation = await worktrees(project, current);
          if (!current()) return;
          const body = JSON.stringify(observation);
          if (Buffer.byteLength(body) > 128 * 1024) { reject(503, "response-limit"); return; }
          const notRegistered = observation.state === "unavailable" && observation.reasons.includes("project-unavailable");
          send(notRegistered ? 404 : 200, body);
        } catch { reject(503, "capture-unavailable"); }
        finally { worktreesActive = false; }
      })();
      return;
    }
    if (branchRoute) {
      const selection = parseBranchSelection(query);
      if (!selection) { reject(400, "filters"); return; }
      if (branchActive) { reject(503, "busy"); return; }
      branchActive = true;
      void (async () => {
        try {
          const body = JSON.stringify(await branchDetails(selection, current));
          if (Buffer.byteLength(body) > 128 * 1024) { reject(503, "response-limit"); return; }
          send(200, body);
        } catch { reject(503, "capture-unavailable"); }
        finally { branchActive = false; }
      })();
      return;
    }
    if (activityRoute) {
      const selection = parseActivityQuery(query ?? "");
      if (typeof selection === "string") { reject(400, selection); return; }
      if (activityActive) { reject(503, "busy"); return; }
      activityActive = true;
      void (async () => {
        try {
          const view = await activity(selection, current);
          if (!current()) return;
          const body = JSON.stringify(view);
          if (Buffer.byteLength(body) >= ACTIVITY_LIMITS.pageBytes) { reject(503, "response-limit"); return; }
          send(200, body);
        } catch { reject(503, "capture-unavailable"); }
        finally { activityActive = false; }
      })();
      return;
    }
    const filters = projectRoute ? null : parseDashboardQuery(query ?? "");
    if (!projectRoute && !filters) { reject(400, "filters"); return; }
    if (active) { reject(503, "busy"); return; }
    active = true;
    void (async () => {
      try {
        if (projectRoute) {
          const result = await projectData(path, query, current);
          const body = JSON.stringify(result.body);
          if (Buffer.byteLength(body) > DASHBOARD_LIMITS.responseBytes) { reject(503, "response-limit"); return; }
          send(result.status, body);
          return;
        }
        const snapshot = await capture(filters!);
        if (response.destroyed || request.socket.destroyed) return;
        const body = JSON.stringify(path === "/v1/dashboard" ? addDashboardObjectives(snapshot, options.objectivePreviews) : snapshot);
        if (Buffer.byteLength(body) > DASHBOARD_LIMITS.responseBytes) { reject(503, "response-limit"); return; }
        send(200, body);
      } catch { reject(503, "capture-unavailable"); }
      finally { active = false; }
    })();
  });
  // Never route upgrade, CONNECT, Expect or malformed HTTP into collection.
  server.on("upgrade", (_request, socket) => socket.destroy());
  server.on("connect", (_request, socket) => socket.destroy());
  server.on("checkContinue", (_request, response) => { response.writeHead(417, { ...SECURITY_HEADERS, Connection: "close" }); response.end(); });
  server.on("checkExpectation", (_request, response) => { response.writeHead(417, { ...SECURITY_HEADERS, Connection: "close" }); response.end(); });
  server.on("clientError", (_error, socket) => socket.destroy());
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = () => { server.off("listening", ready); reject(new Error("Dashboard listener unavailable")); };
      const ready = () => { server.off("error", fail); resolve(); };
      server.once("error", fail); server.once("listening", ready);
      server.listen({ host: "127.0.0.1", port: options.port, backlog: DASHBOARD_LIMITS.sockets });
    });
  } catch { server.close(); throw new Error("Dashboard listener unavailable"); }
  return server;
}
