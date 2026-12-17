import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import {
  deploymentTaskSnapshotPath, getDeploymentDir, queryReadonlyDeploymentEvents, queryReadonlyDeploymentStatus, readDeploymentTaskSnapshot,
  readRunningDeployments, sanitizeDeploymentTaskText,
} from "@pa-platform/pa-core";
import { taskThreadDigest, taskThreadFile } from "./events.js";
import { taskSegment } from "@pa-platform/pa-core/session-context";

const uri = "ui://pa-task-status/footer";
const tool = {
  name: "pa_task_status", title: "PA task progress", description: "Display the selected thread's PA progress.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  _meta: { "openai/ui": { entrypoints: [{ type: "statusline", resourceUri: uri }] } },
};

function privateFile(path: string, max: number): string {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > max || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw Error();
  return readFileSync(path, "utf8");
}

function optionalPrivateFile(dir: string, name: string, max: number) {
  const path = join(dir, name);
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  return privateFile(path, max);
}

// A PA-launched provider is scoped to one deployment. A manually installed
// provider can search for a unique match, ignoring unrelated unbound launches.
function resolveThread(thread: string) {
  const scope = process.env.PA_DEPLOYMENT_ID;
  if (scope !== undefined && !/^d-[a-f0-9]{6}$/.test(scope)) throw Error();
  const rows = scope ? [queryReadonlyDeploymentStatus(scope, true)] : readRunningDeployments("codex");
  let match;
  for (const row of rows) {
    if (!row || row.runtime !== "codex" || row.status !== "running") continue;
    const id = row.deploy_id;
    if (!/^d-[a-f0-9]{6}$/.test(id)) continue;
    const dir = getDeploymentDir(id);
    let nonce: string;
    let waiting = false;
    try {
      if (realpathSync(dir) !== dir) continue;
      const launch = JSON.parse(privateFile(join(dir, "codex-launch.json"), 16384));
      if (launch.interactive !== true || !row.repo || launch.cwd !== row.repo ||
          typeof launch.nonce !== "string" || !launch.nonce) continue;
      nonce = launch.nonce;
      const pointer = optionalPrivateFile(dir, "session-id-codex.txt", 129)?.trim();
      const proof = optionalPrivateFile(dir, taskThreadFile, 64);
      if (pointer === undefined && proof === undefined) {
        if (!scope || lstatSync(deploymentTaskSnapshotPath(dir), { throwIfNoEntry: false })) continue;
        waiting = true;
      }
      // Never let a task claim override a different SessionStart or vice versa.
      if (pointer !== undefined && pointer !== thread) continue;
      if (proof !== undefined && proof !== taskThreadDigest(nonce, thread)) continue;
    } catch { continue; }
    if (match) throw Error();
    const starts = queryReadonlyDeploymentEvents(id, true).filter(event => event.event === "started");
    if (starts.length !== 1 || starts[0]?.note !== "cxpa-run/v1 track-only" ||
        starts[0].runtime !== "codex" || starts[0].repo !== row.repo) throw Error();
    match = { id, dir, ticket: row.ticket_id, nonce, started: row.started_at, waiting };
  }
  return match;
}

type State = { thread?: { id?: string; model?: { display_name?: string } } };
export function footer(state: State, current: () => boolean, now = new Date()): string {
  try {
    const thread = state.thread?.id;
    if (typeof thread !== "string" || !/^[\w-]{1,128}$/.test(thread)) throw Error();
    const owner = resolveThread(thread);
    if (!owner) throw Error();
    if (owner.waiting) return current() ? "PA · Waiting for first task" : "PA unavailable";
    const model = state.thread?.model?.display_name;
    const parts = [typeof model === "string" && sanitizeDeploymentTaskText(model).slice(0, 48), owner.id];
    if (owner.ticket && /^[A-Z][A-Z0-9_-]{0,63}$/.test(owner.ticket)) parts.push(owner.ticket);
    const path = deploymentTaskSnapshotPath(owner.dir);
    if (lstatSync(path, { throwIfNoEntry: false })) {
      if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw Error();
      const { tasks } = readDeploymentTaskSnapshot(path, owner.id);
      const segment = taskSegment({ tasks, total: tasks.length, completed: tasks.filter(t => t.status === "completed").length,
        active: tasks.find(t => t.status === "in_progress") }, { asOf: now.toISOString() });
      parts.push(segment.replace(/^todo:/, ""));
    } else parts.push("Tasks unavailable");
    if (JSON.stringify(resolveThread(thread)) !== JSON.stringify(owner) || !current()) throw Error();
    return parts.filter(Boolean).join(" · ");
  } catch { return "PA unavailable"; }
}

type Params = { uri?: string; name?: string; _meta?: Record<string, State> };
export function respond(method: string, params: Params, current = () => true): unknown {
  switch (method) {
    case "initialize": return { protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} },
      serverInfo: { name: "pa-task-status", version: "1.0.0" } };
    case "ping": return {};
    case "tools/list": return { tools: [tool] };
    case "tools/call":
      if (params.name !== tool.name) throw Error();
      return { content: [{ type: "text", text: "Select PA task progress in /statusline." }] };
    case "resources/list": return { resources: [{ uri, name: "footer", mimeType: "application/json" }] };
    case "resources/templates/list": return { resourceTemplates: [] };
    case "resources/read": {
      if (params.uri !== uri) throw Error();
      const text = footer(params._meta?.["com.openai/codex-statusline-state"] ?? {}, current);
      const tree = { type: "text", props: { maxLines: 2 }, children: [text] };
      return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(tree) }] };
    }
    default: throw Error();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let generation = 0;
  createInterface({ input: process.stdin }).on("line", line => {
    let request;
    try { request = JSON.parse(line); } catch { return; }
    if (typeof request?.id !== "number" && typeof request?.id !== "string") return;
    const reply = { jsonrpc: "2.0", id: request.id };
    const read = request.method === "resources/read";
    const version = read ? ++generation : generation;
    // Coalesce queued reads. Never send an earlier thread's text after a switch.
    setImmediate(() => {
      try {
        const result = respond(request.method, request.params ?? {}, () => version === generation);
        console.log(JSON.stringify({ ...reply, result }));
      } catch {
        console.log(JSON.stringify({ ...reply, error: { code: -32602, message: "Unsupported request" } }));
      }
    });
  });
}
