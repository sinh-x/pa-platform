// The real launcher with a stand-in Claude Code that writes a list folder (PAP-470).
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { closeDb, runCoreCommand } from "@pa-platform/pa-core";
import { fixtureOwner } from "../../../pa-core/src/__tests__/tracked-hooks-owner.js";
import { writeRogueOne } from "../../../pa-core/src/__tests__/tracked-launch-fixture.js";
import type { ClaudeRunner } from "../adapter.js";
import { runTrackedClaude, type ClaudeRunDependencies } from "../run.js";

export const built = (name: string) => fileURLToPath(new URL("../../dist/" + name, import.meta.url));
export const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Claude Code's folder: one file for each task, named by its number. */
export function nativeList(env: NodeJS.ProcessEnv) {
  const dir = join(env.CLAUDE_CONFIG_DIR!, "tasks", env.CLAUDE_CODE_TASK_LIST_ID!);
  const rows = new Map<number, Record<string, unknown>>();
  return {
    dir,
    put(id: number, fields: Record<string, unknown> = {}) {
      mkdirSync(dir, { recursive: true });
      const row = { id: String(id), subject: "Task " + id, description: "", status: "pending", blocks: [], blockedBy: [], ...rows.get(id), ...fields };
      rows.set(id, row);
      writeFileSync(join(dir, id + ".json"), JSON.stringify(row, null, 2));
    },
    clear() { for (const id of rows.keys()) rmSync(join(dir, id + ".json")); rows.clear(); },
  };
}

export interface Session {
  env: NodeJS.ProcessEnv;
  id: string;
  list: ReturnType<typeof nativeList>;
  onPid(pid: number): void;
  status(): Promise<string>;
  /** `cpa status` once it matches, within the three seconds of R1. */
  shows(...patterns: RegExp[]): Promise<string>;
}

export async function status(id: string): Promise<string> {
  const lines: string[] = [];
  const io = { stdout: (line: string) => { lines.push(line); }, stderr: (line: string) => { lines.push(line); } };
  assert.equal(await runCoreCommand(["status", id], { binaryName: "cpa", io }), 0, lines.join("\n"));
  return lines.join("\n");
}

export function fixture(t: TestContext) {
  const saved = { ...process.env };
  const root = mkdtempSync(join(realpathSync(tmpdir()), "cpa-tasks-"));
  const work = join(root, "work");
  for (const name of ["work", "ai-usage/tickets", "config", "teams", "skills", "home", "claude"]) mkdirSync(join(root, name), { recursive: true });
  writeRogueOne(root);
  writeFileSync(join(root, "config/config.yaml"), `repos:\n  registered:\n    path: ${work}\n    prefix: TST\n`);
  for (const key of Object.keys(process.env)) if (/^(PA_|GIT_|CLAUDE)/.test(key)) delete process.env[key];
  Object.assign(process.env, { PA_PLATFORM_HOME: root, PA_PLATFORM_TEAMS: join(root, "teams"), PA_PLATFORM_SKILLS: join(root, "skills"),
    PA_PLATFORM_CONFIG: join(root, "config"), PA_AI_USAGE_HOME: join(root, "ai-usage"), PA_REGISTRY_DB: join(root, "registry.db"),
    HOME: join(root, "home"), CLAUDE_CONFIG_DIR: join(root, "claude") });
  execFileSync("git", ["init", "-q", "-b", "develop", work]);
  t.after(() => {
    closeDb();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  });
  type Start = (argv: string[], deps: ClaudeRunDependencies) => Promise<number>;
  /** Run one launch, through the detached supervisor's entry when headless. */
  async function launch(session: (s: Session) => Promise<void>, options: { headless?: boolean; hooks?: boolean; start?: Start; exit?: number } = {}) {
    const errors: string[] = [], exit = options.exit ?? 0;
    let id = "";
    const run: ClaudeRunner = async (_, __, { env, onPid }) => {
      id = env.PA_DEPLOYMENT_ID!;
      const read = () => status(id);
      await session({ env, id, list: nativeList(env), onPid: pid => onPid!(pid), status: read, async shows(...patterns) {
        const until = performance.now() + 3000;
        for (;;) {
          const text = await read();
          if (patterns.every(pattern => pattern.test(text))) return text;
          if (performance.now() > until) for (const pattern of patterns) assert.match(text, pattern);
          await pause(50);
        }
      } });
      return { exitCode: exit };
    };
    const deps: ClaudeRunDependencies = { run, cwd: work, binary: "claude-fake", hookScriptPath: built("bridge/hook.js"),
      releaseOwner: options.hooks === false ? undefined : fixtureOwner(root),
      io: { stdout() {}, stderr: line => { errors.push(line); } } };
    const start = options.start ?? runTrackedClaude;
    if (options.headless) {
      let env: NodeJS.ProcessEnv | undefined;
      assert.equal(await start(["--headless", "--objective", "Observe"], { ...deps, detach: async opts => {
        env = { ...opts.env, PA_RUN_HEADLESS_SUPERVISOR: opts.deploymentId };
        return true;
      } }), 0, errors.join("\n"));
      assert.equal(await start([], { ...deps, env }), exit, errors.join("\n"));
    } else assert.equal(await start([], deps), exit, errors.join("\n"));
    const dir = join(root, "ai-usage/deployments", id);
    return { id, errors, dir, file: join(dir, "deployment-tasks.json.claude"), after: await status(id) };
  }
  return { root, work, launch };
}

type Run = (argv: string[], input?: string) => Promise<{ status: number | null; out: string; err: string }>;

/** The whole text of the time limit. A problem with the task list keeps the model and reads otherwise. */
const LATE = "model ? · directory ? · git ?\nPA unavailable";

/** The two displays inside the session. `node` are options for the reading process. */
export function sessionDisplays(run: Run, cwd: string, node: string[] = []) {
  async function show(argv: string[]) {
    const reply = await run([...node, ...argv], JSON.stringify({ cwd, model: { display_name: "Claude Test" } }));
    assert.equal(reply.status, 0, reply.err);
    return reply.out.replace(/\u001b\[\d+m/g, "").trimEnd();
  }
  return {
    context: () => show([built("cli.js"), "context"]),
    /** A busy computer can reach the program's own time limit. Only then ask again. */
    async line() {
      for (const until = performance.now() + 20_000;;) {
        const text = await show([built("bridge/statusline.js")]);
        if (text !== LATE || performance.now() > until) return text;
      }
    },
  };
}

/** Stands in for Claude Code below a PA process of its own. It runs the commands it finds in its folder. */
const STAND_IN = `#!${process.execPath}
const fs = require("node:fs"), { spawn } = require("node:child_process"), dir = __dirname + "/";
fs.writeFileSync(dir + "session.tmp", JSON.stringify({ env: process.env, pid: process.pid }));
fs.renameSync(dir + "session.tmp", dir + "session.json");
setInterval(() => {
  if (fs.existsSync(dir + "end")) process.exit(Number(fs.readFileSync(dir + "end", "utf8")));
  for (const name of fs.readdirSync(dir).filter(item => item.endsWith(".call"))) {
    const { argv, input } = JSON.parse(fs.readFileSync(dir + name, "utf8"));
    fs.unlinkSync(dir + name);
    const p = spawn(process.execPath, argv, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", chunk => { out += chunk; });
    p.stderr.on("data", chunk => { err += chunk; });
    p.stdin.on("error", () => {});
    p.stdin.end(input);
    p.on("close", status => {
      fs.writeFileSync(dir + name + ".tmp", JSON.stringify({ status, out, err }));
      fs.renameSync(dir + name + ".tmp", dir + name + ".reply");
    });
  }
}, 20);
`;

/** PA in a real process of its own, which a test may kill or pause by its process ID. */
export async function paProcess(t: TestContext, f: { root: string; work: string }) {
  const dir = mkdtempSync(join(f.root, "session-")), binary = join(dir, "claude");
  writeFileSync(binary, STAND_IN.replace("__dirname", JSON.stringify(dir)), { mode: 0o700 });
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("./task-list-process.mts", import.meta.url)), f.root, f.work, binary],
    { stdio: ["ignore", "ignore", "pipe"] });
  let errors = "";
  child.stderr.on("data", chunk => { errors += chunk; });
  const exited = new Promise<number | null>(resolve => { child.once("exit", resolve); });
  const appears = async (name: string) => {
    for (const until = performance.now() + 60_000; !existsSync(join(dir, name)); await pause(20)) assert.ok(performance.now() < until, name + ": " + errors);
    return JSON.parse(readFileSync(join(dir, name), "utf8"));
  };
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  const { env, pid } = await appears("session.json");
  /** The process that reads the task files for PA. */
  const reader = () => {
    const readers = spawnSync("ps", ["--ppid", String(child.pid), "-o", "pid=,args="], { encoding: "utf8" }).stdout.split("\n").filter(line => /task-list\.(ts|js)/.test(line));
    assert.equal(readers.length, 1, readers.join("\n"));
    return Number(readers[0]!.trim().split(" ")[0]);
  };
  let calls = 0, ended = false;
  t.after(() => { if (!ended) process.kill(pid, "SIGKILL"); });
  const run: Run = async (argv, input = "") => {
    const name = `${++calls}.call`;
    writeFileSync(join(dir, name + ".new"), JSON.stringify({ argv, input }));
    renameSync(join(dir, name + ".new"), join(dir, name));
    return appears(name + ".reply");
  };
  /** Claude Code ends. */
  const end = async (code = 0) => {
    writeFileSync(join(dir, "end"), String(code));
    for (;;) { try { process.kill(pid, 0); await pause(5); } catch { ended = true; return; } }
  };
  return { child, exited, env: env as NodeJS.ProcessEnv, id: env.PA_DEPLOYMENT_ID as string, list: nativeList(env), reader, run, end, errors: () => errors };
}
