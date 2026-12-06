import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";

interface DirectoryIdentity {
  readonly device: bigint;
  readonly inode: bigint;
}

/** Internal input for the future custody owner, never derived from a worker request.
 * P0 supports one whole, top-level directory. The owner must hold its exclusive
 * write scope and fence ancestor renames, alias/mount changes, and other writers
 * for the entire call. Descriptor checks do not acquire or replace that custody. */
export interface HeldImplementScope {
  readonly worktree: DirectoryIdentity & { readonly path: string };
  readonly directory: DirectoryIdentity & { readonly name: string };
}

export class ImplementEffectDenied extends Error {
  constructor(readonly code: "operation" | "worktree" | "scope" | "entry" | "platform") {
    super(`Implement effect denied: ${code}`);
  }
}

function deny(code: ImplementEffectDenied["code"]): never {
  throw new ImplementEffectDenied(code);
}

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fdPath = (fd: number) => `/proc/self/fd/${fd}`;

// One ordinary directory entry, not a path or option. Dot-prefixed names
// (including Git metadata and this executor's private temporaries) are excluded.
function entryName(value: unknown, code: "operation" | "scope"): string {
  if (typeof value !== "string" || value.trim() !== value || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(value)) deny(code);
  return value;
}

function matchesIdentity(fd: number, identity: DirectoryIdentity): boolean {
  const stat = fstatSync(fd, { bigint: true });
  return stat.isDirectory() && stat.dev === identity.device && stat.ino === identity.inode;
}

function mountId(fd: number): string {
  const result = /^mnt_id:\s*([0-9]+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"));
  return result?.[1] ?? deny("platform");
}

function openWorktree(identity: HeldImplementScope["worktree"]): number {
  const path = identity.path;
  if (!isAbsolute(path) || path === "/" || path.endsWith("/") || normalize(path) !== path) deny("worktree");
  let fd: number | undefined;
  try {
    fd = openSync("/", directoryFlags);
    // Resolve each component from an open parent, never through a symlink.
    for (const part of path.slice(1).split("/")) {
      const next = openSync(`${fdPath(fd)}/${part}`, directoryFlags);
      const parent = fd; fd = next; closeSync(parent);
    }
    if (!matchesIdentity(fd, identity) || realpathSync.native(fdPath(fd)) !== path) deny("worktree");
    return fd;
  } catch {
    if (fd !== undefined) closeSync(fd);
    return deny("worktree");
  }
}

function openScope(worktree: number, scope: HeldImplementScope): number {
  const name = entryName(scope.directory.name, "scope");
  let fd: number | undefined;
  try {
    fd = openSync(`${fdPath(worktree)}/${name}`, directoryFlags);
    if (!matchesIdentity(fd, scope.directory) || mountId(fd) !== mountId(worktree)
      || realpathSync.native(fdPath(fd)) !== `${scope.worktree.path}/${name}`) deny("scope");
    return fd;
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    if (error instanceof ImplementEffectDenied) throw error;
    return deny("scope");
  }
}

/** Retain both physical directories so a removed inode cannot be recycled
 * into the same identity during a launch. This is not a custody grant. */
export function holdImplementScope(worktreePath: string, scopeName: string): { scope: HeldImplementScope; close(): void } {
  if (process.platform !== "linux") deny("platform");
  const name = entryName(scopeName, "scope");
  const root = lstatSync(worktreePath, { bigint: true });
  const worktree = Object.freeze({ path: worktreePath, device: root.dev, inode: root.ino });
  const worktreeFd = openWorktree(worktree);
  try {
    const entry = lstatSync(`${fdPath(worktreeFd)}/${name}`, { bigint: true });
    const scope = Object.freeze({ worktree, directory: Object.freeze({ name, device: entry.dev, inode: entry.ino }) });
    const scopeFd = openScope(worktreeFd, scope);
    let closed = false;
    return { scope, close() {
      if (closed) return;
      closed = true;
      try { closeSync(scopeFd); } finally { closeSync(worktreeFd); }
    } };
  } catch (error) {
    closeSync(worktreeFd);
    throw error;
  }
}

type Operation =
  | { kind: "move-file/v1"; source: string; destination: string }
  | { kind: "typescript-barrel/v1"; modules: readonly string[] };

/** Only two built-in operations exist. No caller-defined argv, executable,
 * delegate, effect list, generic copy, plugin, or fallback. Input is JSON data. */
function decode(request: unknown): Operation {
  if (!request || Object.getPrototypeOf(request) !== Object.prototype) deny("operation");
  const data = request as Record<string, unknown>;
  const exact = (...keys: string[]) => Reflect.ownKeys(data).length === keys.length && keys.every(key => Object.hasOwn(data, key));
  if (data.kind === "move-file/v1" && exact("kind", "source", "destination")) {
    const source = entryName(data.source, "operation"), destination = entryName(data.destination, "operation");
    if (source === destination) deny("operation");
    return { kind: data.kind, source, destination };
  }
  if (data.kind === "typescript-barrel/v1" && exact("kind", "modules") && Array.isArray(data.modules)
    && data.modules.length > 0 && data.modules.length <= 128) {
    const modules: string[] = [];
    for (const value of data.modules) {
      if (typeof value !== "string" || value.trim() !== value || !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(value) || value.toLowerCase() === "index") deny("operation");
      modules.push(value);
    }
    if (new Set(modules.map(name => name.toLowerCase())).size !== modules.length) deny("operation");
    return { kind: data.kind, modules: modules.sort() };
  }
  return deny("operation");
}

function regularEntry(path: string, device: bigint, allowAbsent: boolean): { mode: number } | null {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== device) deny("entry");
    return { mode: Number(stat.mode & 0o777n) };
  } catch (error) {
    if (allowAbsent && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return deny("entry");
  }
}

type CheckedEffect =
  | { kind: "move-file/v1"; source: string; destination: string }
  | { kind: "typescript-barrel/v1"; output: string; mode: number; modules: readonly string[] };

function withCheckedEffect(scope: HeldImplementScope, request: unknown,
  use: (effect: CheckedEffect, directory: number) => void): void {
  if (process.platform !== "linux") deny("platform");
  const operation = decode(request);
  const worktree = openWorktree(scope.worktree);
  try {
    const directory = openScope(worktree, scope);
    try {
      const path = (name: string) => `${fdPath(directory)}/${name}`;
      const device = scope.directory.device;
      if (operation.kind === "move-file/v1") {
        const source = path(operation.source), destination = path(operation.destination);
        regularEntry(source, device, false);
        regularEntry(destination, device, true);
        use({ kind: operation.kind, source, destination }, directory);
      } else {
        for (const module of operation.modules) regularEntry(path(`${module}.ts`), device, false);
        const output = path("index.ts");
        const previous = regularEntry(output, device, true);
        use({ kind: operation.kind, output, mode: previous?.mode ?? (0o666 & ~process.umask()), modules: operation.modules }, directory);
      }
    } finally {
      closeSync(directory);
    }
  } finally {
    closeSync(worktree);
  }
}

/** Read-only preflight for the exact request, before the broker dispatches it.
 * It confers no grant; execution must check the same request again. */
export function checkImplementEffect(scope: HeldImplementScope, request: unknown): void {
  withCheckedEffect(scope, request, () => {});
}

/** P0 executor only. Not wired to a tool, CLI, or Builder. An admission denial
 * occurs before a mutating syscall; an I/O error after admission is not a denial
 * and must not be interpreted as proof of no effects by a future custody owner. */
export function executeImplementEffect(scope: HeldImplementScope, request: unknown): void {
  withCheckedEffect(scope, request, (effect, directory) => {
    if (effect.kind === "move-file/v1") {
      // Both operands are direct entries in the same pinned parent. Never
      // copy then unlink on failure.
      renameSync(effect.source, effect.destination);
      fsyncSync(directory);
      return;
    }

    // No TypeScript runtime, project code, configuration or executable hooks.
    const content = effect.modules.map(name => `export * from './${name}.js';\n`).join("");
    const temporary = `${fdPath(directory)}/.pa-barrel-${randomUUID()}`;
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let published = false;
    try {
      try {
        writeFileSync(fd, content, "utf8");
        fchmodSync(fd, effect.mode);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, effect.output);
      published = true;
      fsyncSync(directory);
    } finally {
      if (!published) unlinkSync(temporary);
    }
  });
}

interface EntryVersion {
  readonly identity: string;
  readonly bytes: string;
  readonly mode: number;
}
export interface OrganizerMoveEndpoints {
  readonly source: EntryVersion | null;
  readonly destination: EntryVersion | null;
}

function observeEntry(path: string, device: bigint): EntryVersion | null {
  let stat;
  try { stat = lstatSync(path, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  if (!stat.isFile() || stat.dev !== device || stat.nlink !== 1n || stat.size > 8_388_608n || stat.uid !== BigInt(process.getuid?.() ?? -1)) deny("entry");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const same = (candidate: typeof stat) => candidate.dev === stat.dev && candidate.ino === stat.ino && candidate.mode === stat.mode
      && candidate.size === stat.size && candidate.ctimeNs === stat.ctimeNs && candidate.nlink === 1n && candidate.uid === stat.uid;
    if (!same(fstatSync(fd, { bigint: true })) || mountId(fd) !== mountIdForParent(path)) deny("entry");
    const bytes = readFileSync(fd);
    if (BigInt(bytes.length) !== stat.size || !same(fstatSync(fd, { bigint: true })) || !same(lstatSync(path, { bigint: true }))) deny("entry");
    return Object.freeze({ identity: `${stat.dev}:${stat.ino}`, bytes: createHash("sha256").update(bytes).digest("hex"), mode: Number(stat.mode) });
  } finally { closeSync(fd); }
}

function mountIdForParent(path: string): string {
  // This helper is called only with a direct entry of an already held scope.
  const parent = /^\/proc\/self\/fd\/([0-9]+)\/[^/]+$/.exec(path);
  return parent ? mountId(Number(parent[1])) : deny("scope");
}

function withOrganizerEndpoints<T>(source: HeldImplementScope, sourceName: string, destination: HeldImplementScope, destinationName: string,
  use: (observe: (durable?: boolean) => OrganizerMoveEndpoints, rename: () => void) => T): T {
  if (process.platform !== "linux") deny("platform");
  const from = entryName(sourceName, "operation"), to = entryName(destinationName, "operation");
  if (source.worktree.path !== destination.worktree.path || source.worktree.device !== destination.worktree.device
    || source.worktree.inode !== destination.worktree.inode || source.directory.name === destination.directory.name) deny("scope");
  const root = openWorktree(source.worktree);
  try {
    const a = openScope(root, source);
    try {
      const b = openScope(root, destination);
      try {
        if (source.directory.device !== destination.directory.device || source.directory.inode === destination.directory.inode) deny("scope");
        const sourcePath = `${fdPath(a)}/${from}`, destinationPath = `${fdPath(b)}/${to}`;
        return use((durable) => {
          const current = Object.freeze({ source: observeEntry(sourcePath, source.directory.device), destination: observeEntry(destinationPath, destination.directory.device) });
          if (durable) { fsyncSync(a); fsyncSync(b); }
          return current;
        }, () => { renameSync(sourcePath, destinationPath); fsyncSync(a); fsyncSync(b); });
      } finally { closeSync(b); }
    } finally { closeSync(a); }
  } finally { closeSync(root); }
}

/** Read-only exact endpoint proof. The caller must already fence all other
 * writers and topology changes; these descriptors do not grant custody. */
export function observeOrganizerMove(source: HeldImplementScope, from: string, destination: HeldImplementScope, to: string, durable = false): OrganizerMoveEndpoints {
  return withOrganizerEndpoints(source, from, destination, to, observe => observe(durable));
}

/** Private broker primitive for an approved cross-scope rename. No copying,
 * fallback or undo. The expected preimage is checked again before the effect. */
export function applyOrganizerMove(source: HeldImplementScope, from: string, destination: HeldImplementScope, to: string, before: OrganizerMoveEndpoints): void {
  withOrganizerEndpoints(source, from, destination, to, (observe, rename) => {
    if (!before.source || JSON.stringify(observe()) !== JSON.stringify(before)) deny("entry");
    rename();
    if (JSON.stringify(observe()) !== JSON.stringify({ source: null, destination: before.source })) throw new Error("ORGANIZER_MOVE_READBACK_UNPROVEN");
  });
}
