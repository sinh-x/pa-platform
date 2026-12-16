import { randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { getDeploymentDir, getRegistryDbPath } from "../paths.js";
import type { observeContextDeployment } from "../context-reader.js";

export const CONTEXT_REGISTRY_TTL_MS = 30_000;
export const CONTEXT_STARTED_AT_ENV = "PA_CONTEXT_STARTED_AT";
const LIMIT = 16 * 1024;
const FILE = "context-cache.json";
export type VerifiedDisplayProjection = ReturnType<typeof observeContextDeployment>;
export interface DisplayCacheRecord {
  readAt: number;
  attemptedAt: number;
  projection: VerifiedDisplayProjection;
  refreshRequested?: true;
}

/** Display-only state for the current launch. Never open a path supplied by a
 * status payload, nor initialize a missing deployment directory. */
export function openDisplayCache(id: string, env: NodeJS.ProcessEnv) {
  if (id !== env.PA_DEPLOYMENT_ID || !/^d-[a-zA-Z0-9_-]{1,120}$/.test(id)) return;
  const dir = getDeploymentDir(id);
  if (env.PA_DEPLOYMENT_DIR !== undefined && env.PA_DEPLOYMENT_DIR !== dir) return;
  const directoryKey = () => {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || realpathSync(dir) !== dir || (stat.mode & 0o022) || stat.uid !== process.getuid?.()) throw new Error();
    return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
  };
  let directory: string;
  try { directory = directoryKey(); } catch { return; }
  const registry = getRegistryDbPath();
  const file = join(dir, FILE);
  const matchesLaunch = ({ startedAt, location }: VerifiedDisplayProjection) =>
    (!env[CONTEXT_STARTED_AT_ENV] || startedAt === env[CONTEXT_STARTED_AT_ENV])
    && (!env.PA_REPO_ROOT || location.root === env.PA_REPO_ROOT)
    && (!env.PA_WORKTREE_ROOT || location.cwd === env.PA_WORKTREE_ROOT)
    && (!env.PA_TEAM || location.team === env.PA_TEAM)
    && (!env.PA_MODE || location.mode === env.PA_MODE);

  function read(now: number): DisplayCacheRecord | undefined {
    try {
      if (directoryKey() !== directory) return;
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.() || stat.size > LIMIT) return;
        const buffer = Buffer.allocUnsafe(stat.size + 1);
        let offset = 0;
        while (offset < buffer.length) {
          const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
          if (!count) break;
          offset += count;
        }
        if (offset !== stat.size) return;
        const data = JSON.parse(buffer.toString("utf8", 0, offset));
        const { projection, readAt, attemptedAt, refreshRequested } = data;
        if (data.version !== 1 || data.id !== id || data.directory !== directory || data.registry !== registry
          || !Number.isSafeInteger(readAt) || !Number.isSafeInteger(attemptedAt) || readAt <= 0 || attemptedAt < readAt || attemptedAt > now
          || (refreshRequested !== undefined && refreshRequested !== true) || !validProjection(projection) || !matchesLaunch(projection)) return;
        return { projection, readAt, attemptedAt, refreshRequested };
      } finally { closeSync(fd); }
    } catch { return; }
  }

  function reap(): void {
    // Only remove our own naming pattern and only when its writer no longer
    // exists. Concurrent status-line renders must not unlink each other's writes.
    try {
      if (directoryKey() !== directory) return;
      for (const name of readdirSync(dir)) {
        const match = /^\.context-cache\.(\d+)\.[a-f0-9-]{36}\.tmp$/.exec(name);
        const pid = Number(match?.[1]);
        if (!Number.isSafeInteger(pid) || pid <= 0) continue;
        try { process.kill(pid, 0); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") {
            try { unlinkSync(join(dir, name)); } catch { /* already gone */ }
          }
        }
      }
    } catch { /* cleanup is best effort */ }
  }

  function write(record: DisplayCacheRecord): void {
    let temporary: string | undefined;
    try {
      if (directoryKey() !== directory || !matchesLaunch(record.projection)) return;
      let data = JSON.stringify({ version: 1, id, directory, registry, ...record });
      if (Buffer.byteLength(data) > LIMIT) {
        const objective = record.projection.objective;
        data = JSON.stringify({ version: 1, id, directory, registry, ...record,
          projection: { ...record.projection, objective: objective && `${objective.slice(0, 1024)}\n[truncated]` } });
      }
      if (Buffer.byteLength(data) > LIMIT) return;
      const path = join(dir, `.context-cache.${process.pid}.${randomUUID()}.tmp`);
      const fd = openSync(path, "wx", 0o600);
      temporary = path;
      try { fchmodSync(fd, 0o600); writeFileSync(fd, data); } finally { closeSync(fd); }
      const previous = read(Date.now());
      if (directoryKey() !== directory || (previous && (previous.readAt > record.readAt || previous.attemptedAt > record.attemptedAt))) return;
      renameSync(temporary, file);
      temporary = undefined;
    } catch { /* a display cache cannot fail the session */ }
    finally { if (temporary) { try { unlinkSync(temporary); } catch { /* reaped later */ } } }
  }
  return { read, write, reap, matchesLaunch };
}

/** An association owner can request the next compact read without publishing
 * ticket data into the cache or discarding its last-known-good observation. */
export function requestDisplayCacheRefresh(id: string, env: NodeJS.ProcessEnv): void {
  const cache = openDisplayCache(id, env);
  const now = Date.now();
  const previous = cache?.read(now);
  if (previous) cache?.write({ ...previous, attemptedAt: now, refreshRequested: true });
}

function validProjection(p: unknown): p is VerifiedDisplayProjection {
  if (!p || typeof p !== "object" || Array.isArray(p)) return false;
  const { startedAt, status, project, ticket, objective, location } = p as VerifiedDisplayProjection;
  return typeof startedAt === "string" && Number.isFinite(Date.parse(startedAt)) && typeof status === "string" && status.length > 0
    && typeof project === "string" && project.length > 0 && (ticket === undefined || typeof ticket === "string" && ticket.length > 0)
    && (objective === undefined || typeof objective === "string")
    && !!location && typeof location.cwd === "string" && isAbsolute(location.cwd) && typeof location.root === "string" && isAbsolute(location.root)
    && typeof location.team === "string" && location.team.length > 0
    && [location.runtime, location.mode, location.provider, location.model, location.launchTicket].every(value => value === undefined || typeof value === "string");
}
