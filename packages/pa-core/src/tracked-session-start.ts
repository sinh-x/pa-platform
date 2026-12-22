import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { getDeploymentDir } from "./paths.js";

type SessionStart = {
  runtime: "pi" | "claudecode" | "codex";
  sessionId: unknown;
  cwd?: unknown;
};

/** Pi and Claude already subscribe to startup. Codex needs an explicit,
 * launch-local subscription. The host adapter owns serialization and trust. */
export function registerStatusStart(env: NodeJS.ProcessEnv, script: string) {
  if (env.PA_RUN_SESSION_START !== "1" || env.PA_RUN_CONTEXT === "0" || !isAbsolute(script)) return;
  return { event: "SessionStart", source: "startup", argv: [process.execPath, script] } as const;
}

function privateLaunchFile(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 16384 || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw Error();
  return readFileSync(path, "utf8");
}

/** Correlate a native observation with PA's launch. This does not authorize
 * tools, publish tasks or decide whether a host should trust a command. */
export function trackedSessionStart(env: NodeJS.ProcessEnv, { runtime, sessionId, cwd }: SessionStart) {
  const id = env.PA_DEPLOYMENT_ID;
  if (env.PA_TRACK_ONLY !== "1" || !id || !/^d-[a-f0-9]{6}$/.test(id) ||
      typeof sessionId !== "string" || !/^[\w-]{1,128}$/.test(sessionId)) return;
  if (cwd !== undefined && (typeof cwd !== "string" || !isAbsolute(cwd) || cwd !== env.PA_REPO)) return;
  try {
    const dir = getDeploymentDir(id);
    if (dir !== env.PA_DEPLOYMENT_DIR || realpathSync(dir) !== dir) return;
    if (runtime === "codex") {
      const launch = JSON.parse(privateLaunchFile(join(dir, "codex-launch.json")));
      if (!cwd || launch.cwd !== cwd || launch.interactive !== true || launch.statusStart !== true ||
          !env.PA_CODEX_LAUNCH || launch.nonce !== env.PA_CODEX_LAUNCH || env.PA_RUN_CONTEXT === "0") return;
    } else {
      if (runtime === "claudecode" && env.PA_CPA_SESSION_ID !== sessionId) return;
      if (privateLaunchFile(join(dir, `session-id-${runtime}.txt`)).trim() !== sessionId) return;
    }
    return { deploymentId: id, dir, sessionId, runtime };
  } catch { return; } // Missing evidence cannot interrupt a native session.
}

// One-shot hooks must not load the CLI and registry graph before entry.
export { getDeploymentDir };
export { formatBoundedFiveFieldDiagnostic } from "./repos.js";
