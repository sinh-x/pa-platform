// PAP-470 V2: the real launcher with a stand-in Claude Code that writes a list
// folder. No test supplies a native reader, as in every real launch.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { closeDb, getDeploymentEvents, runCoreCommand, runTrackedSession } from "@pa-platform/pa-core";
import { commandHost } from "../../../pa-core/src/__tests__/tracked-adapter-faults.js";
import { fixtureOwner } from "../../../pa-core/src/__tests__/tracked-hooks-owner.js";
import type { ClaudeRunner } from "../adapter.js";
import { CLAUDE_TASK_TOOLS_ENV, claudeTrackedRuntime, runTrackedClaude, type ClaudeRunDependencies } from "../run.js";

const built = (name: string) => fileURLToPath(new URL("../../dist/" + name, import.meta.url));
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Claude Code's folder: one file for each task, named by its number. */
function nativeList(env: NodeJS.ProcessEnv) {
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

interface Session {
  env: NodeJS.ProcessEnv;
  id: string;
  list: ReturnType<typeof nativeList>;
  onPid(pid: number): void;
  status(): Promise<string>;
  /** `cpa status` once it matches, within the three seconds of R1. */
  shows(...patterns: RegExp[]): Promise<string>;
}

async function status(id: string): Promise<string> {
  const lines: string[] = [];
  const io = { stdout: (line: string) => { lines.push(line); }, stderr: (line: string) => { lines.push(line); } };
  assert.equal(await runCoreCommand(["status", id], { binaryName: "cpa", io }), 0, lines.join("\n"));
  return lines.join("\n");
}

function fixture(t: TestContext) {
  const saved = { ...process.env };
  const root = mkdtempSync(join(realpathSync(tmpdir()), "cpa-tasks-"));
  const work = join(root, "work");
  for (const name of ["work", "ai-usage/tickets", "config", "teams", "skills", "home", "claude"]) mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, "config/config.yaml"), `repos:\n  registered:\n    path: ${work}\n`);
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
  async function launch(session: (s: Session) => Promise<void>, options: { headless?: boolean; hooks?: boolean; start?: Start } = {}) {
    const errors: string[] = [];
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
      return { exitCode: 0 };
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
      assert.equal(await start([], { ...deps, env }), 0, errors.join("\n"));
    } else assert.equal(await start([], deps), 0, errors.join("\n"));
    const dir = join(root, "ai-usage/deployments", id);
    return { id, errors, dir, file: join(dir, "deployment-tasks.json.claude"), after: await status(id) };
  }
  return { root, work, launch };
}

const row = (text: string, id: number) => text.split("\n").find(line => line.includes(` #${id} `));

for (const headless of [false, true]) for (const hooks of [true, false]) {
  test(`cpa status follows Claude Code's list, ${headless ? "headless" : "interactive"}, ${hooks ? "with" : "without"} the PA hook package`, async t => {
    const f = fixture(t);
    const result = await f.launch(async ({ env, list, status, shows }) => {
      assert.equal(env[CLAUDE_TASK_TOOLS_ENV], "1");
      assert.match(await status(), /\n\nWaiting for first task$/);
      for (const id of [1, 2, 3]) list.put(id);
      list.put(1, { status: "in_progress" });
      await shows(/Session tasks: 0\/3 completed/, /▶ #1 Task 1 · running /, /○ #2 Task 2\n/, /○ #3 Task 3$/);
      // Two active tasks are normal in this list and never stop the saving.
      list.put(2, { status: "in_progress" });
      await shows(/▶ #1 /, /▶ #2 /);
      list.put(1, { status: "completed" });
      await shows(/1\/3 completed/, /✓ #1 Task 1 · actual /, /▶ #2 /);
      list.put(2, { status: "completed" });
      list.put(3, { status: "completed" });
      const done = await shows(/3\/3 completed/);
      // Claude Code removes the files of a finished list.
      list.clear();
      await pause(3200);
      const cleared = await status();
      for (const id of [1, 2, 3]) assert.equal(row(cleared, id), row(done, id));
      list.put(4, { status: "in_progress" });
      const next = await shows(/3\/4 completed/, /▶ #4 Task 4/);
      for (const id of [1, 2, 3]) assert.equal(row(next, id), row(done, id));
    }, { headless, hooks });
    assert.match(result.after, /3\/4 completed/);
    assert.match(result.after, /▶ #4 Task 4 · interrupted · end unknown$/);
    assert.equal(getDeploymentEvents(result.id).at(-1)?.event, "completed");
    assert.equal(statSync(result.file).mode & 0o777, 0o600);
    t.diagnostic(readFileSync(result.file, "utf8"));
  });
}

test("a list that never gets a task is waiting, and empty only after the end", async t => {
  const f = fixture(t);
  for (const headless of [false, true]) for (const folder of ["missing", "empty"]) {
    const result = await f.launch(async ({ list, status }) => {
      if (folder === "empty") mkdirSync(list.dir, { recursive: true });
      await pause(1200);
      const text = await status();
      assert.match(text, /\n\nWaiting for first task$/);
      assert.doesNotMatch(text, /unavailable|0\/0|No session tasks|No tasks in this session/);
    }, { headless });
    assert.match(result.after, /\n\nNo tasks in this session$/);
  }
});

test("a session that closes its last task and ends at once keeps that change", async t => {
  const f = fixture(t);
  for (const headless of [false, true]) {
    let ended = 0;
    const result = await f.launch(async ({ list, shows }) => {
      list.put(1, { status: "in_progress" });
      list.put(2, { status: "in_progress" });
      await shows(/▶ #1/, /▶ #2/);
      list.put(1, { status: "completed" });
      ended = Date.now();
    }, { headless });
    assert.match(result.after, /1\/2 completed[^]*✓ #1 Task 1 · actual [^]*▶ #2 Task 2 · interrupted · end unknown$/);
    const { lookedAt } = JSON.parse(readFileSync(result.file, "utf8"));
    const recorded = getDeploymentEvents(result.id).at(-1)!;
    assert.equal(recorded.event, "completed");
    assert.ok(Date.parse(lookedAt) >= ended && Date.parse(lookedAt) <= Date.parse(recorded.timestamp), "the outcome was recorded before the last look");
  }
});

test("a slow look changes nothing after the end, and a failed last look keeps the last good list", async t => {
  const f = fixture(t);
  const list = (rows: string[]) => ({ state: "list" as const, rows: rows.map((status, index) => ({
    id: index + 1, text: "Task " + (index + 1), status: status as "pending" | "in_progress" | "completed", dependencies: [], changedAt: Date.now() })) });
  for (const mode of ["slow", "failed", "stuck"]) {
    let looks = 0, ended = false, release = () => {}, last = 0;
    const result = await f.launch(async ({ shows }) => {
      await shows(/▶ #1/);
      if (mode === "slow") while (looks < 2) await pause(20);
      ended = true;
    }, { start: (argv, deps) => runTrackedSession(argv, { ...claudeTrackedRuntime(deps), taskList: () => async () => {
      looks++;
      if (ended) {
        if (mode === "slow") return list(["completed"]);
        if (mode === "failed") throw Error("disk");
        return new Promise(() => {});
      }
      // The second look begins before the end and is answered long after it.
      if (mode === "slow" && looks === 2) return new Promise(resolve => { release = () => resolve(list(["pending", "pending"])); });
      last = Date.now();
      return list(["in_progress"]);
    } }, deps) });
    const bytes = readFileSync(result.file, "utf8");
    release();
    await pause(1200);
    assert.equal(readFileSync(result.file, "utf8"), bytes);
    const saved = JSON.parse(bytes);
    assert.equal(saved.snapshot.tasks.length, 1);
    assert.equal(saved.snapshot.tasks[0].status, mode === "slow" ? "completed" : "in_progress");
    if (mode !== "slow") {
      assert.ok(Math.abs(Date.parse(saved.lookedAt) - last) < 50, "not the time of the last good look");
      assert.match(result.after, new RegExp(`Freshness: ${saved.lookedAt}[^]*▶ #1 Task 1 · interrupted · end unknown$`));
    }
    assert.equal(getDeploymentEvents(result.id).at(-1)?.event, "completed");
  }
});

test("the status line and /pa:context show the count and the active task of cpa status", async t => {
  const f = fixture(t);
  await f.launch(async ({ env, id, list, onPid, shows }) => {
    const host = commandHost(f.work, env);
    onPid(host.pid);
    const show = async (argv: string[]) => {
      const reply = await host.run(argv, JSON.stringify({ cwd: f.work, model: { display_name: "Claude Test" } }));
      assert.equal(reply.status, 0, reply.err);
      return reply.out.replace(/\u001b\[\d+m/g, "");
    };
    // Only the program's own time limit gives this whole line, on a busy
    // computer. A problem with the task file keeps the model and reads otherwise.
    const late = "model ? · directory ? · git ?\nPA unavailable";
    const line = async () => {
      const until = performance.now() + 10_000;
      for (;;) {
        const text = await show([built("bridge/statusline.js")]);
        if (text.trim() !== late || performance.now() > until) return text;
        t.diagnostic("status line reached its time limit");
      }
    };
    const context = () => show([built("cli.js"), "context"]);
    try {
      assert.match(await line(), /Waiting for first task/);
      assert.match(await context(), /\nWaiting for first task\s*$/);
      list.put(1, { metadata: { estimateSeconds: 120 } });
      list.put(2, { metadata: { parentId: 1 }, status: "in_progress" });
      await shows(/0\/2 completed/, /○ #1 Task 1 .*estimate 2m\n {4}▶ #2 Task 2 · running/);
      assert.match(await line(), / 0\/2 · #1 › #2 Task 2/);
      assert.match(await context(), /Tasks: 0\/2 completed\n○ #1 Task 1.*\n {2}▶ #2 Task 2/);
      await pause(1100);
      list.put(3, { status: "in_progress" });
      await shows(/▶ #2/, /▶ #3/);
      assert.match(await line(), / 0\/3 · #3 Task 3/);
      list.put(3, { status: "completed" });
      await shows(/1\/3 completed/);
      assert.match(await line(), / 1\/3 · #1 › #2 Task 2/);
      const machine = JSON.parse(await show([built("cli.js"), "context", "--json"]));
      assert.equal(machine.todo.active.id, 2);
      assert.deepEqual(Object.keys(machine.todo), ["tasks", "total", "completed", "active"]);
      assert.equal(machine.deployment.id, id);
      // The renewal of an unchanged list never blanks the status line.
      for (const until = performance.now() + 6000; performance.now() < until;) assert.match(await line(), / 1\/3 · #1 › #2 Task 2/);
    } finally { host.kill(); }
  });
});
