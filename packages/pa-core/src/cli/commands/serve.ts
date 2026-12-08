import { DEFAULT_SERVE_HOST, DEFAULT_SERVE_PORT, runServeLifecycle } from "../../serve-lifecycle.js";
import type { ServeAction } from "../../serve-lifecycle.js";
import type { CliIo } from "../utils.js";
import { printError } from "../utils.js";
import { isLocalReviewBind, localReviewBridgeFailure } from "../../agent-api/routes/local-review.js";

interface ParsedServeArgs {
  port: number;
  host: string;
  background: boolean;
  cors: boolean;
  force: boolean;
  localReview: boolean;
}

function parseServeArgs(argv: string[], action: ServeAction): ParsedServeArgs | { error: string } {
  const opts: ParsedServeArgs = { port: DEFAULT_SERVE_PORT, host: DEFAULT_SERVE_HOST, background: false, cors: false, force: false, localReview: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--port") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return { error: "--port requires a value" };
      const port = Number.parseInt(value, 10);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) return { error: "--port must be an integer from 1 to 65535" };
      opts.port = port;
      i += 1;
    } else if (arg === "--host") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return { error: "--host requires a value" };
      opts.host = value;
      i += 1;
    } else if (arg === "--background") opts.background = true;
    else if (arg === "--cors") opts.cors = true;
    else if (arg === "--force") opts.force = true;
    else if (arg === "--local-review") opts.localReview = true;
    else return { error: `Unsupported serve option: ${arg}` };
  }
  if (opts.localReview && (action === "stop" || action === "status")) return { error: localReviewBridgeFailure("OPTIONS").message };
  if (opts.localReview && !isLocalReviewBind(opts.host)) return { error: localReviewBridgeFailure("BIND").message };
  if ((action === "stop" || action === "status") && (opts.background || opts.force || opts.cors)) return { error: `${action} only supports --host and --port options` };
  return opts;
}

export async function runServeCommand(command: string, argv: string[], io: Required<CliIo>): Promise<number> {
  const nested = command === "serve" && ["stop", "restart", "status"].includes(argv[0] ?? "") ? argv[0] : undefined;
  const action = (nested ?? (command === "serve" ? "start" : command === "serve-status" ? "status" : command)) as ServeAction;
  const args = nested ? argv.slice(1) : argv;
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout(serveUsageText(action));
    return 0;
  }
  const parsed = parseServeArgs(args, action);
  if ("error" in parsed) return printError(parsed.error, io);
  return runServeLifecycle({ ...parsed, action, io, env: process.env });
}

function serveUsageText(action: ServeAction): string {
  const reviewHelp = "\n--local-review: opt in to POST /api/documents/local-review; requires --host 127.0.0.1 or ::1.\nDecisions are local-unverified, not authenticated human consent. Any local process can read eligible reviews and decide.\nNo browser/forwarding/CORS support for this route; no publication, ref, queue or runner authority.";
  if (action === "start") return "Usage: serve [--port <port>] [--host <host>] [--background] [--cors] [--force] [--local-review]" + reviewHelp;
  if (action === "restart") return "Usage: restart [--port <port>] [--host <host>] [--background] [--cors] [--local-review]" + reviewHelp;
  return `Usage: ${action}`;
}
