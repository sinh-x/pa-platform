import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync, type BigIntStats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { classifyPathOperand } from "../safety-policy.js";
import { assertNoSensitiveMatch, loadSensitivePatterns } from "../sensitive-patterns.js";
import { parseReviewEvidenceJson } from "../validation/review-contract.js";
import { openArtifactDirectory } from "./manifest.js";

export const PRIVATE_RELEASE_JSON_MAX_BYTES = 65_536;
export const PRIVATE_RELEASE_TASK = /^release-prep-[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const PRIVATE_RELEASE_KINDS = ["config-draft", "release-config", "task-definition"] as const;
export type PrivateReleaseKind = typeof PRIVATE_RELEASE_KINDS[number];
export type PrivateReleaseRequest = { task: string; kind: PrivateReleaseKind } &
  ({ action: "create"; content: string } | { action: "verify"; sha256: string });
export type PrivateReleaseCause = "input" | "sensitive" | "directory" | "conflict" | "readback" | "uncertain";
export class PrivateReleaseError extends Error {
  constructor(readonly code: PrivateReleaseCause) { super(code); }
}
function reject(code: PrivateReleaseCause): never { throw new PrivateReleaseError(code); }
export interface PrivateReleaseReceipt { path: string; bytes: number; sha256: string }

const awsRef = /^arn:aws(?:-[a-z0-9]+)*:(?:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@-]+(?::[A-Za-z0-9/_+=.@-]*){0,3}|ssm:[a-z0-9-]+:\d{12}:parameter\/[A-Za-z0-9/_.-]+)$/;
const isRef = (value: unknown): boolean => typeof value === "string" && value === value.trim() && awsRef.test(value);
const isRow = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isCredentialField = (key: string): boolean => {
  const flat = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return /password|passwd|passphrase|credential|secret|token|apikey|accesskey|privatekey|signingkey|clientkey/.test(flat)
    || flat === "authorization" || flat === "cookie";
};

function checkContent(bytes: Buffer, kind: PrivateReleaseKind, patterns: ReturnType<typeof loadSensitivePatterns>): void {
  let json: unknown;
  try { json = parseReviewEvidenceJson(bytes, "private release JSON", PRIVATE_RELEASE_JSON_MAX_BYTES); }
  catch { return reject("input"); }
  if (!isRow(json) || (kind === "task-definition" && (!Array.isArray(json.containerDefinitions) ||
      !json.containerDefinitions.length || !json.containerDefinitions.every(isRow)))) reject("input");

  // Check both the submitted representation and decoded leaves/assignment
  // contexts, using the same built-in and local patterns as other PA writers.
  const scan = (value: string): void => {
    try { assertNoSensitiveMatch("content", value, patterns); }
    catch { reject("sensitive"); }
    if (/\b[a-z][a-z0-9+.-]*:\/\/[^\s/]+@/i.test(value)) reject("sensitive");
  };
  scan(bytes.toString("utf8"));
  scan(JSON.stringify(json));
  const visit = (value: unknown): void => {
    if (typeof value === "string") { scan(value); return; }
    if (typeof value === "number" && !Number.isFinite(value)) reject("input");
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!isRow(value)) return;
    // ECS plaintext environment/log-option pairs are not secret references.
    if (typeof value.name === "string" && Object.hasOwn(value, "value")) {
      if (isCredentialField(value.name)) reject("sensitive");
      if (typeof value.value === "string" || typeof value.value === "number") scan(`${value.name} = ${value.value}`);
    }
    for (const [key, child] of Object.entries(value)) {
      scan(key);
      if (key === "secrets" || key === "secretOptions") {
        if (!Array.isArray(child)) reject("sensitive");
        for (const entry of child) {
          if (!isRow(entry) || Object.keys(entry).length !== 2 || typeof entry.name !== "string"
              || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(entry.name) || entry.name !== entry.name.trim() || !isRef(entry.valueFrom)) reject("sensitive");
          scan(entry.name); scan(entry.valueFrom as string);
        }
      } else if (key === "repositoryCredentials") {
        if (!isRow(child) || Object.keys(child).length !== 1 || !isRef(child.credentialsParameter)) reject("sensitive");
        scan(child.credentialsParameter as string);
      } else {
        if (isCredentialField(key) || key === "valueFrom") reject("sensitive");
        if (typeof child === "string" || typeof child === "number") scan(`${key} = ${child}`);
        visit(child);
      }
    }
  };
  visit(json);
}

const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fdPath = (fd: number): string => `/proc/self/fd/${fd}`;
const isErrno = (error: unknown, code: string): boolean => (error as NodeJS.ErrnoException | null)?.code === code;
function assertDirectory(fd: number, path: string, privateTask: boolean): void {
  const stat = fstatSync(fd);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || realpathSync(fdPath(fd)) !== path
      || (privateTask ? (stat.mode & 0o7777) !== 0o700 : (stat.mode & 0o7022) !== 0)) reject("directory");
}
function openChild(parent: number, parentPath: string, name: string, create: boolean): number {
  const path = `${fdPath(parent)}/${name}`;
  try { return openSync(path, DIR_FLAGS); }
  catch (error) { if (!create || !isErrno(error, "ENOENT")) throw error; }
  if (realpathSync(fdPath(parent)) !== parentPath) reject("directory");
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if (!isErrno(error, "EEXIST")) throw error; }
  fsyncSync(parent);
  return openSync(path, DIR_FLAGS);
}
function checkedFile(stat: BigIntStats): BigIntStats {
  if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid!())
      || (stat.mode & 0o7777n) !== 0o600n || stat.size > BigInt(PRIVATE_RELEASE_JSON_MAX_BYTES)) reject("readback");
  return stat;
}
function reopen(parent: number, name: string, path: string, created?: BigIntStats): Buffer {
  const entry = `${fdPath(parent)}/${name}`;
  const selected = checkedFile(lstatSync(entry, { bigint: true }));
  const fd = openSync(entry, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = checkedFile(fstatSync(fd, { bigint: true }));
    if (before.ino !== selected.ino || before.dev !== selected.dev
        || (created && (before.ino !== created.ino || before.dev !== created.dev))) reject("readback");
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, length);
      if (!count) break;
      length += count;
    }
    const after = checkedFile(fstatSync(fd, { bigint: true })), current = lstatSync(entry, { bigint: true });
    if (length !== Number(before.size) || after.size !== before.size || after.ctimeNs !== before.ctimeNs
        || after.mtimeNs !== before.mtimeNs || current.ino !== after.ino || current.dev !== after.dev
        || current.ctimeNs !== after.ctimeNs || realpathSync(fdPath(fd)) !== path) reject("readback");
    return bytes.subarray(0, length);
  } finally { closeSync(fd); }
}

/** Only call from a native adapter after authenticating its deployment directory.
 * User input never selects a root, a filename, or an alternate writer. */
export function privateReleaseJson(deploymentDir: string, request: PrivateReleaseRequest): PrivateReleaseReceipt {
  const { action, task, kind } = request;
  if (typeof task !== "string" || task.length > 64 || task !== task.trim() || !PRIVATE_RELEASE_TASK.test(task)
      || !PRIVATE_RELEASE_KINDS.includes(kind) || (action !== "create" && action !== "verify")) reject("input");
  if (action === "verify" && (typeof request.sha256 !== "string" || request.sha256.length !== 64 || !/^[a-f0-9]{64}$/.test(request.sha256))) reject("input");
  if (!/^d-[0-9a-f]{6}$/.test(basename(deploymentDir)) || basename(dirname(deploymentDir)) !== "deployments") reject("directory");
  const name = `${kind}.json`, path = join(deploymentDir, "artifacts", "checks", task, name);
  let patterns: ReturnType<typeof loadSensitivePatterns>;
  try { patterns = loadSensitivePatterns(); } catch { return reject("sensitive"); }
  if (!classifyPathOperand(path).allowed) reject("directory");
  const submitted = action === "create" ? request.content : undefined;
  let input: Buffer | undefined;
  if (action === "create") {
    if (typeof submitted !== "string" || submitted.length > PRIVATE_RELEASE_JSON_MAX_BYTES
        || Buffer.byteLength(submitted) > PRIVATE_RELEASE_JSON_MAX_BYTES || /\p{Cs}/u.test(submitted)) reject("input");
    input = Buffer.from(submitted);
    checkContent(input, kind, patterns);
  }

  const fds: number[] = [];
  let cause: PrivateReleaseCause = "directory";
  try {
    const root = dirname(dirname(deploymentDir));
    let parent = openArtifactDirectory(root, "ARTIFACT_STALE"), current = root;
    fds.push(parent);
    assertDirectory(parent, current, false);
    for (const [index, part] of ["deployments", basename(deploymentDir), "artifacts", "checks", task].entries()) {
      parent = openChild(parent, current, part, action === "create" && index >= 2);
      fds.push(parent);
      current = join(current, part);
      assertDirectory(parent, current, part === task);
    }
    if (current !== dirname(path)) reject("directory");
    assertDirectory(parent, current, true);
    let created: BigIntStats | undefined;
    if (input) {
      const file = `${fdPath(parent)}/${name}`;
      let fd: number;
      try { fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
      catch (error) { if (isErrno(error, "EEXIST")) reject("conflict"); throw error; }
      // After exclusive creation the file may exist even if a subsequent check
      // fails. Leave it in place; never delete, replace, or fall back elsewhere.
      cause = "uncertain";
      try {
        assertDirectory(parent, current, true);
        checkedFile(fstatSync(fd, { bigint: true }));
        writeFileSync(fd, input);
        fsyncSync(fd);
        created = checkedFile(fstatSync(fd, { bigint: true }));
      } finally { closeSync(fd); }
      fsyncSync(parent);
    } else { cause = "readback"; }
    const bytes = reopen(parent, name, path, created);
    assertDirectory(parent, current, true);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (input ? !input.equals(bytes) : action !== "verify" || sha256 !== request.sha256) reject("readback");
    if (!input) checkContent(bytes, kind, patterns);
    return { path, bytes: bytes.length, sha256 };
  } catch (error) {
    if (cause !== "uncertain" && error instanceof PrivateReleaseError) throw error;
    return reject(cause);
  } finally { for (const fd of fds.reverse()) closeSync(fd); }
}
