import { spawn, spawnSync } from "node:child_process";
import { readPriorSession } from "./session-owner.js";
import { assertRepositoryIsolationIngressAvailable, assertRepositoryIsolationResumeAvailable, RepositoryIsolationUnavailableError } from "@pa-platform/pa-core";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appendActivityEvent, createActivityEvent, createBackgroundOwnershipConfig, formatRuntimePair, getDeployPaths, modelMatchesProvider, nowUtc, parseTimestamp, redactDiagnostic, readBackgroundOwnership, removeOwnedBackgroundConfig, terminateBackgroundSupervisor, waitForBackgroundOwnership, type ActivityEvent, type EffectiveRuntimeConfig, type RuntimeAdapter, type SpawnOpts, type SpawnResult, type ResumeOpts, type HookConfig } from "@pa-platform/pa-core";
import { installPaSafetyActivityPlugin } from "./plugins/pa-safety-activity.js";

export type OpencodeProvider = "minimax" | "openai" | "deepseek" | "ollama-cloud" | "opencode-go";

export interface OpencodeCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  spawnError?: Error;
}

const STDERR_TAIL_BYTES = 2000;
const STREAM_BODY_MAX_CHARS = 500;
const STREAM_SECRET_PATTERNS = [/(?:\b|_)token(?:\b|_)/i, /(?:\b|_)secret(?:\b|_)/i, /(?:\b|_)password(?:\b|_)/i, /(?:\b|_)key(?:\b|_)/i, /bearer\s+\S+/i, /sk-\S+/i];

export interface OpencodeAdapterOptions {
  runCommand?: (args: string[], opts: { env: NodeJS.ProcessEnv; cwd: string }) => OpencodeCommandResult;
  runBackgroundCommand?: (args: string[], opts: { env: NodeJS.ProcessEnv; cwd: string; logFile?: string; repositoryLease?: SpawnOpts["repositoryLease"] }) => { pid?: number; sessionId?: string; repositoryLeaseTransferred?: boolean } | Promise<{ pid?: number; sessionId?: string; repositoryLeaseTransferred?: boolean }>;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

const PROVIDER_DEFAULT_MODELS: Record<OpencodeProvider, string> = {
  minimax: process.env["OPA_MINIMAX_MODEL"] ?? "minimax-coding-plan/MiniMax-M2.7",
  openai: process.env["OPA_OPENAI_MODEL"] ?? "openai/gpt-5.5",
  deepseek: process.env["OPA_DEEPSEEK_MODEL"] ?? "deepseek/deepseek-v4-pro",
  "ollama-cloud": process.env["OPA_OLLAMA_CLOUD_MODEL"] ?? "ollama-cloud/deepseek-v4-pro",
  "opencode-go": process.env["OPA_OPENCODE_GO_MODEL"] ?? "opencode-go/deepseek-v4-pro",
};

export class OpencodeAdapter implements RuntimeAdapter {
  readonly name = "opencode" as const;
  readonly defaultModel = PROVIDER_DEFAULT_MODELS["ollama-cloud"];
  readonly sessionFileName = "session-id-opencode.txt";

  private readonly runCommand?: (args: string[], opts: { env: NodeJS.ProcessEnv; cwd: string }) => OpencodeCommandResult;
  private readonly runBackgroundCommand: (args: string[], opts: { env: NodeJS.ProcessEnv; cwd: string; logFile?: string; repositoryLease?: SpawnOpts["repositoryLease"] }) => { pid?: number; sessionId?: string; repositoryLeaseTransferred?: boolean } | Promise<{ pid?: number; sessionId?: string; repositoryLeaseTransferred?: boolean }>;
  private readonly cwd: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: OpencodeAdapterOptions = {}) {
    this.cwd = options.cwd ?? process.cwd();
    this.env = options.env ?? process.env;
    this.runCommand = options.runCommand;
    this.runBackgroundCommand = options.runBackgroundCommand ?? (async (args, opts) => {
      const logFile = opts.logFile ?? resolve(opts.cwd, "opencode.log");
      mkdirSync(dirname(logFile), { recursive: true });
      const configPath = resolve(dirname(logFile), "opencode-background.json");
      const deploymentId = opts.env["PA_DEPLOYMENT_ID"];
      if (!deploymentId) throw new Error("runner-readiness: OpenCode background deployment identity is missing");
      const ownership = createBackgroundOwnershipConfig(dirname(logFile));
      writeFileSync(configPath, JSON.stringify({ args, cwd: opts.cwd, env: pickBackgroundEnv(opts.env), logFile, deploymentId, team: opts.env["PA_TEAM"], sessionFileName: this.sessionFileName, ...ownership, ...(opts.repositoryLease ? { repositoryLease: opts.repositoryLease } : {}) }, null, 2), { mode: 0o600 });
      const runnerPath = resolve(dirname(fileURLToPath(import.meta.url)), "background-runner.js");
      const child = spawn(process.execPath, [runnerPath, configPath], { cwd: opts.cwd, env: opts.env, detached: true, stdio: "ignore" });
      const launchError = new Promise<Error>((resolveError) => child.once("error", resolveError));
      child.unref();
      if (!child.pid) {
        removeOwnedBackgroundConfig(configPath, ownership.ownershipToken);
        throw await Promise.race([launchError, delayedLaunchError("OpenCode")]);
      }
      try {
        await Promise.race([waitForBackgroundOwnership({ ...ownership, deploymentId, supervisorPid: child.pid }), launchError.then((error) => { throw error; })]);
      } catch (error) {
        await terminateBackgroundSupervisor(child.pid);
        const retained = readBackgroundOwnership(ownership.ownershipPath);
        if (!(retained?.deploymentId === deploymentId && retained.ownershipToken === ownership.ownershipToken && retained.supervisorPid === child.pid && retained.admissionRejected === "repository-isolation")) removeOwnedBackgroundConfig(configPath, ownership.ownershipToken);
        throw error;
      }
      return { pid: child.pid, ...(opts.repositoryLease ? { repositoryLeaseTransferred: true } : {}) };
    });
  }

  spawn(opts: SpawnOpts): Promise<SpawnResult> {
    return this.runOpencode(opts);
  }

  resume(opts: ResumeOpts): Promise<SpawnResult> {
    return this.runOpencode(opts, opts.sessionId, opts.resumedFromDeploymentId);
  }

  extractActivity(deployDir: string): ActivityEvent[] {
    const logPath = resolve(deployDir, "opencode-output.jsonl");
    if (!existsSync(logPath)) return [];
    const events: ActivityEvent[] = [];
    for (const line of readFileSync(logPath, "utf-8").split("\n").filter(Boolean)) {
      try {
        const raw = JSON.parse(line) as Record<string, unknown>;
        events.push(createActivityEvent({
          deployId: String(raw["deployId"] ?? basenameDeployId(deployDir)),
          timestamp: normalizeTimestamp(raw["timestamp"]),
          kind: normalizeKind(raw),
          source: extractSource(raw),
          body: extractBody(raw),
          partType: extractPartType(raw),
          metadata: raw,
        }));
      } catch {
        events.push(createActivityEvent({ deployId: basenameDeployId(deployDir), kind: "text", source: "opencode", body: line }));
      }
    }
    return events;
  }

  installHooks(_targetDir: string, config: HookConfig): void {
    installPaSafetyActivityPlugin({ ...this.env, ...config.env });
  }

  describeTools() {
    return {
      runtime: this.name,
      markdown: [
        "Runtime: opencode via `opa`.",
        "Use `opa` for PA platform deployment and workflow commands; it invokes the updated pa-core command set and avoids the legacy `pa` binary.",
        "Use `pa-core serve` for Agent API server lifecycle; `opa` is the default deployment adapter, not the server owner.",
        "Use opencode tools exposed in the current session; do not assume unsupported runtime-specific operational tools exist.",
        "Supported providers for `opa deploy`: `ollama-cloud` (default), `minimax`, `openai`, `deepseek`, and `opencode-go`.",
      ].join("\n"),
    };
  }

  private async runOpencode(opts: SpawnOpts, sessionId?: string, resumedFromDeploymentId?: string): Promise<SpawnResult> {
    try {
      assertRepositoryIsolationIngressAvailable([this.env, opts.env], opts.executionPlan);
      if (sessionId !== undefined) {
        if (!resumedFromDeploymentId) throw new RepositoryIsolationUnavailableError();
        assertRepositoryIsolationResumeAvailable(resumedFromDeploymentId, "opencode");
        if (!sessionId || readPriorSession(resumedFromDeploymentId, this.sessionFileName) !== sessionId) throw new RepositoryIsolationUnavailableError();
      }
    } catch {
      return { exitCode: 1, logFile: opts.logFile, errorMessage: new RepositoryIsolationUnavailableError().message };
    }
    // Only shared Lavish metadata, never the PPA-only AXI PATH/Treehouse seam.
    const env: NodeJS.ProcessEnv = { ...this.env, ...opts.env, PA_ARTIFACT_ADAPTER: "opencode",
      PA_ARTIFACT_OWNER_PID: opts.mode === "background" ? "background" : String(process.pid) };
    const cwd = opts.executionPlan?.repositoryCwd ?? this.cwd;
    const wrapperPrompt = buildPrimerLoadPrompt(opts.primerPath);
    const activityLogPath = getDeployPaths(opts.deployId).activityLogPath;
    if (opts.mode === "foreground") {
      const args = ["-m", opts.model ?? this.defaultModel];
      if (sessionId) {
        args.push("--session", sessionId);
      }
      args.push("--prompt", wrapperPrompt);
      const result = opts.onPid ? await runAdvisoryInheritedCommand(args, { cwd, env }, opts.onPid) : runInheritedCommand(args, { cwd, env });
      const exitCode = result.status ?? 1;
      const errorMessage = adapterErrorMessage(result, exitCode);
      if (errorMessage) {
        appendActivityEvent(createActivityEvent({ deployId: opts.deployId, kind: "error", source: "opencode", body: errorMessage }), activityLogPath);
      }
      // Foreground TUI cannot observe stdout to capture an opencode session token, and
      // a resumed run must replay --session <real-token>, not <deploy-id>. We therefore
      // return only sessionId from the resume path; deploy.ts skips the session file
      // when undefined and `pa deploy --resume` fails fast with an actionable error.
      return { ...(sessionId ? { sessionId } : {}), exitCode, logFile: opts.logFile, ...(errorMessage ? { errorMessage } : {}) };
    }

    const args = ["run", "-m", opts.model ?? this.defaultModel, "--dangerously-skip-permissions"];
    if (sessionId) {
      args.push("--session", sessionId);
    }
    args.push("--format", "json");
    args.push(wrapperPrompt);

    if (opts.mode === "background") {
      const result = await this.runBackgroundCommand(args, { cwd, env, logFile: opts.logFile, ...(opts.repositoryLease ? { repositoryLease: opts.repositoryLease } : {}) });
      const captured = result.sessionId ?? sessionId;
      return { ...(captured ? { sessionId: captured } : {}), exitCode: 0, logFile: opts.logFile, metadata: { pid: result.pid, ...(result.repositoryLeaseTransferred ? { repositoryLeaseTransferred: true } : {}) } };
    }

    const result = this.runCommand
      ? this.runCommand(args, { cwd, env })
      : await runStreamingCommand(args, { cwd, env, deployId: opts.deployId, logFile: opts.logFile, outputPath: resolve(dirname(opts.primerPath), "opencode-output.jsonl") });
    if (this.runCommand) {
      if (opts.logFile) writeLog(opts.logFile, result.stdout, result.stderr);
      const outputPath = resolve(dirname(opts.primerPath), "opencode-output.jsonl");
      writeLog(outputPath, result.stdout, result.stderr);
    }
    const exitCode = result.status ?? 1;
    const errorMessage = adapterErrorMessage(result, exitCode);
    if (errorMessage) {
      appendActivityEvent(createActivityEvent({ deployId: opts.deployId, kind: "error", source: "opencode", body: errorMessage }), activityLogPath);
    }
    const captured = parseSessionId(result.stdout) ?? parseSessionId(result.stderr) ?? sessionId;
    return { ...(captured ? { sessionId: captured } : {}), exitCode, logFile: opts.logFile, ...(errorMessage ? { errorMessage } : {}) };
  }
}

function delayedLaunchError(runtime: string): Promise<Error> {
  return new Promise((resolveError) => setImmediate(() => resolveError(new Error(`runner-readiness: ${runtime} background supervisor did not expose a PID`))));
}

async function runAdvisoryInheritedCommand(args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }, onPid: (pid: number) => void): Promise<OpencodeCommandResult> {
  const child = spawn("opencode", args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ["inherit", "inherit", "pipe"] });
  let stderr = "", spawnError: Error | undefined;
  child.stderr?.on("data", (data: Buffer) => { stderr = tailString(stderr + data.toString("utf8"), STDERR_TAIL_BYTES); process.stderr.write(data); });
  const finished = new Promise<number | null>(resolve => { child.once("error", error => { spawnError = error; resolve(null); }); child.once("close", resolve); });
  if (child.pid) onPid(child.pid);
  // Elapsed deployment time never terminates the runtime. Readiness failure
  // and explicit supervisor shutdown keep their existing cleanup ownership.
  const status = await finished;
  return { status, stdout: "", stderr, ...(spawnError ? { spawnError } : {}) };
}

function runInheritedCommand(args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): OpencodeCommandResult {
  // stdin/stdout stay attached to the parent TTY so the opencode TUI renders normally.
  // stderr is piped so non-spawn failures (auth, model errors, mid-run crashes) leave
  // a captured tail in result.stderr; we replay it to the parent's stderr after the
  // child exits so users still see the message inline. spawnSync default 1 MiB buffer
  // is plenty since adapterErrorMessage truncates to STDERR_TAIL_BYTES.
  const result = spawnSync("opencode", args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ["inherit", "inherit", "pipe"],
    encoding: "utf-8",
  });
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  if (stderr.length > 0) process.stderr.write(stderr);
  return { status: result.status, stdout: "", stderr, ...(result.error ? { spawnError: result.error } : {}) };
}

function adapterErrorMessage(result: OpencodeCommandResult, exitCode: number): string | undefined {
  if (result.spawnError) return result.spawnError.message;
  if (exitCode === 0) return undefined;
  const tail = tailString(result.stderr, STDERR_TAIL_BYTES);
  return tail.length > 0 ? tail : `opencode exited with code ${exitCode}`;
}

// Truncates from the end by UTF-16 code units, not Unicode codepoints.
// For typical opencode stderr (ASCII + UTF-8) this is exact; multi-byte
// characters near the 2000-char boundary may be approximated. Acceptable
// for diagnostic logs — see review d-6be10b finding Sec-2.
function tailString(text: string, max: number): string {
  if (!text) return "";
  return text.length <= max ? text : text.slice(text.length - max);
}

interface StreamingCommandOpts {
  cwd: string;
  env: NodeJS.ProcessEnv;
  deployId: string;
  logFile?: string;
  outputPath: string;
}

function runStreamingCommand(args: string[], opts: StreamingCommandOpts): Promise<OpencodeCommandResult> {
  mkdirSync(dirname(opts.outputPath), { recursive: true });
  const log = opts.logFile ? createWriteStream(opts.logFile, { flags: "a" }) : undefined;
  const jsonl = createWriteStream(opts.outputPath, { flags: "a" });
  // Both this writer and the opencode plugin (~/.config/opencode/plugins/pa-safety-activity.js)
  // append to activity.jsonl concurrently. Intentional per requirements §6 — appendFileSync({flag:"a"})
  // line-flushed writes are atomic for sub-PIPE_BUF (4096-byte) lines; STDERR_TAIL_BYTES = 2000 guarantees that.
  // Out-of-order timestamps are acceptable per §9 R2 — consumers sort by timestamp.
  const activity = createOpencodeActivityWriter(opts.deployId, getDeployPaths(opts.deployId).activityLogPath);
  const child = spawn("opencode", args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";

  const collectStdout = (chunk: Buffer): void => {
    const text = chunk.toString("utf-8");
    stdout += text;
    log?.write(text);
    jsonl.write(text);
    activity.write(text);
  };
  const collectStderr = (chunk: Buffer): void => {
    const text = chunk.toString("utf-8");
    stderr = tailString(stderr + text, STDERR_TAIL_BYTES);
    log?.write(text);
    jsonl.write(text);
    activity.write(text);
  };

  child.stdout.on("data", collectStdout);
  child.stderr.on("data", collectStderr);

  return new Promise((resolvePromise) => {
    let spawnError: Error | undefined;
    child.on("error", (error) => {
      spawnError = error;
      stderr = tailString(stderr + error.message, STDERR_TAIL_BYTES);
      activity.write(JSON.stringify({ type: "error", timestamp: Date.now(), message: error.message }) + "\n");
    });
    child.on("close", (code) => {
      activity.flush();
      log?.end();
      jsonl.end();
      resolvePromise({ status: code ?? 1, stdout, stderr, ...(spawnError ? { spawnError } : {}) });
    });
  });
}

export function createOpencodeActivityWriter(deployId: string, activityLogPath: string): { write(text: string): void; flush(): void } {
  let pending = "";
  const processLine = (line: string): void => {
    if (!line.trim()) return;
    try {
      const raw = JSON.parse(line) as Record<string, unknown>;
      appendActivityEvent(opencodeJsonToActivityEvent(raw, deployId), activityLogPath);
    } catch {
      appendActivityEvent(createActivityEvent({ deployId, kind: "text", source: "opencode", body: line }), activityLogPath);
    }
  };
  return {
    write(text: string): void {
      pending += text;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) processLine(line);
    },
    flush(): void {
      processLine(pending);
      pending = "";
    },
  };
}

export function opencodeJsonToActivityEvent(raw: Record<string, unknown>, deployId: string): ActivityEvent {
  return createActivityEvent({
    deployId: String(raw["deployId"] ?? deployId),
    timestamp: normalizeTimestamp(raw["timestamp"]),
    kind: normalizeKind(raw),
    source: extractSource(raw),
    body: extractBody(raw),
    partType: extractPartType(raw),
    metadata: raw,
  });
}

export function buildPrimerLoadPrompt(primerPath: string): string {
  return `Read the deployment primer at '${primerPath}' using the Read tool and follow ALL instructions in it exactly. Start immediately. When finished, write the completion marker and exit.`;
}

export function resolveOpencodeModel(provider: string | undefined, model: string | undefined): string {
  const normalized = normalizeProvider(provider);
  const namespace = normalized === "minimax" ? "minimax-coding-plan" : normalized;
  if (model?.includes("/")) {
    if (!modelMatchesProvider(model, [namespace])) throw new Error(`Model namespace is incompatible with opa provider ${normalized}`);
    return model;
  }
  if (model) {
    if (normalized === "minimax") return `minimax-coding-plan/${model}`;
    return `${normalized}/${model}`;
  }
  return PROVIDER_DEFAULT_MODELS[normalized];
}

export function normalizeProvider(provider: string | undefined): OpencodeProvider {
  if (!provider || provider === "minimax") return "minimax";
  if (provider === "openai") return "openai";
  if (provider === "deepseek") return "deepseek";
  if (provider === "ollama-cloud") return "ollama-cloud";
  if (provider === "opencode-go") return "opencode-go";
  throw new Error(`Unsupported opa provider: ${provider}. Supported providers: minimax, openai, deepseek, ollama-cloud, opencode-go`);
}

/** Map the shared provider/model result to OpenCode's qualified model id. */
export function resolveOpencodeRuntimeConfig(config: EffectiveRuntimeConfig): EffectiveRuntimeConfig {
  try {
    const provider = normalizeProvider(config.provider ?? "ollama-cloud");
    return Object.freeze({ provider, model: resolveOpencodeModel(provider, config.model), source: config.source });
  } catch {
    const provider: OpencodeProvider = "ollama-cloud";
    const model = resolveOpencodeModel(provider, undefined);
    const warning = redactDiagnostic(
      `opa: incompatible provider/model ${formatRuntimePair(config.provider, config.model)}; falling back to ${formatRuntimePair(provider, model)}.`,
    );
    return Object.freeze({ provider, model, source: "fallback", warning });
  }
}

function writeLog(path: string, stdout: string, stderr: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, [stdout, stderr].filter(Boolean).join("\n"), "utf-8");
}

function parseSessionId(output: string): string | undefined {
  for (const line of output.split("\n").filter(Boolean)) {
    const id = parseSessionIdLine(line);
    if (id) return id;
  }
  return undefined;
}

function parseSessionIdLine(line: string): string | undefined {
  try {
    const raw = JSON.parse(line) as Record<string, unknown>;
    const session = raw["sessionID"] ?? raw["sessionId"] ?? raw["session_id"] ?? raw["id"];
    if (typeof session === "string" && session.length > 0) return session;
  } catch {
    const match = line.match(/session(?:ID|Id|_id)?["':=\s]+([a-zA-Z0-9_-]+)/);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

// Line-buffered session-id parser: opencode JSON streams may split a sessionID
// line across multiple stdout chunks, so per-chunk regex/JSON.parse is unsafe
// (review d-f412e8 Sec-3). Accumulate until newline; only inspect complete lines.
export function createOpencodeSessionIdParser(): { write(text: string): void; flush(): string | undefined } {
  let pending = "";
  let captured: string | undefined;
  const inspect = (line: string): void => {
    if (captured || !line.trim()) return;
    const id = parseSessionIdLine(line);
    if (id) captured = id;
  };
  return {
    write(text: string): void {
      if (captured) return;
      pending += text;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) inspect(line);
    },
    flush(): string | undefined {
      if (!captured && pending) inspect(pending);
      pending = "";
      return captured;
    },
  };
}

function normalizeKind(raw: Record<string, unknown>): ActivityEvent["kind"] {
  const part = recordValue(raw["part"]);
  const state = recordValue(part?.["state"]);
  const status = String(state?.["status"] ?? "").toLowerCase();
  const type = String(raw["type"] ?? raw["kind"] ?? part?.["type"] ?? raw["role"] ?? "text").toLowerCase();
  if (["error", "failed", "failure"].includes(status)) return "error";
  if (type.includes("tool") && ["completed", "success", "done"].includes(status)) return "tool_result";
  if (type.includes("tool") && type.includes("result")) return "tool_result";
  if (type.includes("tool")) return "tool_use";
  if (type.includes("think") || type.includes("reason")) return "thinking";
  if (type.includes("error")) return "error";
  return "text";
}

function extractBody(raw: Record<string, unknown>): string {
  const part = recordValue(raw["part"]);
  const state = recordValue(part?.["state"]);
  const input = recordValue(state?.["input"]);
  const tool = stringValue(part?.["tool"] ?? raw["tool"]);
  if (tool) {
    const status = stringValue(state?.["status"]);
    const description = stringValue(input?.["description"] ?? input?.["command"] ?? input?.["filePath"] ?? input?.["file_path"] ?? input?.["pattern"] ?? input?.["url"]);
    return sanitizeStreamBody([tool, status, description].filter(Boolean).join(" "));
  }
  const body = part?.["text"] ?? part?.["thinking"] ?? raw["text"] ?? raw["content"] ?? raw["message"] ?? raw["body"] ?? raw["type"] ?? "";
  return sanitizeStreamBody(typeof body === "string" ? body : JSON.stringify(body));
}

function sanitizeStreamBody(value: string): string {
  let result = value;
  for (const pattern of STREAM_SECRET_PATTERNS) result = result.replace(pattern, "[REDACTED]");
  return result.length > STREAM_BODY_MAX_CHARS ? `${result.slice(0, STREAM_BODY_MAX_CHARS - 3)}...` : result;
}

function extractSource(raw: Record<string, unknown>): string {
  const sessionId = stringValue(raw["sessionID"] ?? raw["sessionId"] ?? raw["session_id"]);
  return sessionId ? sessionId.slice(0, 8) : "opencode";
}

function extractPartType(raw: Record<string, unknown>): string | undefined {
  const part = recordValue(raw["part"]);
  return stringValue(raw["partType"] ?? raw["part_type"] ?? part?.["type"] ?? raw["type"]);
}

function normalizeTimestamp(value: unknown): string | undefined {
  if (typeof value === "string") return parseTimestamp(value).toISOString();
  if (typeof value === "number" && Number.isFinite(value)) return nowUtc(new Date(value));
  return undefined;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function basenameDeployId(deployDir: string): string {
  return deployDir.split(/[\\/]/).filter(Boolean).at(-1) ?? "unknown";
}

function pickBackgroundEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "PA_AI_USAGE_HOME", "PA_REGISTRY_DB", "PA_DEPLOYMENT_ID", "PA_DEPLOYMENT_DIR", "PA_ARTIFACT_ADAPTER", "PA_ARTIFACT_OWNER_PID", "PA_ACTIVITY_LOG", "PA_TEAM", "PA_MODE", "PA_TICKET_ID", "PA_REPO", "PA_PROVIDER", "PA_MODEL", "PA_TEAM_MODEL", "PA_AGENT_MODEL", "PA_MAX_RUNTIME"] as const) {
    if (env[key]) picked[key] = env[key]!;
  }
  return picked;
}
