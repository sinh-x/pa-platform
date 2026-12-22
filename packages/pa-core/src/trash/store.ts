import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, constants, openSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { getTrashDir } from "../paths.js";
import { nowUtc, parseTimestamp } from "../time.js";
import type { TrashEntry, TrashFileType, TrashStatus } from "./types.js";

/** A recoverable move left its original location without a verified rollback. */
export class TrashRollbackUnverified extends Error {
  constructor(readonly id: string) { super("Trash rollback unverified"); }
}

// Both ordinary CLI and automatic operations own the same counter and
// manifest. Hold the directory inode across allocation, movement and publication.

export class TrashStore {
  private holdingRecoveryLock = false;
  private readonly filesDir: string;
  private readonly counterPath: string;
  private readonly manifestPath: string;

  constructor(baseDir = getTrashDir()) {
    this.filesDir = resolve(baseDir, "files");
    this.counterPath = resolve(baseDir, "counter.json");
    this.manifestPath = resolve(baseDir, "manifest.jsonl");
    mkdirSync(this.filesDir, { recursive: true });
  }

  private withWriter<T>(action: () => T): T {
    const fd = openSync(dirname(this.manifestPath), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (spawnSync("flock", ["-w", "2", "3"], { stdio: ["ignore", "ignore", "ignore", fd] }).status !== 0)
        throw new Error("Trash is busy or locking is unavailable. Check the current operation before retrying.");
      return action();
    } finally { closeSync(fd); }
  }

  move(opts: { path: string; reason: string; actor: string; fileType?: TrashFileType }): TrashEntry {
    return this.withWriter(() => this.moveLocked(opts));
  }

  private moveLocked(opts: { path: string; reason: string; actor: string; fileType?: TrashFileType }): TrashEntry {
    const originalPath = resolve(opts.path);
    if (!existsSync(originalPath)) throw new Error(`File not found: ${originalPath}`);
    const id = this.allocateId();
    const trashedAt = nowUtc();
    const subDir = `${trashedAt.slice(0, 10)}-${id.split("-")[1]}`;
    const fileName = basename(originalPath);
    const trashPath = `${subDir}/${fileName}`;
    const targetDir = resolve(this.filesDir, subDir);
    const targetPath = resolve(targetDir, fileName);
    mkdirSync(targetDir, { recursive: true });
    movePath(originalPath, targetPath);
    const entry: TrashEntry = { id, trashedAt, actor: opts.actor, reason: opts.reason, originalPath, fileType: opts.fileType ?? "other", trashPath, status: "trashed" };
    this.writeRecoveryManifest([...this.readManifest(), entry]);
    return entry;
  }

  /** Keep ordinary purge and restore outside the whole synchronous return.
   * Only our recoverable moves and atomic rollback reuse this writer lock. */
  withRecoveryCustody<T>(action: () => T): T {
    return this.withWriter(() => {
      this.holdingRecoveryLock = true;
      try { return action(); }
      finally { this.holdingRecoveryLock = false; }
    });
  }

  /** Under the processor lock. Only atomic same-device moves are admitted.
   * Record the exact recovery coordinates before touching the checkout. */
  moveRecoverable(path: string, actor: string, reason: string, record: (entry: Readonly<TrashEntry>) => void,
    beforeRestore: () => void): TrashEntry {
    const move = () => this.moveRecoverableLocked(path, actor, reason, record, beforeRestore);
    return this.holdingRecoveryLock ? move() : this.withWriter(move);
  }

  private moveRecoverableLocked(path: string, actor: string, reason: string, record: (entry: Readonly<TrashEntry>) => void,
    beforeRestore: () => void): TrashEntry {
    const originalPath = resolve(path);
    const entries = this.readManifest();
    const id = this.allocateId();
    if (!/^T-[0-9]+$/.test(id) || entries.some(row => row.id === id)) throw new Error("Trash identity conflict");
    const trashedAt = nowUtc();
    const subDir = trashedAt.slice(0, 10) + "-" + id.slice(2);
    const trashPath = subDir + "/" + basename(originalPath);
    const target = resolve(this.filesDir, trashPath);
    const entry: TrashEntry = { id, trashedAt, actor, reason, originalPath, fileType: "other", trashPath, status: "trashed" };
    mkdirSync(dirname(target));
    record(Object.freeze(entry));
    const original = lstatSync(originalPath, { bigint: true });
    renameSync(originalPath, target);
    try {
      this.writeRecoveryManifest([...entries, entry]);
    } catch (error) {
      try {
        beforeRestore();
        const staged = lstatSync(target, { bigint: true });
        if (staged.ino !== original.ino || staged.dev !== original.dev) throw new Error("Trash object changed");
        if (lstatSync(originalPath, { throwIfNoEntry: false })) throw new Error();
        renameSync(target, originalPath);
      } catch { throw new TrashRollbackUnverified(id); }
      throw error;
    }
    return entry;
  }

  list(filters: { status?: TrashStatus; fileType?: TrashFileType; search?: string } = {}): TrashEntry[] {
    return this.readManifest().filter((entry) => {
      if (filters.status && entry.status !== filters.status) return false;
      if (filters.fileType && entry.fileType !== filters.fileType) return false;
      if (filters.search) {
        const query = filters.search.toLowerCase();
        return `${entry.id} ${entry.originalPath} ${entry.reason} ${entry.actor}`.toLowerCase().includes(query);
      }
      return true;
    });
  }

  get(id: string): TrashEntry | undefined {
    return this.readManifest().find((entry) => entry.id === id);
  }

  restore(id: string, opts: { force?: boolean; actor?: string; atomic?: boolean; beforeRestore?: () => void } = {}): TrashEntry {
    if (this.holdingRecoveryLock && opts.atomic) return this.restoreLocked(id, opts);
    return this.withWriter(() => this.restoreLocked(id, opts));
  }

  private restoreLocked(id: string, opts: Parameters<TrashStore["restore"]>[1] = {}): TrashEntry {
    const entries = this.readManifest();
    const index = entries.findIndex((entry) => entry.id === id);
    if (index === -1) throw new Error(`Trash entry not found: ${id}`);
    const entry = entries[index];
    if (entry.status !== "trashed") throw new Error(`Cannot restore: ${id} has status "${entry.status}"`);
    const trashFilePath = resolve(this.filesDir, entry.trashPath);
    if (!lstatSync(trashFilePath, { throwIfNoEntry: false })) throw new Error(`Trashed file missing from disk: ${entry.trashPath}`);
    opts.beforeRestore?.();
    if (lstatSync(entry.originalPath, { throwIfNoEntry: false }) && !opts.force) throw new Error(`Original path already exists: ${entry.originalPath}. Use force to overwrite.`);
    if (!opts.atomic) mkdirSync(dirname(entry.originalPath), { recursive: true });
    if (opts.atomic) renameSync(trashFilePath, entry.originalPath);
    else movePath(trashFilePath, entry.originalPath, opts.force);
    entries[index] = { ...entry, status: "restored", restoredAt: nowUtc() };
    this.writeRecoveryManifest(entries);
    return entries[index];
  }

  purge(opts: { days?: number; dryRun?: boolean; actor?: string } = {}): TrashEntry[] {
    return this.withWriter(() => this.purgeLocked(opts));
  }

  private purgeLocked(opts: { days?: number; dryRun?: boolean; actor?: string } = {}): TrashEntry[] {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - (opts.days ?? 30));
    const entries = this.readManifest();
    const toPurge = entries.filter((entry) => entry.status === "trashed" && parseTimestamp(entry.trashedAt) <= cutoff);
    if (opts.dryRun || toPurge.length === 0) return toPurge;
    const purgedAt = nowUtc();
    for (const entry of toPurge) {
      const trashFilePath = resolve(this.filesDir, entry.trashPath);
      if (existsSync(trashFilePath)) rmSync(trashFilePath, { recursive: true, force: true });
      const index = entries.findIndex((candidate) => candidate.id === entry.id);
      if (index !== -1) entries[index] = { ...entries[index], status: "purged", purgedAt };
    }
    this.writeRecoveryManifest(entries);
    return toPurge;
  }

  private allocateId(): string {
    const counter = existsSync(this.counterPath) ? (JSON.parse(readFileSync(this.counterPath, "utf-8")) as { next?: number }) : {};
    const next = counter.next ?? 1;
    writeFileSync(this.counterPath, JSON.stringify({ next: next + 1 }, null, 2));
    return `T-${String(next).padStart(3, "0")}`;
  }

  private readManifest(): TrashEntry[] {
    if (!existsSync(this.manifestPath)) return [];
    return readFileSync(this.manifestPath, "utf-8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as TrashEntry);
  }

  // A failed recovery record must never truncate earlier restore coordinates.
  private writeRecoveryManifest(entries: TrashEntry[]): void {
    const temp = this.manifestPath + "." + randomUUID();
    try {
      writeFileSync(temp, entries.map(row => JSON.stringify(row)).join("\n") + "\n", { flag: "wx", mode: 0o600, flush: true });
      renameSync(temp, this.manifestPath);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* Preserve the original failure. */ }
      throw error;
    }
  }

}

function movePath(source: string, target: string, overwrite = false): void {
  if (overwrite && existsSync(target)) rmSync(target, { recursive: true, force: true });
  const isDir = lstatSync(source).isDirectory();
  try {
    renameSync(source, target);
  } catch {
    if (isDir) {
      cpSync(source, target, { recursive: true });
      rmSync(source, { recursive: true, force: true });
    } else {
      copyFileSync(source, target);
      unlinkSync(source);
    }
  }
}
