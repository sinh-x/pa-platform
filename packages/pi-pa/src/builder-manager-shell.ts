import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { checkSourceContent, loadSensitivePatterns } from "@pa-platform/pa-core";
import type { ManagerCaller } from "./builder-manager.js";
import { readManagerSource } from "./builder-manager-ordinary.js";
import { resolveInstalledProjectExecutable } from "./project-command-contract.js";
import { interceptToolCall } from "./pi-extension/safety.js";

const shellLimit = 32 * 1024;
const sandboxRoot = "/workspace";
const installed = (name: Parameters<typeof resolveInstalledProjectExecutable>[0]) => {
  const path = resolveInstalledProjectExecutable(name);
  if (!path.startsWith("/nix/store/")) throw new Error();
  return path;
};

export class ManagerShellError extends Error {
  constructor(readonly causeKind: "scope" | "runtime" | "result") { super("Manager shell could not complete in the isolated workspace"); }
}

/** The ordinary shell is not a phase executor. Only screened copies of
 * explicitly requested canonical text, immutable packaged tools and ephemeral
 * scratch cross the namespace. Never mount the source tree, host home,
 * credentials, artifact writer or PA process/sockets into this route. */
export async function runManagerShell(caller: ManagerCaller, input: Record<string, unknown>, signal?: AbortSignal) {
  const command = input.command, timeout = input.timeout ?? 15, paths = input.paths ?? [];
  if (signal?.aborted || Object.keys(input).some(key => !["command", "timeout", "paths"].includes(key)) || typeof command !== "string"
    || !command.trim() || Buffer.byteLength(command) > 16_384 || command.includes("\0")
    || typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1 || timeout > 60
    || !Array.isArray(paths) || paths.length > 8 || new Set(paths).size !== paths.length || paths.some(path => typeof path !== "string")
    || !interceptToolCall({ toolName: "bash", input: { command } }).allowed) throw new ManagerShellError("scope");
  let patterns: ReturnType<typeof loadSensitivePatterns>, sources: { path: string; content: string }[];
  try {
    patterns = loadSensitivePatterns();
    if (checkSourceContent({ source: { kind: "local-tool-output", tool: "bash" }, content: command }, patterns).disposition !== "allow") throw new Error();
    sources = paths.map((path: string) => {
      const read = readManagerSource(caller, path);
      if (read.disposition !== "allow") throw new Error();
      return { path: read.path, content: read.content };
    });
  } catch { throw new ManagerShellError("scope"); }
  let bubblewrap: string, shell: string, path: string;
  try {
    bubblewrap = installed("bwrap"); shell = installed("bash");
    const directories = [dirname(shell)];
    for (const optional of ["env", "git", "rg"] as const) {
      try { directories.push(dirname(installed(optional))); } catch { /* No ambient fallback. */ }
    }
    path = [...new Set(directories)].join(":");
  } catch { throw new ManagerShellError("runtime"); }
  const parents = [...new Set(sources.map(({ path }) => dirname(path)).filter(parent => parent !== "."))].sort();
  const argv = ["--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
    "--ro-bind", "/nix/store", "/nix/store", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/tmp/home",
    "--tmpfs", sandboxRoot, ...parents.flatMap(parent => ["--dir", `${sandboxRoot}/${parent}`]),
    ...sources.flatMap((source, index) => ["--ro-bind-data", String(4 + index), `${sandboxRoot}/${source.path}`]),
    "--remount-ro", sandboxRoot, "--chdir", sandboxRoot, "--clearenv", "--setenv", "HOME", "/tmp/home", "--setenv", "PATH", path,
    "--json-status-fd", "3", "--", shell, "--noprofile", "--norc", "-c", command];
  caller.owner.assertCurrent(caller.actor, caller.generation);
  if (signal?.aborted) throw new ManagerShellError("scope");
  const result = await new Promise<{ started: boolean; exitCode: number | null; output: Buffer; interrupted: boolean }>(resolve => {
    const child = spawn(bubblewrap, argv, { env: {}, stdio: ["ignore", "pipe", "pipe", "pipe", ...sources.map(() => "pipe" as const)] });
    let total = 0, interrupted = false, status = "", overflow = false;
    const output: Buffer[] = [];
    const stop = () => { interrupted = true; child.kill("SIGKILL"); };
    const timer = setTimeout(stop, timeout * 1000);
    signal?.addEventListener("abort", stop, { once: true });
    const append = (chunk: Buffer) => {
      total += chunk.length;
      if (total > shellLimit) { overflow = true; stop(); }
      else output.push(chunk);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.stdio[3]?.on("data", (bytes: Buffer) => { if (status.length < 4096) status += bytes.toString("utf8"); });
    child.on("error", () => { /* close is emitted after spawn failure. */ });
    child.on("close", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      let started = false, exitCode: number | null = null;
      for (const line of status.trim().split("\n")) {
        try {
          const value = JSON.parse(line);
          if (Number.isInteger(value?.["child-pid"]) && value["child-pid"] > 0 && Number.isInteger(value["mnt-namespace"])) started = true;
          if (Number.isInteger(value?.["exit-code"]) && value["exit-code"] >= 0 && value["exit-code"] <= 255) exitCode = value["exit-code"];
        } catch { /* Outside the finite native status protocol. */ }
      }
      resolve({ started, exitCode, interrupted, output: overflow ? Buffer.alloc(0) : Buffer.concat(output) });
    });
    for (let index = 0; index < sources.length; index++) {
      const pipe = child.stdio[4 + index];
      if (pipe && "end" in pipe) { pipe.on("error", stop); pipe.end(sources[index]!.content); }
    }
  });
  try { caller.owner.assertCurrent(caller.actor, caller.generation); } catch { throw new ManagerShellError("result"); }
  if (!result.started) throw new ManagerShellError("runtime");
  if (result.interrupted || result.exitCode === null) throw new ManagerShellError("result");
  const checked = checkSourceContent({ source: { kind: "local-tool-output", tool: "bash" }, content: result.output.toString("utf8") }, patterns);
  return { exitCode: result.exitCode, output: checked.content, disposition: checked.disposition, workspace: "ephemeral", executionAdmitted: false as const };
}
