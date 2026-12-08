import { Hono } from "hono";
import { apiExecutionBlocker } from "../../deploy/runtime-config.js";
import type { SessionManager } from "../ws/session-hub.js";

/** In-memory deployment metadata only. No registration owns a process. */
export function sessionRoutes(sessionManager: SessionManager): Hono {
  const app = new Hono();
  app.get("/api/sessions", c => c.json(sessionManager.list()));
  app.post("/api/sessions", async c => {
    let body: Record<string, unknown>;
    try {
      const parsed = await c.req.json();
      body = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
    } catch {
      return c.json({ error: "Invalid JSON body", code: "BAD_REQUEST" }, 400);
    }
    const deploymentId = typeof body["deploymentId"] === "string" ? body["deploymentId"] : "";
    if (!deploymentId) return c.json({ error: "Missing deploymentId", code: "BAD_REQUEST" }, 400);
    if (Object.hasOwn(body, "runtime") && body.runtime !== "pi") {
      return c.json({ error: apiExecutionBlocker("Session not registered", body.runtime), code: "BAD_REQUEST" }, 400);
    }
    const model = typeof body["model"] === "string" && body["model"].length > 0 ? body["model"] : undefined;
    const result = sessionManager.register(deploymentId, model);
    if (!result.ok) return c.json({ error: result.error, code: "CAPACITY_REACHED", limit: result.limit }, 503);
    return c.json({ sessionId: result.session.id, deploymentId, model: result.session.model, status: result.session.status }, 201);
  });
  app.post("/api/sessions/:id/stop", c => {
    const result = sessionManager.stop(c.req.param("id"));
    return result.ok ? c.json({ status: "stopped" }) : c.json({ error: result.error, code: "NOT_FOUND" }, 404);
  });
  app.get("/api/sessions/:id/stream", c => c.json({
    error: sessionManager.get(c.req.param("id")) ? "Deploy sessions do not support streaming" : "Session not found",
    code: "NOT_FOUND",
  }, 404));
  return app;
}
