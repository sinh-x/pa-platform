import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, linkSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, unlinkSync, writeFileSync, writeSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { assertLocalFileSource, checkSourceContent, getDeployPaths, loadSensitivePatterns, openArtifactDirectory, workflowDigest } from "@pa-platform/pa-core";
import type { ManagerCaller } from "./builder-manager.js";

export const MANAGER_SESSION_REPORT = "reports/builder-manager-session.html";
const filename = "[a-z0-9]+(?:-[a-z0-9]+)*";
const reportPath = new RegExp(`^reports/${filename}\\.(?:html|md|txt)$`);
const ordinaryPath = new RegExp(`^ordinary/(?:${filename}/){0,4}${filename}\\.(?:md|txt|json|csv|html)$`);
export const isManagerArtifactPath = (path: string) => path.length <= 160 && (reportPath.test(path) || ordinaryPath.test(path));
const max = 24 * 1024; // allow a bounded whole-file readback, including JSON escaping
export type ManagerReportRequest = { kind: "read" } | { kind: "create"; content: string }
  | { kind: "edit"; expectedSha256: string; oldText: string; newText: string };
export class ManagerReportError extends Error {
  constructor(readonly outcome: "conflict" | "unavailable" | "unverified") { super("Manager report not verified"); }
}
const unavailable = (): never => { throw new ManagerReportError("unavailable"); };
const conflict = (): never => { throw new ManagerReportError("conflict"); };
const identity = (stat: BigIntStats): string => `${stat.dev}:${stat.ino}`;
const stamp = (stat: BigIntStats): string => `${identity(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}:${stat.nlink}:${stat.uid}`;
const own = (stat: BigIntStats) => stat.uid === BigInt(process.getuid!()) && (stat.mode & 0o077n) === 0n;
const anchor = (fd: number) => `/proc/self/fd/${fd}`;
const inspect = (fd: number, path: string): BigIntStats => {
  const stat = fstatSync(fd, { bigint: true });
  if (!stat.isFile() || !own(stat) || stat.nlink !== 1n || stat.size > BigInt(max)
    || stamp(stat) !== stamp(lstatSync(path, { bigint: true }))) return unavailable();
  return stat;
};
function readExact(fd: number, path: string): { bytes: Buffer; stat: BigIntStats } {
  const stat = inspect(fd, path), bytes = Buffer.alloc(Number(stat.size) + 1);
  let count = 0;
  while (count < bytes.length) {
    const n = readSync(fd, bytes, count, bytes.length - count, count);
    if (!n) break;
    count += n;
  }
  if (count !== Number(stat.size) || stamp(stat) !== stamp(inspect(fd, path))) return unavailable();
  return { bytes: bytes.subarray(0, count), stat };
}

/** One producer and one HTML target. Only the inode successfully created by
 * this factory is editable; a collision or a reload never adopts a writer.
 * The pinned fd, not a reread of a user path, is the edit target. A partial or
 * unverified write must be inspected by readback, never retried automatically. */
export function createManagerReportOwner(relative = MANAGER_SESSION_REPORT) {
  if (!isManagerArtifactPath(relative)) throw new ManagerReportError("unavailable");
  const parts = relative.split("/"), name = parts.at(-1)!;
  const html = name.endsWith(".html");
  let created: { id: string; generation: string; dirs: string; fd: number } | undefined;
  const close = () => { const current = created; created = undefined; if (current) closeSync(current.fd); };
  function access(caller: ManagerCaller, request: ManagerReportRequest) {
    const id = caller.actor.deploymentId, dir = getDeployPaths(id).deployDir;
    if (!/^d-[0-9a-f]{6}$/.test(id) || process.env.PA_DEPLOYMENT_DIR !== dir) return unavailable();
    const live = () => caller.owner.assertCurrent(caller.actor, caller.generation);
    const directories: { fd: number; path: string; id: string }[] = [];
    let file: number | undefined, mayHaveWritten = false;
    try {
      live();
      const target = join(dir, "artifacts", relative);
      const patterns = loadSensitivePatterns();
      assertLocalFileSource(target, patterns);
      const checked = (bytes: Uint8Array) => {
        if (!bytes.length || bytes.length > max) return unavailable();
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        // A deliberately small passive HTML vocabulary, with no attributes,
        // foreign content, comments, styles, scripts or external resources.
        if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return unavailable();
        if (html) {
          const doctype = /^<!doctype html\s*>/i.exec(text)?.[0];
          if (!doctype || text.slice(doctype.length).replace(/<\/?(?:html|head|title|body|main|header|footer|section|h[1-6]|p|ul|ol|li|dl|dt|dd|pre|code|strong|em|blockquote|table|thead|tbody|tr|th|td|br|hr)>/gi, "").includes("<")) return unavailable();
        }
        if (checkSourceContent({ source: { kind: "local-file", path: target }, content: text }, patterns).disposition !== "allow") return unavailable();
        return text;
      };
      const staged = request.kind === "create" ? Buffer.from(request.content, "utf8") : undefined;
      if (staged) checked(staged);
      for (const segment of ["", "artifacts", ...parts.slice(0, -1)]) {
        const parent = directories.at(-1);
        const path = parent ? join(parent.path, segment) : dir;
        const operand = parent ? `${anchor(parent.fd)}/${segment}` : dir;
        if (parent && request.kind === "create") {
          try { lstatSync(operand); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" || realpathSync(anchor(parent.fd)) !== parent.path) throw error;
            try { mkdirSync(operand, { mode: 0o700 }); }
            catch (mkdirError) { if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError; }
          }
        }
        const fd = parent ? openSync(operand, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) : openArtifactDirectory(dir, "ARTIFACT_STALE");
        const record = { fd, path, id: "" }; directories.push(record);
        const stat = fstatSync(fd, { bigint: true });
        if (!own(stat) || realpathSync(anchor(fd)) !== path) return unavailable();
        record.id = identity(stat);
      }
      const binding = directories.map(row => row.id).join("/");
      const checkDirectories = () => {
        for (const record of directories) {
          const current = fstatSync(record.fd, { bigint: true });
          if (!own(current) || identity(current) !== record.id || realpathSync(anchor(record.fd)) !== record.path
            || identity(lstatSync(record.path, { bigint: true })) !== record.id) return unavailable();
        }
        live();
      };
      const parent = directories.at(-1)!.fd, path = `${anchor(parent)}/${name}`;
      let expected: Buffer | undefined;
      if (request.kind === "create") {
        if (created) return conflict();
        const temp = `${anchor(parent)}/.builder-manager-${randomUUID()}.tmp`;
        file = openSync(temp, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try {
          writeFileSync(file, staged!); fsyncSync(file);
          checkDirectories();
          try { linkSync(temp, path); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return conflict(); throw error; }
          mayHaveWritten = true;
        } finally { unlinkSync(temp); }
        fsyncSync(parent);
        expected = staged;
      } else if (request.kind === "edit") {
        if (!created || created.id !== id || created.generation !== caller.generation || created.dirs !== binding) return conflict();
        const before = readExact(created.fd, path), text = checked(before.bytes);
        const at = text.indexOf(request.oldText);
        if (workflowDigest(before.bytes) !== request.expectedSha256 || !request.oldText.length || at < 0 || text.indexOf(request.oldText, at + 1) >= 0) return conflict();
        expected = Buffer.from(text.slice(0, at) + request.newText + text.slice(at + request.oldText.length), "utf8");
        checked(expected);
        checkDirectories();
        if (stamp(before.stat) !== stamp(inspect(created.fd, path))) return conflict();
        mayHaveWritten = true;
        // Write to the exact producer inode held open since creation. A pathname
        // replacement cannot redirect update bytes to the substituted file.
        let offset = 0;
        while (offset < expected.length) {
          const n = writeSync(created.fd, expected, offset, expected.length - offset, offset);
          if (!n) throw new Error();
          offset += n;
        }
        ftruncateSync(created.fd, expected.length); fsyncSync(created.fd);
      } else file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      checkDirectories();
      const observed = readExact(request.kind === "edit" ? created!.fd : file!, path);
      if (expected && !expected.equals(observed.bytes)) return unavailable();
      const text = checked(observed.bytes);
      checkDirectories();
      if (request.kind === "create") {
        created = { id, generation: caller.generation, dirs: binding, fd: file! };
        file = undefined; // ownership remains with this factory until shutdown
      }
      return { outcome: request.kind === "read" ? "read" : "saved-and-verified", path: relative, sha256: workflowDigest(observed.bytes),
        ...(request.kind === "read" ? { content: text } : {}), executionAdmitted: false as const };
    } catch (error) {
      if (mayHaveWritten) { close(); throw new ManagerReportError("unverified"); }
      if (error instanceof ManagerReportError) throw error;
      throw new ManagerReportError("unavailable");
    } finally {
      if (file !== undefined) closeSync(file);
      for (const { fd } of directories.reverse()) closeSync(fd);
    }
  }
  return { access, close };
}

/** Shared owner for the ordinary aliases and the original report actions. The
 * per-session bound also bounds pinned descriptors; never evict an active pin
 * to adopt a different producer file. */
export function createManagerArtifactAccess() {
  const owners = new Map<string, ReturnType<typeof createManagerReportOwner>>();
  const defaultReport = createManagerReportOwner();
  owners.set(MANAGER_SESSION_REPORT, defaultReport);
  return {
    report: defaultReport,
    access(caller: ManagerCaller, path: string, request: ManagerReportRequest) {
      if (!isManagerArtifactPath(path)) return unavailable();
      const owner = owners.get(path);
      if (owner) return owner.access(caller, request);
      if (request.kind === "edit") return conflict();
      const fresh = createManagerReportOwner(path);
      if (request.kind === "read") return fresh.access(caller, request);
      if (owners.size >= 32) return unavailable();
      const result = fresh.access(caller, request);
      owners.set(path, fresh);
      return result;
    },
    close() {
      for (const owner of owners.values()) owner.close();
      owners.clear();
    },
  };
}
