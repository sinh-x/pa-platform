import { existsSync, readSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import {
  BulletinStore, OrdinaryReferenceError, TicketAdminError, TicketStore, ordinaryReferenceService, parseOrdinaryReferenceRequest, assertTicketAdminPreflight, getTicketsDir, isCanonicalTicketId, maskSecrets, parseTicketAdminRequest,
  queryReadonlyDeploymentEvents, queryReadonlyDeploymentStatus, queryReadonlyDeploymentStatuses, ticketAdminService,
} from "@pa-platform/pa-core";
import { boundJson } from "./pi-extension/tool-result.js";
import type { PiToolResult } from "./pi-extension/index.js";
import { captureSessionView } from "./session-capture.js";
import { authorizeTrackedOrdinaryReference } from "./tracked-reference.js";

const MAX_REQUEST = 128 * 1024;
const deployment = /^d-[0-9a-f]{6}$/;
const localActions = new Set(["inspect", "create", "set-status", "comment"]);

function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function row(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("input");
  return value as Record<string, unknown>;
}
function result(value: unknown, isError = false): PiToolResult {
  return { content: [{ type: "text", text: boundJson(value) }], details: {}, ...(isError ? { isError: true } : {}) };
}

/** Fixed local data operations, with the existing ordinary ticket store as the
 * only writer. No environment identity, managed caller impersonation or argv. */
export function runLocalDataTool(tool: string, request: unknown): PiToolResult {
  try {
    const input = row(request);
    if (tool === "pa_bulletin" && exact(input, ["action"]) && input.action === "list") return result(new BulletinStore(undefined, false).readActive());
    if (tool === "pa_registry" && exact(input, ["action"]) && input.action === "list") return result(queryReadonlyDeploymentStatuses(true));
    if (typeof input.id === "string" && input.id.length === 8 && deployment.test(input.id)) {
      if (tool === "pa_registry" && exact(input, ["action", "id"]) && input.action === "show") {
        return result({ status: queryReadonlyDeploymentStatus(input.id, true), events: queryReadonlyDeploymentEvents(input.id, true) });
      }
      if (tool === "pa_status" && exact(input, ["id"])) return result(queryReadonlyDeploymentStatus(input.id, true) ?? { error: "Deployment not found." });
    }
    if (tool === "pa_ticket") {
      const store = new TicketStore(undefined, {}, false);
      if ((input.action === "read" || input.action === "show") && exact(input, ["action", "id"]) && isCanonicalTicketId(input.id)) {
        const ticket = store.get(input.id);
        return ticket?.id === input.id ? result(ticket) : result({ error: "Ticket not found." }, true);
      }
      if (input.action === "list" && (exact(input, ["action"]) || exact(input, ["action", "search"]) && typeof input.search === "string" && input.search.length <= 256)) {
        return result(existsSync(getTicketsDir()) ? store.list({ search: typeof input.search === "string" ? input.search : undefined }) : []);
      }
      if (input.action === "document" && exact(input, ["action", "request"]) && typeof input.request === "string") return documentTool(input.request, store);
      if (typeof input.action === "string" && localActions.has(input.action)) {
        const raw = JSON.stringify(input);
        const parsed = parseTicketAdminRequest(raw);
        // Refuse legacy attributed comment forms; this is the local actor, not an
        // authenticated deployment. Create can initialize only through its owner.
        if (Object.hasOwn(parsed, "author")) return result({ error: "Use project, ticket ID and content for a local comment." }, true);
        if (parsed.action === "create") assertTicketAdminPreflight(parsed, store);
        return result(ticketAdminService(raw, { store: parsed.action === "create" ? new TicketStore() : store, local: true }));
      }
    }
    return result({ error: "This tracked-session tool does not support the request." }, true);
  } catch (error) {
    return result({ error: "The local PA operation did not return a result. Inspect the current record before retrying a write.",
      ...(error instanceof TicketAdminError ? { code: error.code } : {}) }, true);
  }
}

/** Ordinary ticket references through their native owner. Producer proof comes
 * from the registry and process lineage, never from the request. */
function documentTool(request: string, store: TicketStore): PiToolResult {
  try {
    const parsed = parseOrdinaryReferenceRequest(request);
    if (parsed.action === "remove" || parsed.action === "replace") {
      return result({ error: "Remove and replace are not available in a tracked session. Existing links were not changed.", code: "REFERENCE_DENIED" }, true);
    }
    return result(ordinaryReferenceService(request, store, { authorizeAdd: scope => authorizeTrackedOrdinaryReference(scope) }));
  } catch (error) {
    const failure = error instanceof OrdinaryReferenceError ? error : new OrdinaryReferenceError("REFERENCE_UNCERTAIN");
    return result({ error: failure.message, code: failure.code, ...(failure.causeKind ? { cause: failure.causeKind } : {}) }, true);
  }
}

function readRequest(): unknown {
  const bytes = Buffer.alloc(MAX_REQUEST + 1);
  let count = 0, size: number;
  while (count < bytes.length && (size = readSync(0, bytes, count, bytes.length - count, null))) count += size;
  if (count > MAX_REQUEST) throw new Error("request limit");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count)));
}

export async function runDataWorker(request: unknown): Promise<unknown> {
  const input = row(request);
  if (exact(input, ["kind"]) && input.kind === "agents") return captureSessionView();
  if (exact(input, ["kind", "tool", "input"]) && input.kind === "tool" && typeof input.tool === "string") {
    const response = runLocalDataTool(input.tool, input.input);
    return { ...response, content: response.content.map(part => ({ ...part, text: maskSecrets(part.text) })) };
  }
  throw new Error("unsupported request");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.stdout.write(JSON.stringify(await runDataWorker(readRequest()))); }
  catch { process.exitCode = 1; }
}
