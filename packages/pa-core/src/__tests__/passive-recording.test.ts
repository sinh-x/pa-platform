import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recordPassiveSession } from "../passive-recording.js";

const sessionId = "deadbeef-0000-4000-8000-000000000000";

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "pa-passive-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "usage");
  const journal = (runtime: "pi" | "claudecode") => join(home, "passive-sessions", runtime, `${sessionId}.jsonl`);
  return { root, home, journal, env: { PA_AI_USAGE_HOME: home } };
}

test("plain sessions append per-runtime lifecycle metadata without transcript or task content", t => {
  const f = fixture(t);
  const input = { sessionId, cwd: "/fixture", prompt: "not recorded", transcript_path: "/not/read" };
  recordPassiveSession("pi", "start", { ...input, reason: "startup" }, f.env);
  recordPassiveSession("pi", "end", { ...input, reason: "intentionally unknown" }, f.env);
  recordPassiveSession("claudecode", "start", { ...input, reason: "resume" }, f.env);
  const lines = readFileSync(f.journal("pi"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(lines.length, 2);
  const { timestamp, ...start } = lines[0];
  assert.ok(Number.isFinite(Date.parse(timestamp)));
  assert.deepEqual(start, { schemaVersion: "pa-passive-session/v1", runtime: "pi", sessionId, event: "start", cwd: "/fixture", reason: "startup" });
  assert.equal(lines[1].event, "end");
  assert.equal(lines[1].reason, undefined);
  assert.equal(JSON.parse(readFileSync(f.journal("claudecode"), "utf8")).reason, "resume");
  assert.equal(statSync(f.journal("pi")).mode & 0o777, 0o600);
  assert.equal(statSync(join(f.home, "passive-sessions", "pi")).mode & 0o777, 0o700);
});

test("managed sessions and invalid IDs are ignored before any write", t => {
  const f = fixture(t);
  for (const env of [{ ...f.env, PA_DEPLOYMENT_ID: "d-abc123" }, { ...f.env, PA_TRACK_ONLY: "1" }]) {
    recordPassiveSession("pi", "start", { sessionId }, env);
  }
  for (const invalid of ["../../outside", `${sessionId}\n`, undefined]) recordPassiveSession("pi", "start", { sessionId: invalid }, f.env);
  assert.equal(existsSync(f.home), false);
});

test("recording failure is inert and existing aliases cannot add content to other files", t => {
  const f = fixture(t), outside = join(f.root, "outside");
  writeFileSync(outside, "untouched", { mode: 0o600 });
  const input = { sessionId };
  assert.doesNotThrow(() => recordPassiveSession("pi", "start", input, { PA_AI_USAGE_HOME: outside }));
  mkdirSync(f.home, { mode: 0o700 });
  mkdirSync(join(f.home, "passive-sessions"), { mode: 0o700 });
  for (const runtime of ["pi", "claudecode"] as const) mkdirSync(join(f.home, "passive-sessions", runtime), { mode: 0o700 });
  symlinkSync(outside, f.journal("pi"));
  linkSync(outside, f.journal("claudecode"));
  for (const runtime of ["pi", "claudecode"] as const) recordPassiveSession(runtime, "start", input, f.env);
  assert.equal(readFileSync(outside, "utf8"), "untouched");
});
