import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync,
  writeFileSync, type BigIntStats,
} from "node:fs";
import { createRequire } from "node:module";
import { constants as os } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { compactByteLimit, decodeCompactFacts, type CompactFacts } from "./compact-model.js";
import { dayStart, validDay } from "./model.js";

interface DailyFactsBinding {
  openChild(parent: number, name: string, kind: 0 | 1 | 2): number;
  closeChild(fd: number): void;
  mkdirChild(parent: number, name: string): void;
  unlinkChild(parent: number, name: string): void;
  publishChild(parent: number, staging: string, dateFile: string, replace: boolean): number;
  lockDirectory(root: number, exclusive: boolean): void;
}

const directoryNames = ["statistics", "daily-facts", "dashboard"];
const require = createRequire(import.meta.url);
const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

type StoreFailure = "unavailable" | "unsupported" | "unsafe" | "busy" | "conflict" | "invalid" | "unconfirmed";
export class CompactStoreError extends Error {
  constructor(readonly reason: StoreFailure, options?: ErrorOptions) {
    super(reason, options);
  }
}

export type CompactObservation =
  | { state: "absent" }
  | { state: "observed"; version: string; facts: CompactFacts };

type ExpectedVersion = string | null;
type Directory = { fd: number; identity: string };
type DirectoryChain = Directory[];

function binding(): DailyFactsBinding {
  try {
    if (process.platform !== "linux") throw Error("platform");
    return require("../../dist/daily-facts.node") as DailyFactsBinding;
  } catch (cause) {
    throw new CompactStoreError("unsupported", { cause });
  }
}

function hasErrno(error: unknown, errno: number, code: string) {
  try {
    return typeof error === "object" && error !== null &&
      ((error as NodeJS.ErrnoException).errno === errno || (error as NodeJS.ErrnoException).code === code);
  } catch {
    return false;
  }
}

function directoryIdentity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.uid, stat.mode].join(":");
}

function fileIdentity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.uid, stat.mode, stat.nlink, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
}

function verifyDirectory(stat: BigIntStats, privateDirectory: boolean) {
  const mode = Number(stat.mode & 0o7777n);
  if (!stat.isDirectory() || Number(stat.uid) !== process.getuid?.() ||
      (privateDirectory ? mode !== 0o700 : (mode & 0o7022) !== 0 || (mode & 0o700) !== 0o700))
    throw new CompactStoreError("unsafe");
  return directoryIdentity(stat);
}

function verifyDate(date: string, now: number) {
  if (!Number.isFinite(now) || !validDay(date) || dayStart(date) > now) throw new CompactStoreError("invalid");
}

const fileKey = (stat: BigIntStats) => [stat.dev, stat.ino].join(":");

function readFile(fd: number): { bytes: Buffer; identity: string; key: string } {
  const before = fstatSync(fd, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || Number(before.uid) !== process.getuid?.() ||
      (before.mode & 0o7777n) !== 0o600n || before.size > BigInt(compactByteLimit))
    throw new CompactStoreError("unsafe");
  const bytes = Buffer.allocUnsafe(Number(before.size));
  let offset = 0;
  while (offset < bytes.length) {
    const length = readSync(fd, bytes, offset, bytes.length - offset, offset);
    if (!length) throw new CompactStoreError("conflict");
    offset += length;
  }
  const identity = fileIdentity(before);
  if (readSync(fd, Buffer.allocUnsafe(1), 0, 1, bytes.length) ||
      fileIdentity(fstatSync(fd, { bigint: true })) !== identity) throw new CompactStoreError("conflict");
  return { bytes, identity, key: fileKey(before) };
}

function closeChain(chain: DirectoryChain) {
  // Node's worker descriptor tracker owns the root opened by openSync.
  // The native helper owns each child opened via openat.
  for (const directory of chain.slice(1).reverse()) binding().closeChild(directory.fd);
}

class CompactRoot {
  private readonly native = binding();
  private readonly root: Directory;

  constructor(private readonly path: string, private readonly currentRoot: () => string) {
    if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path)
      throw new CompactStoreError("unsafe");
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      this.root = { fd, identity: verifyDirectory(fstatSync(fd, { bigint: true }), false) };
      this.checkRoot();
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  close() { closeSync(this.root.fd); }

  private checkRoot() {
    if (this.currentRoot() !== this.path || realpathSync(this.path) !== this.path ||
        verifyDirectory(lstatSync(this.path, { bigint: true }), false) !== this.root.identity ||
        verifyDirectory(fstatSync(this.root.fd, { bigint: true }), false) !== this.root.identity)
      throw new CompactStoreError("conflict");
  }

  async lock(exclusive: boolean, waitMs: number) {
    const deadline = performance.now() + waitMs;
    while (true) {
      try {
        this.native.lockDirectory(this.root.fd, exclusive);
        this.checkRoot();
        return;
      } catch (error) {
        if (!hasErrno(error, os.errno.EWOULDBLOCK, "EWOULDBLOCK")) throw error;
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new CompactStoreError("busy");
        await delay(Math.min(25, remaining));
      }
    }
  }

  private openDirectory(parent: Directory, index: number): Directory | undefined {
    let fd: number;
    try { fd = this.native.openChild(parent.fd, directoryNames[index]!, 0); }
    catch (error) {
      if (hasErrno(error, os.errno.ENOENT, "ENOENT")) return;
      throw new CompactStoreError("unsafe", { cause: error });
    }
    try {
      return { fd, identity: verifyDirectory(fstatSync(fd, { bigint: true }), index === directoryNames.length - 1) };
    } catch (error) {
      this.native.closeChild(fd);
      throw error;
    }
  }

  private walk(): DirectoryChain {
    this.checkRoot();
    const chain = [this.root];
    try {
      for (let index = 0; index < directoryNames.length; index++) {
        const child = this.openDirectory(chain[index]!, index);
        if (!child) break;
        chain.push(child);
      }
      return chain;
    } catch (error) {
      closeChain(chain);
      throw error;
    }
  }

  private checkChain(chain: DirectoryChain) {
    const current = this.walk();
    try {
      if (current.length !== chain.length ||
          current.some(({ identity }, index) => identity !== chain[index]!.identity))
        throw new CompactStoreError("conflict");
    } finally {
      closeChain(current);
    }
  }

  private readTarget(directory: Directory, date: string) {
    let fd: number;
    try { fd = this.native.openChild(directory.fd, date + ".json", 1); }
    catch (error) {
      if (hasErrno(error, os.errno.ENOENT, "ENOENT")) return;
      throw new CompactStoreError("unsafe", { cause: error });
    }
    try { return readFile(fd); }
    finally { this.native.closeChild(fd); }
  }

  private observe(chain: DirectoryChain, date: string, now: number): CompactObservation {
    const target = chain.length === directoryNames.length + 1
      ? this.readTarget(chain.at(-1)!, date) : undefined;
    this.checkChain(chain);
    if (!target) {
      if (chain.length === directoryNames.length + 1 && this.readTarget(chain.at(-1)!, date))
        throw new CompactStoreError("conflict");
      return { state: "absent" };
    }
    const after = this.readTarget(chain.at(-1)!, date);
    if (!after || after.identity !== target.identity || !after.bytes.equals(target.bytes))
      throw new CompactStoreError("conflict");
    this.checkChain(chain);
    try {
      const facts = decodeCompactFacts(target.bytes, date, now);
      const version = this.versionFor(chain, target);
      return { state: "observed", facts, version };
    } catch (cause) {
      throw new CompactStoreError("invalid", { cause });
    }
  }

  read(date: string, now: number) {
    verifyDate(date, now);
    const chain = this.walk();
    try { return this.observe(chain, date, now); }
    finally { closeChain(chain); }
  }

  private syncChain(chain: DirectoryChain) {
    for (const { fd } of [...chain].reverse()) fsyncSync(fd);
  }

  reconcile(date: string, now: number, expected?: ExpectedVersion) {
    verifyDate(date, now);
    const chain = this.walk();
    try {
      const before = this.observe(chain, date, now);
      if (expected !== undefined) checkExpected(before, expected);
      if (before.state === "observed") {
        const directory = chain.at(-1)!;
        const fd = this.native.openChild(directory.fd, date + ".json", 1);
        try {
          const target = readFile(fd);
          if (this.versionFor(chain, target) !== before.version) throw new CompactStoreError("conflict");
          this.checkChain(chain);
          fsyncSync(fd);
        } finally {
          this.native.closeChild(fd);
        }
      }
      this.syncChain(chain);
      const after = this.observe(chain, date, now);
      checkExpected(after, getVersion(before));
      return after;
    } finally {
      closeChain(chain);
    }
  }

  publish(date: string, now: number, expected: ExpectedVersion, facts: CompactFacts, checkLive: () => void = () => {}) {
    checkLive();
    verifyDate(date, now);
    const bytes = Buffer.from(JSON.stringify(facts) + "\n");
    decodeCompactFacts(bytes, date, now);
    const chain = this.walk();
    const staging = ".daily-facts-" + randomUUID() + ".tmp";
    let stagingKey: string | undefined;
    let published = false;
    try {
      checkExpected(this.observe(chain, date, now), expected);
      while (chain.length <= directoryNames.length) {
        const parent = chain.at(-1)!;
        const index = chain.length - 1;
        this.checkChain(chain);
        try { this.native.mkdirChild(parent.fd, directoryNames[index]!); }
        catch (error) {
          if (hasErrno(error, os.errno.EEXIST, "EEXIST")) throw new CompactStoreError("conflict", { cause: error });
          throw error;
        }
        const child = this.openDirectory(parent, index);
        if (!child) throw new CompactStoreError("conflict");
        chain.push(child);
        this.checkChain(chain);
        fsyncSync(child.fd);
        fsyncSync(parent.fd);
      }

      const directory = chain.at(-1)!;
      const fd = this.native.openChild(directory.fd, staging, 2);
      try {
        stagingKey = fileKey(fstatSync(fd, { bigint: true }));
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      checkLive();
      checkExpected(this.observe(chain, date, now), expected);
      let reply: number;
      try { reply = this.native.publishChild(directory.fd, staging, date + ".json", expected !== null); }
      catch (error) {
        if (hasErrno(error, os.errno.EEXIST, "EEXIST")) throw new CompactStoreError("conflict", { cause: error });
        if (hasErrno(error, os.errno.ENOSYS, "ENOSYS") || hasErrno(error, os.errno.EINVAL, "EINVAL"))
          throw new CompactStoreError("unsupported", { cause: error });
        throw new CompactStoreError("unconfirmed", { cause: error });
      }
      published = true;
      if (reply !== 0) throw new CompactStoreError("unconfirmed");
      this.syncChain(chain);
      const after = this.observe(chain, date, now);
      const installed = this.readTarget(directory, date);
      if (after.state !== "observed" || !installed || installed.key !== stagingKey ||
          !installed.bytes.equals(bytes) || this.versionFor(chain, installed) !== after.version) throw new CompactStoreError("conflict");
      this.checkChain(chain);
      return after;
    } catch (cause) {
      if (published) throw new CompactStoreError("unconfirmed", { cause });
      throw cause;
    } finally {
      try {
        if (stagingKey && this.ownsStage(chain.at(-1)!, staging, stagingKey))
          this.native.unlinkChild(chain.at(-1)!.fd, staging);
      } finally {
        closeChain(chain);
      }
    }
  }

  private ownsStage(directory: Directory, staging: string, key: string) {
    let fd: number;
    try { fd = this.native.openChild(directory.fd, staging, 1); }
    catch { return false; }
    try { return fileKey(fstatSync(fd, { bigint: true })) === key; }
    finally { this.native.closeChild(fd); }
  }

  private versionFor(chain: DirectoryChain, target: { identity: string; bytes: Buffer }): string {
    return sha256(JSON.stringify([this.path, chain.map(entry => entry.identity),
      target.identity, sha256(target.bytes)]));
  }
}

export function getVersion(observation: CompactObservation): ExpectedVersion {
  return observation.state === "observed" ? observation.version : null;
}

function checkExpected(observation: CompactObservation, expected: ExpectedVersion) {
  if (getVersion(observation) !== expected) throw new CompactStoreError("conflict");
}

export function readCompactDay(root: () => string, date: string, now: number) {
  verifyDate(date, now);
  const opened = new CompactRoot(root(), root);
  try { return opened.read(date, now); }
  finally { opened.close(); }
}

type CompactWriter = Pick<CompactRoot, "read" | "reconcile" | "publish">;

export async function withCompactWriter<T>(
  root: () => string, work: (writer: CompactWriter) => T | Promise<T>, waitMs = 6_000,
): Promise<T> {
  const opened = new CompactRoot(root(), root);
  try {
    await opened.lock(true, waitMs);
    return await work(opened);
  } finally {
    opened.close();
  }
}

export async function inspectCompactDay(root: () => string, date: string, now: number) {
  verifyDate(date, now);
  const opened = new CompactRoot(root(), root);
  try {
    await opened.lock(false, 0);
    return opened.read(date, now);
  } finally {
    opened.close();
  }
}
