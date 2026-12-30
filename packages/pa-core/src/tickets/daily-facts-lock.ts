import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { constants as os } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TICKET_TRANSACTION_MUTEX_FILE } from "./store.js";

const require = createRequire(import.meta.url);
const writerOpportunityMs = 100;
const sharedLimitMs = 2300;

export class CompactTicketSnapshotError extends Error {
  constructor(readonly reason: "busy" | "conflict", options?: ErrorOptions) {
    super(reason, options);
  }
}

function identity(stat: { dev: bigint; ino: bigint; mode: bigint; uid: bigint; nlink: bigint }) {
  return [stat.dev, stat.ino, stat.mode, stat.uid, stat.nlink].join(":");
}

function assertEmpty(root: string) {
  const directory = opendirSync(root);
  try {
    if (directory.readSync()) throw Error("ticket-mutex-missing");
  } finally {
    directory.closeSync();
  }
}

/** Existing-only, bounded acquisition. Readers take one bounded snapshot, then
 * release before projection and publication. Never create or chmod the writer's lock. */
export async function withCompactTicketSnapshot<T>(root: string, read: (empty: boolean, deadline: number) => T): Promise<T> {
  const until = performance.now() + 2_500;
  for (;;) {
    try { return await snapshotOnce(root, read); }
    catch (error) {
      // Retry only before taking the observation cutoff and reading data.
      if (!(error instanceof CompactTicketSnapshotError) || error.reason !== "busy") throw error;
      const remaining = until - performance.now();
      if (remaining <= 0) throw error;
      await delay(Math.min(50, remaining));
    }
  }
}

async function snapshotOnce<T>(root: string, read: (empty: boolean, deadline: number) => T): Promise<T> {
  if (resolve(root) !== root || realpathSync(root) !== root) throw Error("ticket-root-unsafe");
  const before = lstatSync(root, { bigint: true });
  if (!before.isDirectory() || Number(before.uid) !== process.getuid?.() || (before.mode & 0o022n))
    throw Error("ticket-root-unsafe");
  const path = join(root, TICKET_TRANSACTION_MUTEX_FILE);
  const checkRoot = () => {
    const current = lstatSync(root, { bigint: true });
    if (realpathSync(root) !== root || identity(current) !== identity(before)) throw Error("ticket-root-changed");
    return current;
  };
  const lock = require("../../dist/daily-facts.node") as {
    lockDirectory(fd: number, exclusive: boolean): void;
    lockTicketReader(fd: number): void;
  };
  const gate = openSync(root, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  let acquired = false;
  function acquire(lockNow: () => void) {
    try { lockNow(); }
    catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.errno === os.errno.EWOULDBLOCK)
        throw new CompactTicketSnapshotError("busy", { cause });
      throw cause;
    }
  }
  try {
    acquire(() => lock.lockDirectory(gate, true));
    if (identity(fstatSync(gate, { bigint: true })) !== identity(checkRoot())) throw Error("ticket-root-changed");
    if (!lstatSync(path, { throwIfNoEntry: false })) {
      assertEmpty(root);
      const result = read(true, performance.now() + sharedLimitMs);
      const after = checkRoot();
      assertEmpty(root);
      if (before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw Error("ticket-root-changed");
      return result;
    }

    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const expected = identity(fstatSync(fd, { bigint: true }));
      const check = () => {
        checkRoot();
        if (identity(lstatSync(path, { bigint: true })) !== expected) throw Error("ticket-mutex-changed");
      };
      check();
      acquire(() => lock.lockTicketReader(fd));
      acquired = true;
      const deadline = performance.now() + sharedLimitMs;
      check();
      const directory = opendirSync(root);
      let empty = true;
      try {
        for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
          if (entry.name !== TICKET_TRANSACTION_MUTEX_FILE) { empty = false; break; }
        }
      } finally {
        directory.closeSync();
      }
      try {
        const result = read(empty, deadline);
        if (performance.now() >= deadline) throw Error("ticket-read-deadline");
        return result;
      } finally { check(); }
    } finally {
      closeSync(fd);
    }
  } catch (cause) {
    if (cause instanceof CompactTicketSnapshotError) throw cause;
    throw new CompactTicketSnapshotError("conflict", { cause });
  } finally {
    if (acquired) await delay(writerOpportunityMs);
    closeSync(gate);
  }
}
