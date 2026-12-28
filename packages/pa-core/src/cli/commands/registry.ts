import { lstatSync, readFileSync } from "node:fs";
import { formatBoundedFiveFieldDiagnostic } from "../../repos.js";
import { resolve } from "node:path";
import { getDeployPaths } from "../../deploy/paths.js";
import { PA_PI_EXECUTION_MODE_ENV, appendRegistryEvent, associateDeploymentTicket, getDb, getDeploymentEvents, queryDeploymentStatus, queryDeploymentStatuses, reconcileTerminalRegistryEventIfAbsent, writePiForegroundCompletion } from "../../registry/index.js";
import { holdTrackedLock } from "../../registry/db.js";
import { nowUtc, parseTimestamp } from "../../time.js";
import type { DeploymentStatus } from "../../types.js";
import { isSupportedRuntime } from "../../deploy/runtime-config.js";
import { formatRegistryList, formatRegistryShow, formatTicketAssociationResult } from "../formatters.js";
import type { CliIo } from "../utils.js";
import { consumeJsonFlag, groupBy, isDeploymentStatus, isProcessAlive, parseLimitOnly, parseRatingOptions, printError } from "../utils.js";

function parseRegistryListArgs(argv: string[]): { team?: string; status?: DeploymentStatus["status"]; ticket?: string; limit?: number; since?: string; json?: boolean } | { error: string } {
  const opts: { team?: string; status?: DeploymentStatus["status"]; ticket?: string; limit?: number; since?: string; json?: boolean } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") opts.json = true;
    else if (arg === "--team") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return { error: "--team requires a value" };
      opts.team = value;
      i += 1;
    } else if (arg === "--status") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return { error: "--status requires a value" };
      if (!isDeploymentStatus(value)) return { error: `Invalid status '${value}'. Must be one of: running, success, partial, failed, crashed, dead, unknown` };
      opts.status = value as DeploymentStatus["status"];
      i += 1;
    } else if (arg === "--ticket") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return { error: "--ticket requires a value" };
      opts.ticket = value;
      i += 1;
    } else if (arg === "--since") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return { error: "--since requires a value" };
      opts.since = value;
      i += 1;
    } else if (arg === "--limit") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return { error: "--limit requires a value" };
      const limit = Number(value);
      if (!Number.isInteger(limit) || limit < 1) return { error: "--limit must be a positive integer" };
      opts.limit = limit;
      i += 1;
    } else return { error: `Unsupported registry list option: ${arg}` };
  }
  return opts;
}

function printRegistryListHelp(io: Required<CliIo>): void {
  io.stdout("Usage: registry list [options]");
  io.stdout("");
  io.stdout("List deployments in the registry.");
  io.stdout("");
  io.stdout("Options:");
  io.stdout("  --json              Output as JSON");
  io.stdout("  --team <name>       Filter by team");
  io.stdout("  --status <status>   Filter by status (running, success, partial, failed, crashed, dead, unknown)");
  io.stdout("  --ticket <id>       Filter by projected current ticket");
  io.stdout("  --since <date>      Filter by start date (ISO 8601)");
  io.stdout("  --limit <n>         Limit results (default: 20)");
  io.stdout("");
  io.stdout("Examples:");
  io.stdout("  registry list");
  io.stdout("  registry list --team builder --status running");
  io.stdout("  registry list --ticket PAP-225");
  io.stdout("  registry list --limit 5 --json");
}

function printRegistryShowHelp(io: Required<CliIo>): void {
  io.stdout("Usage: registry show <deploy-id> [options]");
  io.stdout("");
  io.stdout("Show details for a specific deployment.");
  io.stdout("");
  io.stdout("Options:");
  io.stdout("  --json              Output as JSON");
  io.stdout("");
  io.stdout("Examples:");
  io.stdout("  registry show d-abc123");
  io.stdout("  registry show d-abc123 --json");
}

function printRegistryCompleteHelp(io: Required<CliIo>): void {
  io.stdout("Usage: registry complete <deploy-id> [options]");
  io.stdout("");
  io.stdout("Mark a deployment as complete with a final status.");
  io.stdout("");
  io.stdout("Options:");
  io.stdout("  --status <status>   Completion status: success, partial, failed (required)");
  io.stdout("  --summary <text>    Summary of results");
  io.stdout("  --log-file <path>   Path to log file");
  io.stdout("  --fallback          Skip if terminal event already exists");
  io.stdout("  --rating-* <n>      Rating values (--rating-overall, --rating-productivity, etc.)");
  io.stdout("");
  io.stdout("Examples:");
  io.stdout("  registry complete d-abc123 --status success --summary \"All tasks done\"");
  io.stdout("  registry complete d-abc123 --status partial --fallback");
}

function printRegistryUpdateHelp(io: Required<CliIo>): void {
  io.stdout("Usage: registry update <deploy-id> [options]");
  io.stdout("");
  io.stdout("Update deployment metadata or atomically associate its projected current ticket.");
  io.stdout("");
  io.stdout("Options:");
  io.stdout("  --status <status>   Update status (success, partial, failed)");
  io.stdout("  --summary <text>    Update summary");
  io.stdout("  --log-file <path>   Update log file path");
  io.stdout("  --note <text>       Add a note");
  io.stdout("  --rating-* <n>      Rating values (--rating-overall, --rating-productivity, etc.)");
  io.stdout("  --ticket <id>       Associate this existing same-project ticket");
  io.stdout("  --expected-ticket <id|none> Compare-and-set expected current ticket");
  io.stdout("  --actor <name>      Required association audit actor (1-128 characters)");
  io.stdout("  --reason <text>     Required association reason (1-1000 characters)");
  io.stdout("");
  io.stdout("Ticket association flags must be supplied together and cannot be mixed with metadata fields.");
  io.stdout("");
  io.stdout("Examples:");
  io.stdout("  registry update d-abc123 --status success --summary \"Completed\"");
  io.stdout("  registry update d-abc123 --note \"Follow-up needed\"");
  io.stdout("  registry update d-abc123 --ticket PAP-225 --expected-ticket none --actor sinh --reason \"Ticket established\"");
}

function printRegistrySearchHelp(io: Required<CliIo>): void {
  io.stdout("Usage: registry search <query> [options]");
  io.stdout("");
  io.stdout("Search deployments by keyword across IDs, teams, summaries, and notes.");
  io.stdout("");
  io.stdout("Options:");
  io.stdout("  --limit <n>         Limit results (default: 20)");
  io.stdout("");
  io.stdout("Examples:");
  io.stdout("  registry search builder");
  io.stdout("  registry search failed --limit 10");
}

function printRegistryAnalyticsHelp(io: Required<CliIo>): void {
  io.stdout("Usage: registry analytics [options]");
  io.stdout("");
  io.stdout("Show deployment analytics and trends.");
  io.stdout("");
  io.stdout("Options:");
  io.stdout("  --view <name>       View type: daily, teams, ratings");
  io.stdout("  --team <name>       Filter by team");
  io.stdout("  --since <date>      Filter by start date (ISO 8601)");
  io.stdout("");
  io.stdout("Examples:");
  io.stdout("  registry analytics");
  io.stdout("  registry analytics --view ratings");
  io.stdout("  registry analytics --team builder --since 2026-07-01");
}

function printRegistryCleanHelp(io: Required<CliIo>): void {
  io.stdout("Usage: registry clean [options]");
  io.stdout("");
  io.stdout("Find and optionally mark orphaned running deployments as crashed.");
  io.stdout("Excludes Codex. Check pa status <deploy-id> with the PA owner.");
  io.stdout("");
  io.stdout("Options:");
  io.stdout("  --mark-dead         Actually mark orphans as crashed (dry-run by default)");
  io.stdout("  --dry-run           Explicit dry-run (default behavior)");
  io.stdout("  --threshold <hours> Age threshold in hours (default: 6)");
  io.stdout("");
  io.stdout("Examples:");
  io.stdout("  registry clean");
  io.stdout("  registry clean --mark-dead");
  io.stdout("  registry clean --threshold 12 --mark-dead");
}

function printRegistrySweepHelp(io: Required<CliIo>): void {
  io.stdout("Usage: registry sweep [options]");
  io.stdout("");
  io.stdout("Bulk sweep excludes Codex. Check pa status <deploy-id> with the PA owner.");
  io.stdout("For one verified abandoned Codex launch, run pa registry sweep --codex <deploy-id> --fix.");
  io.stdout("This records a crash only after checking launcher ownership and child absence.");
  io.stdout("");
  io.stdout("Options:");
  io.stdout("  --fix               Write fallback completion markers (dry-run by default)");
  io.stdout("  --dry-run           Explicit dry-run (default behavior)");
  io.stdout("");
  io.stdout("Examples:");
  io.stdout("  registry sweep");
  io.stdout("  registry sweep --fix");
}

function printRegistryHelp(io: Required<CliIo>): void {
  io.stdout("Usage: registry <subcommand> [options]");
  io.stdout("");
  io.stdout("Manage the deployment registry.");
  io.stdout("");
  io.stdout("Subcommands:");
  io.stdout("  list                List deployments");
  io.stdout("  show                Show deployment details");
  io.stdout("  complete            Mark deployment as complete");
  io.stdout("  update              Update deployment metadata");
  io.stdout("  search              Search deployments");
  io.stdout("  analytics           Show deployment analytics");
  io.stdout("  clean               Clean orphaned deployments");
  io.stdout("  sweep               Sweep orphaned deployments");
  io.stdout("");
  io.stdout("Run 'registry <subcommand> --help' for detailed usage.");
}

function runRegistryComplete(argv: string[], io: Required<CliIo>): number {
  if (argv[0] === "--help" || argv[0] === "-h") {
    printRegistryCompleteHelp(io);
    return 0;
  }
  const [deployId, ...rest] = argv;
  if (!deployId) {
    io.stderr("registry complete requires deploy-id");
    return 1;
  }
  const deployment = queryDeploymentStatus(deployId);
  if (!deployment) {
    io.stderr(`Deployment not found: ${deployId}`);
    return 1;
  }
  if (deployment.runtime === "agy") return printError("agy completion was not recorded.\n" + formatBoundedFiveFieldDiagnostic({
    condition: "PA did not accept a completion declaration",
    source: "agy tracking lifecycle",
    reason: "Only the tracking launcher records native exit. A normal exit records a partial outcome",
    correction: "Inspect the existing deployment with pa status. Impact: read-only. Actor: operator. Approval: none. Prerequisite: deployment access",
    resumeAction: "Wait for the tracking launcher to settle or ask the PA owner to reconcile an unresolved deployment",
  }), io);
  const parsed = parseRegistryCompleteArgs(rest);
  if ("error" in parsed) {
    io.stderr(parsed.error);
    return 1;
  }
  const events = getDeploymentEvents(deployId);
  if (parsed.fallback && events.some((event) => event.event === "completed" || event.event === "crashed")) {
    io.stdout("Skipping: deployment already has terminal event");
    return 0;
  }
  const staging = piForegroundStagingTarget(deployId, deployment);
  if (staging.kind === "error") return printError(staging.error, io);
  if (staging.kind === "stage") {
    try {
      writePiForegroundCompletion(staging.deployDir, {
        type: "registry_complete",
        deploymentId: deployId,
        status: parsed.status,
        timestamp: nowUtc(),
        ...(parsed.summary ? { summary: parsed.summary } : {}),
        ...(parsed.logFile ? { logFile: parsed.logFile } : {}),
        ...(parsed.rating ? { rating: parsed.rating } : {}),
        ...(parsed.fallback ? { fallback: true } : {}),
      });
    } catch (error) {
      if (deployment.runtime === "codex") return printError("Codex completion was not staged.\n" + formatBoundedFiveFieldDiagnostic({
        condition: "PA could not save the requested result", source: "Tracked completion file",
        reason: "The deployment folder could not accept the completion record",
        correction: "Check storage and permissions for the deployment. Impact: read-only. Actor: operator. Approval: none. Prerequisite: deployment access",
        resumeAction: "After storage is available, retry from the same active session",
      }), io);
      return printError(`Could not stage foreground Pi completion: ${error instanceof Error ? error.message : String(error)}`, io);
    }
    if (deployment.runtime === "codex") {
      io.stdout(`Staged ${parsed.status} for ${deployId}. PA checks the outcome when Codex exits. Follow it with pa status ${deployId}.`);
      return 0;
    }
    io.stdout(`Staged ${deployId} with status ${parsed.status}; completion publishes when foreground ${deployment.runtime === "claudecode" ? "Claude Code" : "Pi"} exits`);
    return 0;
  }
  appendRegistryEvent({ deployment_id: deployId, team: deployment.team, event: "completed", timestamp: nowUtc(), status: parsed.status, summary: parsed.summary, log_file: parsed.logFile, rating: parsed.rating, fallback: parsed.fallback });
  io.stdout(`Completed ${deployId} with status ${parsed.status}`);
  return 0;
}

function piForegroundStagingTarget(deployId: string, deployment: DeploymentStatus): { kind: "immediate" } | { kind: "stage"; deployDir: string } | { kind: "error"; error: string } {
  if (deployment.runtime === "codex") {
    const dir = getDeployPaths(deployId).deployDir;
    try {
      const launch = JSON.parse(readFileSync(resolve(dir, "codex-launch.json"), "utf8"));
      if (deployment.status === "running" && process.env.PA_TRACK_ONLY === "1" &&
          process.env.PA_DEPLOYMENT_ID === deployId && process.env.PA_DEPLOYMENT_DIR === dir &&
          launch.nonce && launch.nonce === process.env.PA_CODEX_LAUNCH && launch.cwd === deployment.repo &&
          process.env[PA_PI_EXECUTION_MODE_ENV] === "foreground") return { kind: "stage", deployDir: dir };
    } catch { /* Never publish immediately for an unverified Codex caller. */ }
    return { kind: "error", error: "Codex completion was not staged.\n" + formatBoundedFiveFieldDiagnostic({
      condition: "PA could not stage the requested result", source: "Tracked Codex session identity",
      reason: "The running launch and caller could not be matched",
      correction: "Inspect pa status for the deployment. Impact: read-only. Actor: operator. Approval: none. Prerequisite: registry access",
      resumeAction: "Only the matching active session can stage its own result before exit",
    }) };
  }
  if (process.env[PA_PI_EXECUTION_MODE_ENV] !== "foreground" || process.env["PA_DEPLOYMENT_ID"] !== deployId || !isSupportedRuntime(deployment.runtime) || deployment.status !== "running") return { kind: "immediate" };
  const configured = process.env["PA_DEPLOYMENT_DIR"]?.trim();
  if (!configured) return { kind: "error", error: "Cannot stage foreground Pi completion: PA_DEPLOYMENT_DIR is missing" };
  const expected = getDeployPaths(deployId).deployDir;
  if (resolve(configured) !== resolve(expected)) return { kind: "error", error: "Cannot stage foreground Pi completion: deployment directory does not match the live deployment" };
  return { kind: "stage", deployDir: expected };
}

function parseRegistryCompleteArgs(argv: string[]): { status: "success" | "partial" | "failed"; summary?: string; logFile?: string; rating?: { source: "agent" | "system" | "user"; overall: number; productivity?: number; quality?: number; efficiency?: number; insight?: number }; fallback?: boolean } | { error: string } {
  const opts: { status?: "success" | "partial" | "failed"; summary?: string; logFile?: string; fallback?: boolean } = {};
  const ratingValues: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--status") {
      const value = argv[i + 1];
      if (value !== "success" && value !== "partial" && value !== "failed") return { error: "--status must be success, partial, or failed" };
      opts.status = value;
      i += 1;
    } else if (arg === "--summary") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return { error: "--summary requires a value" };
      opts.summary = value;
      i += 1;
    } else if (arg === "--log-file") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return { error: "--log-file requires a value" };
      opts.logFile = value;
      i += 1;
    } else if (arg === "--fallback") opts.fallback = true;
    else if (arg.startsWith("--rating-")) {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return { error: `${arg} requires a value` };
      ratingValues[arg] = value;
      i += 1;
    } else return { error: `Unsupported registry complete option: ${arg}` };
  }
  const rating = parseRatingOptions(ratingValues);
  if ("error" in rating) return rating;
  return opts.status ? { status: opts.status, summary: opts.summary, logFile: opts.logFile, fallback: opts.fallback, rating: rating.rating } : { error: "--status is required" };
}

function runRegistryUpdate(argv: string[], io: Required<CliIo>, deprecatedAlias: boolean): number {
  if (argv[0] === "--help" || argv[0] === "-h") {
    printRegistryUpdateHelp(io);
    return 0;
  }
  const [deployId, ...rest] = argv;
  if (!deployId) return printError("registry update requires deploy-id", io);
  const parsed = parseRegistryUpdateArgs(rest);
  if ("error" in parsed) return printError(parsed.error, io);
  if (parsed.kind === "association") {
    if (deprecatedAlias) return printError("registry amend does not support ticket association; use registry update", io);
    const result = associateDeploymentTicket({
      deploymentId: deployId,
      ticketId: parsed.ticket,
      expectedTicketId: parsed.expectedTicket,
      actor: parsed.actor,
      reason: parsed.reason,
    });
    io.stdout(formatTicketAssociationResult(result));
    return 0;
  }
  const events = getDeploymentEvents(deployId);
  const started = events.find((event) => event.event === "started");
  if (!started) return printError(`Deployment not found: ${deployId}`, io);
  if (deprecatedAlias) io.stderr("Warning: `pa registry amend` is deprecated. Use `pa registry update` instead.");
  appendRegistryEvent({ deployment_id: deployId, team: started.team, event: "updated", timestamp: nowUtc(), status: parsed.status, summary: parsed.summary, log_file: parsed.logFile, rating: parsed.rating, note: parsed.note });
  io.stdout(`${deprecatedAlias ? "Amended" : "Updated"}: ${deployId} - ${parsed.summary ?? parsed.note ?? "update recorded"}`);
  return 0;
}

type RegistryUpdateArgs =
  | { kind: "association"; ticket: string; expectedTicket: string | null; actor: string; reason: string }
  | { kind: "metadata"; status?: "success" | "partial" | "failed"; summary?: string; logFile?: string; note?: string; rating?: { source: "agent" | "system" | "user"; overall: number; productivity?: number; quality?: number; efficiency?: number; insight?: number } };

function parseRegistryUpdateArgs(argv: string[]): RegistryUpdateArgs | { error: string } {
  const opts: { status?: "success" | "partial" | "failed"; summary?: string; logFile?: string; note?: string } = {};
  const association: { ticket?: string; expectedTicket?: string | null; actor?: string; reason?: string } = {};
  const associationFlags = new Set<string>();
  const ratingValues: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--status") {
      const value = argv[i + 1];
      if (value !== "success" && value !== "partial" && value !== "failed") return { error: "--status must be success, partial, or failed" };
      opts.status = value;
      i += 1;
    } else if (arg === "--summary" || arg === "--log-file" || arg === "--note") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return { error: `${arg} requires a value` };
      if (arg === "--summary") opts.summary = value;
      else if (arg === "--log-file") opts.logFile = value;
      else opts.note = value;
      i += 1;
    } else if (arg === "--ticket" || arg === "--expected-ticket" || arg === "--actor" || arg === "--reason") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) return { error: `${arg} requires a value` };
      associationFlags.add(arg);
      if (arg === "--ticket") association.ticket = value;
      else if (arg === "--expected-ticket") association.expectedTicket = value === "none" ? null : value;
      else if (arg === "--actor") association.actor = value;
      else association.reason = value;
      i += 1;
    } else if (arg.startsWith("--rating-")) {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return { error: `${arg} requires a value` };
      ratingValues[arg] = value;
      i += 1;
    } else return { error: `Unsupported registry update option: ${arg}` };
  }
  const rating = parseRatingOptions(ratingValues);
  if ("error" in rating) return rating;
  const metadataRequested = Boolean(opts.status || opts.summary || opts.logFile || opts.note || rating.rating);
  if (associationFlags.size > 0) {
    if (metadataRequested) return { error: "Ticket association flags cannot be mixed with status, summary, log-file, note, or rating updates." };
    const requiredFlags = ["--ticket", "--expected-ticket", "--actor", "--reason"];
    const missing = requiredFlags.filter((flag) => !associationFlags.has(flag));
    if (missing.length > 0) return { error: `Ticket association requires --ticket, --expected-ticket, --actor, and --reason (missing: ${missing.join(", ")}).` };
    return { kind: "association", ticket: association.ticket!, expectedTicket: association.expectedTicket!, actor: association.actor!, reason: association.reason! };
  }
  if (!metadataRequested) return { error: "At least one field is required. Use --summary, --status, --log-file, --rating-*, --note, or all ticket association flags." };
  return { kind: "metadata", ...opts, rating: rating.rating };
}

function runRegistrySearch(argv: string[], io: Required<CliIo>): number {
  if (argv[0] === "--help" || argv[0] === "-h") {
    printRegistrySearchHelp(io);
    return 0;
  }
  const [query, ...rest] = argv;
  if (!query?.trim()) return printError("Search query cannot be empty", io);
  const parsed = parseLimitOnly(rest, "registry search");
  if ("error" in parsed) return printError(parsed.error, io);
  const needle = query.toLowerCase();
  const eventDeployIds = new Set((getDb().prepare("SELECT deployment_id, team, event, summary, note, objective FROM registry_events ORDER BY timestamp DESC").all() as Array<Record<string, unknown>>)
    .filter((row) => `${row["deployment_id"] ?? ""} ${row["team"] ?? ""} ${row["event"] ?? ""} ${row["summary"] ?? ""} ${row["note"] ?? ""} ${row["objective"] ?? ""}`.toLowerCase().includes(needle))
    .map((row) => String(row["deployment_id"])));
  const matches = queryDeploymentStatuses().filter((deployment) => eventDeployIds.has(deployment.deploy_id) || `${deployment.deploy_id} ${deployment.team} ${deployment.status} ${deployment.summary ?? ""} ${deployment.objective ?? ""}`.toLowerCase().includes(needle)).slice(0, parsed.limit ?? 20);
  if (matches.length === 0) {
    io.stdout("No results found.");
    return 0;
  }
  io.stdout(formatRegistryList(matches));
  return 0;
}

function runRegistryAnalytics(argv: string[], io: Required<CliIo>): number {
  if (argv[0] === "--help" || argv[0] === "-h") {
    printRegistryAnalyticsHelp(io);
    return 0;
  }
  const opts = parseRegistryAnalyticsArgs(argv);
  if ("error" in opts) return printError(opts.error, io);
  let deployments = queryDeploymentStatuses();
  if (opts.team) deployments = deployments.filter((deployment) => deployment.team === opts.team);
  if (opts.since) deployments = deployments.filter((deployment) => deployment.started_at >= opts.since!);
  if (!opts.view || opts.view === "daily") {
    io.stdout("=== Deployments Per Day ===");
    for (const [day, rows] of groupBy(deployments, (deployment) => deployment.started_at.slice(0, 10))) io.stdout(`${day.padEnd(12)} ${String(rows.length).padEnd(8)} ${rows.filter((d) => d.status === "success").length}`);
  }
  if (!opts.view || opts.view === "teams") {
    io.stdout("=== Team Activity ===");
    for (const [team, rows] of groupBy(deployments, (deployment) => deployment.team)) io.stdout(`${team.padEnd(20)} ${String(rows.length).padEnd(8)} ${rows[0]?.started_at ?? ""}`);
  }
  if (!opts.view || opts.view === "ratings") {
    io.stdout("=== Rating Trends ===");
    io.stdout("Date         Team             Deploy       SelfSrc  Self    EvalSrc  Eval    HumanAgency");
    const deploymentsById = new Map(queryDeploymentStatuses().map((deployment) => [deployment.deploy_id, deployment]));
    const selfRows = (getDb().prepare("SELECT deployment_id, team, timestamp, rating FROM registry_events WHERE rating IS NOT NULL ORDER BY timestamp DESC LIMIT 120").all() as Array<{ deployment_id: string; team: string; timestamp: string; rating: string }>)
      .filter((row) => !opts.team || row.team === opts.team);
    const evaluatorRows = getDb().prepare(`
      SELECT target_deployment_id, evaluator_deployment_id, created_at, rating
      FROM evaluator_ratings
      ORDER BY created_at DESC
      LIMIT 120
    `).all() as Array<{ target_deployment_id: string; evaluator_deployment_id: string; created_at: string; rating: string }>;
    const latestEvaluatorByTarget = new Map<string, { target_deployment_id: string; evaluator_deployment_id: string; created_at: string; rating: string }>();
    for (const row of evaluatorRows) if (!latestEvaluatorByTarget.has(row.target_deployment_id)) latestEvaluatorByTarget.set(row.target_deployment_id, row);

    const seen = new Set<string>();
    for (const row of selfRows) {
      const selfRating = JSON.parse(row.rating) as { source?: string; overall?: number };
      const evaluator = latestEvaluatorByTarget.get(row.deployment_id);
      const evaluatorRating = evaluator ? JSON.parse(evaluator.rating) as { source?: string; overall?: number; metrics?: { human_agency?: number } } : undefined;
      io.stdout(`${row.timestamp.slice(0, 10).padEnd(12)} ${row.team.padEnd(16)} ${row.deployment_id.padEnd(12)} ${String(selfRating.source ?? "agent").padEnd(8)} ${String(selfRating.overall ?? "N/A").padEnd(7)} ${String(evaluatorRating?.source ?? "N/A").padEnd(8)} ${String(evaluatorRating?.overall ?? "N/A").padEnd(7)} ${String(evaluatorRating?.metrics?.human_agency ?? "N/A")}`);
      seen.add(row.deployment_id);
    }

    for (const evaluator of latestEvaluatorByTarget.values()) {
      if (seen.has(evaluator.target_deployment_id)) continue;
      const deployment = deploymentsById.get(evaluator.target_deployment_id);
      if (opts.team && deployment?.team !== opts.team) continue;
      const evaluatorRating = JSON.parse(evaluator.rating) as { source?: string; overall?: number; metrics?: { human_agency?: number } };
      io.stdout(`${evaluator.created_at.slice(0, 10).padEnd(12)} ${(deployment?.team ?? "unknown").padEnd(16)} ${evaluator.target_deployment_id.padEnd(12)} ${"N/A".padEnd(8)} ${"N/A".padEnd(7)} ${String(evaluatorRating.source ?? "system").padEnd(8)} ${String(evaluatorRating.overall ?? "N/A").padEnd(7)} ${String(evaluatorRating.metrics?.human_agency ?? "N/A")}`);
    }
  }
  return 0;
}

function parseRegistryAnalyticsArgs(argv: string[]): { view?: "daily" | "teams" | "ratings"; team?: string; since?: string } | { error: string } {
  const opts: { view?: "daily" | "teams" | "ratings"; team?: string; since?: string } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const value = argv[i + 1];
    if (arg === "--view") {
      if (value !== "daily" && value !== "teams" && value !== "ratings") return { error: "--view must be daily, teams, or ratings" };
      opts.view = value;
      i += 1;
    } else if (arg === "--team" || arg === "--since") {
      if (!value || value.startsWith("-")) return { error: `${arg} requires a value` };
      if (arg === "--team") opts.team = value;
      else opts.since = value;
      i += 1;
    } else return { error: `Unsupported registry analytics option: ${arg}` };
  }
  return opts;
}

function runRegistryClean(argv: string[], io: Required<CliIo>): number {
  if (argv[0] === "--help" || argv[0] === "-h") {
    printRegistryCleanHelp(io);
    return 0;
  }
  const opts = parseRegistryCleanArgs(argv);
  if ("error" in opts) return printError(opts.error, io);
  const thresholdMs = opts.thresholdHours * 60 * 60 * 1000;
  const now = Date.now();
  // Neither age nor the native child PID proves the Codex launcher has
  // stopped finalizing. Preserve its ownership even before PID publication.
  const orphans = queryDeploymentStatuses().filter((deployment) => deployment.runtime !== "codex" && deployment.runtime !== "agy" && deployment.status === "running" && now - parseTimestamp(deployment.started_at).getTime() > thresholdMs);
  if (orphans.length === 0) {
    io.stdout("No orphaned deployments found.");
    return 0;
  }
  io.stdout(`Found ${orphans.length} orphaned deployment(s) (running > ${opts.thresholdHours}h):`);
  for (const deployment of orphans) io.stdout(`${deployment.deploy_id.padEnd(12)} ${deployment.team.padEnd(12)} ${deployment.started_at}`);
  if (!opts.markDead) {
    io.stdout("Dry-run: no changes made. Use --mark-dead to mark them as crashed.");
    return 0;
  }
  for (const deployment of orphans) appendRegistryEvent({ deployment_id: deployment.deploy_id, team: deployment.team, event: "crashed", timestamp: nowUtc(), exit_code: -1, summary: "Marked as dead by registry clean" });
  return 0;
}

function parseRegistryCleanArgs(argv: string[]): { thresholdHours: number; markDead: boolean } | { error: string } {
  const opts = { thresholdHours: 6, markDead: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--mark-dead") opts.markDead = true;
    else if (arg === "--dry-run") {
      // dry-run is the default; accepted for compatibility.
    } else if (arg === "--threshold") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return { error: "--threshold requires a value" };
      const thresholdHours = Number.parseFloat(value);
      if (!Number.isFinite(thresholdHours) || thresholdHours <= 0) return { error: "--threshold must be a positive number" };
      opts.thresholdHours = thresholdHours;
      i += 1;
    } else return { error: `Unsupported registry clean option: ${arg}` };
  }
  return opts;
}

// Only the explicit, single-deployment operator route may settle abandoned
// Codex work. The exclusive lock fences a late supervisor until the registry
// records the crash. The supervisor rechecks the row after taking its lock.
function recoverCodex(argv: string[], io: Required<CliIo>): number {
  const [flag, id, fix] = argv;
  const blocked = (reason: string) => printError("Codex recovery blocked.\n" + formatBoundedFiveFieldDiagnostic({
    condition: "PA did not confirm recovery", source: "Registry sweep for one Codex deployment", reason,
    correction: "Inspect pa status --running and verify the original work. Impact: read-only. Actor: PA owner. Approval: none for inspection. Prerequisite: registry access",
    resumeAction: "Only the PA owner should run pa registry sweep --codex <deploy-id> --fix after confirming abandonment. This records a crash",
  }, 1900), io);
  if (argv.length !== 3 || flag !== "--codex" || !id || !/^d-[a-f0-9]{6}$/.test(id) || fix !== "--fix" ||
      process.env.PA_DEPLOYMENT_ID || process.env.PA_TRACK_ONLY) {
    return blocked("Recovery requires a standalone operator shell and one explicit Codex deployment ID with --fix");
  }
  try {
    const row = queryDeploymentStatus(id);
    if (row?.runtime !== "codex" || row.status !== "running") return blocked("The requested deployment is not a running Codex session");
    const dir = getDeployPaths(id).deployDir;
    using owner = holdTrackedLock(resolve(dir, "codex-owner.sqlite"), "recover", JSON.stringify([id, row.started_at]));
    const current = queryDeploymentStatus(id);
    if (current?.status !== "running" || current.runtime !== "codex" || current.started_at !== row.started_at) {
      return blocked("The original deployment has changed");
    }
    if (current.pid === undefined) {
      try {
        lstatSync(resolve(dir, "codex-spawning"));
        return blocked("The native launch began but the child identity is unknown");
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    } else {
      if (!Number.isSafeInteger(current.pid) || current.pid <= 0) return blocked("The native process identity is invalid");
      try {
        process.kill(current.pid, 0);
        return blocked("The recorded native process is still present");
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    const summary = "Codex launcher abandoned before settlement. Reconciled by the PA owner.";
    const result = reconcileTerminalRegistryEventIfAbsent({ event: "crashed", deployment_id: id, team: current.team,
      timestamp: nowUtc(), exit_code: -1, error: summary, summary });
    if (result.retainedExisting) return blocked("Another process already recorded a terminal outcome");
    io.stdout(`Recorded ${id} as crashed. Check pa status ${id} before retrying.`);
    return 0;
  } catch { return blocked("The launcher may still be active or PA could not verify exclusive ownership"); }
}

function runRegistrySweep(argv: string[], io: Required<CliIo>): number {
  if (argv[0] === "--help" || argv[0] === "-h") {
    printRegistrySweepHelp(io);
    return 0;
  }
  if (argv.includes("--codex")) return recoverCodex(argv, io);
  const fix = argv.includes("--fix");
  const unsupported = argv.find((arg) => arg !== "--fix" && arg !== "--dry-run");
  if (unsupported) return printError(`Unsupported registry sweep option: ${unsupported}`, io);
  // Neither age nor the native child PID proves the Codex launcher has
  // stopped finalizing. Preserve its ownership even before PID publication.
  const orphans = queryDeploymentStatuses().filter((deployment) => deployment.runtime !== "codex" && deployment.runtime !== "agy" && deployment.status === "running" && (!deployment.pid || !isProcessAlive(deployment.pid)));
  if (orphans.length === 0) {
    io.stdout("No orphaned deployments found.");
    return 0;
  }
  io.stdout(`Found ${orphans.length} orphaned deployment(s):`);
  for (const deployment of orphans) io.stdout(`${deployment.deploy_id.padEnd(12)} ${deployment.team.padEnd(15)} ${deployment.pid ?? "none"}`);
  if (!fix) {
    io.stdout("Dry-run: no changes made. Use --fix to write fallback markers.");
    return 0;
  }
  for (const deployment of orphans) appendRegistryEvent({ deployment_id: deployment.deploy_id, team: deployment.team, event: "completed", timestamp: nowUtc(), status: "partial", summary: "Resolved by pa registry sweep (fallback)", fallback: true });
  io.stdout(`Swept ${orphans.length} orphaned deployment(s).`);
  return 0;
}

export function runRegistryCommand(argv: string[], io: Required<CliIo>): number {
  const [subcommand, ...rest] = argv;
  if (argv.length === 0 || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    printRegistryHelp(io);
    return 0;
  }
  if (subcommand === "list") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      printRegistryListHelp(io);
      return 0;
    }
    const opts = parseRegistryListArgs(rest);
    if ("error" in opts) {
      io.stderr(opts.error);
      return 1;
    }
    let deployments = queryDeploymentStatuses();
    if (opts.team) deployments = deployments.filter((deployment) => deployment.team === opts.team);
    if (opts.status) deployments = deployments.filter((deployment) => deployment.status === opts.status);
    if (opts.ticket) deployments = deployments.filter((deployment) => deployment.ticket_id === opts.ticket);
    if (opts.since) deployments = deployments.filter((deployment) => deployment.started_at >= opts.since!);
    const rows = deployments.slice(0, opts.limit ?? 20);
    io.stdout(opts.json ? JSON.stringify(rows, null, 2) : formatRegistryList(rows));
    return 0;
  }
  if (subcommand === "show") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      printRegistryShowHelp(io);
      return 0;
    }
    const deployId = rest[0];
    if (!deployId) {
      io.stderr("registry show requires deploy-id");
      return 1;
    }
    const deployment = queryDeploymentStatus(deployId);
    if (!deployment) {
      io.stderr(`Deployment not found: ${deployId}`);
      return 1;
    }
    const json = consumeJsonFlag(rest.slice(1));
    if ("error" in json) return printError(json.error, io);
    const events = getDeploymentEvents(deployment.deploy_id);
    const launchTicketId = events.find((event) => event.event === "started")?.ticket_id ?? null;
    io.stdout(json.json
      ? JSON.stringify({ ...deployment, launch_ticket_id: launchTicketId, current_ticket_id: deployment.ticket_id ?? null }, null, 2)
      : formatRegistryShow(deployment, events.length, launchTicketId));
    return 0;
  }
  if (subcommand === "complete") return runRegistryComplete(rest, io);
  if (subcommand === "update" || subcommand === "amend") return runRegistryUpdate(rest, io, subcommand === "amend");
  if (subcommand === "search") return runRegistrySearch(rest, io);
  if (subcommand === "analytics") return runRegistryAnalytics(rest, io);
  if (subcommand === "clean") return runRegistryClean(rest, io);
  if (subcommand === "sweep") return runRegistrySweep(rest, io);
  io.stderr(`Unknown registry subcommand: ${subcommand ?? ""}`.trim());
  io.stderr("Available subcommands: list, show, complete, update, amend, search, analytics, clean, sweep");
  return 1;
}
