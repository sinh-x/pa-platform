import { nativeObservation, type NativeReader } from "./native-observation.js";
import { writeFileSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { readProcessFingerprint } from "../deploy/repository-admission.js";
import { nativeSocket, receive } from "./channel.js";
import { launchMembership } from "./membership.js";
import { launchTasks, type TaskRequest, type TaskChange } from "./tasks.js";
import { verifyStart, type LaunchReceipt } from "./start.js";
import { watchTasks } from "./task-watcher.js";
import type { NativeTaskList } from "../deploy/claude-task-list.js";
import { inLaunchDirectory, type NativeEvent, type TaskCommand, type TaskNews } from "./task-client.js";

type Launch = LaunchReceipt & { duties: string[] };
function parent(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
}

// Match only direct callbacks and CLI invocations through a bounded chain
// of shells. An intervening runtime, launcher or unknown wrapper breaks proof.
function identify(launch: Launch, pid: number, runtime: number) {
  const host = launch.runtimeName;
  if (pid === runtime) return host === "pi" && launch.duties.includes("pi.utilities") ? "pi" : undefined;
  if (realpathSync(`/proc/${pid}/exe`) !== realpathSync(process.execPath)) return;
  const [, script, action, flag] = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
  const entry = (name: string) => script === fileURLToPath(new URL(`../../../${name}.js`, import.meta.url));
  let ancestor = parent(pid);
  if (ancestor === runtime) {
    if (host === "codex" && entry("codex-pa/dist/statusline") && launch.duties.includes("codex.context-view")) return "display";
    if (host === "codex" && entry("codex-pa/dist/bridge/status-start") && launch.duties.includes("codex.startup-observation")) return "startup";
    if (host === "claudecode" && entry("claudecode-pa/dist/bridge/statusline") && launch.duties.includes("claudecode.context-view")) return "display";
    if (host === "claudecode" && entry("claudecode-pa/dist/bridge/hook") && flag === "--track-only") {
      if (launch.duties.includes("claudecode.accepted-task-events")) return "native";
      if (launch.duties.includes("claudecode.launch-tracking")) return "news";
    }
  }
  if (action === "context" && readFileSync(`/proc/${ancestor}/cmdline`, "utf8").split("\0")[1] ===
      fileURLToPath(new URL("../cli/launcher.js", import.meta.url))) ancestor = parent(ancestor);
  for (let i = 0; i < 4 && ancestor !== runtime; i++) {
    if (!/\/(bash|sh|dash|fish|zsh)$/.test(realpathSync(`/proc/${ancestor}/exe`))) return;
    ancestor = parent(ancestor);
  }
  if (ancestor !== runtime) return;
  if (action === "context" && ["pi", "claudecode", "codex"].some(name => entry(name + "-pa/dist/cli"))) return "display";
  if (entry("codex-pa/dist/cli") && host === "codex") return action === "task" ? "codex" : action === "report" ? "display" : undefined;
  if (entry("claudecode-pa/dist/cli") && host === "claudecode" && action === "task" && flag === "cancel" &&
      launch.duties.includes("claudecode.accepted-task-events")) return "cancel";
}

/** The number of one task and what happened to it. Any other field refuses the whole message. */
function taskNews(message: Record<string, unknown>, list: string): TaskNews {
  const command = message.command as TaskNews;
  if (command.action !== "look" || Object.keys(message).some(key => !["id", "deployment", "command", "operation"].includes(key)) ||
      Object.keys(command).sort().join() !== "action,change,list,task" || command.list !== list ||
      !Number.isSafeInteger(command.task) || command.task <= 0 || !["new", "changed", "deleted"].includes(command.change)) throw Error();
  return command;
}

export async function serveTasks(launch: Launch, reader?: NativeReader, list?: NativeTaskList) {
  let watcher: ReturnType<typeof watchTasks> | undefined;
  const nativeRequests = new Map<string, { request: TaskRequest; session: string }>();
  function acceptNative(tasks: NonNullable<ReturnType<typeof launchTasks>>, event: NativeEvent, operation: string) {
    if (!reader || event.list !== launch.generation || !event.session || !operation ||
        !["add", "delete", "external"].includes(event.change.action)) throw Error();
    const prior = tasks.read();
    const known = nativeRequests.get(operation);
    if (!known && prior.state === "stale") throw Error();
    const request = known?.request ?? { operation, change: event.change,
      predecessor: prior.state === "current" ? prior.token : null };
    if (known && (known.session !== event.session || JSON.stringify(request.change) !== JSON.stringify(event.change))) throw Error();
    if (!known) {
      if (tasks.reserveNative?.(request) !== "reserved") throw Error();
      nativeRequests.set(operation, { request, session: event.session });
    }
    if (event.phase === "reserve") return;
    const source = nativeObservation(reader, event, operation);
    if (!source || event.phase !== "result") throw Error();
    const result = source.restored ? tasks.reconcile?.(request, source) : tasks.apply(request, source);
    if (result?.state !== "committed" && result?.state !== "replay") throw Error();
  }
  const open = nativeSocket();
  const dir = mkdtempSync("/tmp/pa-tasks-");
  const path = dir + "/peer";
  const clients = new Set<Socket>();
  let membership: ReturnType<typeof launchMembership> | undefined;
  let epoch = 0;
  let endpoint: bigint | undefined;
  const readers = new WeakSet<object>();
  const roles = new WeakMap<object, ReturnType<typeof identify>>();
  const server = createServer({ allowHalfOpen: true }, socket => {
    clients.add(socket);
    socket.setTimeout(2500, () => socket.destroy());
    socket.once("close", () => clients.delete(socket));
    const selected = epoch;
    receive(socket, message => { void dispatch(message).catch(() => socket.destroy()); });
    async function dispatch(message: Record<string, unknown>) {
      if (!membership || selected !== epoch || message.deployment !== launch.deploymentId ||
          (message.epoch !== undefined && message.epoch !== epoch) || typeof message.operation !== "string") throw Error();
      const command = message.command as TaskCommand;
      const read = command.action === "observe" || command.action === "list";
      if (read) readers.add(socket);
      const tasks = launchTasks(launch, membership, socket, read ? "display" : "tasks");
      if (!tasks) throw Error();
      socket.once("close", tasks.dispose);
      const role = roles.get(socket);
      if (role === "news" || command.action === "look") {
        if (role !== "news" || !watcher) throw Error();
        const { task, change } = taskNews(message, launch.generation);
        // Answer first. The look that follows may take its time.
        socket.end(JSON.stringify({ id: message.id, delivery: { epoch, view: { state: "unavailable" } } }));
        watcher.report(task, change);
        return;
      }
      verifyStart(launch);
      if (command.action === "native") {
        if (role !== "native") throw Error();
        acceptNative(tasks, command, message.operation);
      } else if (command.action === "invalidate") {
        if (role !== "pi" && role !== "native") throw Error();
        epoch++;
      } else if (!read) {
        if (role === "cancel" ? command.action !== "cancel" :
            role === "startup" || role === "native" ? command.action !== "initialize" :
            role === "pi" || role === "codex" ? command.action === "external" ||
              (role === "codex" && command.action === "initialize") : true) throw Error();
        // Only a lock miss before any journal access may be retried. Never
        // retry an uncertain save or wait through an epoch change.
        const until = performance.now() + 100;
        let outcome = tasks.submit?.(message.operation, command as TaskChange);
        while (outcome?.state === "rejected" && outcome.refusal?.reason === "busy" && performance.now() < until) {
          await new Promise(resolve => setTimeout(resolve, 10));
          if (socket.destroyed || selected !== epoch || !tasks.valid()) throw Error();
          if (performance.now() >= until) break;
          outcome = tasks.submit?.(message.operation, command as TaskChange);
        }
        if (outcome?.state === "rejected" && (outcome.children || outcome.oversized || outcome.refusal) && tasks.valid()) {
          socket.end(JSON.stringify({ id: message.id, openChildren: outcome.children, oversized: outcome.oversized, refusal: outcome.refusal }));
          return;
        }
        if (outcome?.state !== "committed" && outcome?.state !== "replay") throw Error();
      }
      const publication = watcher ? watcher.view() : tasks.publication()();
      const waiting = (!!watcher || launch.runtimeName === "codex") && publication.state === "absent";
      const view = publication.state === "absent" || publication.state === "unconfirmed"
        ? { state: "unavailable" } : publication;
      if (!tasks.valid() || (!read && command.action !== "invalidate" && command.action !== "native" && view.state !== "current")) throw Error();
      socket.end(JSON.stringify({ id: message.id, delivery: { epoch, view, waiting } }));
    }
  });
  function close() {
    epoch++;
    watcher?.close();
    membership?.dispose();
    for (const socket of clients) socket.destroy();
    server.close();
    try {
      if (endpoint !== undefined && lstatSync(path, { bigint: true }).ino === endpoint) unlinkSync(path);
      rmdirSync(dir);
    } catch { /* preserve replaced endpoints */ }
  }
  try {
    const fd = open(path, 0);
    if (!Number.isInteger(fd) || fd < 0) throw Error();
    writeFileSync(launch.deployDir + "/task-owner.json", JSON.stringify({
      deployment: launch.deploymentId, runtime: launch.runtimeName, generation: launch.generation, path, pid: process.pid,
    }), { flag: "wx", mode: 0o600 });
    endpoint = lstatSync(path, { bigint: true }).ino;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ fd }, resolve);
    });
  } catch (error) { close(); throw error; }
  if (list) watcher = watchTasks(launch, list);
  return {
    async finish() { await watcher?.finish(); },
    env: { PA_TASK_SOCKET: path, PA_TASK_OWNER: String(process.pid) },
    attach(pid: number) {
      const runtime = readProcessFingerprint(pid);
      if (!runtime || membership) return;
      membership = launchMembership(launch.generation, launch.cwd, runtime, channel => {
        const socket = channel as Socket & { _handle?: { fd: number } };
        if (socket.destroyed || !socket._handle) return;
        const peer = open.credentials(socket._handle.fd);
        if (!peer || peer.uid !== process.getuid?.() || parent(pid) !== process.pid) return;
        const birth = readProcessFingerprint(peer.pid);
        const role = identify(launch, peer.pid, pid);
        if (!birth || !role || (roles.has(channel) && roles.get(channel) !== role) ||
            // The news names no path, and Claude Code may work in another folder by now.
            (role !== "news" && (!inLaunchDirectory(launch.cwd, `/proc/${pid}/cwd`) ||
              !inLaunchDirectory(launch.cwd, `/proc/${peer.pid}/cwd`)))) return;
        roles.set(channel, role);
        return { channel, generation: launch.generation, runtime, role: readers.has(channel) || role === "display" ? "display" : "tasks",
          process: birth, checkout: launch.cwd };
      });
    },
    [Symbol.dispose]: close,
  };
}
