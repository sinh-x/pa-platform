import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runTrackedSession, type TrackedRunDependencies, type TrackedRunRequest, type TrackedRuntime } from "@pa-platform/pa-core";

const help = `Usage: pa run codex [options] [-- --no-alt-screen]

Start interactive Codex in the current directory. Auto-review applies to
the initial conversation with workspace-write and native managed policy.
PA tracks the session. Review the optional PA bridge in /hooks. Hook
enforcement is unverified and protected workflows are unavailable.

  --auto              Already enabled. Adds no second approval flag
  --team <name>       Share team instructions and skills
  --mode <id>         Select a mode of that team
  --ticket <ID>       Associate a ticket (required by some modes)
  --objective <text>  Start work from the private primer
  --model <name>      Native ID or Codex alias. Alternatively use -m or
                      --model after -- for a native ID
  --dry-run           Write the private primer and preview without launching
  --help              Show this help

pa run codex --ticket PAP-442 --objective "Review the launcher" --dry-run
pa run codex --team analyst --mode analyze --ticket PAP-442 -- --no-alt-screen`;

// Consume by arity, then rebuild argv. Never forward a positional prompt,
// subcommand, config override or unknown native switch.
function validate(request: TrackedRunRequest) {
  if (request.headless || request.ticketWorktree) return {
    error: "Codex supports interactive sessions in the current directory only",
    correction: "Review the launch without --headless or --ticket-worktree",
  };
  const args = request.passthrough;
  let inline = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--no-alt-screen" && !inline) { inline = true; continue; }
    const model = arg === "-m" || arg === "--model" ? args[++i] : /^(?:--model=|-m=?)(.+)$/.exec(arg)?.[1];
    if (!model || model.startsWith("-") || request.model || request.nativeModel) return {
      error: "unsupported native argument or conflicting model selection",
      correction: "Check pa run codex --help and keep one model selector",
    };
    request.nativeModel = model;
  }
  request.passthrough = inline ? ["--no-alt-screen"] : [];
}

export function codexRuntime(env: NodeJS.ProcessEnv): TrackedRuntime {
  const binary = env.PA_CXPA_CODEX_BIN || "codex";
  return {
    runtime: "codex", cli: "cxpa", label: "Codex", defaultModel: "codex-default",
    sessionFileName: "session-id-codex.txt", help, validate,
    preflight() {
      const probe = spawnSync(binary, ["--help"], { env, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", maxBuffer: 256 * 1024 });
      if (probe.status !== 0 || !/^\s*--approve-for-me\s*$/m.test(probe.stdout) || !/^\s*--no-daemon\s*$/m.test(probe.stdout)) {
        return { error: "PA could not verify local Codex with Auto-review and a dedicated process",
          correction: "Ask the installation owner to check codex --help for --approve-for-me and --no-daemon" };
      }
    },
    command(launch) {
      const args = ["--approve-for-me", "--no-daemon"];
      if (launch.request.model) args.push("--model", launch.request.model);
      args.push(...launch.request.passthrough);
      if (launch.prompt) args.push(`Read the PA primer at ${JSON.stringify(launch.primerPath)} first. Follow its instructions and begin the assigned work.`);
      // This nonce correlates hook calls. Only SessionStart knows the native ID.
      if (!launch.request.dryRun) writeFileSync(join(launch.deployDir, "codex-launch.json"),
        JSON.stringify({ nonce: launch.sessionId, cwd: launch.cwd }), { flag: "wx", mode: 0o600 });
      return { binary, args, env: { PA_CODEX_LAUNCH: launch.sessionId } };
    },
  };
}

export function runTrackedCodex(argv: readonly string[], deps: TrackedRunDependencies = {}) {
  return runTrackedSession(argv, codexRuntime(deps.env ?? process.env), deps);
}
