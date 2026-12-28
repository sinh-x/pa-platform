import { lstatSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { expandHome, getDeploymentsDir, getTicketsDir } from "../paths.js";
import { openReadonlyRegistryDatabase } from "../registry/db.js";
import { listRepos } from "../repos.js";
import { ACTIVE_STATUSES, TERMINAL_STATUSES } from "../tickets/types.js";
import { collectDailyUsage } from "../usage/command.js";
import { aggregateDaily } from "../usage/report.js";
import { DEFAULT_READ_LIMITS, isIncomplete } from "../usage/types.js";
import { realUsageFs, scanJsonl } from "../usage/scan.js";
import { absent, dayMs, dayStart, label, measured, missing, object, timezone } from "./model.js";

export function aiUsage(date: string) {
  const { scans, prices } = collectDailyUsage({ since: date, until: date, timezone });
  const issues = scans.flatMap((s) =>
    s.rootState !== "ok"
      ? [`${s.runtime} ${s.runtime === "agy" ? "usage metadata" : "sessions"} ${s.rootState}`]
      : isIncomplete(s) || s.unpriced.size || s.events.some((e) => e.totalIncomplete)
        ? [`${s.runtime} usage incomplete`]
        : [],
  );
  const coverage = scans.map(
    ({
      runtime,
      rootState,
      skippedLines,
      partialFiles,
      unreadableFiles,
      uncountedRecords,
      limitHit,
      ambiguousCopies,
    }) => ({
      runtime,
      rootState,
      skippedLines,
      partialFiles,
      unreadableFiles,
      uncountedRecords,
      limitHit,
      ambiguousCopies,
    }),
  );
  if (scans.every((s) => s.rootState !== "ok")) return { ...absent("history", issues.join("; ")), coverage };
  const { rows } = aggregateDaily(scans.flatMap((s) => s.events));
  return measured(
    "history",
    {
      priceTableDate: prices.effectiveDate,
      rows: rows.map((r) => ({ ...r, usd: r.pricedCalls ? r.usd : null })),
    },
    issues,
    coverage,
  );
}

function counts() {
  return Object.create(null) as Record<string, number>;
}
function bump(c: Record<string, number>, key: string) {
  c[key] = (c[key] ?? 0) + 1;
}
export function tickets(date: string, staleDays: number) {
  const start = dayStart(date),
    end = start + dayMs;
  const prefixes = new Map(listRepos().map((r) => [r.prefix, label(r.name)]));
  const projects = new Map<
    string,
    {
      created: number;
      closed: number;
      reopened: number;
      transitions: Record<string, number>;
      stale: number;
      staleActive: number;
    }
  >();
  const latest = new Map<string, { time: number; project: string; removed: boolean }>();
  const statuses = new Map<string, { time: number; status: string }>();
  let skipped = 0;
  const audit = join(getTicketsDir(), "audit.jsonl");
  if (!lstatSync(audit).isFile()) throw Error();
  const scan = scanJsonl(
    realUsageFs,
    audit,
    {
      maxBytes: DEFAULT_READ_LIMITS.maxTotalBytes,
      maxLineBytes: DEFAULT_READ_LIMITS.maxLineBytes,
      parseFirstLine: true,
      marker: Buffer.alloc(0),
    },
    (row) => {
      const time = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
      if (
        !Number.isFinite(time) ||
        typeof row.ticket_id !== "string" ||
        !/^[A-Z][A-Z0-9]*-\d+$/.test(row.ticket_id) ||
        typeof row.action !== "string" ||
        !/^[a-z][a-z_]{0,40}$/.test(row.action)
      ) {
        skipped++;
        return;
      }
      if (time >= end) return;
      const prefix = row.ticket_id.split("-")[0]!,
        project = prefixes.get(prefix) ?? prefix;
      let p = projects.get(project);
      if (!p) {
        p = { created: 0, closed: 0, reopened: 0, transitions: counts(), stale: 0, staleActive: 0 };
        projects.set(project, p);
      }
      if ((latest.get(row.ticket_id)?.time ?? -Infinity) <= time)
        latest.set(row.ticket_id, { time, project, removed: row.action === "deleted" });
      const change = object(row.changes).status;
      if (
        Array.isArray(change) &&
        typeof change[1] === "string" &&
        (statuses.get(row.ticket_id)?.time ?? -Infinity) <= time
      )
        statuses.set(row.ticket_id, { time, status: change[1] });
      if (time < start) return;
      if (row.action === "created") p.created++;
      if (Array.isArray(change) && change.length === 2 && change[0] !== change[1]) {
        const [from, to] = change;
        bump(p.transitions, `${from === null || from === "" ? "none" : label(from)}->${label(to)}`);
        if (TERMINAL_STATUSES.includes(to)) p.closed++;
        if (TERMINAL_STATUSES.includes(from) && ACTIVE_STATUSES.includes(to)) p.reopened++;
      }
    },
  );
  if (scan.failed && !scan.bytes) throw Error();
  skipped += scan.skippedLines + Number(scan.partialLast);
  for (const [id, { time, project, removed }] of latest)
    if (!removed && time <= end - staleDays * dayMs) {
      const p = projects.get(project)!;
      p.stale++;
      if (ACTIVE_STATUSES.some((s) => s === statuses.get(id)?.status)) p.staleActive++;
    }
  return measured(
    "history",
    { staleDays, projects: Object.fromEntries([...projects].sort(([a], [b]) => a.localeCompare(b))) },
    skipped || scan.truncated || scan.failed ? ["Ticket audit incomplete"] : [],
    { skipped },
  );
}

function reportExists(root: string): boolean {
  let visited = 0;
  function search(dir: string, depth: number): boolean {
    if (depth > 32 || ++visited > 10000) throw Error();
    return readdirSync(dir, { withFileTypes: true }).some((e) =>
      e.isFile() ? e.name.endsWith(".html") : e.isDirectory() && search(join(dir, e.name), depth + 1),
    );
  }
  try {
    for (const dir of [root, join(root, "artifacts"), join(root, "artifacts/reports")])
      if (!lstatSync(dir).isDirectory()) throw Error();
    return search(join(root, "artifacts/reports"), 0);
  } catch (e) {
    if (missing(e)) return false;
    throw e;
  }
}
interface Deployment {
  deployment_id: string;
  team: string;
  mode: string;
  runtime: string;
  repo: string;
  repo_root: string;
  status: string;
  started_at: string;
  completed_at: string;
  ticket_id: string;
  log_file: string;
}
export function deployments(date: string) {
  const start = dayStart(date),
    end = start + dayMs,
    dir = getDeploymentsDir();
  const db = openReadonlyRegistryDatabase(true);
  let rows: Deployment[];
  try {
    rows = db
      .prepare(
        `SELECT deployment_id,team,mode,runtime,repo,repo_root,status,started_at,completed_at,ticket_id,log_file FROM deployments WHERE julianday(started_at)>=julianday(?) AND julianday(started_at)<julianday(?) ORDER BY deployment_id`,
      )
      .all(new Date(start).toISOString(), new Date(end).toISOString()) as Deployment[];
  } finally {
    db.close();
  }
  const groups = new Map<string, number>(),
    durations: number[] = [],
    issues = new Set<string>();
  const repos = new Map(listRepos().map((r) => [expandHome(r.path), label(r.name)]));
  let missingLog = 0,
    missingReport = 0,
    ticketAssociated = 0,
    sessionFolders: number | null = 0;
  for (const r of rows) {
    const path = r.repo_root || r.repo || "";
    const group = JSON.stringify([
      label(r.team),
      label(r.mode),
      label(r.runtime),
      repos.get(path) ?? label(basename(path)),
      ["success", "partial", "failed", "crashed", "dead"].includes(r.status)
        ? r.status
        : "no completion recorded",
    ]);
    groups.set(group, (groups.get(group) ?? 0) + 1);
    const duration = Date.parse(r.completed_at) - Date.parse(r.started_at);
    if (duration >= 0) durations.push(duration);
    if (r.ticket_id) ticketAssociated++;
    try {
      if (!r.log_file || !lstatSync(expandHome(r.log_file)).isFile()) missingLog++;
    } catch (e) {
      if (missing(e)) missingLog++;
      else issues.add("Session log check incomplete");
    }
    if (!/^d-[a-f0-9]{6}$/.test(r.deployment_id)) {
      issues.add("Report check incomplete");
      continue;
    }
    try {
      if (!reportExists(join(dir, r.deployment_id))) missingReport++;
    } catch {
      issues.add("Report check incomplete");
    }
  }
  try {
    for (const e of readdirSync(dir, { withFileTypes: true }))
      if (e.isDirectory() && e.name.startsWith("session-")) {
        const ms = lstatSync(join(dir, e.name)).birthtimeMs;
        if (ms <= 0) throw Error();
        if (ms >= start && ms < end) sessionFolders++;
      }
  } catch {
    issues.add("Agent API session folders unavailable");
    sessionFolders = null;
  }
  durations.sort((a, b) => a - b);
  const n = durations.length;
  return measured(
    "history",
    {
      count: rows.length,
      groups: [...groups.keys()].sort().map((k) => {
        const [team, mode, runtime, repo, status] = JSON.parse(k);
        return { team, mode, runtime, repo, status, count: groups.get(k) };
      }),
      durationMs: {
        median: n ? (durations[(n - 1) >> 1]! + durations[n >> 1]!) / 2 : null,
        max: durations.at(-1) ?? null,
        missing: rows.length - n,
      },
      missingLog,
      missingReport,
      ticketAssociated,
      withoutTicket: rows.length - ticketAssociated,
      sessionFolders,
    },
    [...issues],
  );
}
