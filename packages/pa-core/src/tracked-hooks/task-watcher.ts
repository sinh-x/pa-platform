import { claudeTasksToken, emptyClaudeTasks, mergeClaudeTasks, savedClaudeTasks, writeClaudeTasks,
  type LookTime, type NativeTaskList, type NativeTaskLook, type SavedClaudeTasks } from "../deploy/claude-task-list.js";
import type { JournalView } from "../deploy/task-journal.js";

const LOOK_MS = 1_000;
const RENEW_MS = 5_000;
const LAST_LOOK_MS = 1_000;

/**
 * Looks at Claude Code's own list for one launch and saves what it sees. Only
 * one look runs at a time. A failed look or save is left for the next one and
 * never reaches the session.
 */
export function watchTasks(launch: { deploymentId: string; deployDir: string; generation: string }, list: NativeTaskList,
  clock: { now(): number; steady(): number } = { now: Date.now, steady: () => performance.now() }) {
  const moment = (start = clock.now()): LookTime => ({ start, end: clock.now(), steady: clock.steady() });
  let state = emptyClaudeTasks(moment());
  let saved: SavedClaudeTasks | undefined, token = "", savedSteady = 0, revision = 0;
  let selected = 0, looking = false, closed = false;

  function save(always: boolean) {
    const next = savedClaudeTasks(launch.deploymentId, launch.generation, state);
    const nextToken = claudeTasksToken(next);
    if (!always && nextToken === token && state.look.steady - savedSteady < RENEW_MS) return;
    writeClaudeTasks(launch.deployDir, next);
    if (nextToken !== token) revision++;
    saved = next;
    token = nextToken;
    savedSteady = state.look.steady;
  }
  /** One step without a wait, so an older look can never save after a newer one. */
  function accept(look: NativeTaskLook, start: number, last: boolean) {
    // Before the first task a missing folder is normal. Later it proves nothing about the tasks.
    if (look.state === "unreadable" || (look.state === "missing" && state.tasks.length)) return;
    state = mergeClaudeTasks(state, look.state === "list" ? look.rows : [], moment(start));
    save(last);
  }
  async function look(last = false) {
    const number = ++selected, start = clock.now();
    try {
      const seen = await list();
      if (number === selected) accept(seen, start, last);
    } catch { /* The last good list stays. */ }
  }
  try { save(true); } catch { /* The next look saves. */ }
  const timer = setInterval(() => {
    if (looking) return;
    looking = true;
    void look().finally(() => { looking = false; });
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
      return saved.state === "waiting" ? { state: "absent" } : { state: "current", revision, token, snapshot: saved.snapshot };
    },
    /** After the runtime ended: replace a running look by a last one. Nothing is saved later. */
    async finish() {
      if (closed) return;
      close();
      let limit: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([look(true), new Promise<void>(resolve => { limit = setTimeout(resolve, LAST_LOOK_MS); })]);
      clearTimeout(limit);
      selected++;
      // Without a last look the file still names the time of the last good one.
      if (saved?.lookedAt !== new Date(state.look.end).toISOString()) {
        try { save(true); } catch { /* The earlier save stays. */ }
      }
    },
    close,
  };
}
