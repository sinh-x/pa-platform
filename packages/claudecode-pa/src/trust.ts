import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { getAiUsageDir, listRepos, sanitizeDeploymentTaskText } from "@pa-platform/pa-core";

export type TrustState = "trusted" | "untrusted" | "no record" | "path missing";
interface TrustEntry { path: string; state: TrustState }
interface TrustSnapshot { config: Record<string, unknown>; projects: Record<string, unknown>; bytes?: Buffer; stat?: Stats }
const MAX_CONFIG_BYTES = 16 * 1024 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const own = (object: Record<string, unknown>, key: string): unknown => Object.hasOwn(object, key) ? object[key] : undefined;
const code = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

function sameFile(left: Stats, right: Stats): boolean {
  return left.ino === right.ino && left.dev === right.dev && left.size === right.size && left.ctimeMs === right.ctimeMs && left.mtimeMs === right.mtimeMs;
}

function readTrust(path: string): TrustSnapshot {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (code(error) === "ENOENT") return { config: {}, projects: {} }; throw error; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) throw new Error("Invalid Claude state file");
    const bytes = readFileSync(fd);
    if (bytes.length > MAX_CONFIG_BYTES || !sameFile(stat, fstatSync(fd))) throw new Error("Claude state changed during read");
    const config: unknown = JSON.parse(bytes.toString("utf8"));
    if (!isRecord(config) || (config["projects"] !== undefined && !isRecord(config["projects"]))) throw new Error("Invalid Claude state file");
    const projects = (config["projects"] ?? {}) as Record<string, unknown>;
    return { config, projects, bytes, stat };
  } finally { closeSync(fd); }
}

function directory(path: string): string | undefined {
  try { return statSync(path).isDirectory() ? realpathSync(path) : undefined; }
  catch (error) { if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return undefined; throw error; }
}

function entries(paths: readonly string[], snapshot: TrustSnapshot): TrustEntry[] {
  return [...new Set(paths.map(path => directory(path) ?? resolve(path)))].map(path => {
    if (!directory(path)) return { path, state: "path missing" };
    const project = own(snapshot.projects, path);
    if (project === undefined) return { path, state: "no record" };
    if (!isRecord(project)) throw new Error("Invalid Claude project record");
    return { path, state: own(project, "hasTrustDialogAccepted") === true ? "trusted" : "untrusted" };
  });
}

function trustPath(): string {
  return resolve(process.env["CLAUDE_CONFIG_DIR"] || homedir(), ".claude.json");
}

function show(list: TrustEntry[], out: (line: string) => void): void {
  for (const entry of list) out(`${entry.state.padEnd(12)} ${sanitizeDeploymentTaskText(entry.path)}`);
}

export function claudeTrustWarning(repoRoot: string): string | undefined {
  try {
    if (entries([getAiUsageDir(), repoRoot], readTrust(trustPath())).every(item => item.state === "trusted")) return;
    return "CPA can continue, but Claude Code may prompt for directory trust. Review registered paths with cpa trust --check or explicitly trust them with cpa trust apply.";
  } catch {
    return "CPA can continue, but could not check Claude Code directory trust. Review the Claude Code state file, then run cpa trust --check.";
  }
}

export interface TrustOptions {
  path?: string;
  paths?: () => readonly string[];
  confirm?: () => Promise<boolean>;
  /** Test seam for a competing Claude Code writer. */
  beforeRecheck?: () => void;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

async function confirmTrust(): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try { return /^y(?:es)?$/i.test((await prompt.question("Trust the listed existing directories in Claude Code? [y/N] ")).trim()); }
  finally { prompt.close(); }
}

const USAGE = "Usage: cpa trust --check | cpa trust apply [--yes]";

export async function runClaudeTrust(args: string[], options: TrustOptions = {}): Promise<number> {
  const out = options.out ?? (line => process.stdout.write(`${line}\n`));
  const err = options.err ?? (line => process.stderr.write(`${line}\n`));
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    out(`${USAGE}\nCheck or update directory trust for registered repositories and the PA usage directory.`);
    return 0;
  }
  const check = args.length === 1 && args[0] === "--check";
  const apply = args[0] === "apply" && (args.length === 1 || (args.length === 2 && args[1] === "--yes"));
  if (!check && !apply) { err(USAGE); return 1; }
  let backup: string | undefined;
  let saved = false;
  let temporary: string | undefined;
  try {
    const path = options.path ?? trustPath();
    const paths = options.paths?.() ?? [getAiUsageDir(), ...listRepos().map(repo => repo.path)];
    const prior = readTrust(path);
    const list = entries(paths, prior);
    show(list, out);
    if (check || list.every(entry => entry.state === "trusted")) return list.every(entry => entry.state === "trusted") ? 0 : 1;
    if (!prior.bytes || !prior.stat) {
      err("Directory trust not changed: Claude Code's state file is missing. Start Claude Code to initialize it, then run cpa trust --check.");
      return 1;
    }
    const writes = list.filter(entry => entry.state === "untrusted" || entry.state === "no record");
    if (!writes.length) { err("Directory trust not changed: none of the untrusted directories exist."); return 1; }
    if (args[1] !== "--yes" && !(await (options.confirm ?? confirmTrust)())) { err("Directory trust not changed: confirmation was not given."); return 1; }
    const projects = { ...prior.projects };
    for (const { path: directoryPath } of writes) {
      Object.defineProperty(projects, directoryPath, {
        value: { ...(own(projects, directoryPath) as Record<string, unknown> | undefined), hasTrustDialogAccepted: true },
        enumerable: true, configurable: true, writable: true,
      });
    }
    const suffix = randomUUID();
    const backupPath = `${path}.${suffix}.bak`;
    writeFileSync(backupPath, prior.bytes, { flag: "wx", mode: 0o600 });
    backup = backupPath;
    const candidate = `${path}.${suffix}.tmp`;
    writeFileSync(candidate, `${JSON.stringify({ ...prior.config, projects }, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    temporary = candidate;
    options.beforeRecheck?.();
    let unchanged = false;
    try {
      const current = readTrust(path);
      unchanged = Boolean(current.bytes?.equals(prior.bytes) && current.stat && sameFile(prior.stat, current.stat) && sameFile(current.stat, lstatSync(path)));
    } catch { /* cannot establish that the target is unchanged */ }
    if (!unchanged) {
      err(`Directory trust not changed: the state file changed concurrently or could not be rechecked. Backup: ${sanitizeDeploymentTaskText(backup)}. Close other Claude Code sessions before reviewing trust again.`);
      return 1;
    }
    renameSync(candidate, path);
    saved = true;
    const verification = entries(paths, readTrust(path));
    out(`Directory trust file updated. Backup: ${sanitizeDeploymentTaskText(backup)}`);
    show(verification, out);
    return verification.every(entry => entry.state === "trusted") ? 0 : 1;
  } catch {
    err(saved ? "Directory trust file was updated, but readback failed. Run cpa trust --check to verify the current state." : "Directory trust could not be read or updated. Check that Claude Code's state file is readable and valid, then run cpa trust --check.");
    if (backup) err(`Backup: ${sanitizeDeploymentTaskText(backup)}`);
    return 1;
  } finally { if (temporary) try { unlinkSync(temporary); } catch { /* best effort */ } }
}
