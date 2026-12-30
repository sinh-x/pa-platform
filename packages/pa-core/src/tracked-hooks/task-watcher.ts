import { claudeTasksToken, emptyClaudeTasks, mergeClaudeTasks, savedClaudeTasks, writeClaudeTasks,
  type LookTime, type NativeTaskList, type NativeTaskLook, type SavedClaudeTasks } from "../deploy/claude-task-list.js";
import type { JournalView } from "../deploy/task-journal.js";

const LOOK_MS = 1_000;
const RENEW_MS = 5_000;
const LAST_LOOK_MS = 1_000;
const UNREADABLE_MS = 5_000;

/** Claude Code created this task, and no look has shown it yet. */
interface Report {
  task: number;
  steady: number;
  /** PA already knew the number, so it belongs to another list. */
  known: boolean;
  /** The last good look before the report. */
  since: number;
}

/**
 * Looks at Claude Code's own list for one launch and saves what it sees. Only
 * one look runs at a time. A failed look or save is left for the next one and
 * never reaches the session. The list is not readable for one of two reasons,
 * which end separately: no look succeeds, or a reported task is not in the list.
 */
export function watchTasks(launch: { deploymentId: string; deployDir: string; generation: string }, list: NativeTaskList,
  clock: { now(): number; steady(): number } = { now: Date.now, steady: () => performance.now() }) {
  const moment = (start = clock.now()): LookTime => ({ start, end: clock.now(), steady: clock.steady() });
  let state = emptyClaudeTasks(moment());
  let saved: SavedClaudeTasks | undefined, token = "", savedSteady = 0, revision = 0;
  let selected = 0, looking = false, again = false, closed = false;
  let reports: Report[] = [];
  const deleted = new Set<number>();
  /** Claude Code never uses a number twice in one list. What PA knew five seconds before a report decides. */
  let highest: { steady: number; id: number }[] = [{ steady: -Infinity, id: 0 }];

  function save(always: boolean, unreadableSince?: number, end = false) {
    const next = savedClaudeTasks(launch.deploymentId, launch.generation, state, unreadableSince, end);
    const nextToken = claudeTasksToken(next);
    if (!always && nextToken === token && state.look.steady - savedSteady < RENEW_MS) return;
    writeClaudeTasks(launch.deployDir, next);
    if (nextToken !== token) revision++;
    saved = next;
    token = nextToken;
    savedSteady = state.look.steady;
  }
  /** One step without a wait, so an older look can never save after a newer one. */
  function accept(look: NativeTaskLook, start: number): boolean {
    // Before the first task a missing folder is normal. Later it proves nothing about the tasks.
    if (look.state === "unreadable" || (look.state === "missing" && state.tasks.length)) return false;
    // A number that comes back is another task. The deletion of the earlier one says nothing about it.
    if (look.state === "list") for (const { id } of look.rows) if (state.tracks.get(id)?.gone) deleted.delete(id);
    state = mergeClaudeTasks(state, look.state === "list" ? look.rows : [], moment(start), deleted);
    const id = Math.max(state.nextId - 1, look.state === "list" ? look.highest ?? 0 : 0);
    if (id > highest.at(-1)!.id) highest.push({ steady: state.look.steady, id });
    settle();
    return true;
  }
  /** A found task shows that this is the right list again, also for the reports before it. */
  function settle() {
    const found = reports.map(report => !report.known && report.task <= highest.at(-1)!.id).lastIndexOf(true);
    reports = reports.slice(found + 1);
  }
  /** Save what is true now. At the end nothing later can explain a missing task. */
  function review(end = false, good = true) {
    const now = clock.steady();
    const report = reports.find(item => end || now - item.steady >= UNREADABLE_MS);
    const failed = now - state.look.steady >= UNREADABLE_MS || (end && !good && !state.tasks.length);
    const since = report?.since ?? (failed ? state.look.end : undefined);
    // Without a good last look PA cannot say how the list ended.
    try { save(end, since, end && (good || since !== undefined)); } catch { /* The earlier save stays, and the next look saves. */ }
  }
  /** True for a good look that nothing replaced meanwhile. */
  async function look(): Promise<boolean> {
    const number = ++selected, start = clock.now();
    try {
      const seen = await list();
      return number === selected && accept(seen, start);
    } catch { return false; /* The last good list stays. */ }
  }
  async function run() {
    if (looking) { again = true; return; }
    looking = true;
    do {
      again = false;
      await look();
      if (!closed) review();
    } while (again && !closed);
    looking = false;
  }
  try { save(true); } catch { /* The next look saves. */ }
  const timer = setInterval(() => {
    if (looking) review(); else void run();
  }, LOOK_MS);
  timer.unref();
  function close() {
    closed = true;
    selected++;
    clearInterval(timer);
  }
  return {
    view(): JournalView {
      if (!saved) return { state: "unavailable" };
      if (saved.state === "unreadable" && !saved.snapshot.tasks.length) return { state: "unavailable" };
      return saved.state === "waiting" ? { state: "absent" } : { state: "current", revision, token, snapshot: saved.snapshot };
    },
    /** Claude Code accepted a change of this task. */
    report(task: number, change: "new" | "changed" | "deleted") {
      if (closed) return;
      const now = clock.steady();
      if (change === "new") {
        while (highest.length > 1 && highest[1]!.steady <= now - UNREADABLE_MS) highest.shift();
        reports.push({ task, steady: now, known: task <= highest[0]!.id, since: state.look.end });
        settle();
      } else if (change === "deleted") {
        // A task of another list says nothing about the task with this number here.
        if (reports.some(report => report.task === task)) reports = reports.filter(report => report.known || report.task !== task);
        else deleted.add(task);
      }
      void run();
    },
    /** After the runtime ended: replace a running look by a last one. Nothing is saved later. */
    async finish() {
      if (closed) return;
      close();
      let limit: ReturnType<typeof setTimeout> | undefined;
      const good = await Promise.race([look(), new Promise<false>(resolve => { limit = setTimeout(() => resolve(false), LAST_LOOK_MS); })]);
      clearTimeout(limit);
      selected++;
      // Without a last look the file still names the time of the last good one.
      review(true, good);
    },
    close,
  };
}
