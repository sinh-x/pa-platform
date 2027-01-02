import { spawnSync } from "node:child_process";
import { bindTrackedExecutable, REASONING_EFFORTS, type TrackedExecutable } from "./tracked-effort.js";

export const families = { neon: "gemini-4-neon", carbon: "gemini-4-carbon", hydrogen: "gemini-4-hydrogen", helium: "gemini-helium" };

const known = new Set(["gemini-pro-orchestrator", "gemini-pro-orchestrator-neon",
  ...Object.values(families).flatMap(family => REASONING_EFFORTS.map(level => `${family}-${level}`))]);

// This wire format has no total or end marker. One bad row rejects the whole
// listing, also when its ID would be ignored.
function listedIds(stdout: string): ReadonlySet<string> | undefined {
  const seen = new Set<string>();
  if (!stdout.endsWith("\n")) return;
  for (const row of stdout.slice(0, -1).split("\n")) {
    const [id, display, extra] = row.split("\t");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || seen.has(id) || extra !== undefined ||
        !display?.trim() || /[\p{C}\uFFFD]/u.test(display)) return;
    seen.add(id);
  }
  return seen;
}

// The live catalogue changes without notice. Any well-formed listing counts, and
// only supported IDs returned by this invocation can supply candidates.
function parseLiveInventory(stdout: string): ReadonlySet<string> | undefined {
  const ids = listedIds(stdout);
  return ids && new Set([...ids].filter(id => known.has(id)));
}

// Saved supervisor evidence must be the complete confirmed layout. Unknown or
// missing rows need fresh owner qualification.
export function parseInventory(stdout: string): ReadonlySet<string> | undefined {
  const ids = listedIds(stdout);
  const optional = (id: string) => id.endsWith("-max") || id === "gemini-4-carbon-xhigh";
  if (ids && [...ids].every(id => known.has(id)) && [...known].every(id => ids.has(id) || optional(id))) return ids;
}

export interface CurrentAgyInventory { executable: TrackedExecutable; ids: ReadonlySet<string> }

export const bindAgy = () => bindTrackedExecutable("agy", "/", process.env, true);

/** Why a query gave no usable list. A closed set: raw output and exception text never become a reason. */
export type InventoryProblem = "unavailable" | "changed" | "timeout" | "command" | "oversize" | "stderr" | "malformed" | "empty" | "unknown";

/** One query. The process is judged before its data, so a stopped or failed one never counts as a shorter list. */
export function currentInventory(): CurrentAgyInventory | InventoryProblem {
  try {
    const before = bindAgy();
    if (!before) return "unavailable";
    // Keep the native account home, with no inherited PA, prompt or shell settings.
    // A complete account inventory can take over 30 seconds on a slow connection.
    const result = spawnSync(before.path, ["models"], {
      cwd: "/", env: { HOME: process.env.HOME }, shell: false, stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 32 * 1024,
    });
    if (result.error) {
      const { code } = result.error as NodeJS.ErrnoException;
      return code === "ETIMEDOUT" ? "timeout" : code === "ENOBUFS" ? "oversize" : code ? "command" : "unknown";
    }
    if (result.status !== 0 || result.signal) return "command";
    if (!["", "Fetching available models..."].includes(result.stderr.trim())) return "stderr";
    const after = bindAgy();
    if (after?.path !== before.path || after.stamp !== before.stamp) return "changed";
    if (!result.stdout) return "empty";
    const ids = parseLiveInventory(result.stdout);
    return ids ? { executable: before, ids } : "malformed";
  } catch { return "unknown"; }
}
