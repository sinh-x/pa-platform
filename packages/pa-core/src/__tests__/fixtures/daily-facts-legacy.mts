import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { verifyDailyFactsChild, verifyFixturePaths } from "../../../../../scripts/dev/daily-facts-isolated.mjs";

verifyDailyFactsChild();
assert.throws(() => readFileSync(process.env.DAILY_FACTS_TEST_DECOY!), { code: "ENOENT" });

const { default: Database } = await import("better-sqlite3");
const { runCoreCommand } = await import("../../cli/core-command.js");
const { dayMs, dayStart } = await import("../../facts/model.js");

// Entire home, session roots, registry and service manager are local fixtures.
const date = "2026-12-11",
  now = new Date("2026-12-12T08:00:00Z"),
  ts = "2026-12-10T17:00:00Z";
function fixture(t: import("node:test").TestContext) {
  const root = mkdtempSync(join(tmpdir(), "daily-facts-")),
    home = join(root, "usage"),
    cfg = join(root, "config"),
    ext = join(root, "state"),
    dep = join(home, "deployments"),
    registry = join(dep, "registry.db"),
    ws = join(home, "projects", "work");
  const env = {
    PA_AI_USAGE_HOME: home,
    PA_PLATFORM_CONFIG: cfg,
    PA_REGISTRY_DB: registry,
    PI_CODING_AGENT_SESSION_DIR: join(root, "pi"),
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    XDG_CONFIG_HOME: join(root, "xdg"),
  };
  verifyFixturePaths({ ...env, inventory: ext, project: ws });
  const before = new Map(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [k, v] of before) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  });
  for (const d of [home, ws, cfg, ext, dep]) mkdirSync(d, { recursive: true });
  function put(file: string, data: string) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  }
  function lines(file: string, rows: object[]) {
    put(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    utimesSync(file, now, now);
  }
  put(join(cfg, "config.yaml"), JSON.stringify({ repos: { sample: { path: ws, prefix: "EX" } } }));
  put(join(cfg, "facts.yaml"), JSON.stringify({ extraRoots: { "state:fixture": ext }, staleDays: 7 }));
  const out = join(home, "statistics/daily-facts");
  async function run(args: string[], time = now) {
    verifyFixturePaths({ ...Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]])), inventory: ext, project: ws });
    const stdout: string[] = [],
      stderr: string[] = [];
    const code = await runCoreCommand(args, {
      binaryName: "cpa",
      io: { stdout: (s) => stdout.push(s), stderr: (s) => stderr.push(s) },
      now: time,
    });
    return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  }
  async function scan(d = date, time = now) {
    const result = await run(["facts", "scan", "--json", "--date", d], time);
    assert.equal(result.code, 0, result.stderr);
    const stored = JSON.parse(readFileSync(join(out, d + ".json"), "utf8"));
    assert.deepEqual(JSON.parse(result.stdout), stored);
    return stored;
  }
  return { home, cfg, ext, dep, registry, ws, root, out, env, put, lines, run, scan };
}

test("ICT audit replay, read-only registry, disk growth, opaque duplicates and snapshot retention", async (t) => {
  const f = fixture(t);
  const audit = join(f.home, "tickets/audit.jsonl"),
    at = (timestamp: string, action: string, status: string[], id = "EX-1") => ({
      timestamp,
      action,
      ticket_id: id,
      changes: { status },
    });
  f.lines(audit, [
    at("2026-11-01T00:00:00Z", "created", ["", "done"], "EX-2"),
    at(ts, "created", ["", "idea"]),
    at("2026-12-11T05:00:00Z", "updated", ["idea", "done"]),
    at("2026-12-11T16:59:59Z", "updated", ["done", "implementing"]),
    at("2026-12-11T17:00:00Z", "updated", ["implementing", "done"]),
  ]);
  const binding = process.env.PA_SQLITE_NATIVE_BINDING;
  const db = new Database(f.registry, binding ? { nativeBinding: binding } : {});
  db.exec(
    `CREATE TABLE deployments(deployment_id TEXT,team TEXT,mode TEXT,runtime TEXT,repo TEXT,repo_root TEXT,status TEXT,started_at TEXT,completed_at TEXT,ticket_id TEXT,log_file TEXT)`,
  );
  const row = db.prepare("INSERT INTO deployments VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  row.run(
    "d-000001",
    "builder",
    "implement",
    "pi",
    f.ws,
    f.ws,
    "success",
    ts,
    "2026-12-10T17:05:00Z",
    "EX-1",
    audit,
  );
  row.run("d-000002", "builder", "implement", "pi", f.ws, f.ws, "running", ts, null, null, null);
  db.close();
  f.put(join(f.dep, "d-000001/artifacts/reports/v1/result.html"), "OK");
  f.put(
    join(f.ws, "layout.yaml"),
    JSON.stringify({
      allowed: ["allowed", "absent"],
      relatedRoots: ["state:fixture"],
      opaque: ["**/node_modules/**"],
    }),
  );
  f.put(
    join(f.home, "layout.yaml"),
    "allowed: [projects, deployments, statistics, tickets]\nopaque: ['deployments/**']\n",
  );
  f.put(join(f.ws, "unexpected/file"), "duplicate");
  f.put(join(f.ext, "copy"), "duplicate");
  f.put(join(f.ws, "node_modules/pkg/file"), "duplicate");
  linkSync(join(f.ext, "copy"), join(f.ext, "hardlink"));
  const sourceDigests = () =>
    [audit, f.registry, join(f.ws, "unexpected/file"), join(f.ext, "copy")].map((p) =>
      createHash("sha256").update(readFileSync(p)).digest("hex"),
    );
  const original = sourceDigests();
  const first = await f.scan();
  assert.equal(first.timezone, "Asia/Ho_Chi_Minh");
  assert.equal(first.schemaVersion, "pa-daily-facts/v1");
  assert.deepEqual(first.sections.tickets.data.projects.sample, {
    created: 1,
    closed: 1,
    reopened: 1,
    stale: 1,
    staleActive: 0,
    transitions: { "none->idea": 1, "idea->done": 1, "done->implementing": 1 },
  });
  const d = first.sections.deployments.data;
  assert.equal(d.count, 2);
  assert.equal(d.missingLog, 1);
  assert.equal(d.missingReport, 1);
  assert.equal(d.ticketAssociated, 1);
  assert.deepEqual(d.durationMs, { median: 300000, max: 300000, missing: 1 });
  assert.equal(d.groups.find((g: { status: string }) => g.status === "no completion recorded").count, 1);
  assert.ok(first.run.registryObservedAt);
  const l = first.sections.layout.data.roots.find((r: { root: string }) => r.root === "projects/work");
  assert.equal(l.undocumented.find((u: { folder: string }) => u.folder === "unexpected").firstSeen, date);
  assert.ok(l.absent.includes("absent"));
  assert.deepEqual(l.duplicates, [
    {
      digest: createHash("sha256").update("duplicate").digest("hex").slice(0, 16),
      locations: ["projects/work/unexpected/file", "state:fixture/copy", "state:fixture/hardlink"],
    },
  ]);
  const size = first.sections.disk.data.roots.find((r: { root: string }) => r.root === "state:fixture");
  assert.equal(size.files, 1);
  assert.equal(size.bytes, (lstatSync(f.ext).blocks + lstatSync(join(f.ext, "copy")).blocks) * 512);
  assert.deepEqual(sourceDigests(), original);
  assert.deepEqual(readdirSync(f.out).sort(), [date + ".json", "dashboard.html"]);
  f.put(join(f.ext, "growth"), "x".repeat(32768));
  const next = await f.scan("2026-12-12");
  assert.equal(next.sections.disk.data.comparisonDate, date);
  assert.ok(
    next.sections.disk.data.largestGrowers.some(
      (x: { root: string; change: number }) => x.root === "state:fixture" && x.change > 0,
    ),
  );
  const old = await f.scan(date, new Date(now.getTime() + dayMs));
  assert.deepEqual(old.sections.disk, first.sections.disk);
  assert.deepEqual(old.sections.layout, first.sections.layout);
  const past = await f.scan("2026-12-01");
  assert.equal(past.sections.disk.status, "not-measured");
  const repeat = await f.scan("2026-12-01");
  assert.deepEqual(repeat.sections, past.sections);
});

test("question copies, policy screening, checkpoints, pruned sources and usage totals", async (t) => {
  const f = fixture(t),
    claude = join(f.root, "claude/projects/s.jsonl"),
    pi = join(f.root, "pi/s.jsonl"),
    src = join(f.dep, "d-000003");
  const q = { header: "Choose selector", question: "Choose /private/Folder With Spaces/hidden.md?" };
  f.put(join(src, "session-id-claudecode.txt"), "abc");
  f.lines(join(src, "activity.jsonl"), [
    {
      event: "tool.execute.before",
      ts: "2026-12-10T17:00:00.123Z",
      data: { tool: "AskUserQuestion", args: { questions: [q] } },
    },
  ]);
  f.lines(claude, [
    {
      timestamp: ts,
      type: "assistant",
      sessionId: "abc",
      cwd: f.ws,
      requestId: "req",
      message: {
        id: "msg",
        model: "claude-opus-5-5",
        usage: {
          input_tokens: 9,
          output_tokens: 2,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
        content: [{ type: "tool_use", name: "AskUserQuestion", id: "one", input: { questions: [q] } }],
      },
    },
  ]);
  f.lines(pi, [
    { type: "session", id: "pi-s", cwd: f.ws, timestamp: ts },
    {
      type: "message",
      id: "msg2",
      timestamp: ts,
      message: {
        role: "assistant",
        model: "test",
        content: [
          {
            type: "toolCall",
            id: "two",
            name: "question",
            arguments: { header: "Final review", question: "OK?" },
          },
        ],
        usage: { input: 8, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { total: 0.05 } },
      },
    },
  ]);
  const first = await f.scan(),
    s = first.sections.questions;
  assert.equal(s.status, "ok", s.reason);
  assert.equal(s.data.records.length, 2);
  assert.deepEqual(s.data.perDeployment, { "d-000003": 1, plain: 1 });
  const selector = s.data.records.find((r: { topic: string }) => r.topic === "dev-stack selector");
  assert.equal(selector.repo, "sample");
  assert.equal(selector.text, "Choose <path>");
  assert.ok(
    s.data.records.some(
      (r: { classification: string; topic: string | null }) =>
        r.classification === "checkpoint" && r.topic === null,
    ),
  );
  assert.doesNotMatch(JSON.stringify(first), /hidden\.md|Folder With Spaces/);
  const totals = first.sections.aiUsage.data;
  assert.ok(totals.priceTableDate);
  assert.equal(totals.rows.length, 2);
  assert.deepEqual(
    totals.rows.map((r: { calls: number; total: number }) => [r.calls, r.total]),
    [
      [1, 11],
      [1, 11],
    ],
  );
  rmSync(claude);
  const after = (await f.scan()).sections.questions;
  assert.deepEqual(after.data, s.data);
  assert.equal(after.coverage.retained, 1);
  assert.match(after.reason, /pruned/);
  rmSync(join(src, "activity.jsonl"));
  assert.deepEqual((await f.scan()).sections.questions.data, s.data);
  f.put(join(f.cfg, "sensitive-patterns.yaml"), "contents: ['Choose']\n");
  const retained = (await f.scan()).sections.questions.data.records.find(
    (r: { eventId: string }) => r.eventId === selector.eventId,
  );
  assert.equal(retained.header, "<redacted>");
  assert.equal(retained.text, "<redacted>");
});

test("timer preview writes nothing and installation uses one persistent 00:15 service", async (t) => {
  const f = fixture(t),
    units = join(f.env.XDG_CONFIG_HOME, "systemd/user"),
    bin = join(f.root, "bin"),
    oldPath = process.env.PATH;
  f.put(join(bin, "systemctl"), '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$XDG_CONFIG_HOME/calls"\n');
  chmodSync(join(bin, "systemctl"), 0o700);
  process.env.PATH = bin + ":" + oldPath;
  t.after(() => {
    process.env.PATH = oldPath;
  });
  const args = ["schedule", "facts:scan", "--command", "/bin/cpa"];
  assert.equal((await f.run([...args, "--dry-run"])).code, 0);
  assert.ok(!existsSync(units));
  const bad = await f.run([...args, "--time", "02:00"]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /Resume Action:/);
  assert.ok(!existsSync(units));
  assert.equal((await f.run(args)).code, 0);
  assert.match(
    readFileSync(join(units, "pa-facts-scan.service"), "utf8"),
    /^ExecStart=\/bin\/cpa facts scan$/m,
  );
  assert.match(
    readFileSync(join(units, "pa-facts-scan.timer"), "utf8"),
    /OnCalendar=\*-\*-\* 00:15:00\nPersistent=true/,
  );
  assert.equal(
    readFileSync(join(f.env.XDG_CONFIG_HOME, "calls"), "utf8"),
    "--user daemon-reload\n--user enable --now pa-facts-scan.timer\n",
  );
});

test("missing sources, offline 14-date range, help/invalid dates, protected output paths", async (t) => {
  const f = fixture(t);
  assert.equal((await f.run(["facts", "--help"])).code, 0);
  for (const date of ["../../outside", "2026-02-30", "2026-12-13"]) {
    const r = await f.run(["facts", "scan", "--date", date]);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.ok(r.stderr.length < 2000);
  }
  for (let i = 0; i < 14; i++) {
    const d = new Date(dayStart("2026-11-29") + dayMs * (i + 0.5)).toISOString().slice(0, 10);
    const s = (await f.scan(d)).sections;
    assert.equal(s.aiUsage.status, "unavailable");
    assert.match(s.aiUsage.reason, /pi/);
    assert.match(s.aiUsage.reason, /claudecode/);
    assert.equal(s.aiUsage.data, null);
    assert.equal(s.deployments.data, null);
    assert.equal(s.questions.status, "partial");
  }
  assert.equal((await f.run(["facts", "dashboard"])).code, 0);
  const page = readFileSync(join(f.out, "dashboard.html"), "utf8");
  assert.equal(JSON.parse(page.match(/id="facts">([^<]+)<\/script>/)![1]!).length, 14);
  assert.doesNotMatch(page, /https?:\/\/|<script[^>]+src=/);
  mkdirSync(join(f.env.CLAUDE_CONFIG_DIR, "projects"), { recursive: true });
  const oneRoot = (await f.scan()).sections.aiUsage;
  assert.equal(oneRoot.status, "partial");
  assert.match(oneRoot.reason, /pi sessions missing/);
  assert.deepEqual(oneRoot.data.rows, []);
  const file = join(f.out, date + ".json");
  rmSync(file);
  symlinkSync(join(f.cfg, "facts.yaml"), file);
  const before = readFileSync(join(f.cfg, "facts.yaml"));
  assert.equal((await f.run(["facts", "scan", "--date", date])).code, 1);
  assert.deepEqual(readFileSync(join(f.cfg, "facts.yaml")), before);
});
