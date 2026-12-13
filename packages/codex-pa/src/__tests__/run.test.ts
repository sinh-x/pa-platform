import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeDb, getDeploymentEvents, parseTrackedRunArgs } from "@pa-platform/pa-core";
import { codexRuntime, runTrackedCodex } from "../run.js";
import { checkPatch, handle } from "../bridge/hook.js";

test("reject conflicting controls, hidden switches, prompts and later modes", async () => {
  for (const args of [["--headless"], ["--ticket-worktree", "--ticket", "PAP-1"], ["--provider", "openai"],
    ["--model", "a", "--", "-mb"], ["--model=a", "--model=b"], ["--", "--auto"], ["--", "--sandbox=read-only"],
    ["--", "-c", "model=x"], ["--", "--approve-for-me"], ["--", "--dangerously-bypass-hook-trust"],
    ["--", "--yolo"], ["--", "--cd=/tmp"], ["--", "resume"], ["--", "new prompt"], ["--", "--model"]]) {
    assert.ok("error" in parseTrackedRunArgs(args, codexRuntime({})), args.join(" "));
  }
  const errors: string[] = [];
  const io = { stdout: assert.fail, stderr: (s: string) => errors.push(s) };
  for (const bin of ["/missing/secret", process.execPath]) {
    assert.equal(await runTrackedCodex([], { env: { PA_CXPA_CODEX_BIN: bin }, io, run: assert.fail }), 1);
  }
  assert.equal(await runTrackedCodex(["--" + "x".repeat(3000) + "secret"], { io, run: assert.fail }), 1);
  assert.equal(await runTrackedCodex([], { env: { PA_RUN_HEADLESS_SUPERVISOR: "d-111111" }, io, run: assert.fail }), 1);
  for (const message of errors) {
    assert.ok(message.length <= 2000);
    assert.doesNotMatch(message, /secret|\x1b/);
    for (const key of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(message.split(key + ":").length, 2);
  }
});

test("basic patch normalization checks every native header and ignores prose", () => {
  const patch = (s: string) => checkPatch("*** Begin Patch\n" + s + "\n*** End Patch", process.cwd());
  assert.equal(patch("*** Add File: notes.md\n+.env"), undefined);
  for (const s of ["*** Update File: .env", "*** Delete File: .env", "*** Add File: notes.md\n+ok\n*** Add File: .env",
    "*** Update File: notes.md\n*** Move to: .env", "*** Move to: notes.md", "*** Unknown: path", ""]) assert.ok(patch(s), s);
});

test("private preview, live kickoff, native hook identity, registry and interruption", async () => {
  const root = mkdtempSync(join(tmpdir(), "pa-codex-"));
  const saved = process.env;
  const binary = join(root, "codex");
  const output: string[] = [];
  const io = { stdout: (s: string) => output.push(s), stderr: (s: string) => output.push(s) };
  try {
    process.env = { PATH: saved.PATH, HOME: root, PA_PLATFORM_HOME: root, PA_PLATFORM_CONFIG: root,
      PA_AI_USAGE_HOME: root, PA_REGISTRY_DB: join(root, "registry.db"), PA_CXPA_CODEX_BIN: binary, PA_TICKET_ID: "PAP-2" };
    mkdirSync(join(root, "teams"));
    mkdirSync(join(root, "skills/global/demo"), { recursive: true });
    writeFileSync(join(root, "skills/global/demo/SKILL.md"), "skill body");
    writeFileSync(join(root, "teams/demo.yaml"), JSON.stringify({ name: "demo", description: "Demo", objective: "Work",
      agents: [{ name: "one", role: "Worker" }], default_mode: "review",
      deploy_modes: [{ id: "review", label: "Review", codex_model: "mode-model", require_ticket: true,
        skills: [{ name: "demo", "inject-as": "reference" }, { name: "missing", "inject-as": "reference" }] }] }));
    const args = ["--team", "demo", "--ticket", "PAP-1", "--objective", "private objective", "--auto"];
    assert.equal(await runTrackedCodex([...args, "--dry-run", "--", "--no-alt-screen"], { cwd: root, io, run: assert.fail }), 0);
    assert.ok(!existsSync(process.env.PA_REGISTRY_DB!));
    assert.match(output.join(" "), /codex --approve-for-me --no-daemon --model mode-model --no-alt-screen/);
    assert.doesNotMatch(output.join(" "), /private objective/);
    writeFileSync(binary, '#!/bin/sh\nprintf "%s\\n" --approve-for-me --no-daemon\n', { mode: 0o700 });
    for (const explicit of [false, true]) {
      let id = "";
      const result = await runTrackedCodex(explicit ? [...args, "--", "--no-alt-screen", "-m=chosen"] : [], {
        cwd: root, io, run: async (bin, argv, opts) => {
          assert.equal(bin, binary);
          assert.equal(opts.cwd, root);
          assert.equal(argv.filter(s => s === "--approve-for-me").length, 1);
          if (explicit) {
            assert.equal(argv.at(-1)?.startsWith("Read the PA primer"), true);
            assert.equal(argv[argv.indexOf("--model") + 1], "chosen");
          } else assert.deepEqual(argv, ["--approve-for-me", "--no-daemon"]);
          const env = opts.env;
          id = env.PA_DEPLOYMENT_ID!;
          opts.onPid!(process.pid);
          const dir = env.PA_DEPLOYMENT_DIR!;
          const primer = join(dir, "primer.md");
          assert.equal(statSync(primer).mode & 0o777, 0o600);
          if (explicit) assert.match(readFileSync(primer, "utf8"), /Skill demo: .*SKILL.md/);
          const pointer = join(dir, "session-id-codex.txt");
          assert.ok(!existsSync(pointer));
          const hook = (event: string, tool_name?: string, command?: string) => handle(JSON.stringify({
            hook_event_name: event, session_id: "thread-1", cwd: root, tool_name, tool_input: { command },
          }), env);
          assert.ok(hook("SessionStart"));
          assert.equal(readFileSync(pointer, "utf8").trim(), "thread-1");
          assert.equal(hook("PreToolUse", "Bash", "pwd"), undefined);
          assert.match(JSON.stringify(hook("PreToolUse", "Bash", "cat .env")), /"deny"/);
          assert.match(JSON.stringify(hook("PreToolUse", "apply_patch", "invalid")), /"deny"/);
          assert.match(JSON.stringify(handle("{", env)), /"deny"/);
          assert.equal(handle("{}", {}), undefined);
          return explicit ? { exitCode: 130, signal: "SIGINT" } : { exitCode: 0 };
        },
      });
      assert.equal(result, explicit ? 130 : 0);
      const events = getDeploymentEvents(id);
      assert.equal(events[0].runtime, "codex");
      assert.equal(events[0].ticket_id, explicit ? "PAP-1" : "PAP-2");
      assert.equal(events.find(e => e.event === "pid")?.pid, process.pid);
      assert.equal(events.filter(e => ["completed", "crashed"].includes(e.event)).length, 1);
      assert.equal(events.at(-1)?.event, explicit ? "crashed" : "completed");
    }
  } finally {
    closeDb();
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  }
});
