import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expandHome, getDeploymentsDir } from "../paths.js";
import { openReadonlyRegistryDatabase } from "../registry/db.js";
import { listRepos } from "../repos.js";
import { findSensitiveMatch, loadSensitivePatterns } from "../sensitive-patterns.js";
import { resolveSessionRoot } from "../usage/command.js";
import { listSessionFiles, realUsageFs, scanJsonl } from "../usage/scan.js";
import { DEFAULT_READ_LIMITS as limits } from "../usage/types.js";
import { dayMs, dayStart, label, measured, missing, object, type Config } from "./model.js";

export interface Question {
  eventId: string;
  timestamp: string;
  deployment: string;
  repo: string;
  header: string;
  text: string;
  classification: "checkpoint" | "information";
  topic: string | null;
}
export interface QuestionData {
  records: Question[];
  perDeployment: Record<string, number>;
}
const digest = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
const deploymentId = /^d-[0-9a-f]{6}$/;
const usageSources = ["pi", "claudecode"] as const;
type Source = (typeof usageSources)[number] | "activity";

/** Do not guess where an unquoted path with spaces ends. Drop the ambiguous tail. */
function redactor() {
  const patterns = loadSensitivePatterns(),
    home = homedir();
  return (value: string) => {
    if (findSensitiveMatch("content", value, patterns)) return "<redacted>";
    const text = value.replace(/[\u0000-\u001f\u007f]/g, " ");
    const path = /(?<![\p{L}\p{N}_.-])((?:[A-Za-z]:[\\/]|~\/|\/|\\\\).*)/u.exec(text);
    if (!path)
      return text.replace(/\S*(?:\/home\/|\/persist\/|Documents\/ai-usage)\S*/g, "<path>").slice(0, 600);
    const tail = path[1]!,
      offset = text.length - tail.length;
    const alias = tail === home || tail.startsWith(home + "/") || tail.startsWith("~/") ? "~" : "<path>";
    return (text.slice(0, offset) + alias).slice(0, 600);
  };
}

export function questions(date: string, cfg: Config, stored: QuestionData | null) {
  const start = dayStart(date),
    clean = redactor();
  const repos = listRepos()
    .map((r) => ({ key: label(r.name), dir: expandHome(r.path) }))
    .sort((a, b) => b.dir.length - a.dir.length);
  function repoKey(path: unknown) {
    return typeof path === "string"
      ? repos.find((r) => path === r.key || path === r.dir || path.startsWith(r.dir + "/"))?.key
      : undefined;
  }
  const issues = new Set<string>(),
    records = new Map<string, Question>(),
    sessions = new Map<string, string>();
  const activity: Question[] = [];
  const coverage = { activity: "ok", pi: "ok", claudecode: "ok", retained: 0 };
  const budgets: Record<Source, number> = {
    activity: limits.maxTotalBytes,
    pi: limits.maxTotalBytes,
    claudecode: limits.maxTotalBytes,
  };
  function incomplete(source: Source, reason: string) {
    coverage[source] = reason;
    issues.add(`${source}: ${reason}`);
  }
  function classify(header: string, text: string): Pick<Question, "classification" | "topic"> {
    // Rules target the short decision/header, not incidental mentions in a long body.
    const subject = header || text;
    if (cfg.checkpoints.some((p) => p.test(subject))) return { classification: "checkpoint", topic: null };
    return {
      classification: "information",
      topic: cfg.topicRules.find((p) => p.match.test(subject))?.topic ?? subject,
    };
  }
  function add(
    args: unknown,
    time: unknown,
    identity: unknown,
    dep: string,
    cwd: unknown,
    fromActivity: boolean,
  ) {
    const ms = typeof time === "number" ? time : Date.parse(String(time));
    if (!(ms >= start && ms < start + dayMs)) return;
    const input = object(args),
      qs = Array.isArray(input.questions) ? input.questions : [input];
    qs.forEach((v, i) => {
      const q = object(v);
      if (typeof q.question !== "string") return;
      const header = clean(typeof q.header === "string" ? q.header : ""),
        text = clean(q.question);
      const row = {
        eventId: digest(identity, i),
        timestamp: new Date(ms).toISOString(),
        deployment: dep,
        repo: repoKey(cwd) ?? "unregistered",
        header,
        text,
        ...classify(header, text),
      };
      if (fromActivity) activity.push(row);
      else records.set(row.eventId, row);
    });
  }
  function scan(
    path: string,
    marker: string,
    source: Source,
    first: boolean,
    visit: (r: Record<string, unknown>, line: number) => void,
  ) {
    const s = scanJsonl(
      realUsageFs,
      path,
      {
        maxBytes: budgets[source],
        maxLineBytes: limits.maxLineBytes,
        parseFirstLine: first,
        marker: Buffer.from(marker),
      },
      visit,
    );
    budgets[source] -= s.bytes;
    if (s.failed || s.skippedLines || s.truncated || s.partialLast) incomplete(source, "incomplete");
  }
  const dir = getDeploymentsDir();
  try {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isDirectory() || !deploymentId.test(e.name)) continue;
      const root = join(dir, e.name);
      for (const f of ["session-id-pi.txt", "session-id-claudecode.txt", "session-jsonl-path.txt"]) {
        try {
          const p = join(root, f),
            st = lstatSync(p);
          if (st.isFile() && st.size < 4096) sessions.set(readFileSync(p, "utf8").trim(), e.name);
        } catch (err) {
          if (!missing(err)) incomplete("activity", "session tags incomplete");
        }
      }
      const p = join(root, "activity.jsonl");
      try {
        const st = lstatSync(p);
        if (!st.isFile() || st.mtimeMs < start) continue;
      } catch (err) {
        if (!missing(err)) incomplete("activity", "unreadable");
        continue;
      }
      if (budgets.activity <= 0) {
        incomplete("activity", "byte limit reached");
        continue;
      }
      scan(p, '"tool.execute.before"', "activity", false, (r, line) => {
        const d = object(r.data);
        if (r.event === "tool.execute.before" && (d.tool === "AskUserQuestion" || d.tool === "question"))
          add(d.args, r.ts, [e.name, r.ts, line], e.name, null, true);
      });
    }
  } catch {
    incomplete("activity", "deployment folder unavailable");
  }
  for (const runtime of usageSources) {
    const { root } = resolveSessionRoot(runtime, undefined, process.env, homedir());
    const listing = listSessionFiles(realUsageFs, root, limits.maxFiles);
    if (listing.state !== "ok") incomplete(runtime, `sessions ${listing.state}`);
    if (listing.fileLimitHit || listing.unreadableDirs) incomplete(runtime, "session listing incomplete");
    for (const f of listing.files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path))) {
      if (f.mtimeMs < start) break;
      if (budgets[runtime] <= 0) {
        incomplete(runtime, "byte limit reached");
        break;
      }
      let session = f.name.replace(/\.jsonl$/, ""),
        cwd: unknown;
      scan(f.path, runtime === "pi" ? '"question"' : "AskUserQuestion", runtime, true, (r, line) => {
        if (r.type === "session" && typeof r.id === "string") {
          session = r.id;
          cwd = r.cwd;
        }
        if (typeof r.sessionId === "string") session = r.sessionId;
        const m = object(r.message);
        if (!Array.isArray(m.content) || !(m.role === "assistant" || r.type === "assistant")) return;
        const dep = sessions.get(f.path) ?? sessions.get(session) ?? "plain";
        for (const [index, item] of m.content.entries()) {
          const c = object(item);
          if (
            (runtime === "claudecode" && c.type === "tool_use" && c.name === "AskUserQuestion") ||
            (runtime === "pi" && c.type === "toolCall" && c.name === "question")
          ) {
            add(
              c.input ?? c.arguments,
              r.timestamp ?? m.timestamp,
              [runtime, session, c.id ?? [line, index]],
              dep,
              r.cwd ?? cwd,
              false,
            );
          }
        }
      });
    }
  }
  // A hook may lack a native call ID. Consume at most one transcript echo per hook.
  function same(a: Question, b: Question) {
    return (
      a.deployment === b.deployment &&
      a.header === b.header &&
      a.text === b.text &&
      Math.abs(Date.parse(a.timestamp) - Date.parse(b.timestamp)) < 5000
    );
  }
  const transcripts = [...records.values()],
    paired = new Set<string>(),
    observedHookIds = new Set<string>();
  for (const a of activity) {
    const hit = transcripts.find((r) => !paired.has(r.eventId) && same(r, a));
    if (hit) {
      paired.add(hit.eventId);
      observedHookIds.add(a.eventId);
    } else records.set(a.eventId, a);
  }
  for (const r of stored?.records ?? []) {
    if (records.has(r.eventId) || observedHookIds.has(r.eventId)) continue;
    const ms = Date.parse(r.timestamp);
    if (
      !(ms >= start && ms < start + dayMs) ||
      !/^[a-f0-9]{32}$/.test(r.eventId) ||
      typeof r.text !== "string" ||
      typeof r.header !== "string"
    )
      continue;
    const header = clean(r.header),
      text = clean(r.text);
    const kept: Question = {
      eventId: r.eventId,
      timestamp: new Date(ms).toISOString(),
      deployment: deploymentId.test(r.deployment) ? r.deployment : "plain",
      repo: label(r.repo),
      header,
      text,
      ...classify(header, text),
    };
    const hook = activity.find((a) => records.has(a.eventId) && same(a, kept));
    if (hook) records.delete(hook.eventId);
    records.set(kept.eventId, kept);
    coverage.retained++;
  }
  if (coverage.retained) issues.add("Previously observed questions retained; source pruned or unreadable");
  const byDeployment = new Map<string, string>();
  const unresolved = [
    ...new Set(
      [...records.values()]
        .filter((r) => r.deployment !== "plain" && r.repo === "unregistered")
        .map((r) => r.deployment),
    ),
  ];
  if (unresolved.length)
    try {
      const db = openReadonlyRegistryDatabase(true);
      try {
        const select = db.prepare("SELECT repo,repo_root FROM deployments WHERE deployment_id=?");
        for (const id of unresolved) {
          const r = object(select.get(id));
          const key = repoKey(r.repo_root) ?? repoKey(r.repo);
          if (key) byDeployment.set(id, key);
        }
      } finally {
        db.close();
      }
    } catch {
      issues.add("Deployment repository mapping unavailable");
    }
  const sorted = [...records.values()].sort(
    (a, b) => a.timestamp.localeCompare(b.timestamp) || a.eventId.localeCompare(b.eventId),
  );
  const perDeployment: Record<string, number> = Object.create(null);
  for (const r of sorted) {
    r.repo = byDeployment.get(r.deployment) ?? r.repo;
    perDeployment[r.deployment] = (perDeployment[r.deployment] ?? 0) + 1;
  }
  return measured("history", { records: sorted, perDeployment }, [...issues].sort(), coverage);
}
