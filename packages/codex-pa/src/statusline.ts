import { taskCall } from "@pa-platform/pa-core/task-client";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import {
  WAITING_FOR_FIRST_TASK, deploymentTaskDurationMs, deploymentTaskSnapshotPath, noTaskYet, getDeploymentDir, queryReadonlyDeploymentEvents, queryReadonlyDeploymentStatus,
  readDeploymentTaskSnapshot, readRunningDeployments,
} from "@pa-platform/pa-core";
import { taskThreadDigest, taskThreadFile } from "./events.js";
import {
  collectGitDisplaySummary, layoutStatusLine, statusLayoutLines,
  type GitDisplaySummary, type GitSummaryOptions, type StatusDisplayInput, type StatusKind, type StatusLayout, type StatusTasks,
} from "@pa-platform/pa-core/session-context";

const uri = "ui://pa-task-status/footer";
const tool = {
  name: "pa_task_status", title: "PA task progress", description: "Display the selected thread's PA progress.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  _meta: { "openai/ui": { entrypoints: [{ type: "statusline", resourceUri: uri }] } },
};
/** Codex allows 5 s per read; leave room for the identity rechecks. */
const GIT_DEADLINE_MS = 1_500;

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
      if (lstatSync(join(dir, "codex-generation"), { throwIfNoEntry: false })) {
        if (!lstatSync(join(dir, "task-owner.json"), { throwIfNoEntry: false })) continue;
        if (!scope || !launch.footer) continue;
      } else {
        const pointer = optionalPrivateFile(dir, "session-id-codex.txt", 129)?.trim();
        const proof = optionalPrivateFile(dir, taskThreadFile, 64);
        if (pointer === undefined && proof === undefined) {
          if (!scope || lstatSync(deploymentTaskSnapshotPath(dir), { throwIfNoEntry: false })) continue;
          waiting = true;
        }
        // Never let a task claim override a different SessionStart or vice versa.
        if (pointer !== undefined && pointer !== thread) continue;
        if (proof !== undefined && proof !== taskThreadDigest(nonce, thread)) continue;
      }
    } catch { continue; }
    if (match) throw Error();
    const starts = queryReadonlyDeploymentEvents(id, true).filter(event => event.event === "started");
    if (starts.length !== 1 || starts[0]?.note !== "cxpa-run/v1 track-only" ||
        starts[0].runtime !== "codex" || starts[0].repo !== row.repo) throw Error();
    match = { id, dir, ticket: row.ticket_id, team: row.team, mode: row.mode, repo: row.repo, nonce, started: row.started_at, waiting };
  }
  return match;
}

type State = {
  app?: { ui_extensions_version?: number };
  thread?: {
    id?: string;
    model?: { display_name?: string; reasoning_level?: string };
    workspace?: { cwd?: string };
    usage?: { context?: { used_percentage?: number } };
  };
};

const UNAVAILABLE = "PA unavailable";
const WAITING = "PA · Waiting for first task";

function tasksFor(dir: string, id: string, now: Date): StatusTasks {
  const path = deploymentTaskSnapshotPath(dir);
  if (!lstatSync(path, { throwIfNoEntry: false })) return { state: "unavailable" };
  if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw Error();
  return fromTasks(readDeploymentTaskSnapshot(path, id), now);
}

function fromTasks(snapshot: ReturnType<typeof readDeploymentTaskSnapshot>, now: Date): StatusTasks {
  if (noTaskYet(snapshot)) return { state: "waiting", text: WAITING_FOR_FIRST_TASK };
  const { tasks } = snapshot;
  // Its planned tasks were deleted again. `pa status` says the same.
  if (!tasks.length) return { state: "waiting", text: "No session tasks" };
  const active = tasks.find(t => t.status === "in_progress");
  const elapsedMs = active ? deploymentTaskDurationMs(active, now.toISOString()) : undefined;
  return { state: "ok", completed: tasks.filter(t => t.status === "completed").length, total: tasks.length,
    ...(active ? { active: { id: active.id, text: active.text, ...(active.parentId !== undefined ? { parentId: active.parentId } : {}),
      ...(elapsedMs !== undefined ? { elapsedMs } : {}), ...(active.estimateSeconds ? { estimateSeconds: active.estimateSeconds } : {}) } } : {}) };
}

const validCwd = (value: unknown): value is string => typeof value === "string" && value.length <= 4096 && isAbsolute(value) && !/[\u0000-\u001f\u007f-\u009f]/u.test(value);

/**
 * The selected thread's layout, or a neutral message. Identity is resolved and
 * rechecked around the Git read, so a switched or late read never shows
 * another thread's session.
 */
export async function footerLayout(state: State, current: () => boolean, now = new Date(), git: Pick<GitSummaryOptions, "git" | "repos" | "signal"> = {}): Promise<StatusLayout | string> {
  try {
    const thread = state.thread?.id;
    if (typeof thread !== "string" || !/^[\w-]{1,128}$/.test(thread)) throw Error();
    const owner = resolveThread(thread);
    if (!owner) throw Error();
    if (owner.waiting) return current() ? WAITING : UNAVAILABLE;
    const cwd = validCwd(state.thread?.workspace?.cwd) ? state.thread.workspace.cwd : owner.repo!;
    const descriptor = optionalPrivateFile(owner.dir, "task-owner.json", 1024);
    const address = descriptor ? JSON.parse(descriptor) : undefined;
    if (address && (address.deployment !== owner.id || address.runtime !== "codex")) throw Error();
    const peer = address && { PA_DEPLOYMENT_ID: owner.id, PA_TASK_SOCKET: address.path, PA_TASK_OWNER: String(address.pid) };
    if (peer && (address.generation !== owner.nonce || realpathSync(cwd) !== realpathSync(owner.repo!))) throw Error();
    const selected = peer ? await taskCall(peer, { action: "observe" }) : undefined;
    let summary: GitDisplaySummary;
    try { summary = await collectGitDisplaySummary(cwd, { deadlineMs: GIT_DEADLINE_MS, ...git }); }
    catch { summary = { state: "unavailable", comparison: { state: "unknown" } }; }
    if (git.signal?.aborted || !current() || JSON.stringify(resolveThread(thread)) !== JSON.stringify(owner)) throw Error();
    const latest = selected && await taskCall(peer, { action: "observe" }, { epoch: selected.epoch });
    if (!current() || git.signal?.aborted) throw Error();
    if (latest?.waiting) return WAITING;
    if (latest && latest.view.state !== "current") throw Error();
    const tasks = latest?.view.state === "current" ? fromTasks(latest.view.snapshot, now) : tasksFor(owner.dir, owner.id, now);
    const model = state.thread?.model;
    const percent = state.thread?.usage?.context?.used_percentage;
    const input: StatusDisplayInput = {
      model: { name: model?.display_name, effort: model?.reasoning_level },
      cwd, home: homedir(), git: summary,
      ...(typeof percent === "number" ? { contextPercent: percent } : {}),
      identity: { state: "ok", deployment: owner.id, ...(owner.team ? { team: owner.team } : {}), ...(owner.mode ? { mode: owner.mode } : {}),
        ticket: owner.ticket && /^[A-Z][A-Z0-9_-]{0,63}$/.test(owner.ticket) ? { state: "ok", id: owner.ticket } : owner.ticket ? { state: "unknown" } : { state: "none" } },
      tasks,
    };
    // Codex reports no viewport width: keep the wide groups and let the host wrap between them.
    return layoutStatusLine(input);
  } catch { return UNAVAILABLE; }
}

/** Plain text of the footer, for tests and logs. */
export async function footer(state: State, current: () => boolean, now = new Date(), git: Pick<GitSummaryOptions, "git" | "repos"> = {}): Promise<string> {
  const layout = await footerLayout(state, current, now, git);
  return typeof layout === "string" ? layout : statusLayoutLines(layout).join("\n");
}

const COLORS: Partial<Record<StatusKind, string>> = {
  model: "status-model", effort: "status-model", path: "status-path", branch: "status-branch", git: "status-branch",
  add: "green", del: "red", identity: "status-mode", ticket: "status-progress", progress: "status-progress",
  time: "status-metadata", context: "status-usage", warning: "yellow", separator: "status-metadata",
};

type Tree = string | { type: string; props?: Record<string, unknown>; children?: Tree[] };

/** A row per layout row; each group is one item so the host wraps between groups. */
export function footerTree(layout: StatusLayout | string, styled = true): Tree {
  if (typeof layout === "string") return { type: "text", props: { maxLines: 2 }, children: [layout] };
  const fragment = (text: string, kind: StatusKind): Tree => {
    const color = styled ? COLORS[kind] : undefined;
    return color ? { type: "text", props: { color }, children: [text] } : text;
  };
  const rows = layout.rows.map(row => {
    const split = row.split ?? row.groups.length;
    const items: Tree[] = [];
    row.groups.forEach((group, index) => {
      if (index === split && index > 0) items.push({ type: "spacer" });
      else if (index > 0) items.push(fragment("·", "separator"));
      items.push({ type: "text", props: { preserveWhitespace: true }, children: group.map(part => fragment(part.text, part.kind)) });
    });
    return { type: "row", props: { gap: 1, rowGap: 0, wrap: "wrap" }, children: items } as Tree;
  });
  return { type: "col", props: { gap: 0 }, children: rows };
}

type Params = { uri?: string; name?: string; _meta?: Record<string, State> };
export async function respond(method: string, params: Params, current = () => true, env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<unknown> {
  switch (method) {
    case "initialize": return { protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} },
      serverInfo: { name: "pa-task-status", version: "1.1.0" } };
    case "ping": return {};
    case "tools/list": return { tools: [tool] };
    case "tools/call":
      if (params.name !== tool.name) throw Error();
      return { content: [{ type: "text", text: "Select PA task progress in /statusline." }] };
    case "resources/list": return { resources: [{ uri, name: "footer", mimeType: "application/json" }] };
    case "resources/templates/list": return { resourceTemplates: [] };
    case "resources/read": {
      if (params.uri !== uri) throw Error();
      const state = params._meta?.["com.openai/codex-statusline-state"] ?? {};
      const layout = await footerLayout(state, current, new Date(), { signal });
      // Every element and property used here is available from UI extensions version 1.
      const version = state.app?.ui_extensions_version;
      const styled = !env.NO_COLOR && typeof version === "number" && Number.isInteger(version) && version >= 1;
      return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(footerTree(layout, styled)) }] };
    }
    default: throw Error();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let activeRead: AbortController | undefined;
  createInterface({ input: process.stdin }).on("line", line => {
    let request;
    try { request = JSON.parse(line); } catch { return; }
    if (typeof request?.id !== "number" && typeof request?.id !== "string") return;
    const reply = { jsonrpc: "2.0", id: request.id };
    const read = request.method === "resources/read";
    if (read) activeRead?.abort();
    const signal = read ? (activeRead = new AbortController()).signal : undefined;
    // Coalesce queued reads. Never send an earlier thread's text after a switch.
    setImmediate(() => {
      respond(request.method, request.params ?? {}, () => !signal?.aborted, process.env, signal).then(
        result => console.log(JSON.stringify({ ...reply, result })),
        () => console.log(JSON.stringify({ ...reply, error: { code: -32602, message: "Unsupported request" } })),
      );
    });
  });
}
