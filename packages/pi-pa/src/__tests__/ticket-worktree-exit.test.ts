import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn as spawnPty } from "node-pty";
import { observedPiForegroundQuit } from "../adapter.js";
import { offerTicketWorktreeReturn, worktreeReturnMessage } from "../ticket-worktree-exit.js";
import type { TicketWorktreeSelectionEvidence } from "@pa-platform/pa-core";

const selection: TicketWorktreeSelectionEvidence = { repoKey: "fixture", repoRoot: "/fixture", worktreeRoot: "/pool/fixture", ticket: "PAP-363",
  branch: "feature/PAP-363-fixture", gitDir: "/fixture/.git/worktrees/fixture", gitCommonDir: "/fixture/.git", baseSha: "a".repeat(40), headSha: "b".repeat(40),
  leaseId: "the-lease", leaseHolder: "pa:fixture:PAP-363" };

test("the exit interaction presents the exact selection once and reauthenticates before requesting a return", async () => {
  const events: string[] = [];
  await offerTicketWorktreeReturn(selection, () => ({
    inspect: () => { events.push("inspect"); return undefined; },
    returnAfterConsent: () => { events.push("effect"); return { outcome: "released", operation: "d-363aaa/ffffffffffffffff" }; },
  }), {
    authenticate: () => { events.push("authenticate"); },
    write: text => { events.push(text); },
    async answer(prompt, expected) {
      assert.match(prompt, /^Pi exited\./);
      for (const field of [selection.repoKey, selection.repoRoot, selection.worktreeRoot, selection.branch, selection.headSha, selection.leaseId, selection.leaseHolder, selection.ticket]) assert.ok(prompt.includes(field));
      assert.match(expected ?? "", /^yes [a-f0-9]{16}$/);
      assert.ok(prompt.includes(`${expected}`));
      assert.equal(prompt.split("Return this ticket worktree").length, 2);
      events.push("question");
      return true;
    },
  });
  assert.deepEqual(events, ["authenticate", "inspect", "question", "authenticate", "effect", "Ticket worktree returned to the pool. The ticket branch was kept."]);
});

test("noninteractive, cancelled, and known blocked paths cannot call the owner effect", async () => {
  for (const scenario of ["noninteractive", "decline", "dirty", "identity", "revoked"] as const) {
    let checked = 0, reads = 0, wrote = "";
    await offerTicketWorktreeReturn(scenario === "identity" ? { ...selection, branch: "bad\x1b SECRET_TEXT" } : selection,
      () => ({ inspect: () => scenario === "dirty" ? "dirty" : undefined, returnAfterConsent: () => assert.fail("no effect") }), {
        authenticate: () => { checked++; if (scenario === "noninteractive" || scenario === "revoked" && checked > 1) throw Error("unavailable"); },
        write: text => { wrote += text; }, async answer(prompt, expected) {
          reads++;
          if (scenario === "dirty") { assert.match(prompt, /Return is unavailable:.*ignored files/); assert.equal(expected, undefined); }
          return scenario !== "decline";
        },
      });
    assert.equal(reads, scenario === "noninteractive" || scenario === "identity" ? 0 : 1);
    assert.doesNotMatch(wrote, /SECRET_TEXT|\x1b/);
    if (scenario === "noninteractive") assert.equal(wrote, "");
    else assert.match(wrote, /Ticket worktree kept/);
  }
  assert.equal(observedPiForegroundQuit({ exitCode: 0, metadata: { normalExit: true, rawExitCode: 0, cleanupVerified: true, foregroundQuit: true } }), false,
    "status and injected adapter metadata cannot substitute for the restored PTY event");
});

test("release diagnostics distinguish pre-submit refusal from unknown without exposing raw context", () => {
  for (const result of [{ outcome: "retained", reason: "busy" }, { outcome: "unknown", operation: "d-363aaa/ffffffffffffffff" },
    { outcome: "unknown", operation: "\x1bSECRET_TEXT\nReason:".repeat(4000) }] as const) {
    const message = worktreeReturnMessage(result);
    assert.ok(message.length <= 2000);
    for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(message.split(`${label}:`).length, 2);
    assert.doesNotMatch(message, /SECRET_TEXT|\x1b|--force/);
    assert.match(message, /Impact: read-only.*Actor: operator.*New approval: not required.*Prerequisite:/);
    if (result.outcome === "unknown") assert.match(message, /outcome unknown.*Do not retry yet/);
    else assert.match(message, /kept.*not started/);
  }
});

const exitModule = new URL("../ticket-worktree-exit.ts", import.meta.url).href;
const adapterModule = new URL("../adapter.ts", import.meta.url).href;
const adapterDir = fileURLToPath(new URL("../..", import.meta.url));
const script = `import { execFileSync } from 'node:child_process';
  import { readTicketWorktreeExitAnswer } from ${JSON.stringify(exitModule)};
  const snapshot = () => execFileSync('stty',['-g'],{stdio:[0,'pipe','ignore'],encoding:'utf8'}).trim();
  if (!process.stdin.isTTY || process.stdin.isRaw) process.exit(3);
  const before = snapshot();
  process.stdout.write('PI_RESTORED\\n');
  await new Promise(r => setTimeout(r, 120));
  const accepted = await readTicketWorktreeExitAnswer('PPA_ASK: Type yes 1234567890abcdef','yes 1234567890abcdef', p => process.stderr.write(p+'\\n'), 550);
  process.stdout.write('RESULT='+accepted+' restored='+(snapshot()===before && process.stdin.listenerCount('data')===0)+'\\n');`;
const cases = {
  fresh: { reply: "yes 1234567890abcdef\n", accepted: true },
  queued: { early: "yes\n", accepted: false },
  blank: { reply: "\n", accepted: false },
  decline: { reply: "no\n", accepted: false },
  malformed: { reply: "yes other\n", accepted: false },
  eof: { reply: "\x04", accepted: false },
  interrupt: { reply: "\x03", accepted: false },
  timeout: { accepted: false },
};
for (const [name, data] of Object.entries(cases)) test(`exit answer on a real PTY: ${name}`, { timeout: 10_000 }, async () => {
  const pty = spawnPty(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: adapterDir, env: process.env });
  const output = await new Promise<string>((resolve, reject) => {
    let text = "", early = false, replied = false;
    const timer = setTimeout(() => { pty.kill(); reject(new Error(`PTY did not settle: ${text}`)); }, 8_000);
    pty.onData(chunk => {
      text += chunk;
      if (!early && text.includes("PI_RESTORED")) { early = true; if ("early" in data) pty.write(data.early!); }
      if (!replied && text.includes("PPA_ASK:")) { replied = true; if ("reply" in data) pty.write(data.reply!); }
    });
    pty.onExit(({ exitCode }) => { clearTimeout(timer); if (exitCode !== 0) reject(new Error(`PTY exit ${exitCode}: ${text}`)); else resolve(text); });
  });
  assert.match(output, new RegExp(`PI_RESTORED[\\s\\S]*PPA_ASK:[\\s\\S]*RESULT=${data.accepted} restored=true`));
});

for (const variant of ["selection", "omitted", "signalled"] as const) test(`native adapter only attests restored normal opt-in foreground exits: ${variant}`, { timeout: 12_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "pap363-native-pty-"));
  try {
    const out = join(root, "out"); mkdirSync(out);
    const fakePi = join(root, "pi");
    writeFileSync(fakePi, `#!/bin/sh\nprintf 'PI_FIXTURE_READY\\n'\nIFS= read -r line\n${variant === "signalled" ? "kill -TERM $$" : ":"}\n`, { mode: 0o700 });
    const primer = join(out, "primer.md"); writeFileSync(primer, "Disposable Pi test primer\n");
    const launch = `import { PiAdapter, observedPiForegroundQuit } from ${JSON.stringify(adapterModule)};
      const adapter = new PiAdapter({ cwd: ${JSON.stringify(root)}, versionProbe: () => '0.84.4' });
      const result = await adapter.spawn({ mode: 'foreground', deployId: 'd-363aaa', primerPath: ${JSON.stringify(primer)},
        executionPlan: { repoRoot:${JSON.stringify(root)}, repositoryCwd:${JSON.stringify(root)}, worktreeRoot:${JSON.stringify(root)}, skills:[], ${variant === "omitted" ? "" : `ticketWorktreeSelection: ${JSON.stringify(selection)}`} } });
      process.stdout.write('EVIDENCE=' + observedPiForegroundQuit(result) + ' restored=' + (!process.stdin.isRaw && process.stdin.listenerCount('data')===0) + ' normal=' + result.metadata?.normalExit + ' code=' + result.exitCode + '\\n');
      if (result.errorMessage) process.stdout.write(result.errorMessage + '\\n');`;
    const pty = spawnPty(process.execPath, ["--import", "tsx", "--input-type=module", "-e", launch], {
      cwd: adapterDir, env: { ...process.env, PATH: `${root}:${process.env.PATH}` },
    });
    const text = await new Promise<string>((resolve, reject) => {
      let text = "", sent = false;
      const timer = setTimeout(() => { pty.kill(); reject(new Error(`adapter PTY did not settle: ${text}`)); }, 10_000);
      pty.onData(chunk => {
        text += chunk;
        if (!sent && text.includes("PI_FIXTURE_READY")) { sent = true; pty.write("quit\n"); }
      });
      pty.onExit(({ exitCode }) => { clearTimeout(timer); if (exitCode !== 0) reject(new Error(`adapter PTY exit ${exitCode}: ${text}`)); else resolve(text); });
    });
    assert.match(text, /PI_FIXTURE_READY/);
    assert.match(text, new RegExp(`EVIDENCE=${variant === "selection"} restored=true normal=${variant !== "signalled"}`));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
