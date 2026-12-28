import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runCoreCommand } from "../cli/core-command.js";
import { runUsageCommand, type UsageCommandDeps } from "../usage/command.js";
import { BUNDLED_CLAUDE_PRICES, validatePriceTable } from "../usage/prices.js";
import { realUsageFs, type UsageFs } from "../usage/scan.js";

// Synthetic sessions only (PAP-404 P1). Nothing here is copied from a real transcript.
const SECRET = "FIXTURE-SECRET-MARKER-9f3a";
const TZ = "Asia/Ho_Chi_Minh";
const NOW = new Date("2026-12-12T05:00:00Z");
const HERE = dirname(fileURLToPath(import.meta.url));

interface Roots { root: string; pi: string; claude: string }

function makeRoots(): Roots {
  const root = mkdtempSync(join(tmpdir(), "pa-usage-"));
  const pi = join(root, "pi-sessions");
  const claude = join(root, "claude-projects");
  mkdirSync(join(root, "codex", "sessions"), { recursive: true });
  mkdirSync(pi);
  mkdirSync(claude);
  return { root, pi, claude };
}

function write(path: string, lines: Array<Record<string, unknown> | string>, trailingNewline = true): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + (trailingNewline ? "\n" : ""));
}

function claudeLine(opts: { id: string; req?: string | null; ts: string; model?: string; usage?: Record<string, unknown>; block?: number }): Record<string, unknown> {
  const usage = { input_tokens: 2, output_tokens: 159, cache_creation_input_tokens: 60380, cache_read_input_tokens: 25869, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 60380 }, service_tier: "standard", speed: "standard", ...opts.usage };
  return {
    type: "assistant", uuid: `u-${opts.id}-${opts.block ?? 0}`, timestamp: opts.ts, ...(opts.req === null ? {} : { requestId: opts.req ?? `req_${opts.id}` }),
    message: { id: opts.id, role: "assistant", model: opts.model ?? "claude-opus-5-5", content: [{ type: "text", text: `${SECRET} block ${opts.block ?? 0}` }], usage },
  };
}

function claudeUser(ts: string): Record<string, unknown> {
  return { type: "user", timestamp: ts, message: { role: "user", content: `${SECRET} prompt` } };
}

function piHeader(ts: string, parentSession?: string): Record<string, unknown> {
  return { type: "session", version: 3, id: "s", timestamp: ts, cwd: `/work/${SECRET}`, ...(parentSession ? { parentSession } : {}) };
}

function piCall(opts: { id: string; ts: string; model?: string; usage?: Record<string, unknown>; cost?: number | null }): Record<string, unknown> {
  const usage: Record<string, unknown> = { input: 60, output: 40, cacheRead: 0, cacheWrite: 0, reasoning: 10, totalTokens: 100, ...opts.usage };
  if (opts.cost !== null) usage["cost"] = { total: opts.cost ?? 0.02 };
  return { type: "message", id: opts.id, parentId: null, timestamp: opts.ts, message: { role: "assistant", provider: "openai-codex", model: opts.model ?? "gpt-test", content: [{ type: "text", text: SECRET }], usage } };
}

function piUser(ts: string): Record<string, unknown> {
  return { type: "message", id: "user0001", timestamp: ts, message: { role: "user", content: `${SECRET} mentions "usage" in text` } };
}

async function run(args: string[], deps: UsageCommandDeps = {}): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runUsageCommand(args, { stdout: (s) => { out.push(s); }, stderr: (s) => { err.push(s); } }, { now: NOW, binaryName: "pa", hostTimezone: TZ, env: {}, homeDir: "/nonexistent-home", ...deps });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function daily(roots: Roots, extra: string[] = []): string[] {
  return ["daily", "--pi-session-dir", roots.pi, "--claude-projects-dir", roots.claude, "--codex-session-dir", join(roots.root, "codex", "sessions"), "--timezone", TZ, ...extra];
}

/** The table row for a date/runtime/model, as cells. */
function row(out: string, ...starts: string[]): string[] {
  const line = out.split("\n").find((candidate) => { const cells = candidate.trim().split(/\s{2,}/); return starts.every((value, index) => cells[index] === value); });
  assert.ok(line, `row not found: ${starts.join(" | ")}\n${out}`);
  return line.trim().split(/\s{2,}/);
}

function hashTree(dir: string): string {
  const hash = createHash("sha256");
  const walk = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      const stat = nodeFs.lstatSync(path);
      hash.update(`${path}\u0000${stat.mtimeMs}\u0000${stat.size}\u0000`);
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile()) hash.update(readFileSync(path));
    }
  };
  walk(dir);
  return hash.digest("hex");
}

function assertPrivate(text: string, roots: Roots): void {
  assert.ok(!text.includes(SECRET), "transcript text leaked");
  assert.ok(!text.includes(roots.root), "full path leaked");
}

/** Plain and pa-run sessions of both runtimes on 2026-12-11 local time, plus one call the day before. */
function workedExample(roots: Roots): void {
  // Plain Claude Code session: one reply written as three lines, and a subagent call.
  write(join(roots.claude, "-work-plain", "plain.jsonl"), [
    claudeUser("2026-12-11T03:00:00.000Z"),
    ...[0, 1, 2].map((block) => claudeLine({ id: "msg_A", ts: "2026-12-11T03:00:05.000Z", block })),
  ]);
  write(join(roots.claude, "-work-plain", "plain", "subagents", "agent-1.jsonl"), [
    claudeLine({ id: "msg_SUB", ts: "2026-12-11T03:01:00.000Z", model: "claude-haiku-5-5", usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } } }),
  ]);
  // pa run Claude Code session.
  write(join(roots.claude, "-work-parun", "parun.jsonl"), [
    claudeLine({ id: "msg_B", ts: "2026-12-11T04:00:00.000Z", model: "claude-fable-5-2", usage: { input_tokens: 100, output_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } } }),
  ]);
  // Plain Pi session crossing local midnight (17:00Z).
  write(join(roots.pi, "--work-plain--", "2026-12-10T16-00-00-000Z_plain.jsonl"), [
    piHeader("2026-12-10T16:00:00.000Z"),
    piUser("2026-12-10T16:58:00.000Z"),
    piCall({ id: "aaaa0001", ts: "2026-12-10T16:59:00.000Z", usage: { input: 500, output: 500, totalTokens: 1000 }, cost: 0.5 }),
    piCall({ id: "aaaa0002", ts: "2026-12-10T17:00:00.000Z" }),
  ]);
  // pa run Pi session.
  write(join(roots.pi, "--work-parun--", "2026-12-11T02-00-00-000Z_parun.jsonl"), [
    piHeader("2026-12-11T02:00:00.000Z"),
    piCall({ id: "bbbb0001", ts: "2026-12-11T02:00:10.000Z", model: "gpt-other", usage: { input: 7, output: 3, totalTokens: 10 }, cost: 0.01 }),
  ]);
}

test("usage daily lists plain and pa-run sessions of both runtimes, identically on every binary (AC1)", async () => {
  const roots = makeRoots();
  try {
    workedExample(roots);
    const day = ["--since", "2026-12-11", "--until", "2026-12-11"];
    const result = await run(daily(roots, day));
    assert.equal(result.code, 0, result.err);
    for (const cells of [["2026-12-11", "Claude Code", "claude-opus-5-5"], ["2026-12-11", "Claude Code", "claude-haiku-5-5"], ["2026-12-11", "Claude Code", "claude-fable-5-2"], ["2026-12-11", "Pi", "openai-codex/gpt-test"], ["2026-12-11", "Pi", "openai-codex/gpt-other"]]) row(result.out, ...cells);
    assert.match(result.out, /Claude Code: 3 calls counted\./);
    assert.match(result.out, /Pi: 2 calls counted\./);

    const viaCore = async (binaryName: string): Promise<string> => {
      const out: string[] = [];
      const code = await runCoreCommand(["usage", ...daily(roots, day)], { binaryName, now: NOW, io: { stdout: (s) => { out.push(s); }, stderr: (s) => { out.push(s); } } });
      assert.equal(code, 0);
      return out.join("\n");
    };
    const cpa = await viaCore("cpa");
    assert.equal(cpa, await viaCore("ppa"));
    assert.equal(cpa, await viaCore("pa"));
    assert.equal(cpa, result.out);

    const piOnly = await run(daily(roots, [...day, "--runtime", "pi"]));
    assert.ok(!piOnly.out.includes("Claude Code"));
    assert.match(piOnly.out, /USD is estimated: Pi from costs stored by Pi\. Not a charge or subscription cost\./);

    // No range: the last 7 local days ending today (2026-12-12 in the report timezone).
    const defaults = await run(daily(roots));
    assert.match(defaults.out, /^AI usage, 2026-12-06 to 2026-12-12 \(Asia\/Ho_Chi_Minh\)\./);
    row(defaults.out, "2026-12-10", "Pi", "openai-codex/gpt-test");
  } finally { rmSync(roots.root, { recursive: true, force: true }); }
});

test("the pa launcher runs usage locally without starting another process (AC1, AC6)", async () => {
  const roots = makeRoots();
  try {
    workedExample(roots);
    const args = daily(roots, ["--since=2026-12-11", "--until=2026-12-11", "--runtime=pi"]);
    const reference = await run(args);
    const noExternalIo = `
      import child from "node:child_process";
      import net from "node:net";
      import http from "node:http";
      import https from "node:https";
      import { syncBuiltinESMExports } from "node:module";
      const deny = () => { throw new Error("Usage attempted external I/O"); };
      for (const key of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) child[key] = deny;
      net.connect = net.createConnection = http.get = http.request = https.get = https.request = globalThis.fetch = deny;
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, ["--import=tsx", `--import=data:text/javascript,${encodeURIComponent(noExternalIo)}`,
      join(HERE, "..", "cli", "launcher.ts"), "usage", ...args], {
      cwd: join(HERE, "..", ".."), encoding: "utf8", timeout: 15_000,
      env: { ...process.env, PA_PPA_BIN: join(roots.root, "missing-ppa"), PA_CPA_BIN: join(roots.root, "missing-cpa"), NO_COLOR: "1" },
    });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, `${reference.out}\n`);
  } finally { rmSync(roots.root, { recursive: true, force: true }); }
});

test("usage daily rejects invalid options before reading anything, and help reads nothing (AC1, AC6)", async () => {
  const roots = makeRoots();
  try {
    workedExample(roots);
    let calls = 0;
    const spy = Object.fromEntries(Object.entries(realUsageFs).map(([name, fn]) => [name, (...args: unknown[]) => { calls += 1; return (fn as (...a: unknown[]) => unknown)(...args); }])) as unknown as UsageFs;
    const cases: string[][] = [["--since", "2026-13-40"], ["--since", "12/11/2026"], ["--until", "2026-02-30"], ["--timezone", "Mars/Olympus"], ["--runtime", "opencode"], ["--since", "2026-12-12", "--until", "2026-12-01"], ["--json"], ["--since"], ["extra-word"]];
    for (const extra of cases) {
      const result = await run(daily(roots, extra), { fs: spy });
      assert.equal(result.code, 1, extra.join(" "));
      assert.equal(result.out, "");
      assert.match(result.err, /^Usage report not started: /);
      for (const label of ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"]) assert.equal(result.err.split(label).length, 2, `${label} once`);
      assert.ok(result.err.length <= 2000);
      assert.ok(!result.err.includes("Mars/Olympus") && !result.err.includes("12/11/2026"), "option values are not echoed");
    }
    const unknown = await run(["weekly"], { fs: spy });
    assert.equal(unknown.code, 1);
    for (const args of [[], ["--help"], ["daily", "--help"], ["daily", "--since", "bad", "-h"]]) {
      const help = await run(args, { fs: spy, binaryName: "cpa" });
      assert.equal(help.code, 0);
      assert.match(help.out, /^Usage: cpa usage daily \[options\]/);
      assert.match(help.out, /not a charge or subscription cost/);
    }
    assert.equal(calls, 0, "no file-system call for invalid options or help");
  } finally { rmSync(roots.root, { recursive: true, force: true }); }
});

test("usage daily places calls on local dates and reports the worked example exactly (AC2)", async () => {
  const roots = makeRoots();
  try {
    workedExample(roots);
    write(join(roots.pi, "--work-plain--", "2026-12-11T05-00-00-000Z_totals.jsonl"), [
      piHeader("2026-12-11T05:00:00.000Z"),
      // No stored total: derived from the four counts; reasoning is a subset of output.
      piCall({ id: "cccc0001", ts: "2026-12-11T05:00:01.000Z", model: "derived", usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 2, totalTokens: undefined }, cost: 0.01 }),
      // Neither a stored total nor all four counts.
      piCall({ id: "cccc0002", ts: "2026-12-11T05:00:02.000Z", model: "partial", usage: { input: 5, output: 6, cacheRead: undefined, cacheWrite: undefined, totalTokens: undefined }, cost: 0.01 }),
      // Summary usage names no model.
      { type: "compaction", id: "cccc0003", timestamp: "2026-12-11T05:00:03.000Z", summary: SECRET, usage: { input: 40, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 40, cost: { total: 0.003 } } },
    ]);
    const result = await run(daily(roots, ["--since", "2026-12-10", "--until", "2026-12-11"]));
    assert.equal(result.code, 0, result.err);
    // 16:59Z is 23:59 on 12-10; 17:00Z is 00:00 on 12-11.
    assert.deepEqual(row(result.out, "2026-12-10", "Pi", "openai-codex/gpt-test").slice(3), ["500", "500", "0", "0", "1,000", "$0.50"]);
    assert.deepEqual(row(result.out, "2026-12-11", "Pi", "openai-codex/gpt-test").slice(3), ["60", "40", "0", "0", "100", "$0.02"]);
    // One API call written as three lines: 2 / 159 / 60,380 / 25,869 / 86,410, priced once.
    assert.deepEqual(row(result.out, "2026-12-11", "Claude Code", "claude-opus-5-5").slice(3), ["2", "159", "60,380", "25,869", "86,410", "$0.49"]);
    assert.deepEqual(row(result.out, "2026-12-11", "Pi", "openai-codex/derived").slice(3), ["1", "2", "4", "3", "10", "$0.01"]);
    assert.deepEqual(row(result.out, "2026-12-11", "Pi", "openai-codex/partial").slice(3), ["5", "6", "0", "0", "11 (incomplete)", "$0.01"]);
    assert.deepEqual(row(result.out, "2026-12-11", "Pi", "unattributed").slice(3), ["40", "0", "0", "0", "40", "<$0.01"]);
    assert.match(result.out, /Totals marked \(incomplete\) include records that did not state every token count\./);
    assert.deepEqual(row(result.out, "2026-12-10", "Day total").slice(2), ["500", "500", "0", "0", "1,000", "$0.50"]);
    assert.match(result.out, /^Range total \(incomplete\)\s+725\s+1,730\s/m);
    assert.match(result.out, /Antigravity usage unavailable: no metadata file configured/);

    const utc = await run(["daily", "--pi-session-dir", roots.pi, "--runtime", "pi", "--timezone", "UTC", "--since", "2026-12-10", "--until", "2026-12-10"]);
    assert.deepEqual(row(utc.out, "2026-12-10", "Pi", "openai-codex/gpt-test").slice(3), ["560", "540", "0", "0", "1,100", "$0.52"]);
  } finally { rmSync(roots.root, { recursive: true, force: true }); }
});

test("usage daily counts each real call once (AC3)", async () => {
  const roots = makeRoots();
  try {
    const ts = "2026-12-11T03:00:00.000Z";
    const small = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } };
    write(join(roots.claude, "p", "one.jsonl"), [
      ...[0, 1, 2].map((block) => claudeLine({ id: "msg_3", ts, block })),
      claudeLine({ id: "msg_shared", ts, usage: small }),
      // Two different calls that look the same.
      claudeLine({ id: "msg_x", ts, usage: small }),
      claudeLine({ id: "msg_y", ts, usage: small }),
      // Locally generated message: no API usage.
      claudeLine({ id: "msg_syn", req: null, ts, model: "<synthetic>", usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }),
    ]);
    write(join(roots.claude, "p", "two.jsonl"), [claudeLine({ id: "msg_shared", ts, usage: small })]);

    const pits = "2026-12-11T04:00:00.000Z";
    const original = join(roots.pi, "a", "2026-12-11T03-00-00-000Z_original.jsonl");
    write(original, [
      piHeader("2026-12-11T03:00:00.000Z"),
      piCall({ id: "dddd0001", ts: pits }),
      // Independent calls with equal time and counts.
      piCall({ id: "dddd0002", ts: pits }),
      // Same short id as an unrelated call below, by chance.
      piCall({ id: "dddd0003", ts: pits }),
    ]);
    write(join(roots.pi, "a", "2026-12-11T05-00-00-000Z_fork.jsonl"), [
      piHeader("2026-12-11T05:00:00.000Z", original),
      piCall({ id: "dddd0001", ts: pits }),
      piCall({ id: "eeee0001", ts: "2026-12-11T05:00:01.000Z" }),
    ]);
    write(join(roots.pi, "b", "2026-12-11T06-00-00-000Z_unrelated.jsonl"), [
      piHeader("2026-12-11T06:00:00.000Z"),
      // Looks like a copy of dddd0002 but no fork lineage proves it.
      piCall({ id: "dddd0002", ts: pits }),
      // Same id, different time and counts: a separate call.
      piCall({ id: "dddd0003", ts: "2026-12-11T06:00:01.000Z", usage: { input: 1, output: 1, totalTokens: 2 } }),
    ]);
    const result = await run(daily(roots, ["--since", "2026-12-11", "--until", "2026-12-11"]));
    assert.equal(result.code, 0, result.err);
    // Claude Code: msg_3 once, msg_shared once across two files, msg_x and msg_y separately.
    assert.match(result.out, /Claude Code: 4 calls counted\./);
    assert.deepEqual(row(result.out, "2026-12-11", "Claude Code", "claude-opus-5-5").slice(3, 8), ["5", "162", "60,380", "25,869", "86,416"]);
    // Pi: three originals + the fork's own call + the unrelated distinct call = 5; one proven copy, one ambiguous.
    assert.deepEqual(row(result.out, "2026-12-11", "Pi", "openai-codex/gpt-test").slice(3, 8), ["241", "161", "0", "0", "402"]);
    assert.match(result.out, /Pi usage incomplete: 5 calls counted; 1 possible duplicate entry set aside because a copy could not be proven\. Totals cover readable entries only\./);
    assert.match(result.out, /Pi: 1 forked-session copy counted once\./);
    assert.match(result.out, /^Range total \(incomplete\)/m);
  } finally { rmSync(roots.root, { recursive: true, force: true }); }
});

test("usage daily never shows unpriced calls as $0 (AC4)", async () => {
  const roots = makeRoots();
  try {
    const ts = "2026-12-11T03:00:00.000Z";
    const plain = { input_tokens: 1000, output_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } };
    write(join(roots.claude, "p", "s.jsonl"), [
      claudeLine({ id: "m1", ts, model: "claude-new-x", usage: plain }),
      claudeLine({ id: "m2", ts, model: "claude-opus-5-5", usage: plain }),
      claudeLine({ id: "m3", ts, model: "claude-opus-5-5", usage: { ...plain, speed: "fast" } }),
      claudeLine({ id: "m4", ts, model: "claude-sonnet-5-5", usage: { ...plain, cache_creation_input_tokens: 500, cache_creation: undefined } }),
      claudeLine({ id: "m5", ts, model: "claude-fable-5-2", usage: { ...plain, server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 } } }),
      // Dated snapshot ids share the base model's price; long Haiku prompts use the higher rates.
      claudeLine({ id: "m6", ts, model: "claude-haiku-4-5-20251001", usage: plain }),
      claudeLine({ id: "m7", ts, model: "claude-haiku-5-5", usage: { input_tokens: 160_000, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }),
    ]);
    write(join(roots.pi, "a", "s.jsonl"), [
      piHeader(ts),
      piCall({ id: "ffff0001", ts, model: "zero-cost", cost: 0 }),
      piCall({ id: "ffff0002", ts, model: "no-cost", cost: null }),
      piCall({ id: "ffff0003", ts, model: "mixed", cost: 0.25 }),
      piCall({ id: "ffff0004", ts, model: "mixed", cost: null }),
    ]);
    const result = await run(daily(roots, ["--since", "2026-12-11", "--until", "2026-12-11"]));
    assert.equal(result.code, 0, result.err);
    const usd = (...cells: string[]): string => row(result.out, "2026-12-11", ...cells)[8]!;
    assert.equal(usd("Claude Code", "claude-new-x"), "unavailable");
    assert.equal(row(result.out, "2026-12-11", "Claude Code", "claude-new-x")[7], "2,000");
    // One standard call ($0.004 + $0.02) and one fast call without a price.
    assert.equal(usd("Claude Code", "claude-opus-5-5"), "$0.02 (partial)");
    assert.equal(usd("Claude Code", "claude-sonnet-5-5"), "unavailable");
    assert.equal(usd("Claude Code", "claude-fable-5-2"), "$0.05");
    assert.equal(usd("Claude Code", "claude-haiku-4-5-20251001"), "$0.01");
    assert.equal(usd("Claude Code", "claude-haiku-5-5"), "$0.08");
    assert.equal(usd("Pi", "openai-codex/zero-cost"), "unavailable");
    assert.equal(usd("Pi", "openai-codex/no-cost"), "unavailable");
    assert.equal(usd("Pi", "openai-codex/mixed"), "$0.25 (partial)");
    assert.match(result.out, /^Range total\s.*\$0\.\d\d \(partial\)$/m);
    assert.match(result.out, /USD is estimated: Pi from costs stored by Pi; Claude Code at list prices dated \d{4}-\d{2}-\d{2}\. Not a charge or subscription cost\./);
    assert.match(result.out, /Claude Code: 3 calls could not be priced \(1 model not in the price table \(claude-new-x\); 1 non-standard speed; 1 cache write without a 5-minute\/1-hour split\)\. Their tokens are counted; USD totals are partial\./);
    assert.match(result.out, /Pi: 3 calls could not be priced \(3 no cost stored by Pi\)/);
    assert.match(result.out, /Claude Code USD excludes server tool fees \(2 web search requests, 1 web fetch request recorded\)\./);
    assert.ok(!/\$0\.00/.test(result.out), "no $0.00 for unpriced rows");
  } finally { rmSync(roots.root, { recursive: true, force: true }); }
});

test("usage daily says what history exists (AC5)", async () => {
  const roots = makeRoots();
  try {
    workedExample(roots);
    // An older Pi session that is not read in full: only its start date is looked up.
    const old = join(roots.pi, "old", "2026-08-24T01-00-00-000Z_old.jsonl");
    write(old, [piHeader("2026-08-24T01:00:00.000Z"), piCall({ id: "99990001", ts: "2026-08-24T01:00:05.000Z" })]);
    utimesSync(old, new Date("2026-08-24T02:00:00Z"), new Date("2026-08-24T02:00:00Z"));

    const early = await run(daily(roots, ["--since", "2026-11-15", "--until", "2026-12-12"]));
    assert.match(early.out, /Claude Code: 3 calls counted\. Saved history: 2026-12-11 to 2026-12-11\./);
    assert.match(early.out, /Pi: 3 calls counted\. Saved history: 2026-08-24 to 2026-12-11\./);
    assert.match(early.out, /Claude Code has no saved sessions before 2026-12-11\. Earlier days are missing, not zero\./);
    assert.match(early.out, /Claude Code removes old transcripts after its cleanupPeriodDays setting \(settings\.json\); raise it to keep a longer history\./);
    assert.ok(!early.out.includes("Pi has no saved sessions before"));

    const inside = await run(daily(roots, ["--since", "2026-12-11", "--until", "2026-12-11"]));
    assert.ok(!inside.out.includes("Earlier days are missing"));
    // The retention hint is printed on every run that reads Claude Code, and only then.
    assert.ok(inside.out.includes("cleanupPeriodDays"));
    assert.ok(!(await run(daily(roots, ["--runtime", "pi"]))).out.includes("cleanupPeriodDays"));
    // A day without events inside the range has no row and adds nothing to the totals.
    assert.ok(!early.out.includes("2026-12-01 "));
  } finally { rmSync(roots.root, { recursive: true, force: true }); }
});

test("usage daily is read-only, private and honest about failures (AC6)", async () => {
  const roots = makeRoots();
  const outside = mkdtempSync(join(tmpdir(), "pa-usage-outside-"));
  try {
    workedExample(roots);
    const ts = "2026-12-11T03:00:00.000Z";
    // Corrupt line, a non-object line and a cut-off last line.
    write(join(roots.pi, "bad", "2026-12-11T03-00-00-000Z_bad.jsonl"), [
      piHeader(ts),
      `{"type":"message","usage": ${SECRET} not json`,
      `"usage" as a bare string`,
      piCall({ id: "abab0001", ts, model: "survivor" }),
      `{"type":"message","id":"abab0002","timestamp":"${ts}","message":{"role":"assistant","usage":{"input":5`,
    ], false);
    // A link out of the root is never followed.
    write(join(outside, "leak.jsonl"), [claudeLine({ id: "msg_outside", ts, model: "claude-outside" })]);
    symlinkSync(outside, join(roots.claude, "linked-out"));
    symlinkSync(join(outside, "leak.jsonl"), join(roots.claude, "leak.jsonl"));
    // A link that stays inside the root is read once.
    symlinkSync(join(roots.claude, "-work-plain"), join(roots.claude, "linked-in"));

    const before = hashTree(roots.root) + hashTree(outside);
    const result = await run(daily(roots, ["--since", "2026-12-11", "--until", "2026-12-11"]));
    assert.equal(result.code, 0, result.err);
    assert.equal(hashTree(roots.root) + hashTree(outside), before, "files unchanged");
    assertPrivate(result.out + result.err, roots);
    assert.ok(!result.out.includes("claude-outside"));
    assert.match(result.out, /Claude Code: 3 calls counted\./);
    assert.match(result.out, /Claude Code: 2 links pointing outside the sessions folder, or broken, were not read\./);
    assert.match(result.out, /Pi usage incomplete: 3 calls counted; 2 unreadable lines skipped; 1 file with a cut-off last line\. Totals cover readable entries only\./);
    row(result.out, "2026-12-11", "Pi", "openai-codex/survivor");

    // Missing root for one runtime: a diagnostic for it, rows for the other (UAT-4 shape).
    const missing = await run(["daily", "--pi-session-dir", roots.pi, "--claude-projects-dir", join(roots.root, "nope"), "--timezone", TZ, "--since", "2026-12-11", "--until", "2026-12-11"]);
    assert.equal(missing.code, 0);
    assert.match(missing.out, /Claude Code sessions unavailable: the Claude Code sessions folder \(given with --claude-projects-dir\) was not found\. This is not zero usage\./);
    row(missing.out, "2026-12-11", "Pi", "openai-codex/gpt-test");
    assert.match(missing.out, /^Range total \(incomplete\)/m);
    assertPrivate(missing.out, roots);

    // No readable root at all: a failure, not an empty report.
    const none = await run(["daily", "--pi-session-dir", join(roots.root, "nope"), "--claude-projects-dir", join(roots.root, "nope2"), "--timezone", TZ]);
    assert.equal(none.code, 1);
    assert.equal(none.out, "");
    assert.match(none.err, /^Usage report unavailable: no selected usage source could be read\./);
    for (const label of ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"]) assert.equal(none.err.split(label).length, 2);
    assert.ok(none.err.length <= 2000);
    assertPrivate(none.err, roots);

    // Default roots come from the runtime's own environment override, then the home folder.
    const viaEnv = await run(["daily", "--timezone", TZ, "--since", "2026-12-11", "--until", "2026-12-11"], { env: { PI_CODING_AGENT_SESSION_DIR: roots.pi, CLAUDE_CONFIG_DIR: join(roots.root, "no-claude") } });
    assert.match(viaEnv.out, /Claude Code sessions unavailable: the Claude Code sessions folder \(set by the environment\) was not found/);
    row(viaEnv.out, "2026-12-11", "Pi", "openai-codex/gpt-test");

    // Readable roots with nothing in range: a distinct empty state, exit 0.
    const empty = await run(daily(roots, ["--since", "2026-12-01", "--until", "2026-12-02", "--runtime", "claudecode"]));
    assert.equal(empty.code, 0);
    assert.match(empty.out, /Claude Code: no recorded usage in this date range\. Saved history: 2026-12-11 to 2026-12-11\./);
    assert.ok(!empty.out.includes("Range total"));
    const emptyRoot = mkdtempSync(join(tmpdir(), "pa-usage-empty-"));
    try {
      const nothing = await run(["daily", "--claude-projects-dir", emptyRoot, "--runtime", "claudecode", "--timezone", TZ]);
      assert.equal(nothing.code, 0);
      assert.match(nothing.out, /Claude Code: no recorded usage in this date range\.$/m);
    } finally { rmSync(emptyRoot, { recursive: true, force: true }); }

    // A read limit marks the runtime incomplete instead of silently dropping files.
    const limited = await run(daily(roots, ["--since", "2026-12-11", "--until", "2026-12-11", "--runtime", "claudecode"]), { limits: { maxTotalBytes: statSync(join(roots.claude, "-work-parun", "parun.jsonl")).size + 10 } });
    assert.match(limited.out, /Claude Code usage (incomplete|unavailable): .*the read size limit was reached before the oldest files/);
    const fewFiles = await run(daily(roots, ["--since", "2026-12-11", "--until", "2026-12-11", "--runtime", "claudecode"]), { limits: { maxFiles: 1 } });
    assert.match(fewFiles.out, /Claude Code usage incomplete: .*the file count limit was reached/);

    // The line limit also applies to records ending in the same read chunk.
    const lineRoot = join(roots.root, "line-limit");
    const small = claudeLine({ id: "short", ts });
    write(join(lineRoot, "records.jsonl"), [small, claudeLine({ id: "long", ts, model: "claude-too-long", usage: { extra: "x".repeat(400) } })]);
    const lineLimited = await run(["daily", "--claude-projects-dir", lineRoot, "--runtime", "claudecode", "--since", "2026-12-11"],
      { limits: { maxLineBytes: Buffer.byteLength(JSON.stringify(small)) } });
    assert.match(lineLimited.out, /Claude Code usage incomplete: 1 call counted; 1 unreadable line skipped/);
    assert.doesNotMatch(lineLimited.out, /claude-too-long/);

    // Only corrupt content: unavailable, not empty.
    const corruptRoot = mkdtempSync(join(tmpdir(), "pa-usage-corrupt-"));
    try {
      write(join(corruptRoot, "p", "c.jsonl"), [`{"usage": broken`, `{"usage": also broken`]);
      const corrupt = await run(["daily", "--claude-projects-dir", corruptRoot, "--runtime", "claudecode", "--timezone", TZ]);
      assert.equal(corrupt.code, 0);
      assert.match(corrupt.out, /Claude Code usage unavailable: nothing could be counted \(2 unreadable lines skipped\)\. This is not zero usage\./);
    } finally { rmSync(corruptRoot, { recursive: true, force: true }); }
  } finally {
    rmSync(roots.root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("usage daily bounds and cleans model names from transcripts (AC6)", async () => {
  const roots = makeRoots();
  try {
    const ts = "2026-12-11T03:00:00.000Z";
    const models = [`evil\u001b[31m\nname with spaces ${SECRET}`, `/tmp/${SECRET}`, `C:/private/${SECRET}`, `../${SECRET}`, "x".repeat(200)];
    write(join(roots.claude, "p", "s.jsonl"), models.map((model, i) => claudeLine({ id: `msg_${i}`, ts, model })));
    const result = await run(daily(roots, ["--since", "2026-12-11", "--until", "2026-12-11", "--runtime", "claudecode"]));
    assert.equal(result.code, 0, result.err);
    assertPrivate(result.out + result.err, roots);
    assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f]/.test(result.out), "no control characters");
    row(result.out, "2026-12-11", "Claude Code", "unattributed");
    row(result.out, "2026-12-11", "Claude Code", "x".repeat(48));
  } finally { rmSync(roots.root, { recursive: true, force: true }); }
});

test("the usage module is self-contained and loaded lazily (AC7)", async () => {
  const usageDir = join(HERE, "..", "usage");
  const allowed = new Set(["node:fs", "node:os", "node:path"]);
  const files = readdirSync(usageDir);
  assert.ok(files.includes("command.ts") && files.includes("claude-prices.json"));
  for (const name of files.filter((file) => file.endsWith(".ts"))) {
    const source = readFileSync(join(usageDir, name), "utf8");
    for (const match of source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) {
      const specifier = match[1]!;
      assert.ok(allowed.has(specifier) || /^\.\/[a-z-]+\.(js|json)$/.test(specifier), `${name} imports ${specifier}`);
    }
    assert.ok(!/child_process|node:net|node:https?|node:dgram|fetch\(|writeFileSync|appendFileSync|mkdirSync|unlinkSync|renameSync/.test(source), `${name} has no write, network or process call`);
  }
  const core = readFileSync(join(HERE, "..", "cli", "core-command.ts"), "utf8");
  assert.ok(!/^import .*usage\//m.test(core), "no static import of the usage module");
  assert.match(core, /await import\("\.\.\/usage\/command\.js"\)/);
  assert.ok(!readFileSync(join(HERE, "..", "index.ts"), "utf8").includes("usage/"), "not re-exported from the package index");

  for (const binaryName of ["pa", "cpa", "ppa"]) {
    const out: string[] = [];
    assert.equal(await runCoreCommand(["--help"], { binaryName, io: { stdout: (s) => { out.push(s); }, stderr: () => {} } }), 0);
    assert.ok(out.some((line) => /^ {2}usage\s+Daily AI usage from saved Pi, Claude Code and Codex sessions \(read-only\)$/.test(line)), `${binaryName} help lists usage`);
  }
});

test("the Claude Code price table is valid, dated, and warns when old (AC8)", async () => {
  assert.deepEqual(validatePriceTable(BUNDLED_CLAUDE_PRICES), []);
  assert.ok(validatePriceTable({ ...BUNDLED_CLAUDE_PRICES, effectiveDate: "soon" }).length > 0);
  assert.ok(validatePriceTable({ ...BUNDLED_CLAUDE_PRICES, source: "" }).length > 0);
  assert.ok(validatePriceTable({ ...BUNDLED_CLAUDE_PRICES, models: { x: { input: 1 } } }).length > 0);
  for (const model of ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]) assert.ok(model in BUNDLED_CLAUDE_PRICES.models, model);

  const roots = makeRoots();
  try {
    workedExample(roots);
    const table = { ...BUNDLED_CLAUDE_PRICES, effectiveDate: "2026-09-01" };
    const args = daily(roots, ["--since", "2026-12-11", "--until", "2026-12-11"]);
    const warning = "Claude Code prices are older than 90 days; estimates may be out of date.";
    const at = async (now: string, extra: string[] = []): Promise<string> => (await run([...args, ...extra], { priceTable: table, now: new Date(now) })).out;
    assert.ok(!(await at("2026-11-29T12:00:00Z")).includes(warning), "89 days: no warning");
    assert.ok(!(await at("2026-11-30T12:00:00Z")).includes(warning), "90 days: no warning");
    assert.ok((await at("2026-12-01T12:00:00Z")).includes(warning), "91 days: warning");
    assert.match(await at("2026-12-01T12:00:00Z"), /Claude Code at list prices dated 2026-09-01/);
    assert.ok(!(await at("2026-12-01T12:00:00Z", ["--runtime", "pi"])).includes(warning), "no Claude Code rows, no price warning");
  } finally { rmSync(roots.root, { recursive: true, force: true }); }

  const release = readFileSync(join(HERE, "..", "..", "..", "..", "docs", "release-process.md"), "utf8");
  assert.match(release, /Check Claude Code prices/);
  assert.match(release, /packages\/pa-core\/src\/usage\/claude-prices\.json/);
});

function codexCall(thread: string, response: string, timestamp: string, model = "gpt-test") {
  const usage = { input_tokens: 10, cached_input_tokens: 6, cache_write_input_tokens: 1,
    output_tokens: 4, reasoning_output_tokens: 3, total_tokens: 14 };
  return { type: "token_usage_record", timestamp, payload: { thread_id: thread, response_id: response,
    usage, model, thread_token_usage: { total_tokens: 420 }, turn_token_usage: { total_tokens: 140 } } };
}

test("Codex counts a thread and response once across replays, files and local days", async t => {
  const roots = makeRoots();
  t.after(() => rmSync(roots.root, { recursive: true, force: true }));
  workedExample(roots);
  const home = join(roots.root, "codex");
  const before = codexCall("one", "same", "2026-12-10T16:59:59Z");
  const after = codexCall("two", "same", "2026-12-10T17:00:00Z", "gpt-next");
  const summary = { type: "event_msg", timestamp: after.timestamp, payload: { type: "token_count", info: { total_token_usage: after.payload.usage } } };
  for (const name of ["a", "b"]) write(join(home, "sessions", "2026", name + ".jsonl"), [before, summary, after, before, after]);
  const args = ["--since", "2026-12-10", "--until", "2026-12-11"];
  const hash = hashTree(home);
  const result = await run(["daily", "--runtime", "codex", ...args], { env: { CODEX_HOME: home } });
  assert.equal(result.code, 0, result.err);
  assert.equal(hashTree(home), hash);
  assert.match(result.out, /Codex: 2 calls counted/);
  assert.doesNotMatch(result.out, /Claude Code|Pi:|\$0|incomplete/);
  assert.deepEqual(row(result.out, "2026-12-10", "Codex", "gpt-test").slice(3), ["10", "4", "1", "6", "14", "unavailable"]);
  assert.deepEqual(row(result.out, "2026-12-11", "Codex", "gpt-next").slice(3), ["10", "4", "1", "6", "14", "unavailable"]);
  assert.deepEqual(row(result.out, "Range total").slice(1), ["20", "8", "2", "12", "28", "unavailable"]);
  const all = await run(daily(roots, [...args, "--runtime", "all"]));
  assert.equal(all.out, (await run(daily(roots, args))).out);
  assert.match(all.out, /Codex: 2 calls counted/);
  assert.match(all.out, /Pi: 3 calls counted/);
  assert.match(all.out, /Claude Code: 3 calls counted/);
  assert.match(all.out, /\(partial\)/);
});

test("Codex conflicts survive projection onto either individual day", async t => {
  const roots = makeRoots();
  t.after(() => rmSync(roots.root, { recursive: true, force: true }));
  const dir = join(roots.root, "codex", "sessions");
  const days = ["2026-12-10", "2026-12-11"];
  for (const day of days) {
    const when = day + "T02:00:00Z";
    write(join(dir, day + ".jsonl"), [codexCall("thread", "shared", when), codexCall("thread", day, when)]);
  }
  for (const day of days) {
    const result = await run(daily(roots, ["--runtime=codex", "--since", day, "--until", day]));
    assert.match(result.out, /Codex usage incomplete: 1 call counted/);
    assert.match(result.out, /1 response with conflicting copies/);
  }
});

test("Codex excludes conflicting response copies and discloses incomplete history", async t => {
  const roots = makeRoots();
  t.after(() => rmSync(roots.root, { recursive: true, force: true }));
  const dir = join(roots.root, "codex", "sessions");
  const ts = "2026-12-11T02:00:00Z";
  const first = codexCall("one", "copy", ts);
  write(join(dir, "a.jsonl"), [first, codexCall("two", "valid", ts), codexCall(SECRET, "", ts),
    { ...first, payload: { ...first.payload, response_id: "bad", usage: { input_tokens: -1 } } }, "{"]);
  write(join(dir, "b.jsonl"), [codexCall("one", "copy", ts, "changed"), first]);
  write(join(dir, "legacy.jsonl"), [{ type: "event_msg", timestamp: ts, payload: { type: "token_count", info: { total_token_usage: first.payload.usage } } }]);
  const result = await run(daily(roots, ["--runtime=codex"]));
  assert.equal(result.code, 0);
  assert.match(result.out, /Codex usage incomplete: 1 call counted/);
  assert.match(result.out, /1 response with conflicting copies/);
  assert.match(result.out, /3 unusable/);
  assert.match(result.out, /1 unreadable line/);
  assert.match(result.out, /Range total \(incomplete\)/);
  assertPrivate(result.out, roots);
  const missing = await run(["daily", "--runtime", "codex"]);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /--codex-session-dir/);
  assert.doesNotMatch(missing.err, /--pi-session-dir|--claude-projects-dir/);
});

test("Codex flags missing responses inside a mixed rollout without adding cumulative totals", async t => {
  const roots = makeRoots();
  t.after(() => rmSync(roots.root, { recursive: true, force: true }));
  const call = codexCall("thread", "one", "2026-12-11T01:00:00Z");
  write(join(roots.root, "codex", "sessions", "partial.jsonl"), [call, call,
    { type: "event_msg", timestamp: call.timestamp, payload: { type: "token_count", info: { total_token_usage: { total_tokens: 28 } } } }]);
  const result = await run(daily(roots, ["--runtime", "codex"]));
  assert.match(result.out, /Codex usage incomplete: 1 call counted/);
  assert.equal(row(result.out, "Range total (incomplete)").at(-2), "14");
});

test("Codex response totals reconcile to the last cumulative count without adding summaries", async t => {
  const roots = makeRoots();
  t.after(() => rmSync(roots.root, { recursive: true, force: true }));
  const dir = join(roots.root, "codex", "sessions");
  let expected = 0;
  for (const length of [48, 66]) {
    const records = [];
    let cumulative = 0;
    for (let i = 0; i < length; i++) {
      const call = codexCall("thread-" + length, "response-" + i, "2026-12-11T01:00:00Z");
      call.payload.usage.input_tokens += i;
      call.payload.usage.total_tokens += i;
      cumulative += 14 + i;
      call.payload.thread_token_usage.total_tokens = cumulative;
      records.push(call, { type: "event_msg", timestamp: call.timestamp,
        payload: { type: "token_count", info: { total_token_usage: call.payload.thread_token_usage } } });
    }
    expected += cumulative;
    write(join(dir, length + ".jsonl"), records);
    write(join(dir, "copy", length + ".jsonl"), records);
  }
  const result = await run(daily(roots, ["--runtime", "codex"]));
  assert.equal(result.code, 0);
  assert.match(result.out, /Codex: 114 calls counted/);
  assert.equal(row(result.out, "Range total").at(-2), expected.toLocaleString("en-US"));
});
