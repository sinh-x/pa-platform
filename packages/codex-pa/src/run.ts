import { spawnSync } from "node:child_process";
import { CodexEvents } from "./events.js";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { registerStatusStart } from "@pa-platform/pa-core/tracked-session-start";
import { bindTrackedExecutable, isReasoningEffort, runTrackedSession, TRACKED_EFFORT_HELP,
  type ReasoningEffort, type TrackedEffortEvidenceReader, type TrackedRunDependencies, type TrackedRunRequest, type TrackedRuntime } from "@pa-platform/pa-core";

const defaultModel = "codex-default";

const help = `Usage: pa run codex [options] [-- --no-alt-screen]

Start a tracked Codex session. Auto-review applies to
the initial conversation with workspace-write and native managed policy.
PA tracks the session. Review the optional PA bridge in /hooks. Hook
enforcement is unverified and protected workflows are unavailable.

Interactive sessions use the PA footer when Codex supports it.
Review the startup command in /hooks to show progress before the first task.
Set PA_RUN_SESSION_START=0 to wait for the first task instead.
The scoped footer follows the same verified launch across chats.
Set PA_RUN_CONTEXT=0 to keep your usual footer.

  --headless          Run in the background with --team or --objective
                      Use pa status with the returned deployment ID
  --ticket-worktree   Select the retained checkout for an explicit --ticket
  --auto              Already enabled. Adds no second approval flag
  --team <name>       Select a team (default: rogue-one)
                      Omit both --team and --objective for one primer setup turn before your first task.
  --mode <id>         Select a mode of that team
  --ticket <ID>       Associate a ticket (required by some modes)
  --objective <text>  Start work from the private primer
  --model <name>      Native ID or Codex alias. Alternatively use -m or
                      --model after -- for a native ID
${TRACKED_EFFORT_HELP}
                      Select the intended model if PA cannot verify that Codex's default stays the same.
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

function selectionArgs(model?: string, effort?: ReasoningEffort) {
  // Two argv tokens, not a shell command or a general config passthrough.
  return [...(model ? ["--model", model] : []), ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : [])];
}

// Supply PA-owned settings for this process only. Do not forward the launch nonce.
function footerSettings(binary: string, env: NodeJS.ProcessEnv, launch: Parameters<TrackedRuntime["command"]>[0]) {
  if (!launch.hooks.selected.has("codex.context-view")) return;
  const dryRun = launch.request.dryRun;
  const script = fileURLToPath(new URL("../dist/statusline.js", import.meta.url));
  // The footer reads the repository registry for the configured base branch.
  const paths = ["PA_DEPLOYMENT_ID", "PA_AI_USAGE_HOME", "PA_REGISTRY_DB", "PA_SQLITE_NATIVE_BINDING", "PA_PLATFORM_CONFIG", "PA_PLATFORM_HOME", "NO_COLOR"];
  const args = [
    "-c", `mcp_servers.pa-task-status={command=${JSON.stringify(process.execPath)},args=${JSON.stringify([script])},env_vars=${JSON.stringify(paths)}}`,
    "-c", 'tui.status_line_provider={server="pa-task-status",tool="pa_task_status"}',
  ];
  // Older hosts and profiles with providers disabled keep their native footer.
  const probe = dryRun ? undefined : spawnSync(binary, [...args, "features", "list"], {
    env, encoding: "utf8", timeout: 3000, killSignal: "SIGKILL", maxBuffer: 256 * 1024,
  });
  if (probe && (probe.status !== 0 || !/^tui_extensions_statusline\s+\S+\s+true\s*$/m.test(probe.stdout))) return;
  const start = registerStatusStart({ ...env, PA_RUN_SESSION_START: launch.hooks.selected.has("codex.startup-observation") ? "1" : "0" },
    fileURLToPath(new URL("../dist/bridge/status-start.js", import.meta.url)));
  if (start && (!probe || /^hooks\s+\S+\s+true\s*$/m.test(probe.stdout))) {
    const command = start.argv.map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(" ");
    args.push("-c", `hooks.${start.event}=[{matcher="${start.source}",hooks=[{type="command",command=${JSON.stringify(command)},timeout=5}]}]`);
    return { args, statusStart: true };
  }
  return { args, statusStart: false };
}

// The current adapter has only the kickoff transport. A verified passive
// channel can supply the role instead, never alongside an initialization turn.
export function codexStartup(path: string, transport: { passive: boolean; kickoff: boolean }) {
  if (transport.passive) return [];
  if (!transport.kickoff) throw new Error("No Codex primer transport");
  return [`Read the PA primer at ${JSON.stringify(path)} first. Apply the Rogue-One role and mandatory policies. Read only the primer and required role resources. If a read fails, report incomplete setup and stop. Do not start tasks, ticket actions or project work. Wait for the user's first request.`];
}

function interactiveArgs(launch: Parameters<TrackedRuntime["command"]>[0], footer: string[] = []) {
  const startup = launch.inertDelivery ? (launch.prompt ? [launch.prompt] : []) : launch.initializeOnly
    ? codexStartup(launch.primerPath, { passive: false, kickoff: true }) : [kickoff(launch.primerPath)];
  return ["--approve-for-me", "--no-daemon", ...selectionArgs(launch.request.model, launch.effort?.level),
    ...launch.request.passthrough, ...footer, ...startup];
}

function backgroundArgs(path: string, model?: string, effort?: ReasoningEffort) {
  return ["exec", "--approve-for-me", "--json", ...selectionArgs(model, effort), kickoff(path)];
}

function validateBackground(binary: string, path: string, args: string[], context: NodeJS.ProcessEnv, selection: unknown): boolean {
  if (!context.PA_DEPLOYMENT_DIR) return false;
  const primer = join(context.PA_DEPLOYMENT_DIR, "primer.md");
  const matches = (model?: string, effort?: ReasoningEffort) => JSON.stringify(args) === JSON.stringify(backgroundArgs(primer, model, effort));
  if (selection === undefined) {
    // Retained v1 handoff: only the two old no-effort shapes are possible. The
    // fallback registry label could also be an explicitly selected model ID.
    return path === executable(binary, context) && !!context.PA_MODEL &&
      (matches(context.PA_MODEL) || context.PA_MODEL === defaultModel && matches());
  }
  if (!selection || typeof selection !== "object" || Array.isArray(selection) || Object.keys(selection).length !== 3) return false;
  const { model, effort, executableStamp } = selection as Record<string, unknown>;
  if (!(model === null || typeof model === "string" && /^[A-Za-z0-9][A-Za-z0-9._/:\[\]-]{0,127}$/.test(model)) ||
      !(effort === null || isReasoningEffort(effort)) || context.PA_MODEL !== (model ?? defaultModel)) return false;
  if (effort !== null) {
    if (!context.PA_REPO) return false;
    const bound = bindTrackedExecutable(binary, context.PA_REPO, context, false);
    if (!bound || bound.path !== path || bound.stamp !== executableStamp) return false;
  } else if (executableStamp !== null || path !== executable(binary, context)) return false;
  return matches(model ?? undefined, effort ?? undefined);
}

export interface CodexRunDependencies extends TrackedRunDependencies {
  /** Optional installation-owner proof for the active policy and model catalog. Never derived from caller config flags. */
  effortEvidence?: TrackedEffortEvidenceReader;
}

export function codexRuntime(env: NodeJS.ProcessEnv, evidence?: TrackedEffortEvidenceReader): TrackedRuntime {
  const binary = env.PA_CXPA_CODEX_BIN || "codex";
  return {
    runtime: "codex", cli: "cxpa", label: "Codex", defaultModel,
    effort: { binary, evidence },
    compactDelivery: { prompt: (path, initializeOnly) => initializeOnly
      ? codexStartup(path, { passive: false, kickoff: true })[0]! : kickoff(path) },
    sessionHelpers: "Use cxpa task list, add <text> [--parent <id>] [--estimate-seconds <seconds>], update <id> <text>, delete <id> for an unstarted plan, start <id>, complete <id> or cancel <id> in the shell. Start the parent before transferring to a child. Finish or cancel each child before starting a sibling and close the parent separately. Use cxpa report list and cxpa report resolve reports/<name>.html for your own ticket reports. Report lookup grants no publication rights. If a required tool is unavailable, report the gap.",
    sessionFileName: "session-id-codex.txt", help, validate,
    background: {
      events: (dir, observe) => new CodexEvents(dir, observe),
      validate: (path, args, context, selection) => validateBackground(binary, path, args, context, selection),
    },
    probe(launch, confirm, probeEnv) {
      const { request, effort } = launch;
      confirm();
      const path = effort ? launch.executable?.path : request.headless ? executable(binary, probeEnv) : binary;
      const probe = path ? spawnSync(path, request.headless ? ["exec", "--help"] : ["--help"], {
        env: probeEnv, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", maxBuffer: 256 * 1024,
      }) : undefined;
      if (effort && (probe?.status !== 0 || !/^\s*-c(?:,\s*--config)?\s+<key=value>\s*$/m.test(probe.stdout))) {
        return { error: "PA could not verify that this Codex executable accepts a reasoning effort override",
          correction: "Ask the installation owner to check whether Codex help advertises -c or --config" };
      }
      if (probe?.status === 0 && /^\s*--approve-for-me\s*$/m.test(probe.stdout) &&
          (request.headless ? /^\s*--json\s*$/m : /^\s*--no-daemon\s*$/m).test(probe.stdout)) {
        confirm();
        const footer = footerSettings(path!, probeEnv, launch);
        return { display: { footer: !!footer, statusStart: !!footer?.statusStart },
          args: request.headless ? backgroundArgs(launch.primerPath, request.model, effort?.level)
          : interactiveArgs(launch, footer?.args) };
      }
      return request.headless ? { error: "PA could not verify Codex background support", correction: "Check codex exec --help for --approve-for-me and --json" }
        : { error: "PA could not verify local Codex with Auto-review and a dedicated process",
          correction: "Ask the installation owner to check codex --help for --approve-for-me and --no-daemon" };
    },
    command(launch) {
      const effort = launch.effort?.level;
      const launchBinary = launch.executable?.path ?? binary;
      if (launch.request.headless) return {
        binary: launch.executable?.path ?? (launch.request.dryRun || launch.inertDelivery ? binary : executable(binary, env) ?? binary),
        args: backgroundArgs(launch.primerPath, launch.request.model, effort), env: { PA_CODEX_LAUNCH: launch.sessionId },
      };
      const args = interactiveArgs(launch, launch.request.dryRun ? footerSettings(launchBinary, env, launch)?.args : undefined);
      return { binary: launchBinary, args, env: { PA_CODEX_LAUNCH: launch.sessionId } };
    },
  };
}

export function runTrackedCodex(argv: readonly string[], deps: CodexRunDependencies = {}) {
  return runTrackedSession(argv, codexRuntime(deps.env ?? process.env, deps.effortEvidence), deps);
}
