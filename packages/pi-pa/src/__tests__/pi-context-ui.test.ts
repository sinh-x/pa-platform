import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth, type OverlayOptions } from "@earendil-works/pi-tui";
import { deploymentTaskStatusMarker, type AssociateDeploymentTicketInput } from "@pa-platform/pa-core";
import {
  CONTEXT_LOOKUP_DEADLINE_MS,
  CONTEXT_REFRESH_INTERVAL_MS,
  PA_CANONICAL_REPO_ROOT_ENV,
  PA_REPO_KEY_ENV,
  ContextRefreshLimiter,
  collectContext,
  initialContextSnapshot,
  withDeadline,
  type PaContextSnapshot,
} from "../pi-extension/context-state.js";
import { readerContextOverlayOptions } from "../pi-extension/context-overlay-layout.js";
import {
  ContextSidebarComponent,
  formatCompactContext,
  formatContextLines,
  formatTicketLines,
  registerContextUiModuleWithOptions,
} from "../pi-extension/context-ui.js";
import type { TodoDetails } from "../pi-extension/todo.js";

const TODO: TodoDetails = {
  action: "list",
  nextId: 3,
  tasks: [
    { id: 1, text: "Question", status: "completed", order: 1, dependencies: [] },
    { id: 2, text: "Context", status: "in_progress", order: 2, dependencies: [1] },
  ],
};

function managedSnapshot(): PaContextSnapshot {
  return {
    deployment: { available: true, id: "d-test", team: "builder", mode: "worker", ticket: "PAP-145", launchTicket: "PAP-145", status: "running", projectionAvailable: true, stale: false },
    model: { provider: "openai-codex", model: "gpt-5.4" },
    repository: { key: "pa-platform", root: "/repo/pa-platform", cwd: "/repo/pa-platform", identity: "/repo/pa-platform" },
    git: { available: true, branch: "feature/PAP-145", dirty: true, stale: false },
    todo: { tasks: TODO.tasks, total: 2, completed: 1, active: TODO.tasks[1] },
    updatedAt: Date.parse("2026-08-26T00:00:00.000Z"),
    stale: false,
  };
}

test("ordinary sessions retain model, repository, Git, and todo while PA is unavailable", async () => {
  const initial = initialContextSnapshot(
    { cwd: "/repo/demo", model: { provider: "anthropic", id: "claude" }, todo: TODO },
    { env: {}, now: () => 100 },
  );
  const snapshot = await collectContext(initial, { cwd: "/repo/demo", model: { provider: "anthropic", id: "claude" }, todo: TODO }, {
    env: {},
    now: () => 200,
    gitLookup: async () => ({ available: true, branch: "develop", dirty: false }),
  });
  assert.equal(snapshot.deployment.available, false);
  assert.deepEqual(snapshot.model, { provider: "anthropic", model: "claude" });
  assert.equal(snapshot.repository.key, undefined);
  assert.equal(snapshot.repository.root, "demo");
  assert.equal(snapshot.repository.identity, "demo");
  assert.equal(snapshot.git.branch, "develop");
  assert.equal(snapshot.todo.active?.text, "Context");
  const compact = formatCompactContext(snapshot);
  assert.match(compact, /PA:unavailable/);
  assert.match(compact, /anthropic\/claude • demo • git:develop • todo:1\/2 #2:Context/);
  assert.doesNotMatch(compact, /repo:|cwd:/);
});

test("primary-root managed context renders exact adjacent repository key and execution CWD", async () => {
  const env = {
    PA_DEPLOYMENT_ID: "d-test",
    PA_TEAM: "builder",
    PA_MODE: "worker",
    PA_TICKET_ID: "PAP-145",
    PA_REPO: "/repo/pa-platform",
    [PA_CANONICAL_REPO_ROOT_ENV]: "/repo/pa-platform",
    [PA_REPO_KEY_ENV]: "pa-platform",
    PA_PROVIDER: "openai-codex",
    PA_MODEL: "gpt-5.4",
  };
  const initial = initialContextSnapshot({ cwd: "/repo/pa-platform" }, { env, now: () => 1 });
  const snapshot = await collectContext(initial, { cwd: "/repo/pa-platform" }, {
    env,
    now: () => 2,
    gitLookup: async () => ({ available: true, branch: "feature/PAP-145", dirty: true }),
    deploymentLookup: async () => ({ status: "running", ticket: "PAP-145" }),
  });
  assert.deepEqual(snapshot.deployment, {
    available: true,
    id: "d-test",
    team: "builder",
    mode: "worker",
    ticket: "PAP-145",
    launchTicket: "PAP-145",
    status: "running",
    objective: undefined,
    project: undefined,
    projectionAvailable: true,
    stale: false,
  });
  assert.equal(snapshot.repository.key, "pa-platform");
  assert.equal(snapshot.repository.root, "/repo/pa-platform");
  assert.equal(snapshot.repository.cwd, "/repo/pa-platform");
  const compact = formatCompactContext(snapshot);
  assert.match(compact, /d-test\/builder\/worker\/PAP-145/);
  assert.match(compact, /openai-codex\/gpt-5\.4 • repo:pa-platform • cwd:\/repo\/pa-platform • git:feature\/PAP-145\*/);
});

test("registry projection replaces the displayed current ticket without mutating launch evidence", async () => {
  const env = {
    PA_DEPLOYMENT_ID: "d-external",
    PA_TEAM: "requirements",
    PA_MODE: "analyze",
    PA_TICKET_ID: "PAP-OLD",
  };
  const initial = initialContextSnapshot({ cwd: "/repo" }, { env, now: () => 1 });
  const snapshot = await collectContext(initial, { cwd: "/repo" }, {
    env,
    now: () => 2,
    gitLookup: async () => ({ available: false }),
    deploymentLookup: async () => ({ status: "running", ticket: "PAP-NEW" }),
  });
  assert.equal(snapshot.deployment.ticket, "PAP-NEW");
  assert.equal(snapshot.deployment.launchTicket, "PAP-OLD");
  assert.equal(snapshot.deployment.projectionAvailable, true);
  assert.equal(env.PA_TICKET_ID, "PAP-OLD");
  assert.match(formatContextLines(snapshot).join("\n"), /Current ticket: PAP-NEW \(registry\)/);
  assert.match(formatContextLines(snapshot).join("\n"), /Launch ticket \(environment\): PAP-OLD/);
});

test("managed Alt+I separates canonical repository identity from worktree Path and Git", async () => {
  const canonicalRoot = "/registered/pa-platform";
  const worktreeRoot = "/treehouse/PAP-221/pa-platform";
  const env = {
    PA_DEPLOYMENT_ID: "d-worktree",
    PA_REPO: worktreeRoot,
    PA_WORKTREE_ROOT: worktreeRoot,
    [PA_CANONICAL_REPO_ROOT_ENV]: canonicalRoot,
    [PA_REPO_KEY_ENV]: "pa-platform",
  };
  let gitLookupCwd = "";
  const initial = initialContextSnapshot({ cwd: worktreeRoot }, { env, now: () => 1 });
  const snapshot = await collectContext(initial, { cwd: worktreeRoot }, {
    env,
    now: () => 2,
    gitLookup: async (cwd) => {
      gitLookupCwd = cwd;
      return { available: true, branch: "feature/PAP-221-worktree", dirty: true };
    },
    deploymentLookup: async () => ({ status: "running" }),
  });

  assert.equal(snapshot.repository.key, "pa-platform");
  assert.equal(snapshot.repository.root, canonicalRoot);
  assert.equal(snapshot.repository.identity, canonicalRoot);
  assert.equal(snapshot.repository.cwd, worktreeRoot);
  assert.equal(gitLookupCwd, worktreeRoot);
  assert.match(formatCompactContext(snapshot), /repo:pa-platform • cwd:\/treehouse\/PAP-221\/pa-platform • git:feature\/PAP-221-worktree\*/);
  const lines = formatContextLines(snapshot);
  assert.ok(lines.includes(`Repository: ${canonicalRoot}`));
  assert.ok(lines.includes(`Path: ${worktreeRoot}`));
  assert.ok(lines.includes("Git: feature/PAP-221-worktree (dirty)"));
});

test("managed compact context uses unavailable for missing or blank repository keys without path derivation", () => {
  for (const key of [undefined, "", " \t\r\n "]) {
    const env = {
      PA_DEPLOYMENT_ID: "d-no-key",
      PA_REPO: "/treehouse/derived-name",
      [PA_CANONICAL_REPO_ROOT_ENV]: "/registered/also-not-a-key",
      ...(key === undefined ? {} : { [PA_REPO_KEY_ENV]: key }),
    };
    const snapshot = initialContextSnapshot({ cwd: "/treehouse/derived-name" }, { env, now: () => 1 });
    assert.equal(snapshot.repository.key, undefined);
    const compact = formatCompactContext(snapshot);
    assert.match(compact, /repo:unavailable • cwd:\/treehouse\/derived-name • git:unavailable/);
    assert.doesNotMatch(compact, /repo:(?:derived-name|also-not-a-key)/);
  }
});

test("managed compact key and CWD collapse each maximal C0/C1 run to one question mark", () => {
  const snapshot = initialContextSnapshot(
    { cwd: "/tree\u0009\u000a\u0085house/path\u007f\u009fend" },
    {
      env: {
        PA_DEPLOYMENT_ID: "d-control",
        [PA_CANONICAL_REPO_ROOT_ENV]: "/registered/root",
        [PA_REPO_KEY_ENV]: "pa\u0000\u0001\u0080-platform\u009f",
      },
      now: () => 1,
    },
  );
  const compact = formatCompactContext(snapshot);
  assert.equal(compact, "PA:d-control? • repo:pa?-platform? • cwd:/tree?house/path?end • git:unavailable • todo:0/0");
  assert.doesNotMatch(compact, /[\u0000-\u001f\u007f-\u009f]/u);
  assert.equal(compact.split("\n").length, 1);
});

test("500 ms lookup deadline abandons late values and retains stale prior data", async () => {
  assert.equal(CONTEXT_LOOKUP_DEADLINE_MS, 500);
  const prior = managedSnapshot();
  const snapshot = await collectContext(prior, { cwd: "/repo/pa-platform" }, {
    env: { PA_DEPLOYMENT_ID: "d-test" },
    deadlineMs: 5,
    gitLookup: async () => new Promise(() => {}),
    deploymentLookup: async () => new Promise(() => {}),
  });
  assert.equal(snapshot.git.branch, prior.git.branch);
  assert.equal(snapshot.git.stale, true);
  assert.equal(snapshot.deployment.status, "running");
  assert.equal(snapshot.deployment.ticket, undefined);
  assert.equal(snapshot.deployment.lastVerifiedTicket, "PAP-145");
  assert.equal(snapshot.deployment.launchTicket, "PAP-145");
  assert.equal(snapshot.deployment.projectionAvailable, false);
  assert.equal(snapshot.deployment.stale, true);
  assert.equal(snapshot.stale, true);
  assert.match(formatContextLines(snapshot).join("\n"), /stale/);
});

test("both tabs explain verification failures without treating launch or stale identity as current", () => {
  const base = managedSnapshot();
  const ticket = { id: "PAP-145", project: "example", title: "PRIOR BODY", description: "", status: "idea", priority: "medium", assignee: "", summary: "" };
  const state = { status: "ready", ticket, readAt: 1 } as const;
  for (const [failure, explanation] of [
    [{ reason: "deadline", stage: "registry" }, /ran out of time.*Last observed step: reading the deployment registry/],
    [{ reason: "registry" }, /could not read the deployment registry/],
    [{ reason: "identity" }, /could not match this deployment and checkout/],
    [{ reason: "worker" }, /reader did not complete successfully/],
    [{ reason: "worker-output" }, /reader returned an unusable result/],
    [{ reason: "busy" }, /previous read is still closing/],
    [{ reason: "cancelled" }, /check was cancelled/],
  ] as const) {
    const lost: PaContextSnapshot = { ...base, deployment: { ...base.deployment, stale: true, projectionAvailable: false, ticket: undefined,
      lastVerifiedTicket: base.deployment.ticket, lastVerificationFailure: { ...failure, ok: false, elapsedMs: 501, observedAt: base.updatedAt } } };
    for (const lines of [formatContextLines(lost), formatTicketLines(lost, state)]) {
      const text = lines.join("\n");
      assert.match(text, /Current ticket: unavailable/);
      assert.match(text, /Verification failed: .* \(2026-08-26T00:00:00\.000Z, 501 ms\)/);
      assert.match(text, explanation);
      assert.match(text, /Pi checks again automatically/);
      assert.doesNotMatch(text, /Current ticket: (PAP-145|none)|PRIOR BODY/);
    }
    assert.match(formatContextLines(lost).join("\n"), /last verified: PAP-145; stale/);
    assert.equal(formatCompactContext(lost).split(" • ")[0], "PA:d-test/builder/worker/PAP-145~");
  }
});

test("a recovered verified-none observation retains one historical failure and never borrows it across checkouts", async () => {
  const env = { PA_DEPLOYMENT_ID: "d-test", PA_TICKET_ID: "PAP-LAUNCH" };
  const input = { cwd: "/repo/pa-platform" };
  const dependencies = { env, gitLookup: async () => ({ available: false }) };
  const failed = await collectContext(managedSnapshot(), input, {
    ...dependencies, now: () => 42, deploymentLookup: async () => { throw new Error("PRIVATE EXCEPTION"); },
  });
  const none = await collectContext(failed, input, { ...dependencies, now: () => 100, deploymentLookup: async () => ({}) });
  assert.equal(none.deployment.lastVerificationFailure?.observedAt, 42);
  assert.match(formatCompactContext(none), /ticket:none/);
  const text = formatTicketLines(none, { status: "none" }).join("\n");
  assert.match(text, /Current ticket: none/);
  assert.match(text, /Last failed verification/);
  assert.doesNotMatch(text, /PRIVATE EXCEPTION|Pi checks again|Details withheld/);
  const elsewhere = await collectContext(none, { cwd: "/other" }, { ...dependencies, deploymentLookup: async () => ({}) });
  assert.equal(elsewhere.deployment.lastVerificationFailure, undefined);
});

test("withDeadline distinguishes timeout and successful completion", async () => {
  const timedOut = await withDeadline(async () => new Promise<string>(() => {}), 2);
  assert.deepEqual(timedOut, { ok: false, timedOut: true });
  const completed = await withDeadline(async () => "ok", 50);
  assert.deepEqual(completed, { ok: true, value: "ok", timedOut: false });
});

test("refresh limiter coalesces bursts to at most one refresh per 2,000 ms and disposes timers", async () => {
  assert.equal(CONTEXT_REFRESH_INTERVAL_MS, 2_000);
  let now = 0;
  let scheduled: (() => void) | undefined;
  let scheduledDelay: number | undefined;
  let cleared = 0;
  const fakeSetTimer = ((callback: () => void, delay?: number) => {
    scheduled = callback;
    scheduledDelay = delay;
    return 1 as unknown as NodeJS.Timeout;
  }) as typeof setTimeout;
  const fakeClearTimer = (() => { cleared++; }) as typeof clearTimeout;
  const limiter = new ContextRefreshLimiter(2_000, () => now, fakeSetTimer, fakeClearTimer);
  const runs: number[] = [];

  limiter.request(() => { runs.push(now); });
  limiter.request(() => { runs.push(now); });
  limiter.request(() => { runs.push(now); });
  assert.deepEqual(runs, [0]);
  assert.equal(scheduledDelay, 2_000);
  now = 2_000;
  scheduled?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(runs, [0, 2_000]);

  limiter.request(() => { runs.push(now); });
  assert.equal(scheduledDelay, 2_000);
  await limiter.dispose();
  assert.ok(cleared >= 1);
  now = 4_000;
  scheduled?.();
  assert.deepEqual(runs, [0, 2_000]);
});

test("refresh limiter stops new scheduling and awaits an active context refresh", async () => {
  const order: string[] = [];
  let release: (() => void) | undefined;
  const limiter = new ContextRefreshLimiter();
  limiter.request(async () => {
    order.push("refresh-start");
    await new Promise<void>((resolve) => { release = resolve; });
    order.push("refresh-settled");
  });

  const disposal = limiter.dispose().then(() => { order.push("disposed"); });
  limiter.request(() => { order.push("late-refresh"); });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["refresh-start"]);
  release?.();
  await disposal;
  assert.deepEqual(order, ["refresh-start", "refresh-settled", "disposed"]);
});

test("refresh limiter never overlaps and runs the latest coalesced request after settlement", async () => {
  let now = 0;
  let release: (() => void) | undefined;
  const order: string[] = [];
  const limiter = new ContextRefreshLimiter(CONTEXT_REFRESH_INTERVAL_MS, () => now);
  limiter.request(async () => {
    order.push("first-start");
    await new Promise<void>((resolve) => { release = resolve; });
    order.push("first-end");
  });
  now = CONTEXT_REFRESH_INTERVAL_MS;
  limiter.request(() => { order.push("superseded"); });
  limiter.request(() => { order.push("latest"); });
  assert.deepEqual(order, ["first-start"]);

  release?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["first-start", "first-end", "latest"]);
  await limiter.dispose();
});

test("Pi withholds copied context and distinguishes a delayed resume from a verified empty list", async () => {
  const events = new Map<string, (event: unknown, context: unknown) => unknown>();
  let toggle: ((args: string, context: unknown) => unknown) | undefined;
  let sidebar: ContextSidebarComponent | undefined;
  let release!: () => void;
  const delay = new Promise<void>(resolve => { release = resolve; });
  let reads = 0, mode = "copied";
  const frames: string[] = [];
  registerContextUiModuleWithOptions({
    on: ((name: string, handler: (event: unknown, context: unknown) => unknown) => events.set(name, handler)) as never,
    registerCommand: (_name, options) => { toggle = options.handler; },
  }, {
    columns: () => 220, limiter: new ContextRefreshLimiter(0),
    observe: async (_env, previous) => {
      if (mode === "copied" || (previous && mode === "lost")) throw Error();
      if (mode === "resume") await delay;
      const tasks = Array.from({ length: mode === "empty" ? 0 : 8 }, (_, i) => ({
        id: i + 1, text: "Work-" + (i + 1), order: i + 1, dependencies: [],
        status: i === 6 ? "in_progress" as const : i < 3 ? "completed" as const : "pending" as const,
      }));
      return { epoch: 1, view: { state: "current", revision: 1, token: "one",
        snapshot: { schemaVersion: 1, deploymentId: "d-aaa111", updatedAt: new Date().toISOString(), tasks, nextId: tasks.length + 1 } } };
    },
    collector: {
      env: { PA_TRACK_ONLY: "1", PA_TASK_SOCKET: "test", PA_DEPLOYMENT_ID: "d-aaa111", PA_TEAM: "private-team" },
      gitLookup: async () => ({ available: true, branch: "example" }),
      deploymentLookup: async () => { reads++; return { status: "running", ticket: "PAP-888", objective: "private-goal" }; },
    },
  });
  const context = { mode: "tui", hasUI: true, cwd: "/repo", sessionManager: { getBranch: () => [] },
    ui: { setStatus(_: string, text: string) { frames.push(text); }, notify() {},
      custom: async (factory: (tui: unknown, theme: unknown, keys: unknown, done: () => void) => ContextSidebarComponent,
        options: { onHandle: (handle: unknown) => void }) => {
        sidebar = factory({ requestRender() {} }, { fg: (_: string, text: string) => text, bold: (text: string) => text }, {}, () => {});
        options.onHandle({ setHidden() {}, focus() {}, unfocus() {}, hide() {} });
      },
    } };
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const hidden = () => assert.doesNotMatch([...frames, ...sidebar!.render(120)].join(" "),
    /d-aaa111|private-team|private-goal|PAP-888|No task added yet|Work-7/);
  try {
    events.get("session_start")!({}, context);
    await tick();
    toggle!("", context);
    await tick();
    assert.equal(reads, 0);
    hidden();
    mode = "lost";
    events.get("turn_end")!({}, context);
    await tick();
    assert.ok(reads > 0);
    hidden();
    mode = "resume";
    events.get("session_start")!({}, context);
    await tick();
    hidden();
    release();
    await tick();
    assert.match(frames.at(-1)!, /3\/8/);
    assert.match(frames.at(-1)!, /Work-7/);
    assert.match(sidebar!.render(120).join(" "), /PAP-888/);
    frames.length = 0;
    events.get("session_before_switch")!({}, context);
    hidden();
    mode = "empty";
    events.get("session_start")!({}, context);
    await tick();
    assert.match(frames.at(-1)!, /No task added yet/);
  } finally {
    release();
    await events.get("session_shutdown")!({}, context);
  }
});

test("Pi replaces an interrupted sidebar registry read after an owned Todo or tree change", async () => {
  for (const change of ["todo", "tree"]) {
    const events = new Map<string, (event: unknown, context: unknown) => unknown>();
    let toggle: ((args: string, context: unknown) => unknown) | undefined;
    let sidebar: ContextSidebarComponent | undefined;
    let release!: () => void;
    const delay = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    registerContextUiModuleWithOptions({
      on: ((name: string, handler: (event: unknown, context: unknown) => unknown) => events.set(name, handler)) as never,
      registerCommand: (_name, options) => { toggle = options.handler; },
    }, {
      limiter: new ContextRefreshLimiter(0),
      observe: async () => ({ epoch: 1, view: { state: "unavailable" } }),
      collector: {
        env: { PA_TRACK_ONLY: "1", PA_TASK_SOCKET: "unavailable", PA_DEPLOYMENT_ID: "d-detail", PA_TEAM: "builder" },
        gitLookup: async () => ({ available: true, branch: "example" }),
        deploymentLookup: async () => {
          const call = ++calls;
          if (call === 2) await delay;
          return { status: "running", ticket: call >= 3 ? "PAP-NEW" : "PAP-OLD" };
        },
      },
    });
    const context = { mode: "tui", hasUI: true, cwd: "/repo", sessionManager: { getBranch: () => [] },
      ui: { setStatus() {}, notify() {},
        custom: async (factory: (tui: unknown, theme: unknown, keys: unknown, done: () => void) => ContextSidebarComponent,
          options: { onHandle: (handle: unknown) => void }) => {
          sidebar = factory({ requestRender() {} }, { fg: (_: string, text: string) => text, bold: (text: string) => text }, {}, () => {});
          options.onHandle({ setHidden() {}, focus() {}, unfocus() {}, hide() {} });
        },
      } };
    const tick = () => new Promise(resolve => setImmediate(resolve));
    try {
      events.get("session_start")!({}, context);
      await tick();
      toggle!("", context);
      await tick();
      assert.equal(calls, 2);
      if (change === "todo") events.get("tool_result")!({ toolName: "todo" }, context);
      else {
        events.get("session_before_tree")!({}, context);
        events.get("session_tree")!({}, context);
      }
      release();
      await tick();
      await tick();
      assert.match(sidebar!.render(120).join("\n"), /Current ticket: PAP-NEW \(registry\)/);
    } finally {
      release();
      await events.get("session_shutdown")!({}, context);
    }
  }
});

test("Pi polls Git every 2 s, rechecks the registry on TTL/detail, and cleans up its timer", async () => {
  const events = new Map<string, (event: unknown, context: unknown) => unknown>();
  let command: ((args: string, context: unknown) => unknown) | undefined;
  let shutdownStep: ((event: unknown, context: unknown) => unknown) | undefined;
  let periodicCallback: (() => void) | undefined;
  let intervalDelay: number | undefined;
  let intervalCreates = 0;
  let intervalClears = 0;
  let intervalUnrefs = 0;
  let lookupCalls = 0, gitCalls = 0, now = 0;
  let thinking = "high" as "high" | "low";
  let projectedTicket = "PAP-OLD";
  let sidebar: ContextSidebarComponent | undefined;
  let sidebarRenders = 0;
  const statuses: Array<string | undefined> = [];
  const intervalHandle = { unref: () => { intervalUnrefs++; } } as unknown as ReturnType<typeof setInterval>;
  const fakeSetInterval = ((callback: () => void, delay: number) => {
    intervalCreates++;
    periodicCallback = callback;
    intervalDelay = delay;
    return intervalHandle;
  }) as unknown as typeof setInterval;
  const fakeClearInterval = ((handle: ReturnType<typeof setInterval>) => {
    assert.equal(handle, intervalHandle);
    intervalClears++;
  }) as typeof clearInterval;
  const lifecycle = {
    addShutdownStep(step: (event: unknown, context: unknown) => unknown) { shutdownStep = step; },
    async trackRegistryAccess<T>(access: () => T | Promise<T>): Promise<T> { return await access(); },
    async shutdown(): Promise<void> {},
  };

  registerContextUiModuleWithOptions({
    on: ((name: string, handler: (event: unknown, context: unknown) => unknown) => events.set(name, handler)) as never,
    registerCommand: (_name, options) => { command = options.handler; },
    getThinkingLevel: () => thinking,
  }, {
    lifecycle,
    limiter: new ContextRefreshLimiter(0),
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    collector: {
      env: { PA_DEPLOYMENT_ID: "d-idle", PA_TEAM: "requirements", PA_MODE: "analyze", PA_TICKET_ID: "PAP-LAUNCH", PA_PROVIDER: "deepseek", PA_MODEL: "deepseek-flash", PA_THINKING: "max" },
      now: () => now,
      gitLookup: async () => { gitCalls++; return { available: true, branch: `branch-${now}` }; },
      deploymentLookup: async () => {
        lookupCalls++;
        return { status: "running", ticket: projectedTicket };
      },
    },
  });

  const context = {
    mode: "tui",
    hasUI: true,
    cwd: "/repo",
    sessionManager: { getBranch: () => [] },
    ui: {
      setStatus: (_id: string, value: string | undefined) => statuses.push(value),
      notify() {},
      custom: async (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: () => void) => ContextSidebarComponent, options: { onHandle: (handle: unknown) => void }) => {
        sidebar = factory(
          { requestRender: () => { sidebarRenders++; } },
          { fg: (_color: string, text: string) => text, bold: (text: string) => text },
          {},
          () => {},
        );
        options.onHandle({ setHidden() {}, focus() {}, unfocus() {}, hide() {} });
      },
    },
  };

  events.get("session_start")?.({}, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(statuses.at(-1) ?? "", /PAP-OLD/);
  assert.equal(intervalDelay, CONTEXT_REFRESH_INTERVAL_MS);
  assert.equal(intervalCreates, 1);
  assert.equal(intervalUnrefs, 1);
  // PAP-456: Pi shows its own model, thinking level, path and branch; PA does not repeat them.
  assert.doesNotMatch(statuses.at(-1)!, /deepseek|think:|git:/);
  projectedTicket = "PAP-EXTERNAL";
  for (let i = 1; i < 30; i++) {
    now = i * CONTEXT_REFRESH_INTERVAL_MS;
    periodicCallback?.();
    await new Promise(resolve => setImmediate(resolve));
    assert.match(statuses.at(-1)!, i < 15 ? /PAP-OLD/ : /PAP-EXTERNAL/);
  }
  assert.equal(gitCalls, 30);
  assert.equal(lookupCalls, 2);
  thinking = "low";
  events.get("thinking_level_select")?.({ level: "low" }, context);
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotMatch(statuses.at(-1)!, /think:/);
  assert.equal(lookupCalls, 2);

  events.get("session_start")?.({ reason: "reload" }, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(intervalCreates, 2);
  assert.equal(intervalClears, 1, "session reload replaces rather than duplicates the owned timer");
  assert.equal(lookupCalls, 3, "session start forces a read within the TTL");
  projectedTicket = "PAP-DETAIL";
  command?.("", context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(lookupCalls, 4, "detail open forces one fresh registry read");
  assert.match(statuses.at(-1) ?? "", /PAP-DETAIL/);
  assert.match(sidebar?.render(120).join("\n") ?? "", /Current ticket: PAP-DETAIL \(registry\)/);
  assert.ok(sidebarRenders > 0);

  const callsBeforeCleanup = lookupCalls;
  await shutdownStep?.({ type: "session_shutdown", reason: "quit" }, context);
  assert.equal(intervalClears, 2);
  assert.equal(statuses.at(-1), undefined);
  projectedTicket = "PAP-AFTER-SHUTDOWN";
  periodicCallback?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(lookupCalls, callsBeforeCleanup);
  assert.doesNotMatch(statuses.filter((value): value is string => typeof value === "string").at(-1) ?? "", /PAP-AFTER-SHUTDOWN/);
});

test("Alt+I expanded rendering is width-safe at 40, 80, 119, 120, and 160 columns", () => {
  const snapshot = managedSnapshot();
  const compact = formatCompactContext(snapshot);
  assert.match(compact, /PA:d-test/);
  assert.match(compact, /openai-codex\/gpt-5.4/);
  assert.match(compact, /repo:pa-platform • cwd:\/repo\/pa-platform/);
  assert.match(compact, /git:feature\/PAP-145\*/);
  assert.match(compact, /todo:1\/2 #2:Context/);

  const theme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  };
  const component = new ContextSidebarComponent(
    { requestRender() {} } as never,
    theme as never,
    () => snapshot,
    () => {},
  );
  for (const width of [40, 80, 119, 120, 160]) {
    for (const line of component.render(width)) assert.ok(visibleWidth(line) <= width);
    component.invalidate();
  }
  assert.match(formatContextLines(snapshot).join("\n"), /Deployment status: running/);
  assert.match(formatContextLines(snapshot).join("\n"), /▶ #2 Context/);
});

test("Alt+I task rows retain all four lifecycle markers from the shared core mapping", () => {
  const snapshot = managedSnapshot();
  const statuses = ["pending", "in_progress", "completed", "cancelled"] as const;
  snapshot.todo = {
    tasks: statuses.map((status, index) => ({ id: index + 1, text: status, status, order: index + 1, dependencies: [] })),
    total: statuses.length,
    completed: 1,
    active: undefined,
  };
  const taskLines = formatContextLines(snapshot).filter((line) => /^.[ ]#\d+/.test(line));
  assert.deepEqual(taskLines.map(line => line.split(" · ")[0]), statuses.map((status, index) => `${deploymentTaskStatusMarker(status)} #${index + 1} ${status}`));
  assert.deepEqual(taskLines, [
    "○ #1 pending",
    "▶ #2 in_progress · running unavailable",
    "✓ #3 completed · actual unavailable",
    "− #4 cancelled · cancelled · actual unavailable",
  ]);
});

test("ticket command attaches and explicitly confirms replacement using the exact projected ticket", async () => {
  let command: ((args: string, context: unknown) => unknown) | undefined;
  let projectedTicket: string | undefined;
  const inputs: AssociateDeploymentTicketInput[] = [];
  const inputTitles: string[] = [];
  const confirmations: Array<[string, string]> = [];
  const notifications: Array<[string, string | undefined]> = [];
  registerContextUiModuleWithOptions({
    registerCommand: (_name, options) => { command = options.handler; },
  }, {
    limiter: new ContextRefreshLimiter(0),
    collector: {
      env: { PA_DEPLOYMENT_ID: "d-ticket", PA_TEAM: "requirements", PA_MODE: "analyze" },
      gitLookup: async () => ({ available: false }),
      deploymentLookup: async () => ({ status: "running", ticket: projectedTicket }),
    },
    associateTicket: (input) => {
      inputs.push(input);
      const previousTicketId = projectedTicket ?? null;
      projectedTicket = input.ticketId;
      return {
        deploymentId: input.deploymentId,
        previousTicketId,
        requestedTicketId: input.ticketId,
        currentTicketId: input.ticketId,
        actor: input.actor.trim(),
        reason: input.reason.trim(),
        writeOccurred: previousTicketId !== input.ticketId,
      };
    },
  });
  const reasons = ["  ticket established  ", "replace after review"];
  const context = {
    mode: "tui",
    hasUI: true,
    cwd: "/repo",
    sessionManager: { getBranch: () => [] },
    ui: {
      input: async (title: string) => { inputTitles.push(title); return reasons.shift(); },
      confirm: async (title: string, message: string) => { confirmations.push([title, message]); return true; },
      notify: (message: string, level?: string) => { notifications.push([message, level]); },
      setStatus() {},
    },
  };

  await command?.("ticket PAP-001", context);
  assert.equal(inputs[0]?.expectedTicketId, null);
  assert.equal(inputs[0]?.actor, "requirements/analyze");
  assert.equal(inputs[0]?.reason, "  ticket established  ");
  assert.match(inputTitles[0] ?? "", /Current: none\nTarget: PAP-001/);
  assert.equal(confirmations.length, 0, "ticketless attach does not require replacement confirmation");

  await command?.("ticket PAP-002", context);
  assert.equal(inputs[1]?.expectedTicketId, "PAP-001");
  assert.match(inputTitles[1] ?? "", /Current: PAP-001\nTarget: PAP-002/);
  assert.match(confirmations[0]?.[1] ?? "", /Current: PAP-001\nTarget: PAP-002/);
  assert.match(notifications.at(-1)?.[0] ?? "", /PA current ticket: PAP-002 .*association written/);
});

test("fixed-ticket Context publishes a footer and does not offer reassociation", async () => {
  let command: ((args: string, context: unknown) => unknown) | undefined;
  const hooks = new Map<string, (event: unknown, context: unknown) => unknown>();
  const status: Array<string | undefined> = [], notices: string[] = [];
  registerContextUiModuleWithOptions({ registerCommand: (_name, options) => { command = options.handler; },
    on(event: string, handler: (event: unknown, context: unknown) => unknown) { hooks.set(event, handler); } }, {
    fixedTicket: true, limiter: new ContextRefreshLimiter(0),
    collector: { env: { PA_DEPLOYMENT_ID: "d-abc123", PA_TEAM: "builder", PA_MODE: "manager", PA_TICKET_ID: "PAP-1" },
      gitLookup: async () => ({ available: false }), deploymentLookup: async () => ({ status: "running", ticket: "PAP-1" }) },
    associateTicket: () => assert.fail("Manager's fixed ticket cannot change through Context"),
  });
  const context = { mode: "tui", hasUI: true, cwd: "/repo", sessionManager: { getBranch: () => [] }, ui: {
    setStatus: (_name: string, text?: string) => status.push(text), input: () => assert.fail("Manager has no reassociation prompt"),
    notify: (text: string) => notices.push(text),
  } };
  try {
    hooks.get("session_start")!({}, context);
    assert.match(status[0]!, /^builder\/manager · d-abc123/);
    await command?.("ticket PAP-2", context);
    assert.match(notices[0]!, /keeps the ticket selected at launch/);
  } finally { await hooks.get("session_shutdown")!({}, context); }
  assert.equal(status.at(-1), undefined);
});

test("ticket command reports the verification blocker without prompting or writing", async () => {
  let command: ((args: string, context: unknown) => unknown) | undefined;
  const notifications: Array<[string, string]> = [];
  registerContextUiModuleWithOptions({ registerCommand: (_name, options) => { command = options.handler; } }, {
    collector: { env: { PA_DEPLOYMENT_ID: "d-ticket", PA_TICKET_ID: "PAP-LAUNCH" }, deadlineMs: 1,
      gitLookup: async () => ({ available: false }), deploymentLookup: async () => new Promise(() => {}) },
    associateTicket: () => { assert.fail("unverified ticket must not write"); },
  });
  await command?.("ticket PAP-NEW", { mode: "tui", hasUI: true, cwd: "/repo", ui: {
    setStatus() {}, input: () => assert.fail("unverified ticket must not prompt"),
    notify: (text: string, level: string) => notifications.push([text, level]),
  } });
  const [text, level] = notifications[0]!;
  assert.equal(level, "warning");
  assert.match(text, /^Ticket association not started/);
  for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) {
    assert.equal(text.split("\n").filter(line => line.startsWith(`${label}:`)).length, 1);
  }
  assert.match(text, /Reason: The check ran out of time/);
  assert.match(text, /Impact: read-only\. Actor: operator\. New approval: not required\. Prerequisite: Pi TUI/);
  assert.match(text, /checks verification again/);
  assert.doesNotMatch(text, /PAP-LAUNCH|PAP-NEW/);
  assert.ok(text.length <= 2000);
});

test("ticket command cancellation, prompt close, and non-TUI use perform no association", async () => {
  let command: ((args: string, context: unknown) => unknown) | undefined;
  let associationCalls = 0;
  const notifications: string[] = [];
  let reason: string | undefined;
  registerContextUiModuleWithOptions({
    registerCommand: (_name, options) => { command = options.handler; },
  }, {
    limiter: new ContextRefreshLimiter(0),
    collector: {
      env: { PA_DEPLOYMENT_ID: "d-ticket", PA_TEAM: "requirements", PA_MODE: "analyze", PA_TICKET_ID: "PAP-LAUNCH" },
      gitLookup: async () => ({ available: false }),
      deploymentLookup: async () => ({ status: "running", ticket: "PAP-CURRENT" }),
    },
    associateTicket: (input) => {
      associationCalls += 1;
      return { deploymentId: input.deploymentId, previousTicketId: "PAP-CURRENT", requestedTicketId: input.ticketId, currentTicketId: input.ticketId, actor: input.actor, reason: input.reason, writeOccurred: true };
    },
  });
  const context = {
    mode: "tui",
    hasUI: true,
    cwd: "/repo",
    sessionManager: { getBranch: () => [] },
    ui: {
      input: async () => reason,
      confirm: async () => false,
      notify: (message: string) => { notifications.push(message); },
      setStatus() {},
    },
  };

  await command?.("ticket PAP-NEW", context);
  reason = "   ";
  await command?.("ticket PAP-NEW", context);
  reason = "replacement declined";
  await command?.("ticket PAP-NEW", context);
  await command?.("ticket PAP-NEW", { ...context, mode: "print", hasUI: false });
  assert.equal(associationCalls, 0);
  assert.ok(notifications.some((message) => /cancelled; no changes were written/.test(message)));
  assert.ok(notifications.some((message) => /requires a non-empty reason/.test(message)));
  assert.equal(notifications.at(-1), "PA ticket interaction is unavailable outside TUI mode.");
});

test("command and Alt+I toggle the same initially hidden responsive right overlay", async () => {
  const events = new Map<string, (event: unknown, context: unknown) => unknown>();
  let command: ((args: string, context: unknown) => unknown) | undefined;
  let shortcut: ((context: unknown) => unknown) | undefined;
  const hidden: boolean[] = [];
  let focused = 0;
  let unfocused = 0;
  let hiddenPermanently = 0;
  let overlayOptions: OverlayOptions | undefined;
  const statuses: Array<string | undefined> = [];

  registerContextUiModuleWithOptions({
    on: ((name: string, handler: (event: unknown, context: unknown) => unknown) => events.set(name, handler)) as never,
    registerCommand: (_name, options) => { command = options.handler; },
    registerShortcut: (_key, options) => { shortcut = options.handler; },
  }, {
    collector: {
      env: {},
      gitLookup: async () => ({ available: false }),
      deploymentLookup: async () => undefined,
    },
  });

  const context = {
    mode: "tui",
    hasUI: true,
    cwd: "/repo/demo",
    model: { provider: "anthropic", id: "claude" },
    sessionManager: { getBranch: () => [] },
    ui: {
      setStatus: (_id: string, value: string | undefined) => statuses.push(value),
      notify() {},
      custom: async (_factory: unknown, options: { overlayOptions: typeof overlayOptions; onHandle: (handle: unknown) => void }) => {
        overlayOptions = options.overlayOptions;
        options.onHandle({
          setHidden: (value: boolean) => hidden.push(value),
          focus: () => { focused++; },
          unfocus: () => { unfocused++; },
          hide: () => { hiddenPermanently++; },
        });
      },
    },
  };

  events.get("session_start")?.({}, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(statuses.at(-1)?.startsWith("PA unavailable"));
  assert.equal(hidden.length, 0); // initially hidden: overlay has not been created

  command?.("", context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(overlayOptions?.width, readerContextOverlayOptions().width);
  assert.equal(overlayOptions?.anchor, "top-right");
  assert.equal(overlayOptions?.width, "68%");
  assert.equal(overlayOptions?.minWidth, 42);
  assert.equal(overlayOptions?.maxHeight, "90%");
  assert.deepEqual(overlayOptions?.margin, { right: 1 });
  for (const width of [40, 80, 99]) assert.equal(overlayOptions?.visible?.(width, 40), false);
  for (const width of [100, 119, 120, 160]) assert.equal(overlayOptions?.visible?.(width, 40), true);
  assert.ok(statuses.at(-1)?.startsWith("PA unavailable"), "narrow terminals retain the compact status fallback");
  assert.equal(focused, 1);

  shortcut?.(context);
  assert.deepEqual(hidden, [true]);
  assert.equal(unfocused, 1);
  command?.("", context);
  assert.deepEqual(hidden, [true, false]);
  assert.equal(focused, 2);

  events.get("session_shutdown")?.({}, context);
  assert.equal(statuses.at(-1), undefined);
  assert.equal(hiddenPermanently, 0, "custom overlays are completed through done, not raw handle.hide");
});

test("local native readback publishes before notice and an older idle observation cannot rewind it", async () => {
  const events = new Map<string, (event: unknown, context: unknown) => unknown>();
  let command: ((args: string, context: unknown) => unknown) | undefined;
  let idle: (() => void) | undefined;
  let reason: ((value: string) => void) | undefined;
  let release: ((value: { ticket: string; project: string }) => void) | undefined;
  let delay = false;
  const trace: string[] = [];
  registerContextUiModuleWithOptions({
    on: ((name: string, handler: (event: unknown, context: unknown) => unknown) => events.set(name, handler)) as never,
    registerCommand: (_name, options) => { command = options.handler; },
  }, {
    limiter: new ContextRefreshLimiter(0),
    setInterval: ((callback: () => void) => { idle = callback; return { unref() {} }; }) as never,
    clearInterval: (() => {}) as never,
    collector: { env: { PA_DEPLOYMENT_ID: "d-race" }, gitLookup: async () => ({ available: false }),
      deploymentLookup: async () => delay ? await new Promise(resolve => { release = resolve; }) : { ticket: "EX-001", project: "example" } },
    associateTicket: input => ({ deploymentId: input.deploymentId, previousTicketId: "EX-001", requestedTicketId: input.ticketId, currentTicketId: input.ticketId, actor: input.actor, reason: input.reason, writeOccurred: true }),
  });
  const context = { mode: "tui", hasUI: true, cwd: "/repo", sessionManager: { getBranch: () => [] }, ui: {
    setStatus: (_: string, value?: string) => trace.push(`status:${value}`), notify: (value: string) => trace.push(`notice:${value}`),
    input: async () => await new Promise<string>(resolve => { reason = resolve; }), confirm: async () => true,
  } };
  events.get("session_start")?.({}, context); await new Promise(resolve => setImmediate(resolve));
  const association = command?.("ticket EX-002", context); await new Promise(resolve => setImmediate(resolve));
  delay = true; idle?.(); await new Promise(resolve => setImmediate(resolve));
  reason?.("synthetic race"); await association;
  const statusIndex = trace.findIndex(line => line.startsWith("status:") && line.includes("EX-002"));
  const noticeIndex = trace.findIndex(line => line.startsWith("notice:") && line.includes("EX-002"));
  assert.ok(statusIndex >= 0 && noticeIndex > statusIndex);
  release?.({ ticket: "EX-001", project: "example" }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(trace.filter(line => line.startsWith("status:")).at(-1)?.includes("EX-002"), true);
  await events.get("session_shutdown")?.({}, context);
  assert.equal(trace.at(-1), "status:undefined");
});

test("compact task timing follows the active child and suppresses stale clocks", () => {
  const snapshot = managedSnapshot();
  const active = { id: 3, order: 2, parentId: 1, dependencies: [], status: "in_progress" as const,
    text: "Check recovery", startedAt: new Date(snapshot.updatedAt - 300_000).toISOString(), estimateSeconds: 480 };
  snapshot.todo = { total: 2, completed: 0, active, tasks: [
    { id: 1, order: 1, dependencies: [], text: "Root", status: "pending", estimateSeconds: 1800 }, active,
  ] };
  assert.match(formatCompactContext(snapshot), /todo:0\/2 #1 › #3 Check recovery · 5m \/ est 8m/);
  snapshot.updatedAt += 60000;
  assert.match(formatCompactContext(snapshot), /6m \/ est 8m/);
  snapshot.deployment.stale = true;
  assert.doesNotMatch(formatCompactContext(snapshot), /Check recovery|6m/);
});
