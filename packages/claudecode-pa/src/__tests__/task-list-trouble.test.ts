// PAP-470 V4: PA says so when it cannot read Claude Code's list. Every case goes
// through the launcher. Cases run side by side, because five and fifteen seconds
// are the requirement and are really waited for.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { TicketStore, associateDeploymentTicket, getDeploymentEvents, runCoreCommand, runTrackedSession } from "@pa-platform/pa-core";
import { commandHost, throughNested } from "../../../pa-core/src/__tests__/tracked-adapter-faults.js";
import { claudeTrackedRuntime } from "../run.js";
import { built, fixture, paProcess, pause, sessionDisplays, status, type Session } from "./task-list-fixture.mjs";

const UNREADABLE = /PA cannot read Claude Code’s task list( since \d\d:\d\d UTC)?\. See the session/;
const OUTDATED = /PA no longer updates this task list\. Last look \d\d:\d\d UTC/;
const NEVER = /Waiting for first task|No tasks in this session|No session tasks|No task added yet|0\/0/;

/** Seconds until `cpa status` matches, and the text. */
async function until(id: string, pattern: RegExp, seconds: number, from = performance.now()) {
  for (;;) {
    const text = await status(id), after = (performance.now() - from) / 1000;
    if (pattern.test(text)) return { text, after };
    assert.ok(after < seconds, `not shown after ${seconds} s: ${pattern}\n${text}`);
    await pause(100);
  }
}

type Change = "new" | "changed" | "deleted";
interface Case extends Session {
  host: ReturnType<typeof commandHost>;
  line(): Promise<string>;
  context(): Promise<string>;
  /** What Claude Code's hook reports, from another conversation and another folder. */
  news(change: Change, id: number): Promise<void>;
}

function payload(change: Change, id: number) {
  return JSON.stringify({ cwd: "/", session_id: "after-clear", ...(change === "new"
    ? { tool_name: "TaskCreate", tool_input: { subject: "x" }, tool_response: { task: { id: String(id), subject: "x" } } }
    : { tool_name: "TaskUpdate", tool_input: { taskId: String(id), ...(change === "deleted" ? { status: "deleted" } : { subject: "y" }) },
      tool_response: { success: true, taskId: String(id) } }) });
}
const hook = [built("bridge/hook.js"), "PostToolUse", "--track-only"];
const check = [built("bridge/hook.js"), "PreToolUse", "--track-only"];

function start(f: ReturnType<typeof fixture>, session: (c: Case) => Promise<void>, options: Parameters<typeof f.launch>[1] = {}) {
  return f.launch(async base => {
    const { env } = base, host = commandHost(f.work, env);
    base.onPid(host.pid);
    try {
      await session({ ...base, host, ...sessionDisplays((argv, input) => host.run(argv, input), f.work), async news(change, id) {
        assert.deepEqual(await host.run(hook, payload(change, id), env, "/"), { status: 0, out: "", err: "" });
      } });
    } finally { host.kill(); }
  }, options);
}

/** The sentence in every display, with a stopped clock. */
async function stopped(t: TestContext, name: string, c: Pick<Case, "id" | "line" | "context">, sentence: RegExp, after: number, count?: string) {
  const text = await status(c.id), line = await c.line(), context = await c.context();
  t.diagnostic(`${name}: after ${after.toFixed(1)} s\n${text.slice(text.indexOf("\n\n") + 2)}\n--- status line\n${line}\n--- /pa:context\n${context.slice(context.indexOf("\nPA ") + 1)}`);
  for (const shown of [text, line, context]) {
    assert.match(shown, sentence);
    assert.doesNotMatch(shown, NEVER);
  }
  if (!count) {
    assert.doesNotMatch(text, /Session tasks|[○▶✓−] #/);
    assert.doesNotMatch(line + context.slice(context.indexOf("\nPA ")), /\d\/\d|[○▶✓−] #/);
    return text;
  }
  assert.match(text, new RegExp(`\n\nPA [^\n]*\nSession tasks: ${count} completed\n  Freshness: \\d{4}-`));
  assert.ok(line.includes(` ${count} · PA `), line);
  assert.match(context, new RegExp(`\nPA [^\n]*\nTasks: ${count} completed\n`));
  const rows = (value: string) => value.split("\n").filter(item => /[○▶✓−] #/.test(item));
  assert.deepEqual(rows(await status(c.id)), rows(text), "a clock is still running");
  assert.doesNotMatch(text, / running /);
  return text;
}

test("a list that cannot be read keeps its last save with a sentence, and returns by itself", async t => {
  const f = fixture(t);
  const trial = (name: string, spoil: (c: Case) => void, repair: (c: Case) => void) => start(f, async c => {
    for (const id of [1, 2, 3]) c.list.put(id);
    c.list.put(1, { status: "completed" });
    c.list.put(2, { status: "in_progress" });
    await c.shows(/1\/3 completed/, /▶ #2 .* running /);
    const from = performance.now();
    spoil(c);
    const { after } = await until(c.id, UNREADABLE, 9, from);
    // The last good look may be one second older than the trouble.
    assert.ok(after >= 3.9, `the sentence came after ${after} s`);
    await stopped(t, name, c, /PA (cannot read Claude Code’s task list since|no longer updates)/, after, "1/3");
    repair(c);
    await c.shows(/^(?![^]*PA (cannot|no longer))[^]*Session tasks: 1\/3 completed/, /▶ #2 .* running /);
    assert.doesNotMatch(await c.line(), /cannot|no longer/);
  });
  const away = (c: Case) => c.list.dir + "-away";
  await Promise.all([
    trial("broken file", c => writeFileSync(join(c.list.dir, "3.json"), "{"), c => c.list.put(3)),
    trial("folder replaced by a link", c => { renameSync(c.list.dir, away(c)); symlinkSync(away(c), c.list.dir); },
      c => { rmSync(c.list.dir); renameSync(away(c), c.list.dir); }),
    trial("above the size limit", c => writeFileSync(join(c.list.dir, "4.json"), JSON.stringify({ id: "4", status: "pending", subject: "x".repeat(5 << 20) })),
      c => rmSync(join(c.list.dir, "4.json"))),
    trial("folder gone", c => renameSync(c.list.dir, away(c)), c => renameSync(away(c), c.list.dir)),
  ]);
});

test("a reported task that is not in the list shows the sentence until a reported task is found", async t => {
  const f = fixture(t);
  const only = new RegExp("\n\n" + UNREADABLE.source + "$");
  const first = (folder: "missing" | "empty") => start(f, async c => {
    if (folder === "empty") mkdirSync(c.list.dir, { recursive: true });
    await pause(1100);
    const from = performance.now();
    await c.news("new", 1);
    const { after } = await until(c.id, UNREADABLE, 9, from);
    assert.ok(after >= 4.9, `the sentence came after ${after} s`);
    await stopped(t, `first task accepted, folder ${folder}`, c, UNREADABLE, after);
    if (folder === "missing") {
      c.list.put(1);
      await c.shows(/^(?![^]*PA cannot)[^]*0\/1 completed/);
    }
  }).then(result => { if (folder === "empty") assert.match(result.after, only); });
  const moved = (number: 1 | 4, files: boolean) => start(f, async c => {
    for (const id of [1, 2, 3]) c.list.put(id, { status: "completed" });
    await c.shows(/3\/3 completed/);
    if (!files) { c.list.clear(); writeFileSync(join(c.list.dir, ".highwatermark"), "3"); }
    // PA has to know the three numbers for five seconds.
    await pause(5500);
    const from = performance.now();
    await c.news("new", number);
    const { after } = await until(c.id, UNREADABLE, 9, from);
    assert.ok(after >= 4.9, `the sentence came after ${after} s`);
    const name = `new task ${number} in another folder, ${files ? "three files" : "only the highest number"}`;
    const text = await stopped(t, name, c, UNREADABLE, after, "3/3");
    // Good looks at the old files, with a renewed save, do not remove it.
    await pause(5500);
    assert.equal(await stopped(t, name + ", later", c, UNREADABLE, (performance.now() - from) / 1000, "3/3"), text);
    c.list.put(5, { status: "in_progress" });
    await c.news("new", 5);
    await c.shows(/^(?![^]*PA cannot)[^]*3\/4 completed/, /▶ #5 .* running /);
  });
  const quiet = (name: string, act: (c: Case) => Promise<void>, shown: RegExp) => start(f, async c => {
    for (const id of [1, 2, 3]) c.list.put(id, { status: "completed" });
    await c.shows(/3\/3 completed/);
    await act(c);
    for (const end = performance.now() + 7000; performance.now() < end; await pause(200)) assert.doesNotMatch(await status(c.id), /PA cannot|PA no longer/, name);
    assert.match(await status(c.id), shown);
    assert.doesNotMatch(await c.line(), /cannot|no longer/);
  }).then(result => { assert.match(result.after, shown); assert.doesNotMatch(result.after, /PA cannot/); });
  await Promise.all([
    first("missing"), first("empty"), moved(4, true), moved(4, false), moved(1, true), moved(1, false),
    quiet("created and deleted between two looks", async c => { await c.news("new", 4); await c.news("deleted", 4); }, /3\/3 completed/),
    quiet("seen before the message", async c => { c.list.put(4); await c.shows(/3\/4/); await c.news("new", 4); }, /3\/4 completed/),
    quiet("seen after the message", async c => { await c.news("new", 4); c.list.put(4); await c.shows(/3\/4/); }, /3\/4 completed/),
  ]);
  // The end comes before the five seconds: nothing later can explain the task.
  const ended = await start(f, async c => { await c.news("new", 1); });
  assert.match(ended.after, only);
});

/** Let a reading process see the computer's clock an hour earlier. */
const hourBack = ["--import", "data:text/javascript," + encodeURIComponent(
  "const D = Date; globalThis.Date = class extends D { constructor(...a) { if (a.length) super(...a); else super(D.now() - 3600000); } static now() { return D.now() - 3600000; } };")];

test("a PA process that is killed, paused or cannot save no longer updates the list, and every display says so", async t => {
  const f = fixture(t);
  async function open() {
    const pa = await paProcess(t, f), displays = sessionDisplays(pa.run, f.work);
    pa.list.put(1, { status: "completed" });
    pa.list.put(2, { status: "in_progress" });
    await until(pa.id, /1\/2 completed[^]*▶ #2 .* running /, 30);
    assert.match(await displays.line(), / 1\/2 · #2 Task 2/);
    return { pa, c: { id: pa.id, ...displays } };
  }
  async function killed() {
    const { pa, c } = await open();
    pa.child.kill("SIGKILL");
    const { text, after } = await until(pa.id, OUTDATED, 20);
    const age = (Date.now() - Date.parse(/Freshness: (\S+)/.exec(text)![1]!)) / 1000;
    assert.ok(age >= 15 && age < 20, `shown ${age} s after the last look`);
    await stopped(t, `PA killed, last look ${age.toFixed(1)} s ago`, c, OUTDATED, after, "1/2");
    await sweep(pa, /1\/2 completed/);
  }
  /** Claude Code goes on without PA and ends. Nobody saw its last tasks, also not once the session is marked as ended. */
  async function sweep(pa: Awaited<ReturnType<typeof paProcess>>, shown: RegExp) {
    for (const id of [1, 2, 3]) pa.list.put(id, { status: "completed" });
    await pa.end();
    assert.equal(await runCoreCommand(["status", pa.id, "--wait"], { io: { stdout() {}, stderr() {} } }), 1);
    const text = await status(pa.id);
    assert.match(text, /Status: +crashed/);
    assert.match(text, OUTDATED);
    assert.match(text, shown);
    assert.doesNotMatch(text, NEVER);
  }
  async function killedBeforeFirstTask() {
    const pa = await paProcess(t, f);
    await until(pa.id, /Waiting for first task/, 30);
    pa.child.kill("SIGKILL");
    await pa.exited;
    await sweep(pa, /^(?![^]*Session tasks)/);
  }
  async function clockBack() {
    const { pa } = await open();
    pa.child.kill("SIGKILL");
    await pa.exited;
    const from = performance.now(), displays = sessionDisplays(pa.run, f.work, hourBack);
    const shown = [(await pa.run([...hourBack, built("cli.js"), "status", pa.id])).out, await displays.line(), await displays.context()];
    t.diagnostic(`clock set back, PA killed: after ${((performance.now() - from) / 1000).toFixed(1)} s\n${shown.join("\n---\n")}`);
    for (const text of shown) assert.match(text, OUTDATED);
    await pa.end();
  }
  async function paused() {
    const { pa, c } = await open();
    pa.child.kill("SIGSTOP");
    const { after } = await until(pa.id, OUTDATED, 25);
    await stopped(t, "PA paused", c, OUTDATED, after, "1/2");
    // The last close and the clear both happen meanwhile.
    pa.list.put(2, { status: "completed" });
    pa.list.clear();
    pa.child.kill("SIGCONT");
    const back = await until(pa.id, /1\/2 completed[^]*▶ #2 Task 2 · interrupted · end unknown$/, 10);
    assert.doesNotMatch(back.text, /PA cannot|no longer/);
    assert.doesNotMatch(await c.line(), /cannot|no longer/);
    pa.list.put(3, { status: "in_progress" });
    await until(pa.id, /▶ #3 .* running /, 10);
    await pa.end();
    assert.equal(await pa.exited, 0, pa.errors());
  }
  const unsaved = () => start(f, async c => {
    c.list.put(1, { status: "completed" });
    c.list.put(2, { status: "in_progress" });
    await c.shows(/▶ #2 .* running /);
    const dir = c.env.PA_DEPLOYMENT_DIR!;
    chmodSync(dir, 0o500);
    try {
      const { after } = await until(c.id, OUTDATED, 25);
      await stopped(t, "PA cannot save", c, OUTDATED, after, "1/2");
    } finally { chmodSync(dir, 0o700); }
    await c.shows(/^(?![^]*no longer)[^]*▶ #2 .* running /);
  });
  await Promise.all([killed(), killedBeforeFirstTask(), clockBack(), paused(), ...(process.getuid?.() === 0 ? [] : [unsaved()])]);
});

test("a hanging disk does not hold up the end of the PA process, its exit code or a tool check", async t => {
  const f = fixture(t);
  const ends = await Promise.all([false, true].map(async hang => {
    const pa = await paProcess(t, f);
    pa.list.put(1, { status: "in_progress" });
    await until(pa.id, /▶ #1 .* running /, 30);
    const reader = pa.reader();
    if (hang) {
      // To PA a stopped reader is a file read that never returns.
      process.kill(reader, "SIGSTOP");
      t.after(() => { try { process.kill(reader, "SIGCONT"); } catch { /* already gone */ } });
      await until(pa.id, UNREADABLE, 10);
    }
    const checks: number[] = [];
    for (let i = 0; i < 5; i++) {
      const from = performance.now();
      const reply = await pa.run(check, JSON.stringify({ cwd: f.work, session_id: "any", tool_name: "Read", tool_input: { file_path: "/x" } }));
      assert.equal(reply.status, 0);
      assert.match(reply.out, /could not evaluate its security rules/);
      checks.push(Math.round(performance.now() - from));
    }
    await pa.end(7);
    const from = performance.now(), code = await pa.exited, end = performance.now() - from;
    if (hang) process.kill(reader, "SIGCONT");
    for (const limit = performance.now() + 10_000; existsSync(`/proc/${reader}`); await pause(20)) assert.ok(performance.now() < limit, "the reader outlived PA");
    assert.equal(code, 7, pa.errors());
    t.diagnostic(`${hang ? "hanging reads" : "healthy"}: end of PA ${Math.round(end)} ms, tool checks ${checks} ms`);
    return end;
  }));
  // One second is the limit. The rest is for a busy computer, and far below a hanging read.
  assert.ok(ends[1]! - ends[0]! < 1000 + 1500, `${ends}`);
});

test("a stop signal during the last look loses neither the outcome nor the exit code", async t => {
  const f = fixture(t);
  await Promise.all((["SIGINT", "SIGTERM", "SIGHUP"] as const).map(async signal => {
    const pa = await paProcess(t, f);
    pa.list.put(1, { status: "in_progress" });
    await until(pa.id, /▶ #1 .* running /, 30);
    const reader = pa.reader();
    process.kill(reader, "SIGSTOP");
    t.after(() => { try { process.kill(reader, "SIGCONT"); } catch { /* already gone */ } });
    await pa.end(7);
    // The held reader makes the last look take its whole second. The second signal is an impatient user.
    for (const wait of [0, 200]) {
      await pause(wait);
      assert.equal(pa.child.exitCode ?? pa.child.signalCode, null, `${signal}: PA ended before the signal`);
      pa.child.kill(signal);
    }
    assert.equal(await pa.exited, 7, `${signal} ${pa.child.signalCode} ${pa.errors()}`);
    process.kill(reader, "SIGCONT");
    const ends = getDeploymentEvents(pa.id).filter(item => item.event === "completed" || item.event === "crashed");
    assert.deepEqual(ends.map(item => [item.event, item.exit_code]), [["crashed", 7]], signal);
    assert.match(await status(pa.id), /Status: +crashed[^]*▶ #1 Task 1 · interrupted · end unknown$/);
  }));
});

test("a look that fails or takes ten seconds changes no tool check and no exit code, and looks never overlap", async t => {
  const f = fixture(t);
  const trial = (name: string, look?: () => Promise<never>) => {
    let running = 0, most = 0, ended = 0;
    return start(f, async c => {
      const checks: number[] = [];
      for (let i = 0; i < 8; i++) {
        const from = performance.now();
        const reply = await c.host.run(check, JSON.stringify({ cwd: f.work, session_id: "any", tool_name: "Read", tool_input: { file_path: "/x" } }));
        checks.push(Math.round(performance.now() - from));
        // The fixture's evaluator cannot be loaded. The answer is the same with and without trouble.
        assert.match(reply.out, /could not evaluate its security rules/);
        await c.news("changed", 1);
      }
      // On a busy computer the checks alone take fifteen seconds. Then the other sentence is the right one.
      if (look) await until(c.id, new RegExp(`${UNREADABLE.source}|${OUTDATED.source}`), 10);
      assert.ok(most <= 1, `${most} looks at once`);
      t.diagnostic(`${name}: tool checks ${checks} ms`);
      ended = performance.now();
    }, { exit: 7, start: (argv, deps) => runTrackedSession(argv, { ...claudeTrackedRuntime(deps), ...(look ? { taskList: () => async () => {
      most = Math.max(most, ++running);
      try { return await look(); } finally { running--; }
    } } : {}) }, deps) }).then(result => {
      const took = performance.now() - ended;
      t.diagnostic(`${name}: end after ${Math.round(took)} ms`);
      if (look) assert.match(result.after, new RegExp("\n\n" + UNREADABLE.source + "$"));
      return took;
    });
  };
  const slow = () => new Promise<never>((_, reject) => { setTimeout(() => reject(Error("late")), 10_000).unref(); });
  const [healthy, , late] = await Promise.all([trial("no trouble"), trial("every look fails", async () => { throw Error("disk"); }), trial("ten seconds", slow)]);
  assert.ok(late! - healthy! < 1000 + 1500, `${late} ms against ${healthy} ms`);
});

test("launches in one repository keep their own lists, and the channel takes a number and nothing else", async t => {
  const f = fixture(t);
  // A Claude Code session without PA, in the same repository.
  const other = join(process.env.CLAUDE_CONFIG_DIR!, "tasks", "without-pa");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "1.json"), JSON.stringify({ id: "1", subject: "Foreign", status: "in_progress" }));
  // Runs inside PA's own hook process and sends a message of the test's choice.
  const sender = join(f.root, "sender.mjs");
  writeFileSync(sender, `if (process.argv[1]?.endsWith("hook.js")) {
    const { taskCall } = await import(${JSON.stringify(import.meta.resolve("@pa-platform/pa-core/task-client"))});
    await taskCall(process.env, JSON.parse(process.env.TEST_MESSAGE)).then(() => process.stdout.write("accepted"), () => process.stdout.write("refused"));
    process.exit();
  }`);
  let ready = 0;
  const both = async () => { ready++; while (ready < 2) await pause(20); };
  await Promise.all(["Mine", "Yours"].map((title, index) => start(f, async c => {
    c.list.put(1, { subject: title, status: "in_progress" });
    await c.shows(new RegExp(`▶ #1 ${title} · running`));
    await both();
    const own = async () => {
      for (const text of [await status(c.id), await c.line(), await c.context()]) {
        assert.ok(text.includes(title), text);
        assert.doesNotMatch(text, new RegExp(`Foreign|Injected|${index ? "Mine" : "Yours"}`));
      }
    };
    await own();
    if (index) return;
    const send = async (command: object, nested = false) => (await c.host.run(nested ? throughNested(hook) : hook, "",
      { ...c.env, NODE_OPTIONS: "--import=" + sender, TEST_MESSAGE: JSON.stringify(command) })).out;
    const list = c.env.CLAUDE_CODE_TASK_LIST_ID!, news = { action: "look", list, task: 1, change: "changed" };
    assert.equal(await send(news), "accepted");
    const tasks = () => JSON.parse(readFileSync(join(c.env.PA_DEPLOYMENT_DIR!, "deployment-tasks.json.claude"), "utf8")).snapshot.tasks;
    const before = tasks();
    for (const bad of [{ rows: [{ id: 9, text: "Injected", status: "pending" }] }, { title: "Injected" }, { status: "completed" }, { list: "without-pa" }, { list: undefined },
      { task: "1" }, { task: 0 }, { task: 1.5 }, { change: "completed" }, { change: undefined }, { action: "observe" }, { action: "initialize" }]) {
      assert.equal(await send({ ...news, ...bad }), "refused", JSON.stringify(bad));
    }
    for (const bad of [{ action: "add", text: "Injected" }, { action: "invalidate" }, { action: "native", phase: "result", session: list, list, change: { action: "add", text: "Injected" } }]) {
      assert.equal(await send(bad), "refused", JSON.stringify(bad));
    }
    // Another Claude Code below this one is not the launched one, although it has the same environment.
    assert.equal(await send({ ...news, task: 7, change: "new" }, true), "refused");
    assert.deepEqual(tasks(), before);
    const ticket = new TicketStore().create({ project: "registered", title: "Other work", type: "task", priority: "medium", assignee: "sinh", estimate: "S", summary: "s", description: "d" } as Parameters<TicketStore["create"]>[0]);
    associateDeploymentTicket({ deploymentId: c.id, expectedTicketId: null, ticketId: ticket.id, actor: "test", reason: "test" });
    c.list.put(1, { status: "completed" });
    c.list.put(2, { subject: title + " two", status: "in_progress" });
    assert.match(await c.shows(/1\/2 completed/, /✓ #1 .* actual /, /▶ #2 .* running /), new RegExp(ticket.id));
    await c.news("new", 2);
    assert.equal(tasks()[0].startedAt, before[0].startedAt);
    // The refused report of task 7 raises nothing.
    await pause(5500);
    assert.doesNotMatch(await status(c.id), /PA cannot/);
    await own();
  }).then(result => assert.match(result.after, index ? /▶ #1 Yours/ : /✓ #1 Mine[^]*▶ #2 Mine two/))));
  assert.deepEqual(readdirSync(other), ["1.json"]);
});

test("a protected folder is read, and odd titles stay clean, short and private", async t => {
  const f = fixture(t);
  const result = await start(f, async c => {
    c.list.put(1, { subject: "\u001b[31mRed\u0007\u0000 \u009b32m\ttitle\r\nend", status: "in_progress" });
    c.list.put(2, { subject: "Long " + "y".repeat(60 * 1024) });
    c.list.put(3);
    chmodSync(c.list.dir, 0o500);
    try {
      const text = await c.shows(/0\/3 completed/, /▶ #1 Red title end · running /, /○ #2 Long y{295}…\n/, /○ #3 Task 3$/);
      const line = await c.line();
      t.diagnostic(line);
      assert.match(line, / 0\/3 · #1 Red title end/);
      for (const shown of [text, line]) assert.doesNotMatch(shown, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    } finally { chmodSync(c.list.dir, 0o700); }
    c.list.put(1, { status: "completed" });
    c.list.put(2, { status: "in_progress" });
    await c.shows(/▶ #2 Long/);
    assert.match(await c.line(), / 1\/3 · #2 Long y+…/);
  });
  assert.equal(statSync(result.file).mode & 0o777, 0o600);
  assert.equal(getDeploymentEvents(result.id).at(-1)?.event, "completed");
});
