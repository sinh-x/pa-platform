import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { runCoreCommand } from "../cli/core-command.js";
import { aggregateDaily } from "../usage/report.js";
import { collectDailyUsage } from "../usage/command.js";

const schema = "pa-agy-usage/v1";
const date = "2026-12-24";
const timezone = "Asia/Ho_Chi_Minh";
const first = "2026-12-23T17:00:00.000Z";
const second = "2026-12-24T16:59:59.000Z";
const midnight = "2026-12-24T17:00:00.000Z";
const model = "gemini-4-carbon-high";

function record(sequence: number, total: number, extra: object = {}) {
  return {
    schema, source: "tracked", conversation: "same-session", generation: "first",
    sequence, timestamp: sequence < 2 ? first : second, model,
    kind: sequence === 0 ? "baseline" : "cumulative", total, ...extra,
  };
}

function fixture(t: import("node:test").TestContext) {
  const root = mkdtempSync(join(tmpdir(), "agy-usage-"));
  const source = join(root, "usage.jsonl");
  const registry = join(root, "registry.db");
  const env = {
    PA_AI_USAGE_HOME: root, PA_REGISTRY_DB: registry, PA_PLATFORM_CONFIG: join(root, "config"),
    PA_AGY_USAGE_FILE: source, PI_CODING_AGENT_SESSION_DIR: join(root, "pi"),
    CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex"),
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  for (const dir of ["config", "deployments", "pi", "claude/projects", "codex/sessions"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  function save(records: object[], file = source) {
    writeFileSync(file, [{ schema }, ...records].map(row => JSON.stringify(row)).join("\n") + "\n");
  }
  async function run(argv: string[]) {
    const out: string[] = [], err: string[] = [];
    const code = await runCoreCommand(argv, {
      binaryName: "pa", now: new Date("2026-12-26T00:00:00Z"),
      io: { stdout: line => out.push(line), stderr: line => err.push(line) },
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }
  async function cli(runtime: "agy" | "all") {
    return run(["usage", "daily", "--runtime", runtime, "--since", date, "--until", date, "--timezone", timezone]);
  }
  return { root, source, registry, save, run, cli };
}

test("authorized tracked and plain Antigravity totals agree across the CLI, facts and dashboard", async t => {
  const f = fixture(t);
  const binding = process.env.PA_SQLITE_NATIVE_BINDING;
  const db = new Database(f.registry, binding ? { nativeBinding: binding } : {});
  try {
    db.exec("CREATE TABLE deployments(deployment_id,team,mode,runtime,repo,repo_root,status,started_at,completed_at,ticket_id,log_file)");
    db.prepare("INSERT INTO deployments VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run("d-000001", "builder", "implement", "agy", f.root, f.root, "partial", first, second, null, null);
  } finally {
    db.close();
  }
  writeFileSync(join(f.root, "codex/sessions/local.jsonl"), JSON.stringify({
    type: "token_usage_record", timestamp: second,
    payload: { thread_id: "test-thread", response_id: "test-response", model: "gpt-test", usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } },
  }) + "\n");

  async function verify(total: number) {
    for (const runtime of ["agy", "all"] as const) {
      const cli = await f.cli(runtime);
      assert.equal(cli.code, 0, cli.err);
      assert.match(cli.out, new RegExp(`Antigravity\\s+${model}\\s+(?:—\\s+){4}${total}\\s+unavailable`));
      if (runtime === "all") assert.match(cli.out, /Codex\s+gpt-test/);
      assert.doesNotMatch(cli.out, /same-session|plain-one/);
    }
    const scan = await f.run(["facts", "scan", "--json", "--date", date]);
    assert.equal(scan.code, 0, scan.err);
    const facts = JSON.parse(scan.out);
    assert.deepEqual(facts.sections.aiUsage.coverage.map((item: { runtime: string }) => item.runtime), ["claudecode", "pi", "agy"]);
    assert.equal(facts.sections.aiUsage.data.rows.find((row: { runtime: string }) => row.runtime === "agy").total, total);
    assert.equal(facts.sections.deployments.data.count, 1);
    assert.equal(facts.sections.deployments.data.groups[0].runtime, "agy");
    assert.equal(facts.sections.deployments.data.groups[0].status, "partial");
    const html = readFileSync(join(f.root, "statistics/daily-facts/dashboard.html"), "utf8");
    const saved = JSON.parse(html.match(/id="facts">([^<]+)<\/script>/)![1]!);
    const section = (name: string) => saved.find((day: { date: string }) => day.date === date).sections[name];
    assert.equal(section("aiUsage").status, "partial");
    assert.equal(section("aiUsage").data.rows[0].total, total);
    assert.equal(section("aiUsage").data.rows[0].usd, null);
    assert.equal(section("deployments").data.groups[0].count, 1);
    assert.doesNotMatch(html, /same-session|plain-one/);
  }

  const tracked = [record(0, 0), record(1, 100), record(2, 160), record(2, 160)];
  f.save([...tracked, record(2, 160, { source: "display" })]);
  await verify(160);
  const plain = record(1, 40, { source: "plain", conversation: "plain-one", kind: "call" });
  f.save([...tracked, plain, plain, record(2, 160, { source: "plain" })]);
  await verify(200);
  f.save([...tracked, plain, { ...plain, conversation: "plain-two" }]);
  await verify(240);
});

test("midnight, uncertain intervals, conflicting copies and unauthorized data preserve confirmed totals", async t => {
  const f = fixture(t);
  const rows = [
    record(0, 0), record(1, 100), record(2, 160),
    record(3, 180, { timestamp: midnight }),
    record(4, 10, { timestamp: midnight }),
    record(5, 15, { timestamp: midnight }),
    record(2, 999, { source: "plain" }),
    record(1, 300, { conversation: "untrusted", prompt: "secret fixture" }),
    record(1, 400, { conversation: "", kind: "call" }),
    record(1, 500, { conversation: "unknown-baseline" }),
    record(6, 700, { source: "display", timestamp: midnight }),
  ];
  f.save(rows);
  const window = { since: date, until: "2026-12-25", timezone };
  function scan() {
    return collectDailyUsage(window, {}, ["agy"]).scans[0]!;
  }
  const observed = scan();
  assert.equal(observed.ambiguousCopies, 1);
  assert.equal(observed.uncountedRecords, 4);
  assert.deepEqual(aggregateDaily(observed.events).days.map(day => day.total), [160, 25]);
  assert.match((await f.cli("agy")).out, /Antigravity usage incomplete/);
  assert.doesNotMatch((await f.cli("agy")).out, /secret fixture|untrusted/);

  const absent = join(f.root, "missing.jsonl");
  process.env.PA_AGY_USAGE_FILE = absent;
  assert.equal(scan().rootState, "missing");
  const failed = await f.cli("agy");
  assert.equal(failed.code, 1);
  assert.equal(failed.out, "");
  assert.match(failed.err, /^Usage report unavailable/);
  assert.ok(failed.err.length <= 2000);
  assert.ok(!failed.err.includes(absent));
  for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) {
    assert.equal(failed.err.split(label + ":").length, 2);
  }
  symlinkSync(f.source, absent);
  assert.equal(scan().rootState, "unreadable");
  const unsupported = join(f.root, "unsupported.jsonl");
  writeFileSync(unsupported, JSON.stringify({ schema: "other-version" }) + "\n" + JSON.stringify(rows[1]) + "\n");
  process.env.PA_AGY_USAGE_FILE = unsupported;
  assert.equal(scan().uncountedRecords, 1);
  assert.deepEqual(scan().events, []);
  delete process.env.PA_AGY_USAGE_FILE;
  assert.equal(scan().rootState, "unconfigured");
  const explicit = await f.run(["usage", "daily", "--runtime", "agy", "--agy-usage-file", f.source, "--since", date, "--until", date, "--timezone", timezone]);
  assert.equal(explicit.code, 0, explicit.err);
  assert.match(explicit.out, /160\s+unavailable/);
  process.env.PA_AGY_USAGE_FILE = f.source;
  assert.deepEqual(scan().events, observed.events);
  const bounded = collectDailyUsage(window, { limits: { maxTotalBytes: 600 } }, ["agy"]).scans[0]!;
  assert.equal(bounded.limitHit, "bytes");
  assert.ok(aggregateDaily(bounded.events).range.total <= 160);
});
