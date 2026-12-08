import { Hono } from "hono";
import { cors } from "hono/cors";
import { createNodeWebSocket } from "@hono/node-ws";
import type { Server } from "node:http";
import type { Http2SecureServer, Http2Server } from "node:http2";
import { createHash, timingSafeEqual } from "node:crypto";
import type { Context, Next } from "hono";
import { apiExecutionBlocker } from "../deploy/runtime-config.js";
import { isInsideSandbox, normalizeSandboxPath } from "./utils/sandbox.js";
import { actionRoutes, bulletinRoutes, configRoutes, dashboardRoutes, deployControlRoutes, deploymentsRoutes, deployRoutingRoutes, deployStatusRoutes, documentsRoutes, focusRoutes, foldersRoutes, knowledgeRoutes, repoCommitsRoutes, repoDeploymentsRoutes, repoGitExtRoutes, reposRoutes, sessionRoutes, skillsRoutes, teamsRoutes, ticketRoutes, timersRoutes } from "./routes/index.js";
import { hub, startWatchers } from "./ws/index.js";
import { createLocalReviewHttpServer, LOCAL_REVIEW_PATH, localReviewBridgeFailure } from "./routes/local-review.js";
import { SessionManager } from "./ws/session-hub.js";
import { resolveTrustedTicketMutationContext, TicketStore } from "../tickets/store.js";
import type { TicketMutationPrincipal } from "../tickets/store.js";

export interface AgentApiOptions {
  enableCors?: boolean;
  /** Explicit server-owner opt-in. Use the returned createServer factory with
   * the Node adapter; review requires a numeric loopback bind and native peer. */
  enableLocalReview?: boolean;
  enableLiveUpdates?: boolean;
  /** Credentials issued/configured by the server owner for ticket mutations. */
  ticketMutationAuth?: {
    deploymentId?: string;
    credential?: string;
    operatorCredential?: string;
  };
}

export interface AgentApiInstance {
  app: Hono;
  /** Required Node factory when local review is enabled; never a handler seam. */
  createServer?: typeof createLocalReviewHttpServer;
  injectWebSocket: (server: Server | Http2Server | Http2SecureServer) => void;
  cleanup: () => void;
}

export function createAgentApiApp(opts: AgentApiOptions = {}): AgentApiInstance {
  const app = new Hono();
  const ticketStore = new TicketStore(undefined, { privileged: false });
  const mutationAuth = opts.ticketMutationAuth ?? {
    deploymentId: process.env["PA_DEPLOYMENT_ID"],
    credential: process.env["PA_AGENT_API_CREDENTIAL"],
    operatorCredential: process.env["PA_AGENT_API_OPERATOR_CREDENTIAL"],
  };
  const callerMutationContext = (c: Context) => resolveTrustedTicketMutationContext(authenticateMutationPrincipal(c, mutationAuth), true);
  const { upgradeWebSocket, injectWebSocket } = createNodeWebSocket({ app });
  // Native HTTP owns ingress and dispatch. Embedders omitting its factory fail
  // closed, BEFORE general CORS/error wrappers; app.request is not a trusted peer.
  app.all(LOCAL_REVIEW_PATH, (c) => opts.enableLocalReview
    ? c.json(localReviewBridgeFailure("PEER"), 403)
    : c.notFound());
  if (opts.enableCors) app.use("*", cors({
    origin: "*",
    allowMethods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "X-Av-Pair-Token", "X-Av-Node-Id", "X-PA-Deployment-ID"],
    exposeHeaders: ["Content-Length", "Content-Type"],
    maxAge: 600,
  }));
  app.use("*", async (c: Context, next: Next) => {
    const pathParam = c.req.query("path");
    if (pathParam !== undefined && !isInsideSandbox(normalizeSandboxPath(pathParam))) return c.json({ error: "Path traversal denied", code: "SANDBOX_VIOLATION" }, 403);
    if (c.req.path.includes("..")) return c.json({ error: "Invalid path", code: "BAD_REQUEST" }, 400);
    await next();
  });
  app.onError((error, c) => c.json({ error: error.message, code: "INTERNAL_ERROR" }, 500));
  app.get("/api/health", (c) => c.json({ status: "ok" }));
  app.get("/ws", upgradeWebSocket(() => ({
    onOpen(_event, ws) {
      hub.addClient(ws);
    },
    onMessage(event, ws) {
      try {
        const message = JSON.parse(String(event.data)) as Record<string, unknown>;
        if (message["type"] === "pong") hub.recordPong(ws);
      } catch {
        // Ignore non-JSON heartbeat noise from older clients.
      }
    },
    onClose(_event, ws) {
      hub.removeClient(ws);
    },
    onError(_event, ws) {
      hub.removeClient(ws);
    },
  })));
  const sessionManager = new SessionManager();
  // Keep the WebSocket error envelope for existing clients. No server session
  // request can reach runtime preflight, allocate an ID or spawn a child.
  app.get("/ws/session", upgradeWebSocket(() => ({
    onMessage(event, ws) {
      const reject = (message: string) => ws.send(JSON.stringify({ type: "error", message, timestamp: new Date().toISOString() }));
      let parsed: Record<string, unknown>;
      try {
        const value: unknown = JSON.parse(String(event.data));
        if (!value || typeof value !== "object" || Array.isArray(value)) return reject("Invalid JSON message");
        parsed = value as Record<string, unknown>;
      } catch { return reject("Invalid JSON message"); }
      const type = parsed.type;
      if (type === "start" || type === "resume") {
        if (type === "resume" && (typeof parsed.sessionId !== "string" || !parsed.sessionId || typeof parsed.prompt !== "string" || !parsed.prompt)) {
          return reject("Missing sessionId or prompt");
        }
        if (typeof parsed.prompt !== "string" || !parsed.prompt) return reject("Missing prompt");
        return reject(apiExecutionBlocker(type === "resume" ? "Session not resumed" : "Session not started", parsed.runtime));
      }
      if (type === "stop") return reject("No active session to stop");
      return reject("Unknown message type");
    },
  })));
  app.route("/", configRoutes());
  app.route("/", deployControlRoutes({
    isOperatorAuthorized(authorization, claimedDeploymentId) {
      const token = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : undefined;
      return claimedDeploymentId === undefined && credentialsMatch(token, mutationAuth.operatorCredential);
    },
  }));
  app.route("/", deploymentsRoutes((c) => authenticateMutationPrincipal(c, mutationAuth)));
  app.route("/", deployRoutingRoutes());
  app.route("/", deployStatusRoutes((c) => authenticateMutationPrincipal(c, mutationAuth)));
  app.route("/", reposRoutes());
  app.route("/", repoCommitsRoutes());
  app.route("/", repoDeploymentsRoutes());
  app.route("/", repoGitExtRoutes());
  app.route("/", teamsRoutes());
  app.route("/", skillsRoutes());
  app.route("/", knowledgeRoutes());
  app.route("/", dashboardRoutes(ticketStore));
  app.route("/", timersRoutes());
  app.route("/", ticketRoutes(ticketStore, callerMutationContext));
  app.route("/", actionRoutes(ticketStore));
  app.route("/", focusRoutes());
  app.route("/", bulletinRoutes());
  app.route("/", documentsRoutes());
  app.route("/", foldersRoutes());
  // Phase 3: REST endpoints for session lifecycle (list / stop / SSE stream).
  app.route("/", sessionRoutes(sessionManager));
  let watchers: ReturnType<typeof startWatchers> | null = null;
  if (opts.enableLiveUpdates) {
    hub.startPing();
    watchers = startWatchers(hub, { ensureDirs: true });
  }
  return {
    app,
    ...(opts.enableLocalReview ? { createServer: createLocalReviewHttpServer } : {}),
    injectWebSocket,
    cleanup: () => {
      watchers?.cleanup();
      watchers = null;
      hub.cleanup();
      sessionManager.cleanup();
    },
  };
}

function authenticateMutationPrincipal(c: Context, auth: NonNullable<AgentApiOptions["ticketMutationAuth"]>): TicketMutationPrincipal {
  const authorization = c.req.header("Authorization");
  const token = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : undefined;
  const claimedDeploymentId = c.req.header("X-PA-Deployment-ID");
  if (!token) return {};
  if (credentialsMatch(token, auth.operatorCredential)) {
    return claimedDeploymentId ? {} : { operator: true };
  }
  if (!auth.deploymentId || !credentialsMatch(token, auth.credential)) return {};
  if (claimedDeploymentId !== undefined && claimedDeploymentId !== auth.deploymentId) return {};
  return { deploymentId: auth.deploymentId };
}

function credentialsMatch(presented: string | undefined, configured: string | undefined): boolean {
  if (!presented || !configured) return false;
  const presentedDigest = createHash("sha256").update(presented, "utf8").digest();
  const configuredDigest = createHash("sha256").update(configured, "utf8").digest();
  return timingSafeEqual(presentedDigest, configuredDigest);
}

export const createApp = createAgentApiApp;

export * from "./utils/index.js";
export * from "./routes/index.js";
export * from "./ws/index.js";
