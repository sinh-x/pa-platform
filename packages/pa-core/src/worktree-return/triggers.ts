import { isCanonicalTicketId } from "../tickets/validate.js";
import { spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { readPolicy, validRepoKey } from "./policy.js";
import { resolveRepoExecutionPath } from "../repos.js";

// Anchor child execution to this installation. A source checkout, overridden
// data root or ambient Node options must never select another installation.
export class Installation {
  static command() {
    const home = userInfo().homedir;
    const binary = fileURLToPath(new URL("../../../../../../bin/ppa", import.meta.url));
    if (!/^\/nix\/store\/[a-z0-9]{32}-[a-zA-Z0-9.+_-]+\/bin\/ppa$/.test(binary)
      || realpathSync(binary) !== binary || statSync(binary).uid !== 0 || (statSync(binary).mode & 0o222)
      || process.env.HOME !== home || process.env.TREEHOUSE_ROOT !== undefined || process.env.PA_PLATFORM_HOME !== undefined || Object.entries({
        PA_PLATFORM_DATA: ".local/share/pa-platform", PA_PLATFORM_CONFIG: ".config/sinh-x/pa-platform",
        PA_AI_USAGE_HOME: "Documents/ai-usage", PA_REGISTRY_DB: "Documents/ai-usage/deployments/registry.db",
        XDG_CONFIG_HOME: ".config",
      }).some(([key,path]) => process.env[key] !== undefined && process.env[key] !== join(home,path))) throw new Error();
    return { binary, env: { HOME: home, PATH: "/usr/bin:/bin" } };
  }
}

export function kickDone(repo: string, ticket: string) {
  try {
    if (!validRepoKey(repo) || !isCanonicalTicketId(ticket)) return;
    const {binary, env} = Installation.command();
    const child = spawn(binary, ["worktree-return", "run", "--repo", repo, "--ticket", ticket],
      {env, cwd: env.HOME, detached: true, stdio: "ignore"});
    child.on("error", () => {}); // The audit remains available to periodic intake.
    child.unref();
  } catch { /* A persisted Done update always wins. */ }
}

// A separate invocation bounds even synchronous Git work. Only the child
// takes the processor lock. No launcher admission fence spans its lifetime.
export async function sweepFull(repo: string, root: string): Promise<"skip" | "inspect" | "blocked"> {
  try {
    if (!validRepoKey(repo) || readPolicy(repo).mode !== "auto") return "skip";
  } catch { return "skip"; } // Without verified opt-in preserve the original full-pool refusal.
  try {
    if (resolveRepoExecutionPath(repo).repoRoot !== root) return "blocked";
    const {binary, env} = Installation.command();
    return await superviseSweep(binary, ["worktree-return", "run", "--repo", repo], root, env);
  } catch { return "blocked"; }
}

// The launch process owns a dedicated session. Its IPC child keeps the
// observer and Git in this group so a deadline also stops nested readers.
export function superviseSweep(binary: string, args: string[], cwd: string, env: NodeJS.ProcessEnv,
  timeoutMs = 5000): Promise<"inspect" | "blocked"> {
  return new Promise(resolve => {
    const child = spawn(binary, args, { env, cwd, detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    let expired = false;
    function stopGroup(exited: boolean) {
      const pid = child.pid;
      if (!pid || pid <= 1 || (exited && existsSync("/proc/" + pid))) return;
      try { process.kill(-pid, "SIGKILL"); } catch { /* Already gone. */ }
    }
    const timer = setTimeout(() => {
      expired = true;
      stopGroup(false);
    }, timeoutMs);
    child.once("error", () => { clearTimeout(timer); resolve("blocked"); });
    child.once("exit", code => {
      clearTimeout(timer);
      if (!expired) stopGroup(true);
      resolve(!expired && code === 0 ? "inspect" : "blocked");
    });
  });
}
