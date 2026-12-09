import { Type } from "typebox";
import { formatBoundedFiveFieldDiagnostic, queryReadonlyDeploymentStatus, queryReadonlyDeploymentStatuses, type DeploymentStatus } from "@pa-platform/pa-core";
import type { ManagerCaller } from "../builder-manager.js";
import type { PiToolDefinition } from "./index.js";
import { createPaTemplateTool } from "./template-tool.js";
import { boundJson } from "./tool-result.js";

const id = Type.String({ pattern: "^d-[a-f0-9]{6}$" });
const isId = (value: unknown): value is string => typeof value === "string" && /^d-[a-f0-9]{6}$/.test(value);
function metadata(row: DeploymentStatus) {
  return { deploymentId: row.deploy_id, team: row.team, mode: row.mode, ticket: row.ticket_id ?? null,
    status: row.status, startedAt: row.started_at, executionAdmitted: false as const };
}

/** Foreground Manager reads use the same registry/template owners, but do not
 * expose objectives, raw events, paths, private bindings or unrelated projects. */
export function createBuilderCoordinationReads(authenticate: (context: unknown) => ManagerCaller,
  registry = { status: queryReadonlyDeploymentStatus, list: queryReadonlyDeploymentStatuses }): PiToolDefinition[] {
  const register = (name: "pa_registry" | "pa_status"): PiToolDefinition => ({ name, label: name === "pa_status" ? "PA Status" : "PA Registry",
    description: name === "pa_status" ? "Read bounded metadata for one deployment in this Builder project." : "List up to 50 recent deployments in this Builder project, or inspect one by ID. No raw event bodies, foreign projects or process controls.",
    parameters: name === "pa_status" ? Type.Object({ id }, { additionalProperties: false }) : Type.Union([
      Type.Object({ action: Type.Literal("list") }, { additionalProperties: false }),
      Type.Object({ action: Type.Literal("show"), id }, { additionalProperties: false }),
    ]),
    async execute(_id, input, signal, _update, context) {
      try {
        if (signal?.aborted) throw new Error();
        const original = authenticate(context);
        const own = (row: DeploymentStatus) => row.repo_root === original.key.repoRoot && isId(row.deploy_id);
        let result;
        if (name === "pa_registry" && input.action === "list" && Object.keys(input).length === 1) {
          const rows = registry.list(true).filter(own);
          result = { deployments: rows.slice(0, 50).map(metadata), truncated: rows.length > 50 };
        } else {
          if (!isId(input.id) || !(name === "pa_status" ? Object.keys(input).length === 1 : input.action === "show" && Object.keys(input).length === 2)) throw new Error();
          const row = registry.status(input.id, true);
          if (!row || row.deploy_id !== input.id || !own(row)) throw new Error();
          result = metadata(row);
        }
        original.owner.assertCurrent(original.actor, original.generation);
        return { details: {}, content: [{ type: "text", text: boundJson(result) }] };
      } catch {
        const headline = "Builder deployment read did not complete.\n";
        return { isError: true, details: {}, content: [{ type: "text", text: headline + formatBoundedFiveFieldDiagnostic({
          condition: "The requested metadata was not verified in this project", source: "Builder caller and read-only deployment registry",
          reason: "The selector, project, current caller or registry evidence could not be verified",
          correction: "Ask the operator to inspect the original deployment in its project. Impact: read-only. Actor: operator. New approval: not required to inspect. Prerequisite: retain the original deployment ID",
          resumeAction: "Repeat only the read after the caller and original registered project can be verified",
        }, 2000 - headline.length) }] };
      }
    },
  });
  return [register("pa_registry"), register("pa_status"), createPaTemplateTool()];
}
