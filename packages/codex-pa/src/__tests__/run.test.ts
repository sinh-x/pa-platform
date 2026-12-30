import { writeRogueOne } from "../../../pa-core/src/__tests__/tracked-launch-fixture.js";
import { taskJournal } from "../../../pa-core/src/deploy/task-journal.js";
import { MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES } from "../../../pa-core/src/deploy/task-snapshot.js";
import { mapRequest } from "../../../pa-core/src/tracked-hooks/request.js";
import { checkTrackedToolCall, trackedToolDenial } from "@pa-platform/pa-core/tracked-tool-safety";
import type { Check } from "@pa-platform/pa-core/tracked-hooks";

// Reference policy for the historical operand corpus only. Live callback
// dispatch is exercised separately through the private socket and worker.
const reference: Check = async call => {
  const req = mapRequest({ runtime: "codex", mode: "interactive" }, call);
  if ("patch" in req && req.patch) {
    const reason = checkTrackedToolCall("apply_patch", { command: req.patch }, req.cwd);
    if (reason) return reason;
  }
  if ("command" in req && req.command) {
    const reason = checkTrackedToolCall("bash", { command: req.command }, req.cwd);
    if (reason) return reason;
  }
  return checkTrackedToolCall("other", { path: req.paths }, req.cwd);
};
import { commandHost, holdLock, faultCorpus, isolationMatrix, ownerFaults, savedTasks, throughNested,
  type Change, type Row } from "../../../pa-core/src/__tests__/tracked-adapter-faults.js";
import { fixtureOwner } from "../../../pa-core/src/__tests__/tracked-hooks-owner.js";
import { checkFieldFailures, checkSavedPrimer, writeMarkers } from "../../../pa-core/src/__tests__/team-instruction-fixture.js";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { decisionTime } from "@pa-platform/pa-core/tracked-hooks";
import test, { type TestContext } from "node:test";
import { TicketStore, associateDeploymentTicket, closeDb, getDb, getDeploymentEvents, parseTrackedRunArgs, runCoreCommand } from "@pa-platform/pa-core";
import { codexStartup, codexRuntime, runTrackedCodex } from "../run.js";
import { sessionTask, sessionReport } from "../session-tools.js";
import { handle } from "../bridge/hook.js";

test("reject conflicting controls, hidden switches, prompts and invalid background options", async t => {
  const root = mkdtempSync(join(tmpdir(), "pa-codex-invalid-"));
  const saved = process.env;
  t.after(() => { closeDb(); process.env = saved; rmSync(root, { recursive: true, force: true }); });
  process.env = { HOME: root, PA_PLATFORM_HOME: root, PA_PLATFORM_CONFIG: root, PA_AI_USAGE_HOME: root,
    PA_REGISTRY_DB: join(root, "registry.db") };
  for (const args of [["--headless"], ["--headless", "--objective", "work", "--", "-m", "native"], ["--ticket-worktree"], ["--provider", "openai"],
    ["--model", "a", "--", "-mb"], ["--model=a", "--model=b"], ["--", "--auto"], ["--", "--sandbox=read-only"],
    ["--", "-c", "model=x"], ["--", "--approve-for-me"], ["--", "--dangerously-bypass-hook-trust"],
    ["--", "--yolo"], ["--", "--cd=/tmp"], ["--", "resume"], ["--", "new prompt"], ["--", "--model"]]) {
    assert.ok("error" in parseTrackedRunArgs(args, codexRuntime({})), args.join(" "));
  }
  const errors: string[] = [];
  const io = { stdout: assert.fail, stderr: (s: string) => errors.push(s) };
  writeRogueOne(root);
  for (const bin of ["/missing/secret", process.execPath]) {
    assert.equal(await runTrackedCodex([], { cwd: root, env: { ...process.env, PA_CXPA_CODEX_BIN: bin }, io, run: assert.fail }), 1);
  }
  assert.equal(await runTrackedCodex(["--" + "x".repeat(3000) + "secret"], { io, run: assert.fail }), 1);
  assert.equal(await runTrackedCodex([], { env: { PA_RUN_HEADLESS_SUPERVISOR: "d-111111" }, io, run: assert.fail }), 1);
  for (const message of errors) {
    assert.ok(message.length <= 2000);
    assert.doesNotMatch(message, /secret|\x1b/);
    for (const key of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(message.split(key + ":").length, 2);
  }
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
    writeRogueOne(root);
    mkdirSync(join(root, "skills/global/demo"), { recursive: true });
    writeFileSync(join(root, "skills/global/demo/SKILL.md"), "skill body");
    writeFileSync(join(root, "teams/demo.yaml"), JSON.stringify({ name: "demo", description: "Demo", objective: "Work",
      global_docs: ["shared.md"], agents: [{ name: "one", role: "Worker" }], default_mode: "review",
      deploy_modes: [{ id: "review", label: "Review", global_docs: ["shared.md", "review.md"], project_guides: { demo: ["project.md"], other: ["unused.md"] }, codex_model: "mode-model", require_ticket: true,
        skills: [{ name: "demo", "inject-as": "reference" }, { name: "missing", "inject-as": "reference" },
          { name: "private-marker\ninvalid", "inject-as": "reference" }] }] }));
    const args = ["--team", "demo", "--ticket", "PAP-1", "--objective", "private objective", "--auto"];
    execFileSync("git", ["init", "-q", root]);
    writeFileSync(join(root, "repos.yaml"), JSON.stringify({ repos: { demo: { path: root } } }));
    writeFileSync(join(root, "shared.md"), "Shared instructions");
    writeFileSync(join(root, "project.md"), "Selected project");
    assert.equal(await runTrackedCodex([...args, "--dry-run"], { releaseOwner: fixtureOwner(root), cwd: root, io, run: assert.fail }), 1);
    assert.match(output.at(-1)!, /Required workflow guide #3/);
    writeFileSync(join(root, "review.md"), "Mode instructions for {{TICKET_ID}}");
    assert.equal(await runTrackedCodex([...args, "--dry-run", "--", "--no-alt-screen"], { releaseOwner: fixtureOwner(root), cwd: root, io, run: assert.fail }), 0);
    assert.ok(!existsSync(process.env.PA_REGISTRY_DB!));
    assert.match(output.join(" "), /codex --approve-for-me --no-daemon --model mode-model --no-alt-screen/);
    assert.match(output.join(" "), /tui\.status_line_provider/);
    assert.match(output.join(" "), /Skill missing is unavailable/);
    assert.match(output.join(" "), /Skill #3 is unavailable/);
    assert.doesNotMatch(output.join(" "), /private objective|private-marker|\x1b/);
    writeFileSync(binary, `#!/bin/sh
if [ "$1" = "--help" ]; then
  printf '%s\\n' --approve-for-me --no-daemon
elif [ "$5 $6" = "features list" ]; then
  [ "$HOOKS_ENABLED" = failed ] && exit 1
  [ "$HOOKS_ENABLED" = missing ] || echo "tui_extensions_statusline stable true"
  echo "hooks stable $HOOKS_ENABLED"
else
  exit 1
fi
`, { mode: 0o700 });
    assert.equal(await runTrackedCodex([], { releaseOwner: fixtureOwner(root), cwd: root, io, env: { ...process.env, PA_RUN_CONTEXT: "0", PA_RUN_SESSION_START: "1" },
      run: async (_, argv) => {
        assert.match(argv.at(-1)!, /Wait for the user/);
        assert.deepEqual(argv.slice(0, -1), ["--approve-for-me", "--no-daemon"]);
        return { exitCode: 0 };
      } }), 0);
    for (const enabled of ["true", "false", "missing", "failed"]) {
      const messages: string[] = [];
      const footer = enabled === "true" || enabled === "false";
      assert.equal(await runTrackedCodex([], { releaseOwner: fixtureOwner(root), cwd: root, io: { ...io, stderr: line => messages.push(line) },
        env: { ...process.env, PA_RUN_SESSION_START: "1", HOOKS_ENABLED: enabled },
        run: async (_, argv, { env }) => {
          const hook = argv.filter(arg => arg.startsWith("hooks."));
          assert.equal(hook.length, enabled === "true" ? 1 : 0);
          const launch = JSON.parse(readFileSync(join(env.PA_DEPLOYMENT_DIR!, "codex-launch.json"), "utf8"));
          assert.equal(launch.statusStart, enabled === "true");
          assert.equal(launch.footer, footer);
          assert.equal(argv.some(arg => arg.startsWith("tui.status_line_provider=")), footer);
          assert.equal(env.PA_HOOK_DUTIES, ["codex.tool-check", ...(footer ? ["codex.context-view"] : []),
            ...(enabled === "true" ? ["codex.startup-observation"] : [])].join(","));
          assert.equal(messages.length, 1);
          assert.match(messages[0]!, /hook protection is unverified/);
          assert.match(messages[0]!, /block tools if they cannot verify the original conversation, even without the tool check/);
          assert.equal(messages[0]!.includes("context view"), !footer);
          assert.equal(messages[0]!.includes("startup display"), enabled !== "true");
          if (enabled !== "true") assert.match(messages[0]!, /PA adapter owner/);
          assert.ok(messages[0]!.length <= 2000);
          assert.ok(!argv.join(" ").includes(launch.nonce));
          if (hook.length) {
            assert.match(hook[0]!, /^hooks\.SessionStart=.*matcher="startup".*\/dist\/bridge\/status-start\.js/);
            assert.doesNotMatch(hook[0]!, /PreToolUse|bypass|PA_CODEX_LAUNCH/);
          }
          assert.equal(existsSync(join(root, ".codex")), false);
          return { exitCode: 0 };
        } }), 0);
    }
    for (const explicit of [false, true]) {
      let id = "";
      let hostPid: number | undefined;
      process.env.HOOKS_ENABLED = "true";
      process.env.PA_RUN_SESSION_START = explicit ? "1" : "0";
      const result = await runTrackedCodex(explicit ? [...args, "--", "--no-alt-screen", "-m=chosen"] : [], {
        releaseOwner: fixtureOwner(root), cwd: root, io, run: async (bin, argv, opts) => {
          assert.equal(bin, binary);
          assert.equal(opts.cwd, root);
          assert.equal(argv.filter(s => s === "--approve-for-me").length, 1);
          const settings = argv.filter((_, index) => argv[index - 1] === "-c");
          assert.equal(settings.length, explicit ? 3 : 2);
          assert.match(settings[0]!, /^mcp_servers\.pa-task-status=/);
          assert.ok(settings[0]!.includes(JSON.stringify(process.execPath)));
          assert.match(settings[0]!, /codex-pa\/dist\/statusline\.js/);
          assert.match(settings[0]!, /"PA_DEPLOYMENT_ID"/);
          assert.doesNotMatch(settings[0]!, /PA_CODEX_LAUNCH|PA_TICKET_ID/);
          assert.equal(settings[1], 'tui.status_line_provider={server="pa-task-status",tool="pa_task_status"}');
          if (explicit) {
            assert.equal(argv.at(-1)?.startsWith("Read the PA primer"), true);
            assert.equal(argv[argv.indexOf("--model") + 1], "chosen");
          } else {
            assert.match(argv.at(-1)!, /Wait for the user/);
            assert.deepEqual(argv.slice(0, -1), ["--approve-for-me", "--no-daemon", "-c", settings[0], "-c", settings[1]]);
          }
          const env = opts.env;
          // The launcher itself is not the Codex child. Copied environment
          // values alone cannot authorize any implicit task operation.
          assert.throws(() => sessionTask(["add", "blocked"], env));
          const host = spawn(process.execPath, ["-e", `
            process.on("message", ({ args, cli, overrides, input, startup }) => {
              const child = require("node:child_process");
              if (startup) child.spawn(process.execPath, [startup], { stdio: ["pipe", "ignore", "ignore"] })
                .stdin.end(JSON.stringify({ hook_event_name: "SessionStart", source: "startup", session_id: "thread-1", cwd: process.cwd() }));
              const r = child.spawnSync(process.execPath, [cli, ...args],
                { input, encoding: "utf8", env: { ...process.env, ...overrides }, timeout: 8000 });
              process.send({ status: r.status, out: r.stdout, err: r.stderr });
            });
          `], { cwd: root, env, stdio: ["ignore", "ignore", "ignore", "ipc"] });
          const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
          const footer = async (id: string, nested = false) => {
            const reply = once(host, "message");
            const input = JSON.stringify({ id: 1, method: "resources/read", params: { uri: "ui://pa-task-status/footer",
              _meta: { "com.openai/codex-statusline-state": { thread: { id, workspace: { cwd: root } } } } } });
            const provider = fileURLToPath(new URL("../../dist/statusline.js", import.meta.url));
            host.send(nested ? { cli: "-e", args: [
              'require("node:child_process").execFileSync(process.execPath, [process.argv[1]], { stdio: "inherit" })', provider,
            ], input } : { args: [], cli: provider, input });
            const [result] = await reply;
            assert.equal(result.status, 0, result.err);
            return JSON.parse(result.out).result.contents[0].text;
          };
          const task = async (args: string[], ok = true, overrides = {}, race = false) => {
            const reply = once(host, "message");
            host.send({ args: ["task", ...args], cli, overrides,
              startup: race ? fileURLToPath(new URL("../../dist/bridge/status-start.js", import.meta.url)) : undefined });
            const [result] = await reply;
            assert.equal(result.status, ok ? 0 : 1, result.err);
            if (ok) {
              assert.equal(result.err, "");
              return JSON.parse(result.out);
            }
            assert.equal(result.out, "");
            assert.doesNotMatch(result.err, /private-marker|\x1b/);
            assert.ok(result.err.length <= 2000);
            for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(result.err.split(label + ":").length, 2);
          };
          opts.onPid!(host.pid!);
          hostPid = host.pid;
          try {
            await task(["add", "private-marker"], false, { PA_CODEX_LAUNCH: "foreign" });
            assert.match(await footer("thread-1"), /Waiting for first task/);
            assert.equal((await task(["add", "Review"], true, {}, explicit)).tasks[0].id, 1);
            await task(["add", "Review"]);
            await task(["update", "2", "Revised"]);
            assert.equal((await task(["delete", "2"])).nextId, 3);
            await task(["start", "1"]);
            await task(["delete", "1"], false);
            id = env.PA_DEPLOYMENT_ID!;
            const dir = env.PA_DEPLOYMENT_DIR!;
            const primer = join(dir, "primer.md");
            assert.match(readFileSync(primer, "utf8"), /update <id> <text>, delete <id> for an unstarted plan/);
            assert.match(execFileSync(process.execPath, [cli, "task", "--help"], { encoding: "utf8" }), /update <id> <text> .* delete <id>/);
            assert.equal(statSync(primer).mode & 0o777, 0o600);
            if (explicit) {
              const text = readFileSync(primer, "utf8");
              assert.match(text, /Skill demo: .*SKILL.md/);
              assert.equal(text.split("Shared instructions").length, 2);
              assert.ok(text.includes(join(root, "review.md")));
              assert.match(text, /Mode instructions for PAP-1/);
              assert.match(text, /Selected project/);
            }
            const pointer = join(dir, "session-id-codex.txt");
            assert.ok(!existsSync(pointer));
            const hook = (event: string, tool_name?: string, command?: string) => handle(JSON.stringify({
              hook_event_name: event, session_id: "thread-1", cwd: root, tool_name, tool_input: { command },
            }), env, reference);
            assert.equal(await hook("SessionStart"), undefined);
            assert.equal(readFileSync(pointer, "utf8").trim(), "thread-1");
            assert.equal(await hook("PreToolUse", "Bash", "pwd"), undefined);
            assert.match(JSON.stringify(await hook("PreToolUse", "Bash", "cat .env")), /"deny"/);
            assert.match(JSON.stringify(await hook("PreToolUse", "apply_patch", "invalid")), /"deny"/);
            assert.match(JSON.stringify(await handle("{", env)), /"deny"/);
            assert.equal(await handle("{}", {}), undefined);
            assert.match(await footer("new-thread"), /Review/);
            assert.match(await footer("thread-1", true), /PA unavailable/);
            assert.equal(readFileSync(pointer, "utf8").trim(), "thread-1");
            assert.equal((await task(["complete", "1"])).tasks[0].status, "completed");
            assert.equal((await task(["list"])).nextId, 3);
            // Same checkout and environment, but a second runtime sits
            // between the original host and each copied-ID request.
            for (const args of [["task", "list"], ["task", "add", "copied"], ["report", "list"]]) {
              const reply = once(host, "message");
              host.send({ cli: "-e", args: [
                'const r = require("node:child_process").spawnSync(process.execPath, process.argv.slice(1)); process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = r.status',
                cli, ...args] });
              const [result] = await reply;
              assert.equal(result.status, 1);
              assert.equal(result.out, "");
              assert.doesNotMatch(result.err, /Review|copied/);
            }
            if (explicit) {
              for (let i = 3; i <= 9; i++) await task(["add", "Review"]);
              for (const i of ["3", "4"]) {
                await task(["start", i]);
                await task(["complete", i]);
              }
              const progress = (data: { tasks: { status: string }[] }) => {
                assert.equal(data.tasks.length, 8);
                return data.tasks.filter(row => row.status === "completed").length;
              };
              assert.equal(progress(await task(["start", "7"])), 3);
              for (const thread of ["thread-1", "fork", "thread-1"]) assert.match(await footer(thread), /Review/);
              assert.equal(progress(await task(["complete", "7"])), 4);
              await task(["complete", "7"], false);
              assert.equal(progress(await task(["cancel", "9"])), 4);
              await task(["delete", "9"], false);
            }
          } finally { host.kill(); }
          return explicit ? { exitCode: 130, signal: "SIGINT" } : { exitCode: 0 };
        },
      });
      assert.equal(result, explicit ? 130 : 0);
      const events = getDeploymentEvents(id);
      assert.equal(events[0].runtime, "codex");
      assert.equal(events[0].ticket_id, explicit ? "PAP-1" : "PAP-2");
      assert.equal(events.find(e => e.event === "pid")?.pid, hostPid);
      assert.equal(events.filter(e => ["completed", "crashed"].includes(e.event)).length, 1);
      assert.equal(events.at(-1)?.event, explicit ? "crashed" : "completed");
    }
  } finally {
    closeDb();
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test("the native bridge checks the selected workdir, patch batches and malformed calls without activity logging", async t => {
  const root = mkdtempSync(join(tmpdir(), "pa-codex-hook-"));
  const saved = process.env;
  t.after(() => { process.env = saved; rmSync(root, { recursive: true, force: true }); });
  const dir = join(root, "deployments", "d-111111");
  mkdirSync(dir, { recursive: true });
  process.env = { HOME: root, PA_PLATFORM_CONFIG: root, PA_AI_USAGE_HOME: root, PA_DEPLOYMENT_DIR: dir,
    PA_DEPLOYMENT_ID: "d-111111", PA_CODEX_LAUNCH: "test", PA_TRACK_ONLY: "1", PA_ACTIVITY_LOG: dir };
  writeFileSync(join(dir, "codex-launch.json"), JSON.stringify({ nonce: "test", cwd: root }));
  const base = { cwd: root, session_id: "session" };
  assert.equal(await handle(JSON.stringify({ ...base, hook_event_name: "SessionStart" })), undefined);
  let check = reference;
  const call = (tool_name: string, tool_input: unknown, overrides = {}) =>
    handle(JSON.stringify({ ...base, hook_event_name: "PreToolUse", tool_name, tool_input, ...overrides }), process.env, check);
  const denied = (reply: Awaited<ReturnType<typeof handle>>) => {
    assert.equal(reply?.hookSpecificOutput.permissionDecision, "deny");
    assert.doesNotMatch(JSON.stringify(reply), /private-marker|\.env/);
  };
  const socket = { PA_HOOK_SOCKET: "/tmp/pa-hook-1000-fixture/peer" };
  for (const end of [999, 1000, 1001, -1]) {
    let now = end < 0 ? 1000 : 0, calls = 0;
    const reply = await handle(JSON.stringify({ ...base, hook_event_name: "PreToolUse", tool_name: "Read", tool_input: {} }),
      process.env, async () => { calls++; now = end; return undefined; }, undefined, decisionTime(socket, 0, () => now));
    assert.equal(!!reply, end !== 999);
    assert.equal(calls, Number(end >= 0));
  }
  const receipt = join(dir, "codex-outcome");
  writeFileSync(receipt, "test");
  let delivered = false;
  denied(await handle("{", process.env, undefined, async () => {
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(existsSync(receipt));
    delivered = true;
  }));
  assert.ok(delivered && !existsSync(receipt));
  mkdirSync(join(root, "other"));
  writeFileSync(join(root, "other", ".env"), "private-marker");
  symlinkSync(".env", join(root, "other", "alias"));
  const patch = "*** Begin Patch\n*** Add File: a\n+hello\n*** Update File: b\n*** Move to: alias\n@@\n-old\n+new\n*** End Patch";
  assert.equal(await call("apply_patch", { command: patch }), undefined);
  const context = "*** Begin Patch\n*** Update File: a\n@@\n one\n\n-three\n+four\n*** End Patch";
  assert.equal(await call("apply_patch", { command: context }), undefined);
  assert.equal(await call("Bash", { command: "apply_patch <<'END'\n" + context + "\nEND" }), undefined);
  assert.equal(await call("exec_command", { cmd: "applypatch '" + context + "'" }), undefined);
  denied(await call("exec_command", { cmd: "apply_patch <<'PATCH'\n" + patch + "\nPATCH", workdir: "other" }));
  denied(await call("shell_command", { command: "applypatch '" + patch + "'", cwd: "other" }));
  for (const command of ["apply_patch < patch.txt", "apply_patch <<EOF\n" + patch + "\nEOF",
    "cd other && apply_patch '" + patch + "'", "apply_patch <<'X'\n" + context + "\nX\npwd\nX"]) {
    denied(await call("Bash", { command }));
  }
  denied(await call("functions.apply_patch", { command: patch, workdir: "other" }));
  denied(await call("Bash", { command: "cat alias", cwd: "other" }));
  denied(await call("functions.exec_command", { cmd: "cat alias", workdir: "other" }));
  denied(await call("Bash", { command: "printf private-marker > .env" }));
  denied(await call("Bash", { command: "pwd", cmd: "pwd" }));
  denied(await call("Bash", { command: "pwd", workdir: 12 }));
  denied(await call("Bash", { command: "pwd", workdir: "missing" }));
  mkdirSync(join(root, "other", "nested"));
  symlinkSync("other/nested", join(root, "linked"));
  denied(await call("Bash", { command: "cat alias", workdir: "linked/.." }));
  denied(await call("apply_patch", { command: patch, cmd: patch }));
  denied(await call("apply_patch", { command: patch, cwd: ".", workdir: "." }));
  const switched = await call("Bash", { command: "pwd" }, { session_id: "wrong" });
  denied(switched);
  const reason = switched?.hookSpecificOutput.permissionDecisionReason ?? "";
  assert.match(reason, /bound to a different Codex conversation/);
  assert.ok(reason.length <= 2000);
  for (const key of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(reason.split(key + ":").length, 2);
  assert.equal(readFileSync(join(dir, "session-id-codex.txt"), "utf8").trim(), "session");
  denied(await call("Bash", { command: "pwd" }, { cwd: "relative" }));
  denied(await call("mcp__fixture__write", { path: ".env" }));
  denied(await call("mcp__fixture__write", { path: "alias", workdir: "other" }));
  denied(await call("Write", { file_path: "alias", cwd: "other" }));
  denied(await call("Read", { path: "alias", cwd: ".", workdir: "other" }));
  assert.equal(await call("Write", { file_path: "notes", cwd: "other" }), undefined);
  assert.equal(await call("exec_command", { cmd: "pwd", workdir: "other" }), undefined);
  check = async () => trackedToolDenial("sensitive-policy-unavailable");
  denied(await call("apply_patch", { command: patch }));
  const unavailable = await call("Bash", { command: "pwd" });
  denied(unavailable);
  assert.match(JSON.stringify(unavailable), /could not evaluate its security rules/);
});

test("protected modes stop before probing a runtime, even without a trusted hook or reviewer", async t => {
  const root = mkdtempSync(join(tmpdir(), "pa-codex-refusal-"));
  const saved = process.env;
  t.after(() => { process.env = saved; rmSync(root, { recursive: true, force: true }); });
  const binary = join(root, "fixture");
  const witness = join(root, "started");
  process.env = { HOME: root, PATH: saved.PATH, PA_PLATFORM_HOME: root, PA_PLATFORM_CONFIG: root, PA_AI_USAGE_HOME: root,
    PA_REGISTRY_DB: join(root, "registry.db"), PA_CXPA_CODEX_BIN: binary, NO_COLOR: "1" };
  writeRogueOne(root);
  writeFileSync(binary, '#!/bin/sh\necho started > "$HOME/started"\n', { mode: 0o700 });
  writeFileSync(join(root, "teams", "fixture.yaml"), JSON.stringify({ name: "fixture", agents: [],
    default_mode: "guarded", deploy_modes: [
      { id: "guarded", requires: ["RC-GATE"] }, { id: "isolated", requires: ["RC-ISOLATE"] },
      { id: "managed", session_kind: "managed" }, { id: "restricted", requires: ["RC-TOOLSET"] },
    ] }));
  for (const mode of ["", "managed", "isolated", "restricted"]) {
    for (const preview of [false, true]) {
      const errors: string[] = [];
      const args = ["--team", "fixture", ...(mode ? ["--mode", mode] : []), ...(preview ? ["--dry-run"] : [])];
      assert.equal(await runTrackedCodex(args, { cwd: root, io: { stdout: assert.fail, stderr: s => errors.push(s) },
        run: assert.fail }), 1);
      assert.equal(errors.length, 1);
      const message = errors[0]!;
      assert.match(message, /Codex session did not start/);
      assert.match(message, mode === "managed" ? /managed capabilities/ : /cannot verify the runtime capabilities/);
      assert.ok(message.length <= 2000);
      assert.doesNotMatch(message, /\x1b/);
      for (const key of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(message.split(key + ":").length, 2);
      assert.ok(!existsSync(witness) && !existsSync(process.env.PA_REGISTRY_DB!) && !existsSync(join(root, "deployments")));
    }
  }
});

test("tracked report reader resolves its own non-primary link and preserves all ticket references", async () => {
  const saved = process.env;
  const root = mkdtempSync(join(tmpdir(), "pa-codex-reports-"));
  const binary = join(root, "codex");
  try {
    process.env = { PATH: saved.PATH, HOME: root, PA_PLATFORM_CONFIG: root, PA_PLATFORM_HOME: root,
      PA_AI_USAGE_HOME: root, PA_REGISTRY_DB: join(root, "registry.db"), PA_CXPA_CODEX_BIN: binary };
    writeRogueOne(root);
    execFileSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(binary, '#!/bin/sh\nprintf "%s\\n" --approve-for-me --no-daemon\n', { mode: 0o700 });
    writeFileSync(join(root, "config.yaml"), `repos:\n  fixture:\n    path: ${root}\n    prefix: FIX\n`);
    const store = new TicketStore();
    const primary = { type: "req", primary: true, path: "other.md", addedAt: new Date().toISOString(), addedBy: "operator" };
    const ticket = store.create({ title: "Review", project: "fixture", status: "implementing", doc_refs: [primary] } as Parameters<TicketStore["create"]>[0]);
    const io = { stdout: () => {}, stderr: () => {} };
    let session: NodeJS.ProcessEnv = {};
    assert.equal(await runTrackedCodex(["--ticket", ticket.id], { cwd: root, io, run: async (_, argv, { env }) => {
      assert.equal(argv.includes("-c"), false, "hosts without statusline support keep native settings");
      session = env;
      const dir = join(env.PA_DEPLOYMENT_DIR!, "artifacts/reports");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "session.html"), "<h1>Fixture review</h1>");
      const path = `deployments/${env.PA_DEPLOYMENT_ID}/artifacts/reports/session.html`;
      store.attach(ticket.id, path, "operator");
      const before = store.get(ticket.id)!.doc_refs;
      assert.equal(before.length, 2);
      assert.deepEqual(before[0], primary);
      assert.equal(before[1]!.primary, false);
      assert.equal(sessionReport(["list"], env).entries?.length, 1);
      assert.equal(sessionReport(["resolve", "reports/session.html"], env).artifact?.ref, path);
      assert.throws(() => sessionReport(["resolve", "../reports/session.html"], env));
      assert.throws(() => sessionReport(["list"], { ...env, PA_TICKET_ID: "FIX-99" }));
      assert.deepEqual(store.get(ticket.id)!.doc_refs, before);
      return { exitCode: 0 };
    } }), 0);
    assert.throws(() => sessionTask(["add", "late"], session));
  } finally { closeDb(); process.env = saved; rmSync(root, { recursive: true, force: true }); }
});

test("PAP-469 Codex preview saves selected team content without dispatch", async () => {
  const root = mkdtempSync(join(tmpdir(), "codex-markers-"));
  const saved = process.env;
  try {
    const binary = join(root, "codex");
    process.env = { HOME: root, PATH: saved.PATH, PA_PLATFORM_HOME: root, PA_PLATFORM_CONFIG: root,
      PA_AI_USAGE_HOME: root, PA_REGISTRY_DB: join(root, "registry.db"), PA_CXPA_CODEX_BIN: binary };
    writeFileSync(binary, "#!/bin/sh\necho --approve-for-me\necho --no-daemon\n", { mode: 0o700 });
    await checkFieldFailures(root, (argv, io) => runTrackedCodex(argv, { cwd: root, io, run: assert.fail }));
    writeFileSync(binary, '#!/bin/sh\necho "$*" >> "$HOME/probes"\necho --approve-for-me\necho --no-daemon\necho --json\n', { mode: 0o700 });
    writeFileSync(join(root, "teams/sample.yaml"), "name: sample\nobjective: Fixture\ninstruction: docs/team.md");
    for (const flags of [["--dry-run"], [], ["--headless"]]) {
      const errors: string[] = [];
      assert.equal(await runTrackedCodex(["--team", "sample", ...flags], { cwd: root, run: assert.fail,
        io: { stdout: assert.fail, stderr: line => errors.push(line) } }), 1);
      assert.match(errors[0]!, /docs\/team.md.*missing/);
    }
    assert.ok(!existsSync(join(root, "probes")));
    writeMarkers(root);
    for (const mode of ["b", "a", undefined]) {
      const output: string[] = [];
      const io = { stdout: (s: string) => output.push(s), stderr: (s: string) => output.push(s) };
      const args = ["--dry-run", "--team", "markers", "--objective", "TASK-469", "--ticket", "PAP-469"];
      if (mode) args.push("--mode", mode);
      assert.equal(await runTrackedCodex(args, { cwd: root, io, run: assert.fail }), 0, output.join("\n"));
      const path = /^Primer: (.+)$/m.exec(output.join("\n"))?.[1];
      assert.ok(path);
      const text = readFileSync(path, "utf8");
      assert.match(text, /hook enforcement is unverified/);
      checkSavedPrimer(text, mode ?? "a", "pa");
    }
  } finally { closeDb(); process.env = saved; rmSync(root, { recursive: true, force: true }); }
});

test("catalog loss preserves the original conversation without publishing or evaluating", async t => {
  const root = mkdtempSync(join(tmpdir(), "codex-guard-"));
  const old = process.env.PA_AI_USAGE_HOME;
  process.env.PA_AI_USAGE_HOME = root;
  t.after(() => {
    if (old === undefined) delete process.env.PA_AI_USAGE_HOME;
    else process.env.PA_AI_USAGE_HOME = old;
    rmSync(root, { recursive: true, force: true });
  });
  for (const interactive of [true, false]) {
    const id = interactive ? "d-111aaa" : "d-222bbb";
    const dir = join(root, "deployments", id);
    mkdirSync(dir, { recursive: true });
    const env = { PA_DEPLOYMENT_DIR: dir, PA_DEPLOYMENT_ID: id, PA_CODEX_LAUNCH: "L", PA_TRACK_ONLY: "1" };
    writeFileSync(join(dir, "codex-launch.json"), JSON.stringify({ nonce: "L", cwd: root, interactive, check: false, startup: false }));
    let calls = 0;
    const send = (hook_event_name: string, session_id: string) =>
      handle(JSON.stringify({ hook_event_name, session_id, cwd: root }), env, async () => { calls++; return undefined; });
    assert.equal((await send("PreToolUse", "first"))?.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(calls, 0);
    for (const thread of ["first", "second"]) assert.equal(await send("SessionStart", thread), undefined);
    assert.equal(readFileSync(join(dir, "session-id-codex.txt"), "utf8"), "first\n");
    assert.equal(await send("PreToolUse", "first"), undefined);
    assert.equal((await send("PreToolUse", "second"))?.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(calls, 0);
    assert.ok(!existsSync(join(dir, "deployment-tasks.json")));
  }
});

async function codexFixture(t: TestContext, run: (root: string, launch: typeof runTrackedCodex, log: string[]) => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pa-codex-f3-")));
  const saved = process.env;
  const binary = join(root, "codex");
  t.after(() => { closeDb(); process.env = saved; rmSync(root, { recursive: true, force: true }); });
  process.env = { PATH: saved.PATH, HOME: root, PA_PLATFORM_HOME: root, PA_PLATFORM_CONFIG: root,
    PA_AI_USAGE_HOME: root, PA_REGISTRY_DB: join(root, "registry.db"), PA_CXPA_CODEX_BIN: binary, PA_RUN_SESSION_START: "1" };
  writeRogueOne(root);
  execFileSync("git", ["init", "-q", root]);
  writeFileSync(join(root, "config.yaml"), `repos:\n  fixture:\n    path: ${root}\n    prefix: FIX\n`);
  writeFileSync(binary, `#!/bin/sh
if [ "$1" = "--help" ] || [ "$1 $2" = "exec --help" ]; then printf '%s\\n' --approve-for-me --no-daemon --json
elif [ "$5 $6" = "features list" ]; then echo "tui_extensions_statusline stable true"; echo "hooks stable true"
else exit 1; fi
`, { mode: 0o700 });
  const log: string[] = [];
  const io = { stdout: (s: string) => { log.push(s); }, stderr: (s: string) => { log.push(s); } };
  const releaseOwner = fixtureOwner(root);
  await run(root, (args, options) => runTrackedCodex(args, { releaseOwner, cwd: root, io, ...options }), log);
}

const built = (name: string) => fileURLToPath(new URL("../../dist/" + name, import.meta.url));
const taskArgs = (change: Change) => ["task", change.action, ...("id" in change ? [String(change.id)] : []),
  ...("text" in change ? [change.text] : []), ...("parentId" in change && change.parentId ? ["--parent", String(change.parentId)] : [])];
const footerRequest = (cwd: string) => JSON.stringify({ id: 1, method: "resources/read", params: { uri: "ui://pa-task-status/footer",
  _meta: { "com.openai/codex-statusline-state": { thread: { id: "thread-1", workspace: { cwd } } } } } });
const footerText = (out: string): string => {
  const { text } = JSON.parse(out).result.contents[0];
  return JSON.stringify(JSON.parse(text));
};

test("Codex waits only for clean history under the task owner lock", async t => {
  await codexFixture(t, async (root, launch, log) => {
    const result = await launch([], { run: async (_, __, { env, onPid }) => {
      const host = commandHost(root, env);
      onPid!(host.pid);
      const dir = env.PA_DEPLOYMENT_DIR!;
      const footer = async () => footerText((await host.run([built("statusline.js")], footerRequest(root))).out);
      const pointer = join(dir, "tasks-v2-current");
      try {
        assert.match(await footer(), /Waiting for first task/);
        assert.equal(existsSync(pointer), false);
        const release = await holdLock(dir);
        try {
          assert.doesNotMatch(await footer(), /Waiting for first task|No task added yet|0\/0/);
        } finally { await release(); }
        assert.equal((await host.run([built("cli.js"), "task", "add", "Check"])).status, 0);
        assert.match(await footer(), /0\/1/);
        const saved = readFileSync(pointer);
        rmSync(pointer);
        assert.doesNotMatch(await footer(), /Waiting for first task|No task added yet|0\/0/);
        assert.equal(existsSync(pointer), false);
        writeFileSync(pointer, saved, { mode: 0o600 });
        assert.match(await footer(), /0\/1/);
        for (const length of [2000, 2001]) {
          const invalid = "private-marker\x1b\nReason: ".padEnd(length, "🧪");
          const args = [built("cli.js"), "task", "add", invalid];
          const result = await host.run(args);
          assert.deepEqual(await host.run(args, "", { ...env, NO_COLOR: "1" }), result);
          assert.equal(result.status, 1);
          assert.equal(result.out, "");
          assert.doesNotMatch(result.err, /private-marker|\x1b/);
          assert.ok(result.err.length <= 2000);
          for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) {
            assert.equal(result.err.split(label + ":").length, 2);
          }
        }
        assert.deepEqual(readFileSync(pointer), saved);
        // A planned task that is deleted again was still added.
        assert.equal((await host.run([built("cli.js"), "task", "delete", "1"])).status, 0);
        const emptied = await footer();
        assert.match(emptied, /No session tasks/);
        assert.doesNotMatch(emptied, /Waiting for first task|No task added yet/);
      } finally { host.kill(); }
      return { exitCode: 0 };
    } });
    assert.equal(result, 0, log.join("\n"));
  });
});

test("a new Codex list waits and a damaged one never does, in the footer and in pa status", async t => {
  const waiting = /Waiting for first task/, never = /Waiting for first task|No tasks in this session|No task added yet|0\/0/;
  const damaged = /Task timing unavailable · last update unverified/;
  await codexFixture(t, async (root, launch, log) => {
    const status = async (id: string) => {
      const lines: string[] = [], io = { stdout: (line: string) => { lines.push(line); }, stderr: (line: string) => { lines.push(line); } };
      assert.equal(await runCoreCommand(["status", id], { binaryName: "pa", io }), 0, lines.join("\n"));
      return lines.join("\n");
    };
    /** Everything the reader could have touched. */
    const files = (dir: string) => readdirSync(dir).filter(name => /task/.test(name)).sort()
      .map(name => [name, statSync(join(dir, name)).isFile() ? readFileSync(join(dir, name), "utf8") : ""]);
    for (const end of ["absent", "initialized", "early task", "unfinished save", "pointer lost"]) {
      let id = "", dir = "";
      assert.equal(await launch([], { run: async (_, __, { env, onPid }) => {
        id = env.PA_DEPLOYMENT_ID!; dir = env.PA_DEPLOYMENT_DIR!;
        const host = commandHost(root, env);
        onPid!(host.pid);
        const footer = async () => footerText((await host.run([built("statusline.js")], footerRequest(root))).out);
        const { generation } = JSON.parse(readFileSync(join(dir, "task-owner.json"), "utf8"));
        const journal = taskJournal(dir, id, generation, () => {});
        try {
          let before = files(dir);
          assert.match(await footer(), waiting);
          assert.match(await status(id), /\n\nWaiting for first task$/);
          assert.deepEqual(files(dir), before);
          if (end === "absent") return { exitCode: 0 };
          if (end === "early task") {
            // A task that comes before the startup message stays, with one clock.
            assert.equal((await host.run([built("cli.js"), "task", "add", "Early"])).status, 0);
            assert.equal((await host.run([built("cli.js"), "task", "start", "1"])).status, 0);
            assert.equal(journal.submit("startup", { action: "initialize" }).state, "replay");
            const view = journal.read();
            assert.ok(view.state === "current" && view.snapshot.tasks.length === 1 && view.snapshot.tasks[0]!.startedAt);
            assert.match(await footer(), /0\/1[^]*#1[^]*Early/);
            assert.match(await status(id), /0\/1 completed[^]*▶ #1 Early · running /);
            return { exitCode: 0 };
          }
          assert.equal(journal.submit("startup", { action: "initialize" }).state, "committed");
          assert.match(await footer(), waiting);
          assert.match(await status(id), /\n\nWaiting for first task$/);
          if (end === "initialized") return { exitCode: 0 };
          // Damage: PA was interrupted in its first save, or the pointer is gone.
          if (end === "pointer lost") rmSync(join(dir, "tasks-v2-current"));
          else for (const name of ["current", "revision-1"]) rmSync(join(dir, "tasks-v2-" + name));
          before = files(dir);
          assert.doesNotMatch(await footer(), never);
          const text = await status(id);
          assert.match(text, damaged);
          assert.doesNotMatch(text, never);
          assert.deepEqual(files(dir), before);
        } finally { host.kill(); }
        return { exitCode: 0 };
      } }), 0, log.join("\n"));
      const before = files(dir), after = await status(id);
      if (end === "absent" || end === "initialized") assert.match(after, /\n\nNo tasks in this session$/);
      else if (end === "early task") assert.match(after, /▶ #1 Early · interrupted · end unknown$/);
      else {
        assert.match(after, damaged);
        assert.doesNotMatch(after, never);
      }
      assert.deepEqual(files(dir), before);
    }
  });
});

test("Codex reports an oversized change on stderr and preserves the list", async t => {
  await codexFixture(t, async (root, launch, log) => {
    const result = await launch([], { run: async (_, __, { env, onPid }) => {
      const host = commandHost(root, env);
      onPid!(host.pid);
      try {
        const dir = env.PA_DEPLOYMENT_DIR!;
        const { generation } = JSON.parse(readFileSync(join(dir, "task-owner.json"), "utf8"));
        const journal = taskJournal(dir, env.PA_DEPLOYMENT_ID!, generation, () => {});
        const text = "x".repeat(MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES - 1024);
        assert.equal(journal.submit("seed", { action: "add", text }).state, "committed");
        const reply = await host.run([built("cli.js"), "task", "add", "y".repeat(1024)]);
        assert.equal(reply.status, 1);
        assert.equal(reply.out, "");
        assert.match(reply.err, /saved list is unchanged.*5 MiB.*Resume Action:/s);
        assert.ok(reply.err.length < 2000);
        const view = journal.read();
        assert.equal(view.state, "current");
        assert.equal(view.snapshot.nextId, 2);
      } finally { host.kill(); }
      return { exitCode: 0 };
    } });
    assert.equal(result, 0, log.join("\n"));
  });
});

test("Codex reports open children only on a confirmed refusal and permits retry", async t => {
  await codexFixture(t, async (root, launch, log) => {
    const result = await launch([], { run: async (_, __, { env, onPid }) => {
      const host = commandHost(root, env);
      onPid!(host.pid);
      const call = (...args: string[]) => host.run([built("cli.js"), "task", ...args]);
      try {
        assert.equal((await call("add", "Parent")).status, 0);
        const release = await holdLock(env.PA_DEPLOYMENT_DIR!, true);
        try {
          const busy = await call("start", "1");
          assert.equal(busy.status, 1);
          assert.match(busy.err, /did not change the saved list.*holds the task list lock/s);
          assert.equal(JSON.parse((await call("list")).out).tasks[0].status, "pending");
        } finally { await release(); }
        assert.equal((await call("start", "1")).status, 0);
        assert.equal((await call("add", "Child", "--parent", "1")).status, 0);
        const before = (await call("list")).out;
        for (const action of ["complete", "cancel"]) {
          const reply = await call(action, "1");
          assert.equal(reply.status, 1);
          assert.equal(reply.out, "");
          assert.match(reply.err, /Task #1 remains open.*Unfinished children block closure \(#2\).*Resume Action:/s);
          assert.equal((await call("list")).out, before);
        }
        assert.equal((await call("cancel", "2")).status, 0);
        assert.equal((await call("complete", "1")).status, 0);
        assert.equal((await call("add", "Active")).status, 0);
        assert.equal((await call("add", "Another")).status, 0);
        assert.equal((await call("start", "3")).status, 0);
        const active = (await call("list")).out;
        for (const [action, id, reason] of [["start", "4", /#3 is already in progress/], ["delete", "3", /unstarted/],
          ["complete", "1", /#1 is already closed/], ["cancel", "99", /#99 does not exist/]] as const) {
          const reply = await call(action, id);
          assert.equal(reply.status, 1);
          assert.equal(reply.out, "");
          assert.match(reply.err, /did not change the saved list.*Resume Action:/s);
          assert.match(reply.err, reason);
          assert.ok(reply.err.length < 2000);
        }
        assert.equal((await call("list")).out, active);
        return { exitCode: 0 };
      } finally { host.kill(); }
    } });
    assert.equal(result, 0, log.join("\n"));
  });
});

test("Codex task channel accepts subfolders and verified ticket changes only", async t => {
  await codexFixture(t, async (root, launch, log) => {
    const sub = join(root, "packages", "sample");
    mkdirSync(sub, { recursive: true });
    mkdirSync(join(root, "tickets"), { recursive: true });
    for (const id of ["FIX-1", "FIX-2"]) {
      writeFileSync(join(root, "tickets", id + ".json"), JSON.stringify({ id, project: "fixture", title: id }));
    }
    const result = await launch(["--ticket", "FIX-1"], { run: async (_, __, { env, onPid }) => {
      const host = commandHost(root, env);
      onPid!(host.pid);
      const deploymentId = env.PA_DEPLOYMENT_ID!;
      const call = (cwd: string, ...args: string[]) => host.run([built("cli.js"), "task", ...args], "", env, cwd);
      try {
        assert.equal((await call(sub, "add", "First")).status, 0);
        associateDeploymentTicket({ deploymentId, expectedTicketId: "FIX-1", ticketId: "FIX-2", actor: "operator", reason: "fixture" });
        assert.match((await call(sub, "list")).out, /First/);
        const next = await call(sub, "add", "Second");
        assert.equal(next.status, 0, next.err);
        assert.deepEqual(JSON.parse(next.out).tasks.map((task: Row) => task.id), [1, 2]);
        execFileSync("git", ["init", "-q", sub]);
        assert.notEqual((await call(sub, "list")).status, 0);
        assert.notEqual((await call(dirname(root), "list")).status, 0);
        getDb().prepare("UPDATE deployments SET ticket_id = ? WHERE deployment_id = ?").run("FIX-1", deploymentId);
        assert.notEqual((await call(root, "list")).status, 0);
        return { exitCode: 0 };
      } finally { host.kill(); }
    } });
    assert.equal(result, 0, log.join("\n"));
  });
});

test("F3 V3 Codex task CLI recovers from each owner fault without losing or repeating history", async t => {
  await codexFixture(t, async (root, launch, log) => {
    const faults = ownerFaults(t);
    const result = await launch([], { run: async (_, __, { env, onPid }) => {
      const host = commandHost(root, env);
      onPid!(host.pid);
      const dir = env.PA_DEPLOYMENT_DIR!;
      const call = async (args: string[]) => {
        const reply = await host.run([built("cli.js"), ...args]);
        if (reply.status !== 0) {
          assert.equal(reply.out, "");
          assert.ok(reply.err.length <= 2000);
          assert.match(reply.err, /Resume Action:/);
          assert.doesNotMatch(reply.err, /interrupted|after |tasks-v2/);
        }
        return reply;
      };
      const apply = async (operation: string, change: Change) => {
        const reply = await call(taskArgs(change));
        if (operation === "fault-ack") assert.match(reply.err, /could not be confirmed/);
        return reply.status === 0;
      };
      const read = async (): Promise<Row[] | undefined> => {
        const reply = await call(["task", "list"]);
        return reply.status === 0 ? JSON.parse(reply.out).tasks : undefined;
      };
      const footer = async () => footerText((await host.run([built("statusline.js")], footerRequest(root))).out);
      try {
        // The CLI creates one identity per command, so it cannot replay or
        // conflict. The owner still finishes an interrupted save exactly once.
        await faultCorpus(t, faults, { host: "codex", dir, replays: false, apply, read, async refuse(_, change) {
          const before = savedTasks(dir);
          assert.equal(await apply("", change), false);
          assert.deepEqual(savedTasks(dir), before);
        } });
        // A footer holding an older owner reply cannot draw that frame.
        assert.match(await footer(), /4\/9/);
        const held = faults.delay();
        const late = footer();
        await held.computed;
        assert.equal(await apply("", { action: "complete", id: 6 }), true);
        held.release();
        assert.doesNotMatch(await late, /4\/9/);
        assert.match(await footer(), /5\/9/);
        // Two overlapping commands compete for one unstarted plan.
        for (const order of [["start", "delete"], ["delete", "start"]] as const) {
          assert.equal(await apply("", { action: "add", text: "Race" }), true);
          const id = (await read())!.at(-1)!.id;
          const [first, second] = await Promise.all(order.map(action => apply("", { action, id })));
          assert.notEqual(first, second);
          const row = (await read())!.find(task => task.id === id);
          const started = (order[0] === "start") === first;
          assert.equal(row?.status, started ? "in_progress" : undefined);
          if (started) {
            assert.equal(await apply("", { action: "delete", id }), false);
            assert.equal(await apply("", { action: "cancel", id }), true);
          } else assert.equal(await apply("", { action: "start", id }), false);
        }
      } finally { host.kill(); }
      return { exitCode: 0 };
    } });
    assert.equal(result, 0, log.join("\n"));
  });
});

test("F3 V4 Codex withholds every implicit surface from nested and copied launches", async t => {
  await codexFixture(t, async (root, launch, log) => {
    const store = new TicketStore();
    const tickets = ["L", "M"].map(title => store.create({ title, project: "fixture", status: "implementing" } as Parameters<TicketStore["create"]>[0]).id);
    const report = (env: NodeJS.ProcessEnv, ticket: string) => {
      const dir = join(env.PA_DEPLOYMENT_DIR!, "artifacts/reports");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "session.html"), "<h1>Fixture</h1>");
      store.attach(ticket, `deployments/${env.PA_DEPLOYMENT_ID}/artifacts/reports/session.html`, "operator");
    };
    for (const headless of [false, true]) {
      // A second supervisor starts M while L is still live, from L's environment.
      const start = async (ticket: string, inherited: NodeJS.ProcessEnv, run: (env: NodeJS.ProcessEnv, host: ReturnType<typeof commandHost>) => Promise<void>) => {
        let env = inherited;
        const args = ["--ticket", ticket, ...(headless ? ["--headless", "--objective", "Observe"] : [])];
        if (headless) assert.equal(await launch(args, { env, run: assert.fail, detach: async opts => {
          env = { ...opts.env, PA_RUN_HEADLESS_SUPERVISOR: opts.deploymentId };
          return true;
        } }), 0, log.join("\n"));
        assert.equal(await launch(headless ? [] : args, { env, run: async (_, __, opts) => {
          const host = commandHost(root, opts.env);
          opts.onPid!(host.pid);
          try { await run(opts.env, host); } finally { host.kill(); }
          return { exitCode: 0 };
        } }), 0, log.join("\n"));
      };
      await start(tickets[0]!, process.env, async (L, outer) => {
        report(L, tickets[0]!);
        await start(tickets[1]!, L, async (M, inner) => {
          assert.notEqual(M.PA_DEPLOYMENT_ID, L.PA_DEPLOYMENT_ID);
          assert.notEqual(M.PA_TASK_SOCKET, L.PA_TASK_SOCKET);
          report(M, tickets[1]!);
          const from = {
            owner: (argv: string[], input: string) => outer.run(argv, input),
            nested: (argv: string[], input: string) => outer.run(throughNested(argv), input),
            copied: (argv: string[], input: string) => inner.run(argv, input, L),
            own: (argv: string[], input: string) => inner.run(argv, input),
          };
          const call = async (who: keyof typeof from, argv: string[], input = "") => {
            const { status, out, err } = await from[who](argv, input);
            return { ok: status === 0, text: out + err };
          };
          const dirs = [L.PA_DEPLOYMENT_DIR!, M.PA_DEPLOYMENT_DIR!] as const;
          // Before any list exists, a foreign startup event cannot create one.
          const event = JSON.stringify({ hook_event_name: "SessionStart", source: "startup", session_id: "thread-1", cwd: root });
          const observe = [built("bridge/status-start.js")];
          for (const who of ["nested", "copied"] as const) {
            assert.deepEqual(await call(who, observe, event), { ok: true, text: "" });
            for (const dir of dirs) assert.equal(savedTasks(dir).pointer, undefined);
          }
          assert.deepEqual(await call("owner", observe, event), { ok: true, text: "" });
          // A headless launch selects no startup observation.
          assert.equal(savedTasks(dirs[0]).pointer?.revision, headless ? undefined : 1);
          assert.equal(savedTasks(dirs[1]).pointer, undefined);
          assert.equal((await call("owner", [built("cli.js"), "task", "add", "L-private"])).ok, true);
          assert.equal((await call("own", [built("cli.js"), "task", "add", "M-own"])).ok, true);
          const command = (name: string, argv: string[], shows?: RegExp) => ({ name, shows, run: (who: keyof typeof from) => call(who, argv) });
          const context = [fileURLToPath(new URL("../../../claudecode-pa/dist/cli.js", import.meta.url)), "context"];
          const seen = /L-private|M-own/;
          await isolationMatrix(t, headless ? "codex headless" : "codex interactive", dirs[0], dirs[1], [
            command("task list", [built("cli.js"), "task", "list"], seen),
            command("task add", [built("cli.js"), "task", "add", "Extra"], seen),
            command("report list", [built("cli.js"), "report", "list"], /reports\/session\.html/),
            command("context text", context, seen),
            command("context JSON", [...context, "--json"], seen),
            { name: "startup observation", silent: true, run: who => call(who, observe, event) },
            ...(headless ? [] : [{ name: "footer", shows: seen, run: async (who: keyof typeof from) => {
              if (!savedTasks(dirs[0]).requests.some(row => row.change.action === "start")) {
                for (const side of ["owner", "own"] as const) await call(side, [built("cli.js"), "task", "start", "1"]);
              }
              const { text } = await call(who, [built("statusline.js")], footerRequest(root));
              const shown = footerText(text);
              return { ok: !shown.includes("PA unavailable"), text: shown };
            } }]),
          ], new RegExp("L-private|" + L.PA_DEPLOYMENT_ID + "|" + tickets[0]), /M-own|session\.html/);
          // Named inspection by the same user stays available and read-only.
          const saved = savedTasks(dirs[0]);
          const named = await call("own", [...context, "--deployment", L.PA_DEPLOYMENT_ID!, "--json"]);
          assert.ok(named.ok, named.text);
          assert.match(named.text, /L-private/);
          const status = await call("own", [context[0]!, "status", L.PA_DEPLOYMENT_ID!]);
          assert.ok(status.ok);
          assert.match(status.text, /L-private/);
          assert.equal((await call("own", [...context, "--deployment", "d-000fff", "--json"])).ok, false);
          assert.deepEqual(savedTasks(dirs[0]), saved);
        });
        // M ended. L still answers.
        assert.match((await outer.run([built("cli.js"), "task", "list"])).out, /L-private/);
      });
    }
  });
});

test("PAP-466 Codex initializes once through the available transport without assigning work", async t => {
  assert.deepEqual(codexStartup("primer", { passive: true, kickoff: true }), []);
  assert.deepEqual(codexStartup("primer", { passive: true, kickoff: false }), []);
  assert.throws(() => codexStartup("primer", { passive: false, kickoff: false }));
  await codexFixture(t, async (_, launch, log) => {
    for (const flags of [[], ["--model", "chosen", "--", "--no-alt-screen"], ["--team", "rogue-one"], ["--objective", "User work"]]) {
      let calls = 0;
      assert.equal(await launch(flags, { run: async (_, argv, { env }) => {
        calls++;
        const path = join(env.PA_DEPLOYMENT_DIR!, "primer.md");
        assert.deepEqual([env.PA_TEAM, env.PA_MODE], ["rogue-one", "rogue-one"]);
        assert.match(readFileSync(path, "utf8"), /ROLE-466/);
        assert.equal(argv.filter(arg => arg.includes(path)).length, 1);
        const prompt = argv.at(-1)!;
        if (flags.includes("--objective")) assert.match(prompt, /begin the assigned work/);
        else {
          assert.deepEqual([prompt], codexStartup(path, { passive: false, kickoff: true }));
          assert.match(prompt, /report incomplete setup and stop.*Wait for the user's first request/);
          assert.doesNotMatch(prompt, /begin the assigned work/);
        }
        return { exitCode: 0 };
      } }), 0, log.join("\n"));
      assert.equal(calls, 1);
    }
  });
});
