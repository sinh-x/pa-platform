import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Socket } from "node:net";
import { isDashboardProjectKey, readSessionObjectivePreviews } from "@pa-platform/pa-core";
import { addDashboardObjectives } from "./session-dashboard-capture.js";
import { captureSessions } from "./session-capture.js";
import { DASHBOARD_HTML, DASHBOARD_SCRIPT, DASHBOARD_CSS } from "./session-dashboard-page.js";
import { parseSessionsArgs } from "./session-cli.js";
import { projectDashboardData, PROJECT_DATA_ROUTES, PROJECT_WORKTREES_ROUTE, type ProjectDashboardReaders } from "./project-dashboard-data.js";
import { worktreesReader } from "./project-dashboard-worktrees.js";
import { branchDetailsReader, parseBranchSelection, PROJECT_BRANCH_ROUTE } from "./project-dashboard-branch-details.js";
import { PROJECT_HTML, PROJECT_SCRIPT, PROJECT_CSS } from "./project-dashboard-page.js";
import type { SessionFilters } from "./session-inventory.js";

export const DASHBOARD_LIMITS = { sockets: 16, headerBytes: 8192, headerMs: 2000, overallMs: 15_000, responseBytes: 32 * 1024 * 1024 } as const;
export interface DashboardAssets { html: string; script: string; css: string }
export interface DashboardServerOptions {
  /** Zero is test-only; the CLI requires an explicit port from 1 through 65535. */
  port: number;
  capture?: typeof captureSessions;
  objectivePreviews?: typeof readSessionObjectivePreviews;
  assets?: DashboardAssets;
  projectReaders?: ProjectDashboardReaders;
  worktrees?: ReturnType<typeof worktreesReader>;
  branchDetails?: ReturnType<typeof branchDetailsReader>;
  /** An operator-selected raw-diff key's SHA-256, never the key itself. */
  rawDiffKeyDigest?: string;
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
const KEY = /^[a-f0-9]{64}$/;
const RAW_HEADER = "x-ppa-raw-diff-key", RAW_UNLOCK = "/v2/project-branch-raw";
const SECURITY_HEADERS = {
  "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY", "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
/** Dedicated transport, not the Agent API. Worktrees status is the only
 * collection allowed to reconcile metadata; require POST, not a navigable GET.
 * Ordinary observations trust local processes. Raw patch disclosure additionally
 * requires an explicit listener opt-in and the operator's exact review key. */
export async function startSessionDashboard(options: DashboardServerOptions): Promise<Server> {
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) throw new Error("Invalid dashboard port");
  const headerMs = deadline(options.deadlines?.headerMs, DASHBOARD_LIMITS.headerMs);
  const overallMs = deadline(options.deadlines?.overallMs, DASHBOARD_LIMITS.overallMs);
  const capture = options.capture ?? captureSessions;
  const assets = options.assets ?? { html: DASHBOARD_HTML, script: DASHBOARD_SCRIPT, css: DASHBOARD_CSS };
  const projectData = projectDashboardData(options.projectReaders);
  const worktrees = options.worktrees ?? worktreesReader();
  const branchDetails = options.branchDetails ?? branchDetailsReader();
  if (options.rawDiffKeyDigest !== undefined && !KEY.test(options.rawDiffKeyDigest)) throw new Error("Invalid raw review setup");
  const rawDigest = options.rawDiffKeyDigest === undefined ? null : Buffer.from(options.rawDiffKeyDigest, "hex");
  const authorizedRaw = (values: string[]) => rawDigest !== null && values.length === 1 && KEY.test(values[0]!)
    && timingSafeEqual(createHash("sha256").update(values[0]!).digest(), rawDigest);
  const projectHtml = rawDigest ? PROJECT_HTML.replace("<body>", "<body data-raw-diff-review>") : PROJECT_HTML;
  const sockets = new Set<Socket>();
  const expiresAt = new WeakMap<Socket, number>();
  let active = false, worktreesActive = false, branchActive = false;
  const server = createServer({ maxHeaderSize: DASHBOARD_LIMITS.headerBytes, headersTimeout: headerMs, requestTimeout: headerMs, keepAliveTimeout: 1 });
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
    const send = (status: number, body: string, type = "application/json; charset=utf-8") => {
      if (response.destroyed || response.headersSent) return;
      // Synchronous local reads can delay timers; never publish their late result.
      if (performance.now() >= (expiresAt.get(request.socket) ?? 0)) { request.socket.destroy(); return; }
      response.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type, "Content-Length": Buffer.byteLength(body), Connection: "close" });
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
    if (request.method !== (worktreesRoute ? "POST" : "GET")) { reject(405, "method"); return; }
    // Browsers share cookies across ports on 127.0.0.1. Static assets contain
    // no inventory and ignore ambient cookies; never use, reflect or persist them.
    const projectRoute = PROJECT_DATA_ROUTES.has(path), branchRoute = path === PROJECT_BRANCH_ROUTE, rawUnlock = path === RAW_UNLOCK;
    const rawKeys = headers(request, RAW_HEADER);
    if (rawKeys.length && !branchRoute && !rawUnlock) { reject(400, "headers"); return; }
    if (!worktreesRoute && !projectRoute && !branchRoute && !rawUnlock && path !== "/v1/sessions" && path !== "/v1/dashboard") {
      if (split !== -1) { reject(404, "route"); return; }
      if (path === "/" || path === "/projects") send(200, projectHtml, "text/html; charset=utf-8");
      else if (path === "/sessions-legacy") send(200, assets.html, "text/html; charset=utf-8");
      else if (path === "/dashboard.js") send(200, assets.script, "text/javascript; charset=utf-8");
      else if (path === "/dashboard.css") send(200, assets.css, "text/css; charset=utf-8");
      else if (path === "/projects.js") send(200, PROJECT_SCRIPT, "text/javascript; charset=utf-8");
      else if (path === "/projects.css") send(200, PROJECT_CSS, "text/css; charset=utf-8");
      else reject(404, "route");
      return;
    }
    // The data route keeps its cookie-free contract; the bundled fetch omits credentials.
    if (headers(request, "cookie").length) { reject(400, "headers"); return; }
    if (!exact("x-ppa-sessions", "1")) { reject(403, "request-header"); return; }
    const query = split === -1 ? undefined : raw.slice(split + 1);
    const current = () => !response.destroyed && !request.socket.destroyed && performance.now() < (expiresAt.get(request.socket) ?? 0);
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
    if (rawUnlock) {
      if (query !== undefined) { reject(400, "filters"); return; }
      if (!authorizedRaw(rawKeys)) { reject(403, "raw-diff-locked"); return; }
      send(200, '{"state":"authorized"}'); return;
    }
    if (branchRoute) {
      const selection = parseBranchSelection(query);
      if (!selection) { reject(400, "filters"); return; }
      const raw = rawKeys.length !== 0;
      if (raw && (selection.read?.view !== "patch" || !authorizedRaw(rawKeys))) { reject(403, "raw-diff-locked"); return; }
      if (branchActive) { reject(503, "busy"); return; }
      branchActive = true;
      void (async () => {
        try {
          const body = JSON.stringify(await branchDetails(selection, current, raw ? "authorized-raw" : "screened"));
          if (Buffer.byteLength(body) > 128 * 1024) { reject(503, "response-limit"); return; }
          send(200, body);
        } catch { reject(503, "capture-unavailable"); }
        finally { branchActive = false; }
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
