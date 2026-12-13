import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import type { PiRuntime, PiToolDefinition, PiToolResult } from "./pi-extension/index.js";
import type { SessionViewCapture } from "./session-capture.js";

const workerPath = fileURLToPath(new URL("./run-data-worker.js", import.meta.url));
const packagedNode = fileURLToPath(new URL("../../../../../libexec/pa-platform-node", import.meta.url));
interface ToolRequest { kind: "tool"; tool: string; input: Record<string, unknown> }
type Invoke = (request: ToolRequest, signal?: AbortSignal) => Promise<unknown>;

function invokeWorker(request: ToolRequest | { kind: "agents" }, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<unknown> {
  const payload = JSON.stringify(request);
  if (Buffer.byteLength(payload) > 128 * 1024 || signal?.aborted) return Promise.reject(new Error("Request unavailable"));
  const workerEnv = { ...env };
  delete workerEnv.NODE_OPTIONS;
  delete workerEnv.NODE_PATH;
  const node = existsSync(packagedNode) ? packagedNode : process.execPath;
  return new Promise((accept, reject) => {
    const child = execFile(node, [workerPath], { env: workerEnv, encoding: "utf8", signal, timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(error);
      try { accept(JSON.parse(stdout)); } catch (error) { reject(error); }
    });
    child.stdin?.on("error", () => { /* The subprocess callback owns execution failure. */ });
    child.stdin?.end(payload);
  });
}

export async function captureTrackedAgentContext(env: NodeJS.ProcessEnv): Promise<SessionViewCapture> {
  // Same owner and public projection as the existing Agent Context panel; only
  // the subprocess transport differs so the external Pi does not load SQLite.
  return await invokeWorker({ kind: "agents" }, env) as SessionViewCapture;
}

const deployment = Type.String({ pattern: "^d-[a-f0-9]{6}$", maxLength: 8 });
const id = Type.String({ pattern: "^[A-Z][A-Z0-9]*-[0-9]+$", maxLength: 64 });
const project = Type.String({ pattern: "^[a-z][a-z0-9._-]{0,127}$", maxLength: 128 });
const action = (name: string) => Type.Object({ action: Type.Literal(name) }, { additionalProperties: false });
const ticketParams = Type.Union([
  Type.Object({ action: Type.Union([Type.Literal("read"), Type.Literal("show")]), id }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("list"), search: Type.Optional(Type.String({ maxLength: 256 })) }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("inspect"), project, id }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("create"), project, requestId: Type.String({ maxLength: 128 }), fields: Type.Record(Type.String(), Type.Unknown()) }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("document"), request: Type.String({ minLength: 1, maxLength: 4096 }) }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("comment"), project, id, content: Type.String({ minLength: 1, maxLength: 32768 }) }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("set-status"), project, id, status: Type.String({ maxLength: 64 }), requestId: Type.String({ maxLength: 128 }),
    expectedVersion: Type.String({ pattern: "^[a-f0-9]{64}$", maxLength: 64 }) }, { additionalProperties: false }),
]);

export function registerRunDataTools(pi: PiRuntime, env: NodeJS.ProcessEnv, invoke: Invoke = (request, signal) => invokeWorker(request, env, signal)): void {
  // Availability only. Writes remain ordinary operator-local ticket actions;
  // this marker does not authenticate a managed caller or confer an approval.
  if (env["PA_TRACK_ONLY"] !== "1" || env["PA_RUN_TOOLS"] === "0") return;
  const define = (name: string, label: string, description: string, parameters: PiToolDefinition["parameters"]): PiToolDefinition => ({
    name, label, description, parameters, executionMode: "sequential",
    execute: async (_id, input, signal) => {
      try { return await invoke({ kind: "tool", tool: name, input }, signal) as PiToolResult; }
      catch { return { content: [{ type: "text", text: "The local PA tool did not return a result. Inspect the record before retrying any write." }], details: {}, isError: true }; }
    },
  });
  for (const tool of [
    define("pa_bulletin", "PA Bulletin", "List active PA bulletins without changing them.", action("list")),
    define("pa_registry", "PA Registry", "List deployments or show one deployment and its recorded events.", Type.Union([action("list"),
      Type.Object({ action: Type.Literal("show"), id: deployment }, { additionalProperties: false })])),
    define("pa_status", "PA Status", "Read one deployment's recorded status without reconciling it.", Type.Object({ id: deployment }, { additionalProperties: false })),
    define("pa_ticket", "PA Ticket", "Read or list tickets, or use ordinary local ticket administration. Inspect an exact project/ticket to get its version and status options. Create makes an idea; set-status needs that inspected version and a stable requestId; comment appends a local comment. Inspect after an uncertain write; do not replay a comment blindly. document(request) attaches this session's own saved report or analysis package to the ticket this session works on. request is strict JSON: {schemaVersion=pa-ticket-reference/v1, action, project, ticket, ...}. Actions: preflight(proposedAction=add, artifact) is a read-only check; add(expectedVersion, requestId, artifact) links the file as non-primary and reuses an exact existing link without restamping; list and resolve(artifact) read existing links. artifact={kind, producer, path, sha256 for analysis-package}: producer is this deployment ID, report-html paths are reports/*.html, analysis-package paths are plans/<slug>/analysis-package.json with the whole-file SHA-256, and the package's ticket and repository must match the request. Preflight every file at one ticket version before the first Add, and keep the returned version, requestId and artifact if a reply is lost. Add refuses other sessions' files, other tickets, and a session whose ticket changed since preflight. Remove and replace are not available here. This tool cannot associate a deployment, materialize a branch or approve work.", ticketParams),
  ]) pi.registerTool?.(tool);
}
