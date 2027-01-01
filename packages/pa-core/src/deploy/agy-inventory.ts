import { spawnSync } from "node:child_process";
import { bindTrackedExecutable, REASONING_EFFORTS, type TrackedExecutable } from "./tracked-effort.js";

export const families = { neon: "gemini-4-neon", carbon: "gemini-4-carbon", hydrogen: "gemini-4-hydrogen", helium: "gemini-helium" };

// This wire format has no total or end marker. Require every row in the
// confirmed layout. A smaller catalogue needs fresh owner qualification.
// Only rows actually returned by this invocation can supply candidates.
export function parseInventory(stdout: string): ReadonlySet<string> | undefined {
  const ids = new Set<string>();
  const known = new Set(["gemini-pro-orchestrator", "gemini-pro-orchestrator-neon"]);
  const required = new Set(known);
  for (const family of Object.values(families)) {
    for (const level of REASONING_EFFORTS) {
      const id = `${family}-${level}`;
      known.add(id);
      if (level !== "max" && id !== "gemini-4-carbon-xhigh") required.add(id);
    }
  }
  if (!stdout.endsWith("\n")) return;
  for (const row of stdout.slice(0, -1).split("\n")) {
    const [id, display, extra] = row.split("\t");
    if (!known.has(id) || ids.has(id) || extra !== undefined || !display?.trim() || /[\p{C}\uFFFD]/u.test(display)) return;
    ids.add(id);
    required.delete(id);
  }
  if (!required.size) return ids;
}

export interface CurrentAgyInventory { executable: TrackedExecutable; ids: ReadonlySet<string> }

export const bindAgy = () => bindTrackedExecutable("agy", "/", process.env, true);

export function currentInventory(): CurrentAgyInventory | undefined {
  const before = bindAgy();
  if (!before) return;
  // Keep the native account home, with no inherited PA, prompt or shell settings.
  // A complete account inventory can take over 30 seconds on a slow connection.
  const result = spawnSync(before.path, ["models"], {
    cwd: "/", env: { HOME: process.env.HOME }, shell: false, stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 32 * 1024,
  });
  if (result.error || result.status !== 0 || result.signal ||
      !["", "Fetching available models..."].includes(result.stderr.trim())) return;
  const after = bindAgy();
  if (after?.path !== before.path || after.stamp !== before.stamp) return;
  const ids = parseInventory(result.stdout);
  if (ids) return { executable: before, ids };
}
