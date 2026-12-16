import { spawnSync } from "node:child_process";
import { CodexEvents } from "./events.js";
import { accessSync, constants, realpathSync, statSync, writeFileSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runTrackedSession, type TrackedRunDependencies, type TrackedRunRequest, type TrackedRuntime } from "@pa-platform/pa-core";

const help = `Usage: pa run codex [options] [-- --no-alt-screen]

Start a tracked Codex session. Auto-review applies to
the initial conversation with workspace-write and native managed policy.
PA tracks the session. Review the optional PA bridge in /hooks. Hook
enforcement is unverified and protected workflows are unavailable.

Interactive sessions use the PA footer when Codex supports it.
The first task added from Codex links progress to that conversation.
Set PA_RUN_CONTEXT=0 to keep your usual footer.

  --headless          Run in the background with --team or --objective
                      Use pa status with the returned deployment ID
  --ticket-worktree   Select the retained checkout for an explicit --ticket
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
  if (request.headless && (request.passthrough.length || (!request.team && !request.objective?.trim()))) return {
    error: "background Codex needs a team or objective and accepts no native arguments",
    correction: "Specify --team or --objective and omit arguments after --",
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

function executable(binary: string, env: NodeJS.ProcessEnv) {
  const paths = isAbsolute(binary) ? [binary] : (env.PATH ?? "").split(delimiter).filter(isAbsolute).map(dir => join(dir, binary));
  for (const path of paths) {
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return realpathSync(path);
    } catch { /* continue the executable search */ }
  }
}

function kickoff(path: string) {
  return `Read the PA primer at ${JSON.stringify(path)} first. Follow its instructions and begin the assigned work.`;
}

function backgroundArgs(path: string, model?: string) {
  return ["exec", "--approve-for-me", "--json", ...(model ? ["--model", model] : []), kickoff(path)];
}

// Supply PA-owned settings for this process only. Do not forward the launch nonce.
function footerArgs(binary: string, env: NodeJS.ProcessEnv, dryRun: boolean): string[] {
  if (env.PA_RUN_CONTEXT === "0") return [];
  const script = fileURLToPath(new URL("../dist/statusline.js", import.meta.url));
  const paths = ["PA_DEPLOYMENT_ID", "PA_AI_USAGE_HOME", "PA_REGISTRY_DB", "PA_SQLITE_NATIVE_BINDING"];
  const args = [
    "-c", `mcp_servers.pa-task-status={command=${JSON.stringify(process.execPath)},args=${JSON.stringify([script])},env_vars=${JSON.stringify(paths)}}`,
    "-c", 'tui.status_line_provider={server="pa-task-status",tool="pa_task_status"}',
  ];
  if (dryRun) return args;
  // Older hosts and profiles with providers disabled keep their native footer.
  const probe = spawnSync(binary, [...args, "features", "list"], {
    env, encoding: "utf8", timeout: 3000, killSignal: "SIGKILL", maxBuffer: 256 * 1024,
  });
  return probe.status === 0 && /^tui_extensions_statusline\s+\S+\s+true\s*$/m.test(probe.stdout) ? args : [];
}

export function codexRuntime(env: NodeJS.ProcessEnv): TrackedRuntime {
  const binary = env.PA_CXPA_CODEX_BIN || "codex";
  return {
    runtime: "codex", cli: "cxpa", label: "Codex", defaultModel: "codex-default",
    sessionHelpers: "Use cxpa task list, add <text> [--parent <id>] [--estimate-seconds <seconds>], start <id>, complete <id> or cancel <id> in the shell. Start the parent before transferring to a child. Finish or cancel each child before starting a sibling and close the parent separately. Use cxpa report list and cxpa report resolve reports/<name>.html for your own ticket reports. Report lookup grants no publication rights. If a required tool is unavailable, report the gap.",
    sessionFileName: "session-id-codex.txt", help, validate,
    background: {
      events: (dir, observe) => new CodexEvents(dir, observe),
      validate(path, args, context) {
        const expected = backgroundArgs(join(context.PA_DEPLOYMENT_DIR!, "primer.md"), args.length === 6 ? context.PA_MODEL : undefined);
        return path === executable(binary, context) && JSON.stringify(args) === JSON.stringify(expected);
      },
    },
    preflight(request) {
      if (request.headless) {
        const path = executable(binary, env);
        const probe = path && spawnSync(path, ["exec", "--help"], { env, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", maxBuffer: 256 * 1024 });
        if (!probe || probe.status !== 0 || !/^\s*--approve-for-me\s*$/m.test(probe.stdout) || !/^\s*--json\s*$/m.test(probe.stdout)) {
          return { error: "PA could not verify Codex background support", correction: "Check codex exec --help for --approve-for-me and --json" };
        }
        return;
      }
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
      if (!launch.request.headless) args.push(...footerArgs(binary, env, launch.request.dryRun));
      if (launch.prompt) args.push(kickoff(launch.primerPath));
      // This nonce correlates hook calls. Task display uses a separate binding.
      if (!launch.request.dryRun) writeFileSync(join(launch.deployDir, "codex-launch.json"),
        JSON.stringify({ nonce: launch.sessionId, cwd: launch.cwd, interactive: !launch.request.headless }), { flag: "wx", mode: 0o600 });
      if (launch.request.headless) return {
        binary: launch.request.dryRun ? binary : executable(binary, env)!,
        args: backgroundArgs(launch.primerPath, launch.request.model), env: { PA_CODEX_LAUNCH: launch.sessionId },
      };
      return { binary, args, env: { PA_CODEX_LAUNCH: launch.sessionId } };
    },
  };
}

export function runTrackedCodex(argv: readonly string[], deps: TrackedRunDependencies = {}) {
  return runTrackedSession(argv, codexRuntime(deps.env ?? process.env), deps);
}
