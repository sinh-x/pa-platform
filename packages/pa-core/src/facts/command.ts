import { formatBoundedFiveFieldDiagnostic } from "../repos.js";
import type { UsageIo } from "../usage/command.js";
import { dashboardDay, renderDashboard } from "./dashboard.js";
import { aiUsage, deployments, tickets } from "./history.js";
import {
  absent,
  config,
  dayMs,
  dayOf,
  schemaVersion,
  timezone,
  validDay,
  type Facts,
  type Kind,
  type Name,
  type Section,
} from "./model.js";
import { questions, type QuestionData } from "./questions.js";
import { disk, layout, type Disk, type Layout } from "./snapshots.js";
import { openStore } from "./store.js";
import { compactFactsHelp, runCompactFactsCommand } from "./compact-command.js";

type Store = ReturnType<typeof openStore>;
function dashboard(store: Store) {
  store.save(
    "dashboard.html",
    renderDashboard(
      store
        .dates()
        .slice(-120)
        .reverse()
        .map((d) => dashboardDay(store.read(d)!)),
    ),
  );
}
function scan(store: Store, date: string, now: Date): Facts {
  const old = store.read(date),
    run: Facts["run"] = { elapsedMs: {} };
  const sections = {} as Facts["sections"];
  let cfg: ReturnType<typeof config> | undefined;
  try {
    cfg = config();
  } catch {
    /* Keep independent history sections usable. */
  }
  function collect(name: Name, kind: Kind, source: string, fn: () => Section) {
    const start = performance.now();
    try {
      sections[name] = fn();
    } catch {
      sections[name] = absent(kind, source + " unavailable");
    }
    run.elapsedMs[name] = Math.round(performance.now() - start);
  }
  collect("tickets", "history", "Ticket audit or configuration", () => tickets(date, cfg!.staleDays));
  collect("deployments", "history", "Deployment registry", () => {
    const result = deployments(date);
    run.registryObservedAt = new Date().toISOString();
    return result;
  });
  collect("aiUsage", "history", "Pi and Claude Code sessions", () => aiUsage(date));
  collect("questions", "history", "Questions or configuration", () => {
    if (!cfg) throw Error();
    return questions(date, cfg, old?.sections.questions.data as QuestionData | null);
  });
  // Do not republish retained question text if today's privacy policy failed to load.
  // Preserve the last facts file intact rather than losing or disclosing old records.
  if (!sections.questions.data && old?.sections.questions.data) throw Error();
  const recent = date >= dayOf(now.getTime() - dayMs);
  let previous: { date: string; data: Disk } | undefined;
  const seen = new Map<string, string>();
  if (recent)
    for (const d of store.dates().filter((x) => x < date)) {
      const f = store.read(d)!;
      if (f.sections.disk.data) previous = { date: d, data: f.sections.disk.data as Disk };
      for (const r of (f.sections.layout.data as Layout | null)?.roots ?? [])
        for (const u of r.undocumented)
          if (!seen.has(`${r.root}\0${u.folder}`)) seen.set(`${r.root}\0${u.folder}`, u.firstSeen);
    }
  for (const n of ["disk", "layout"] as const)
    collect(n, "snapshot", n + " inventory or configuration", () => {
      if (!recent)
        return old?.sections[n] ?? absent("snapshot", "No snapshot was taken for this date", "not-measured");
      if (!cfg) throw Error();
      return n === "disk" ? disk(cfg, previous) : layout(date, cfg, seen);
    });
  return { schemaVersion, date, timezone, generatedAt: now.toISOString(), run, sections };
}
function blocker(io: UsageIo, headline: string, source: string, reason: string, action: string) {
  io.stderr(
    headline +
      "\n" +
      formatBoundedFiveFieldDiagnostic({
        condition: headline,
        source,
        reason,
        correction:
          action +
          " (read-only, operator, no new approval; requires access to this command or its output folder)",
        resumeAction:
          "Retry after correcting the condition; the command checks the request and output location again",
      }),
  );
  return 1;
}
export function runFactsCommand(args: string[], io: UsageIo, now = new Date(), clock: () => number = () => now.getTime()) {
  if (!args.length || args.some((a) => ["--help", "help", "-h"].includes(a))) {
    io.stdout(
      "facts scan [--date YYYY-MM-DD] [--json]   Save daily facts (default: yesterday in ICT).\nfacts dashboard                          Rebuild the offline dashboard from saved dates.\nOutput: statistics/daily-facts/ under the ai-usage folder. Sources are never changed.\n" + compactFactsHelp,
    );
    return 0;
  }
  const [cmd, ...rest] = args;
  if (cmd === "ensure" || cmd === "status") return runCompactFactsCommand(cmd, rest, io, clock);
  let date: string | undefined,
    json = false,
    invalid = false;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--date" && !date && rest[i + 1]) date = rest[++i];
    else if (rest[i] === "--json" && !json) json = true;
    else invalid = true;
  }
  date ??= dayOf(now.getTime() - dayMs);
  if (
    invalid ||
    !(cmd === "scan" || (cmd === "dashboard" && !rest.length)) ||
    !validDay(date) ||
    date > dayOf(now.getTime())
  )
    return blocker(
      io,
      "Daily facts not started.",
      "Command options",
      "Use scan, ensure or status with a real non-future date, or dashboard with no options",
      "Inspect facts --help",
    );
  try {
    const store = openStore();
    if (cmd === "dashboard") {
      dashboard(store);
      io.stdout("Offline dashboard saved to statistics/daily-facts/dashboard.html.");
      return 0;
    }
    const facts = scan(store, date, now);
    store.save(date + ".json", JSON.stringify(facts) + "\n");
    let dashboardReady = true;
    try {
      dashboard(store);
    } catch {
      dashboardReady = false;
      io.stderr(
        "Daily facts saved, but the offline dashboard was not refreshed. Check the saved facts files and output folder before running facts dashboard.",
      );
    }
    if (json) io.stdout(JSON.stringify(facts));
    else {
      const limited = Object.entries(facts.sections)
        .filter(([, s]) => s.status !== "ok")
        .map(([n, s]) => `${n}: ${s.status}`);
      io.stdout(
        `Daily facts saved to statistics/daily-facts/${date}.json.${limited.length ? " Coverage: " + limited.join(", ") + "." : ""}${dashboardReady ? " Open statistics/daily-facts/dashboard.html for details." : ""}`,
      );
    }
    return 0;
  } catch {
    return blocker(
      io,
      "Daily facts output could not be saved.",
      "Local facts store",
      "The requested output could not be prepared or replaced; the exact cause is unconfirmed",
      "Inspect the existing facts files and folder permissions",
    );
  }
}
