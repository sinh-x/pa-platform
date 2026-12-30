// `ppa run` (PAP-419): the Pi side of the thin tracked launch. The shared behaviour
// lives in pa-core `deploy/tracked-run`; this file only builds the Pi command line
// and names the session file. It starts the `pi` on PATH with the operator's own
// settings, extensions and skills, and adds separate tracking and session utilities.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runTrackedSession, type TrackedEffortEvidenceReader, type TrackedRunDependencies, type TrackedRuntime } from "@pa-platform/pa-core";
import { PI_SESSION_POINTER } from "./track-extension.js";

/** Overrides the Pi executable for a tracked session. */
export const PI_RUN_BINARY_ENV = "PA_PPA_PI_BIN";
export const PI_SESSION_FILE = "session-id-pi.txt";

export interface PiRunDependencies extends TrackedRunDependencies {
  binary?: string; extensionPath?: string; utilitiesExtensionPath?: string;
  /** Active model registry evidence supplied by an installation owner, if available. */
  effortEvidence?: TrackedEffortEvidenceReader;
}

export function defaultTrackExtensionPath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "track-extension.js");
}

export function piTrackedRuntime(deps: PiRunDependencies = {}): TrackedRuntime {
  const env = deps.env ?? process.env;
  const binary = deps.binary ?? env[PI_RUN_BINARY_ENV] ?? "pi";
  const utilities = env["PA_RUN_UTILITIES"] !== "0";
  const localTools = "pa_bulletin, pa_registry, pa_status, pa_ticket";
  return {
    sessionHelpers: !utilities ? `omitted: Todo, Question, ${localTools}` : env["PA_RUN_TOOLS"] === "0" ? `Todo, Question; omitted: ${localTools}` : `Todo, Question, ${localTools}`,
    runtime: "pi", cli: "ppa", label: "Pi", defaultModel: "pi-default", acceptsProvider: true, sessionFileName: PI_SESSION_FILE,
    effort: { binary, evidence: deps.effortEvidence },
    compactDelivery: {},
    helpNotes: [
      "Adds Todo, Question, local PA tools and read-only context views.",
      "Set PA_RUN_UTILITIES=0 to omit the bundle, or PA_RUN_CONTEXT=0 to omit only the views.",
      "Loads Vim when bundled. Set PA_RUN_EDITORS=0 to skip bundled editors.",
      "Set PA_RUN_EDITORS=1 to load all editors included in your build.",
      "Set PA_RUN_TOOLS=0 to omit local PA tools.",
    ],
    command(launch) {
      const args = ["--session-id", launch.sessionId, "--append-system-prompt", launch.primerPath,
        ...(launch.hooks.resources.includes("pi.track@1") ? ["--extension", deps.extensionPath ?? defaultTrackExtensionPath()] : []),
        ...(!launch.hooks.selected.has("pi.utilities") ? [] : ["--extension", deps.utilitiesExtensionPath ?? fileURLToPath(new URL("./session-utilities-extension.js", import.meta.url))]),
        ...launch.skills.flatMap(skill => ["--skill", skill.path]),
        ...(launch.request.model ? ["--model", launch.request.model] : []), ...(launch.request.provider ? ["--provider", launch.request.provider] : []),
        ...(launch.effort ? ["--thinking", launch.effort.level] : []),
        ...launch.request.passthrough, ...(launch.prompt ? [launch.prompt] : [])];
      return { binary: launch.executable?.path ?? binary, args };
    },
    transcript(launch) {
      // Written by the track extension at session start. The session file is not copied.
      const pointer = resolve(launch.deployDir, PI_SESSION_POINTER);
      return existsSync(pointer) ? readFileSync(pointer, "utf8").trim() || undefined : undefined;
    },
  };
}

export function runTrackedPi(argv: readonly string[], deps: PiRunDependencies = {}): Promise<number> {
  return runTrackedSession(argv, piTrackedRuntime(deps), deps);
}
