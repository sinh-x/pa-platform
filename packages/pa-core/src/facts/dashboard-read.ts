import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
  readSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { getAiUsageDir } from "../paths.js";
import {
  dayOf,
  missing,
  schemaVersion,
  sectionNames,
  timezone,
  validDay,
} from "./model.js";

export { validDay as validDashboardDay };
const limit = 64 * 1024 * 1024;
const clip = (s: string) => (s.length > 512 ? s.slice(0, 511) + "…" : s);
function sample(value: unknown, budget: { left: number }, depth = 0): unknown {
  if (--budget.left < 0 || depth > 7) return "… omitted";
  if (typeof value === "string") return clip(value);
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const rows = value.slice(0, 20).map((v) => sample(v, budget, depth + 1));
    if (value.length > 20) rows.push("… " + (value.length - 20) + " omitted");
    return rows;
  }
  const entries = Object.entries(value).filter(([key]) => key !== "duplicates");
  return Object.fromEntries([
    ...entries
      .slice(0, 40)
      .map(([k, v]) => [clip(k), sample(v, budget, depth + 1)]),
    ...(entries.length > 40 ? [["omitted", entries.length - 40]] : []),
  ]);
}
function duplicates(roots: { duplicates: { locations: string[] }[] }[]) {
  let total = 0,
    crossRoot = 0;
  const cross: unknown[] = [],
    local: unknown[] = [];
  for (const root of roots)
    for (const group of root.duplicates) {
      total++;
      const paths = group.locations;
      if (!Array.isArray(paths) || paths.length < 2) throw Error();
      const aliases = new Set(
        paths.map((p) =>
          p.split("/", p.startsWith("projects/") ? 2 : 1).join("/"),
        ),
      );
      if (aliases.size > 1) crossRoot++;
      const list = aliases.size > 1 ? cross : local;
      if (list.length < 20)
        list.push({
          crossRoot: aliases.size > 1,
          paths: paths.slice(0, 8).map(clip),
          omitted: Math.max(0, paths.length - 8),
        });
    }
  return {
    total,
    crossRoot,
    omitted: Math.max(0, total - 20),
    groups: cross.concat(local).slice(0, 20),
  };
}
const allowed = {
  tickets: ["staleDays", "projects"],
  deployments: [
    "count",
    "missingLog",
    "missingReport",
    "groups",
    "durationMs",
    "ticketAssociated",
    "withoutTicket",
    "sessionFolders",
  ],
  aiUsage: ["priceTableDate", "rows"],
  questions: ["records", "perDeployment"],
  disk: ["comparisonDate", "roots", "largestGrowers"],
  layout: ["roots"],
};
const rowFields = {
  tickets: [
    "created",
    "closed",
    "reopened",
    "transitions",
    "stale",
    "staleActive",
  ],
  deployments: ["team", "mode", "runtime", "repo", "status", "count"],
  aiUsage: [
    "runtime",
    "model",
    "calls",
    "pricedCalls",
    "input",
    "output",
    "cacheCreate",
    "cacheRead",
    "total",
    "totalIncomplete",
    "usd",
  ],
  questions: [
    "timestamp",
    "deployment",
    "repo",
    "header",
    "text",
    "classification",
    "topic",
  ],
  disk: ["root", "bytes", "change", "files", "folders", "partial"],
  layout: ["root", "documented", "undocumented", "absent"],
};
function project(raw: string, date: string) {
  const f = JSON.parse(raw);
  if (
    f.schemaVersion !== schemaVersion ||
    f.date !== date ||
    f.timezone !== timezone ||
    !f.sections
  )
    throw Error();
  const time = (t: unknown) =>
    typeof t === "string" && Number.isFinite(Date.parse(t)) ? clip(t) : null;
  const sections = sectionNames.map((name) => {
    try {
      const s = f.sections[name],
        data = s.data;
      if (
        s.kind !==
          (["disk", "layout"].includes(name) ? "snapshot" : "history") ||
        !["ok", "partial", "unavailable", "not-measured"].includes(s.status)
      )
        throw Error();
      if (["unavailable", "not-measured"].includes(s.status))
        return {
          name,
          status: s.status,
          reason: clip(String(s.reason ?? "")),
          coverage: sample(s.coverage, { left: 100 }),
        };
      const rows = {
        tickets: data.projects,
        deployments: data.groups,
        aiUsage: data.rows,
        questions: data.records,
        disk: data.roots,
        layout: data.roots,
      }[name];
      if (
        name === "tickets"
          ? !rows || typeof rows !== "object" || Array.isArray(rows)
          : !Array.isArray(rows)
      )
        throw Error();
      const details = Object.fromEntries(
        allowed[name]
          .filter((key) => Object.hasOwn(data, key))
          .map((key) => [key, data[key]]),
      );
      const values = Object.values(rows) as Record<string, unknown>[];
      if (
        values.some(
          (row) => !row || typeof row !== "object" || Array.isArray(row),
        )
      )
        throw Error();
      const count = (v: unknown) =>
        typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
      if (name === "deployments" && !count(data.missingLog)) throw Error();
      for (const row of values) {
        if (
          name === "disk" &&
          (typeof row.root !== "string" ||
            (row.bytes !== null && !count(row.bytes)))
        )
          throw Error();
        if (name === "questions" && typeof row.text !== "string") throw Error();
        if (
          name === "aiUsage" &&
          (typeof row.model !== "string" ||
            (row.usd !== null && typeof row.usd !== "number"))
        )
          throw Error();
        if (
          name === "layout" &&
          (!Array.isArray(row.undocumented) || !Array.isArray(row.duplicates))
        )
          throw Error();
        if (name === "deployments" && !count(row.count)) throw Error();
      }
      const pick = (row: Record<string, unknown>) =>
        Object.fromEntries(
          rowFields[name]
            .filter((k) => Object.hasOwn(row, k))
            .map((k) => [k, row[k]]),
        );
      if (name === "tickets") {
        const keys = Object.keys(rows);
        details.projects = Object.fromEntries(
          keys.slice(0, 20).map((k) => [k, pick(rows[k])]),
        );
        if (keys.length > 20) details.omitted = keys.length - 20;
      } else {
        const key = {
          deployments: "groups",
          aiUsage: "rows",
          questions: "records",
          disk: "roots",
          layout: "roots",
        }[name];
        details[key] = values.slice(0, 20).map(pick);
        if (values.length > 20) details.omitted = values.length - 20;
      }
      const sum = (key: string) =>
        values.reduce((n, row) => {
          const value = row[key];
          if (
            typeof value !== "number" ||
            !Number.isSafeInteger(value) ||
            value < 0
          )
            throw Error();
          return n + value;
        }, 0);
      const summary =
        name === "aiUsage"
          ? { calls: sum("calls") }
          : name === "tickets"
            ? { reopened: sum("reopened") }
            : name === "deployments"
              ? { missingLogs: data.missingLog }
              : name === "layout"
                ? {
                    undocumented: values.reduce(
                      (n, row) => n + (row.undocumented as unknown[]).length,
                      0,
                    ),
                  }
                : undefined;
      const result = {
        name,
        summary,
        status: s.status,
        reason: clip(String(s.reason ?? "")),
        coverage: sample(s.coverage, { left: 100 }),
        total: name === "deployments" ? data.count : Object.keys(rows).length,
        duplicates: name === "layout" ? duplicates(data.roots) : undefined,
        data: sample(details, { left: 2000 }),
      };
      if (!Number.isSafeInteger(result.total) || result.total < 0)
        throw Error();
      if (Buffer.byteLength(JSON.stringify(result)) > 320000)
        result.data = "Details omitted due to size";
      return result;
    } catch {
      return { name, status: "unavailable", reason: "Invalid section" };
    }
  });
  return {
    state: "available",
    date,
    generatedAt: time(f.generatedAt),
    registryObservedAt: time(f.run?.registryObservedAt),
    sections,
  };
}

export function readDashboardFacts(date?: string, base = getAiUsageDir()) {
  if (date !== undefined && !validDay(date)) throw Error();
  const directory = join(base, "statistics", "daily-facts");
  const index = (dates: string[]) => ({
    state: "available",
    today: dayOf(Date.now()),
    dates,
  });
  try {
    for (const path of [base, join(base, "statistics"), directory])
      if (!lstatSync(path).isDirectory()) throw Error();
    if (realpathSync(directory) !== resolve(directory)) throw Error();
    if (date === undefined)
      return index(
        readdirSync(directory, { withFileTypes: true })
          .filter(
            (e) =>
              e.isFile() &&
              e.name.endsWith(".json") &&
              validDay(e.name.slice(0, -5)),
          )
          .map((e) => e.name.slice(0, -5))
          .sort()
          .reverse()
          .slice(0, 120),
      );
    const path = join(directory, date + ".json"),
      before = lstatSync(path);
    if (!before.isFile() || before.nlink !== 1) throw Error();
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const st = fstatSync(fd);
      if (
        realpathSync(path) !== resolve(path) ||
        st.nlink !== 1 ||
        !st.isFile() ||
        st.ino !== before.ino ||
        st.dev !== before.dev
      )
        throw Error();
      if (st.size > limit) return { error: "File exceeds 64 MiB" };
      const bytes = Buffer.alloc(st.size);
      let offset = 0;
      while (offset < bytes.length) {
        const n = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (!n) throw Error();
        offset += n;
      }
      const after = fstatSync(fd);
      if (after.size !== offset || after.ctimeMs !== st.ctimeMs) throw Error();
      return project(bytes.toString(), date);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (missing(error))
      return date === undefined ? index([]) : { error: "Day missing" };
    return { error: "Saved facts unreadable" };
  }
}

if (parentPort && workerData?.dashboardFacts === true)
  parentPort.postMessage(readDashboardFacts(workerData.date));

export function dashboardFactsWorker(date: string | undefined, ms: number) {
  return new Promise<string>((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { dashboardFacts: true, date },
    });
    const timer = setTimeout(() => void worker.terminate(), ms);
    worker.once("message", (value) => resolve(JSON.stringify(value)));
    worker.once("error", reject);
    worker.once("exit", () => {
      clearTimeout(timer);
      reject(Error());
    });
  });
}
