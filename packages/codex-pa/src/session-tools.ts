import { hasTaskOwner, observeTasks, taskCall } from "@pa-platform/pa-core/task-client";
import { taskThreadDigest, taskThreadFile } from "./events.js";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getDeploymentDir, getDeploymentEvents, listRepos, queryDeploymentStatus, reportAttachmentService, TicketStore } from "@pa-platform/pa-core";
import { TodoStore, type TodoInput } from "@pa-platform/pa-core/task-store";
import { createDeploymentTaskSnapshot, deploymentTaskSnapshotPath, readDeploymentTaskSnapshot, writeDeploymentTaskSnapshot } from "@pa-platform/pa-core/task-snapshot";

function owner(env: NodeJS.ProcessEnv, forTaskChannel = false) {
  const id = env.PA_DEPLOYMENT_ID;
  if (!id || !/^d-[a-f0-9]{6}$/.test(id) || env.PA_TRACK_ONLY !== "1" || !env.PA_CODEX_LAUNCH) throw Error();
  const dir = getDeploymentDir(id);
  if (env.PA_DEPLOYMENT_DIR !== dir || realpathSync(dir) !== dir) throw Error();
  const row = queryDeploymentStatus(id);
  if (row?.status !== "running" || row.runtime !== "codex" || row.team !== env.PA_TEAM ||
      (row.mode ?? "") !== env.PA_MODE || (!forTaskChannel && (row.ticket_id ?? "") !== env.PA_TICKET_ID)) throw Error();
  const starts = getDeploymentEvents(id).filter(event => event.event === "started");
  const start = starts[0];
  // The task owner independently checks the current ticket against recorded
  // associations. Only the immutable launch ticket belongs in the child env.
  if (forTaskChannel && (start?.ticket_id ?? "") !== env.PA_TICKET_ID) throw Error();
  const launch = JSON.parse(readFileSync(join(dir, "codex-launch.json"), "utf8"));
  if (starts.length !== 1 || start?.note !== "cxpa-run/v1 track-only" || start.runtime !== "codex" ||
      start.repo !== row.repo || launch.cwd !== row.repo || launch.nonce !== env.PA_CODEX_LAUNCH) throw Error();
  return { id, dir, row, interactive: launch.interactive === true };
}

function taskRequest([action, value, ...extra]: readonly string[]): TodoInput {
  if (action === "add" && value?.trim() && value.length <= 1024 && !/\p{Cc}/u.test(value)) {
    const request: TodoInput = { action, text: value };
    for (let i = 0; i < extra.length; i += 2) {
      const key = extra[i] === "--parent" ? "parentId" : extra[i] === "--estimate-seconds" ? "estimateSeconds" : undefined;
      const raw = extra[i + 1];
      if (!key || request[key] !== undefined || !raw || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw Error();
      request[key] = Number(raw);
    }
    return request;
  }
  if (extra.length) throw Error();
  if (action === "list" && value === undefined) return { action };
  if ((action === "start" || action === "complete" || action === "cancel") && value && /^[1-9]\d{0,9}$/.test(value)) {
    return { action, id: Number(value) };
  }
  throw Error();
}

export async function trackedTask(args: readonly string[], env = process.env) {
  if (!env.PA_TASK_SOCKET && !hasTaskOwner(owner(env).dir)) return sessionTask(args, env);
  const { id } = owner(env, true);
  const [action, value, text] = args;
  const command = action === "update" || action === "delete"
    ? { action, id: Number(value), ...(action === "update" ? { text } : {}) }
    : taskRequest(args);
  if (action === "update" || action === "delete") {
    if (!value || !/^[1-9]\d*$/.test(value) || args.length !== (action === "update" ? 3 : 2) ||
        (action === "update" && (!text?.trim() || text.length > 1024 || /\p{Cc}/u.test(text)))) throw Error();
  }
  const { view } = await taskCall(env, command as Parameters<typeof taskCall>[1]);
  if (view.state !== "current" || view.snapshot.deploymentId !== id) throw Error();
  return { action, tasks: view.snapshot.tasks, nextId: view.snapshot.nextId };
}

export class TaskLockConflict extends Error {
  constructor(readonly deployment: string) { super("Task lock already exists"); }
}

/** Only the first trusted interactive SessionStart can attest to an empty list.
 * Never replace a prior publication, even if the footer cannot read it. */
export function publishInitialTasks(env: NodeJS.ProcessEnv, displayThread?: string): void {
  const { id, dir, interactive } = owner(env);
  if (hasTaskOwner(dir) || !interactive || env.PA_RUN_CONTEXT === "0") return;
  const path = deploymentTaskSnapshotPath(dir);
  const lock = path + ".lock";
  writeFileSync(lock, id, { flag: "wx", mode: 0o600 });
  try {
    if (lstatSync(path, { throwIfNoEntry: false }) || lstatSync(join(dir, taskThreadFile), { throwIfNoEntry: false })) return;
    if (displayThread !== undefined) {
      // Either delivery may arrive first. A display observation never
      // creates or changes a transcript or tool binding.
      const pointer = join(dir, "session-id-codex.txt");
      if (lstatSync(pointer, { throwIfNoEntry: false })) {
        if (readFileSync(pointer, "utf8").trim() !== displayThread) return;
      } else {
        writeFileSync(join(dir, taskThreadFile), taskThreadDigest(env.PA_CODEX_LAUNCH!, displayThread),
          { flag: "wx", mode: 0o600 });
      }
    }
    writeDeploymentTaskSnapshot(path, createDeploymentTaskSnapshot({ deploymentId: id, tasks: [], nextId: 1 }));
  } finally { unlinkSync(lock); }
}

export function sessionTask(args: readonly string[], env = process.env) {
  const request = taskRequest(args);
  const { id, dir } = owner(env);
  const path = deploymentTaskSnapshotPath(dir);
  const lock = path + ".lock";
  if (hasTaskOwner(dir)) throw Error();
  const write = request.action !== "list";
  if (write) {
    try { writeFileSync(lock, id, { flag: "wx", mode: 0o600 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new TaskLockConflict(id);
      throw error;
    }
  }
  try {
    const store = new TodoStore();
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (existing) {
      if (realpathSync(path) !== path) throw Error();
      store.restore({ action: "list", ...readDeploymentTaskSnapshot(path, id) });
    }
    const result = store.apply(request, { rejectConcurrentStart: true, transferParent: true, throwOpenChildren: true });
    if (result.error) throw Error();
    if (write) {
      const { interactive } = owner(env);
      writeDeploymentTaskSnapshot(path, createDeploymentTaskSnapshot({ ...result, deploymentId: id }));
      // Only the creator of this task list may establish its display association.
      // Codex supplies the thread ID to shell commands, not to stdio MCP servers.
      const thread = env.CODEX_THREAD_ID;
      if (interactive && !existing && thread && /^[\w-]{1,128}$/.test(thread) &&
          (!env.CODEX_SESSION_ID || env.CODEX_SESSION_ID === thread)) {
        try {
          writeFileSync(join(dir, taskThreadFile), taskThreadDigest(env.PA_CODEX_LAUNCH!, thread),
            { flag: "wx", mode: 0o600 });
        } catch { /* The task was saved. Missing or invalid proof leaves the footer unbound. */ }
      }
    }
    return result;
  } finally { if (write) unlinkSync(lock); }
}

// Tracked sessions have no managed report-add capability. Use the shared
// reader so another producer's links cannot serve as this deployment's work.
export async function trackedReport(args: readonly string[], env = process.env) {
  const proof = hasTaskOwner(owner(env).dir) ? await observeTasks(env) : undefined;
  const result = sessionReport(args, env);
  if (proof) await observeTasks(env, proof);
  return result;
}

export function sessionReport(args: readonly string[], env = process.env) {
  const [action, path] = args;
  if (!(action === "list" && args.length === 1 || action === "resolve" && args.length === 2)) throw Error();
  const authenticate = () => {
    const { id, row } = owner(env);
    if (!row.repo_root || !row.ticket_id) throw Error();
    const root = realpathSync(row.repo_root);
    const roots = listRepos().filter(repo => {
      try { return realpathSync(repo.path) === root; } catch { return false; }
    });
    if (roots.length !== 1) throw Error();
    return { deploymentId: id, project: roots[0]!.name, ticket: row.ticket_id, actor: row.team + "/" + (row.mode ?? "default"),
      identitySha256: createHash("sha256").update(env.PA_CODEX_LAUNCH!).digest("hex"), canAdd: false };
  };
  const { deploymentId: producer, project, ticket } = authenticate();
  return reportAttachmentService(JSON.stringify({ schemaVersion: "pa-ticket-report/v1", action, project, ticket, producer, path }),
    { store: new TicketStore(undefined, {}, false), authenticate });
}
