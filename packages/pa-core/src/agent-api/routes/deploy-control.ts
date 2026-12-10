import { Hono } from "hono";
import { RogueOneConfigError, parseDeployPlanningSeconds, resolveDeployMode, sessionKind, usesLegacyGeneralSession, validateDeployRequestFields } from "../../deploy/index.js";
import { apiExecutionBlocker } from "../../deploy/runtime-config.js";
import type { DeployRequest } from "../../deploy/index.js";
import { loadTeamConfig, validateTeamSkillReferences } from "../../teams/index.js";

export interface DeployControlAuthorization {
  isOperatorAuthorized(authorization: string | undefined, claimedDeploymentId: string | undefined): boolean;
}

export function deployControlRoutes(authorization?: DeployControlAuthorization): Hono {
  const app = new Hono();

  app.post("/api/deploy", async (c) => {
    const parsed = await parseDeployRequest(() => c.req.text());
    if ("error" in parsed) return c.json({ error: parsed.error, code: "BAD_REQUEST" }, 400);
    try {
      const general = apiSelectsGeneralSession(parsed.request);
      if (general && !authorization?.isOperatorAuthorized(c.req.header("Authorization"), c.req.header("X-PA-Deployment-ID"))) {
        return c.json({ error: "General-session deployment requires configured operator identity", code: "FORBIDDEN" }, 403);
      }
      // Authorization does not qualify an API consumer of retained configuration.
      if (general) return c.json({ status: "failed", reason: new RogueOneConfigError("route").message, team: parsed.request.team, mode: parsed.request.mode ?? null }, 202);
      const controlResponse = resolveControlOnlyResponse(parsed.request);
      if (controlResponse) return c.json(controlResponse, 202);
      if (parsed.request.runtime !== "pi") {
        return c.json({ error: apiExecutionBlocker("Deployment not started", undefined), code: "BAD_REQUEST" }, 400);
      }
      return c.json({ error: apiExecutionBlocker("Deployment not started", "pi"), code: "NOT_IMPLEMENTED" }, 501);
    } catch (error) {
      // PAP-042 AC2 phone contract: always 202 with structured failed JSON — never 500, never throws
      return c.json({ status: "failed", reason: boundedControlDiagnostic(error), team: parsed.request.team, mode: parsed.request.mode ?? null }, 202);
    }
  });

  app.post("/api/self-update", c => c.json({ error: "Self-update not started: PPA does not update itself through the Agent API.", code: "NOT_IMPLEMENTED" }, 501));
  app.get("/api/self-update/status", c => c.json({ error: "Self-update status is unavailable in PPA.", code: "NOT_IMPLEMENTED" }, 501));

  return app;
}

async function parseDeployRequest(readText: () => Promise<string>): Promise<{ request: DeployRequest } | { error: string }> {
  let body: Record<string, unknown>;
  try {
    // Node 22 supplies the original primitive token, after recognizing JSON
    // syntax but before we rely on the rounded JavaScript number.
    const parsed: unknown = JSON.parse(await readText(), (key: string, value: unknown, context?: { source?: string }) =>
      key === "timeout" && typeof value === "number" ? parseDeployPlanningSeconds(context?.source ?? "") : value);
    body = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    return { error: "Invalid JSON body" };
  }

  let protectedReview = false;
  if (body.runtime === "pi" && typeof body.team === "string" && (!body.mode || body.mode === "review-auto")) {
    try {
      const team = loadTeamConfig(body.team);
      protectedReview = team.name === "requirements" && (body.mode ?? team.default_mode) === "review-auto";
    } catch { /* Preserve normal unknown-team diagnostics from the selected adapter. */ }
  }
  return validateDeployRequestFields(body, protectedReview ? { objectiveFormat: "protected-review-json" } : {});
}

function apiSelectsGeneralSession(request: DeployRequest): boolean {
  try {
    const team = loadTeamConfig(request.team);
    return sessionKind(team, resolveDeployMode(team, request.mode)) === "general";
  } catch {
    // Keep the historical fence even for an unreadable legacy selection. No
    // error path runs a runtime or interprets caller-supplied configuration.
    return usesLegacyGeneralSession(request.team);
  }
}

function resolveControlOnlyResponse(request: DeployRequest): Record<string, unknown> | undefined {
  if (!request.listModes && !request.validate) return undefined;
  const team = loadTeamConfig(request.team);
  if (request.listModes) {
    return {
      team: team.name,
      mode: request.mode ?? null,
      status: "success",
      modes: (team.deploy_modes ?? []).map((mode) => ({ id: mode.id, label: mode.label })),
    };
  }
  const missingReferences = validateTeamSkillReferences().filter((reference) => reference.team === team.name);
  if (missingReferences.length > 0) {
    return {
      team: team.name,
      mode: request.mode ?? null,
      status: "failed",
      reason: boundedControlDiagnostic(`Team config validation failed: ${missingReferences.length} missing referenced file(s) for ${team.name}.`),
    };
  }
  const modes = team.deploy_modes ?? [];
  const configuredPairs = modes.filter((mode) => mode.provider !== undefined && mode.model !== undefined).length;
  return {
    team: team.name,
    mode: request.mode ?? null,
    status: "success",
    validation: {
      agents: team.agents.length,
      modes: modes.length,
      configuredProviderModelPairs: configuredPairs,
      adapterDefaultProviderModelPairs: modes.length - configuredPairs,
    },
  };
}

function boundedControlDiagnostic(error: unknown): string {
  const value = error instanceof Error ? error.message : String(error);
  return value.length <= 2_000 ? value : `${value.slice(0, 1_997)}...`;
}
