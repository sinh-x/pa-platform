import { spawnSync } from "node:child_process";
import { bindAgy } from "./agy-inventory.js";
import type { TrackedExecutable } from "./tracked-effort.js";

export const skipPermissions = "--dangerously-skip-permissions";
const dedicatedHelper = "--no-server";
export const skipWarning = "All tool permission requests will be auto-approved if agy honors this flag. " +
  "PA requests a dedicated helper, not a sandbox. PA hooks are absent. " +
  "Use only in an environment you have isolated. PA does not check isolation.";

/** The only native argument order, shared by the redacted preview and the live spawn. */
export function agyArgv(model: string, headless: boolean, skip: boolean, prompt: string): string[] {
  return ["--model", model, ...(skip ? [skipPermissions, dedicatedHelper] : []), headless ? "-p" : "-i", prompt];
}

// Exact rows from the reviewed agy 1.6.3 help. A changed row needs a new review.
const declarations = {
  [skipPermissions]: "  --dangerously-skip-permissions  Auto-approve all tool permission requests without prompting",
  [dedicatedHelper]: "  --no-server                     Run with an embedded language server instead of attaching to or starting a shared server",
};
const maxBytes = 65_536;

export type SkipSupport = "supported" | "changed" | "timeout" | "failed" | "layout" | { missing: string[] };

/** Rows of one block share a description column. A free note does not fit in. */
function aligned(rows: string[], row: RegExp): boolean {
  const columns = new Set(rows.map(line => row.exec(line)?.[0].length));
  return columns.size === 1 && !columns.has(undefined);
}

/** Checks what the help declares. It says nothing about the version, trust or actual behaviour. */
export function readDeclarations(stdout: string, stderr: string): SkipSupport {
  const text = stdout.trim() ? stdout : stderr;
  if ((text === stdout ? stderr : stdout).trim() || /[^\P{C}\n]/u.test(text)) return "layout";
  const lines = text.split("\n");
  const end = lines.indexOf("");
  const options = lines.slice(1, end);
  const commands = lines.slice(end + 2, lines.at(-1) ? undefined : -1);
  if (lines[0] !== "Usage of agy:" || lines[end + 1] !== "Available subcommands:" ||
      !aligned(options, /^  --?[A-Za-z][\w-]* {2,}(?=\S)/) || !aligned(commands, /^  [a-z][\w-]* {2,}(?=\S)/)) return "layout";
  const missing: string[] = [];
  for (const [name, row] of Object.entries(declarations)) {
    // Count every mention, including notes in other rows and spellings without dashes.
    const mentions = text.match(new RegExp(`(?<![\\w-])-{0,2}${name.slice(2)}(?![\\w-])`, "gi"))?.length ?? 0;
    if (mentions > 1) return "layout";
    if (!options.includes(row)) missing.push(name);
  }
  return missing.length ? { missing } : "supported";
}

/** One metadata query on the executable that supplied the model inventory. */
export function checkSkipSupport(executable: TrackedExecutable): SkipSupport {
  const result = spawnSync(executable.path, ["--help"], {
    cwd: "/", env: { HOME: process.env.HOME }, shell: false, stdio: ["ignore", "pipe", "pipe"],
    timeout: 5_000, killSignal: "SIGKILL", maxBuffer: maxBytes + 1,
  });
  const after = bindAgy();
  if (after?.path !== executable.path || after.stamp !== executable.stamp) return "changed";
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") return "timeout";
  // maxBuffer applies to each stream. The limit covers both together.
  if (result.error || result.status !== 0 || result.signal ||
      result.stdout.length + result.stderr.length > maxBytes) return "failed";
  try {
    const decode = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return readDeclarations(decode(result.stdout), decode(result.stderr));
  } catch { return "failed"; }
}
