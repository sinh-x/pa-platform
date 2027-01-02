import assert from "node:assert/strict";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, statSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { readDeploymentActivity } from "../activity/index.js";
import { runCoreCommand } from "../cli/core-command.js";
import { closeDb, getDb } from "../registry/db.js";
import { appendRegistryEvent, getDeploymentEvents, getDeploymentsByTicketId, queryDeploymentStatus, reconcileTerminalRegistryEventIfAbsent } from "../registry/index.js";
import { formatBoundedFiveFieldDiagnostic } from "../repos.js";
import type { RegistryEvent } from "../types.js";
import { selectRun } from "../cli/launcher.js";
import { planAgy } from "../deploy/agy-run.js";
import { agyIntent, selectAgyModel } from "../deploy/agy-model.js";
import { fileDigest, plan as planAssignment } from "../deploy/agy-assignment.js";
import { currentInventory, parseInventory } from "../deploy/agy-inventory.js";
import { parseAgyOptions, type DeclarationOwner } from "../deploy/agy-options.js";
import { agyArgv, checkSkipSupport, readDeclarations } from "../deploy/agy-permissions.js";
import { detach, runForeground, type Launch } from "../deploy/agy-tracking.js";
import { emitTrackedStart } from "../deploy/events.js";
import { bindTrackedExecutable } from "../deploy/tracked-effort.js";
import { parseTeamYamlContent } from "../yaml-parser.js";

const rows = ["gemini-pro-orchestrator", "gemini-pro-orchestrator-neon",
  ...["4-neon", "4-carbon", "4-hydrogen", "helium"].flatMap(family =>
    ["low", "medium", "high", "xhigh"].filter(level => family !== "4-carbon" || level !== "xhigh")
      .map(level => `gemini-${family}-${level}`))];
const listing = rows.map(id => id + "\tDisplay name\n").join("");
const plain = { local: {}, external: {} };
// The tests below replace PATH, so resolve this tool first.
const mkfifo = (process.env.PATH ?? "").split(":").map(dir => join(dir, "mkfifo")).find(file => existsSync(file)) ?? "mkfifo";
const teamYaml = "name: analyst\ndescription: Demo\nobjective: Demo\nagents: []\nreasoning_effort: xhigh\n";
const builder = teamYaml.replace("analyst", "builder").replace("xhigh", "medium") + `default_mode: implement
deploy_modes:
  - id: implement
    label: Implement
    require_ticket: true
  - id: manager
    label: Manager
    reasoning_effort: high
  - id: protected
    label: Protected
    session_kind: managed
`;

test("only an explicit agy selector reaches the guarded adapter", () => {
  assert.deepEqual(selectRun(["run", "agy", "--help"], { PA_AGY_BIN: "other" }, "pi"), { adapter: "agy", args: ["--help"] });
  assert.deepEqual(selectRun(["run"], {}, "agy"), { binary: "cpa", args: ["run"] });
  assert.ok("error" in selectRun(["run", "AGY"]));
  assert.throws(() => parseTeamYamlContent(teamYaml + "runtime: agy\n"));
});

test("strict tracked configuration selects each winning field independently", () => {
  const config = { external: { defaults: { agy_model: "carbon", agy_reasoning_effort: "low" } },
    local: { defaults: { agy_model: "helium", require_tracked_pair: true } } };
  const team = parseTeamYamlContent(builder.replace("default_mode:", "agy_model: neon\ndefault_mode:")
    .replace("reasoning_effort: high", "agy_reasoning_effort: high\n    agy_model: hydrogen"), "tracked");
  const mode = team.deploy_modes![1];
  const pair = (intent: ReturnType<typeof agyIntent>) => [intent?.requested, intent?.level];
  assert.deepEqual(pair(agyIntent({}, undefined, undefined, config)), ["helium", "low"]);
  assert.deepEqual(pair(agyIntent({}, undefined, undefined, { ...config, local: { defaults: { agy_reasoning_effort: "high" } } })), ["carbon", "high"]);
  assert.deepEqual(pair(agyIntent({}, team, undefined, config)), ["neon", "medium"]);
  assert.deepEqual(pair(agyIntent({}, team, mode, config)), ["hydrogen", "high"]);
  assert.deepEqual(pair(agyIntent({ effort: "max" }, team, mode, config)), ["hydrogen", "max"]);
  assert.deepEqual(pair(agyIntent({ model: "carbon" }, team, mode, config)), ["carbon", "high"]);
  for (const key of ["agy_model", "agy_reasoning_effort", "reasoning_effort"]) {
    const invalid = parseTeamYamlContent(teamYaml.replace("reasoning_effort: xhigh", key + ": null"), "tracked");
    assert.equal(agyIntent({}, invalid, undefined, plain), undefined);
  }
  assert.throws(() => agyIntent({}, undefined, undefined, { local: { defaults: { require_tracked_pair: "yes" } }, external: {} }));
});

test("complete fixture selections keep literals exact and move only down within a family", () => {
  const choose = (model: string, effort: string, ids = rows) => {
    const intent = agyIntent({ model, effort }, undefined, undefined, plain);
    return intent && selectAgyModel(intent, new Set(ids))?.model;
  };
  const future = [...rows, "gemini-4-carbon-xhigh"];
  assert.equal(choose("gemini-4-carbon-xhigh", "xhigh"), undefined);
  for (const model of ["carbon", "gemini-4-carbon", "gemini-4-carbon-xhigh"]) {
    assert.equal(choose(model, "xhigh", future), "gemini-4-carbon-xhigh");
  }
  assert.equal(choose("carbon", "max", future), "gemini-4-carbon-xhigh");
  assert.equal(choose("carbon", "xhigh", rows.filter(id => id !== "gemini-4-carbon-high")), "gemini-4-carbon-medium");
  assert.equal(choose("carbon", "low", ["gemini-4-carbon-medium", "gemini-4-neon-low"]), undefined);
  assert.equal(choose("carbon", "xhigh", []), undefined);
  assert.equal(choose("carbon", "medium"), "gemini-4-carbon-medium");
  assert.equal(choose("hydrogen", "xhigh"), "gemini-4-hydrogen-xhigh");
  assert.equal(choose("carbon", "invalid"), undefined);
  assert.equal(choose("gemini-pro-orchestrator", "low"), undefined);
  assert.equal(parseInventory(listing)?.size, 17);
  assert.equal(parseInventory(listing + "gemini-4-carbon-xhigh\tNew\n")?.size, 18);
  for (const bad of ["", listing.slice(0, -1), listing.split("\n").slice(1).join("\n"), listing + listing,
    listing.replace("\t", " "), listing.replace("Display name", " "), listing + "unverified\tNew\n"]) assert.equal(parseInventory(bad), undefined);
});

function diagnostic(text: string) {
  // The limit covers the final newline too, and no fixed text may arrive cut.
  assert.ok(text.trimEnd().length < 2000 && text.startsWith("agy session did not start.\n") && !text.includes("..."), text);
  for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(text.split(label + ":").length, 2);
  assert.match(text, /Impact: .*Actor: .*Approval: .*Prerequisite:/);
  assert.doesNotMatch(text, /PRIVATE|Proposed command|\x1b/);
}

test("built launcher, isolated metadata and declaration owner preserve privacy and refuse live result and checkout options", t => {
  const dir = mkdtempSync(join(tmpdir(), "agy-test-"));
  const original = process.env;
  t.after(() => { process.env = original; rmSync(dir, { recursive: true, force: true }); });
  const built = fileURLToPath(new URL("../../dist/cli/launcher.js", import.meta.url));
  // Source-only checkouts can run routine tests before the package build.
  const launcher = existsSync(built) ? [built] :
    ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../cli/launcher.ts", import.meta.url))];
  const home = join(dir, "home"), calls = join(dir, "calls"), binary = join(dir, "agy");
  mkdirSync(home);
  writeFileSync(calls, "");
  writeFileSync(join(dir, "analyst.yaml"), teamYaml);
  writeFileSync(join(dir, "builder.yaml"), builder);
  process.env = { PATH: dir, HOME: home, PA_PLATFORM_CONFIG: home, PA_PLATFORM_TEAMS: dir,
    PA_PLATFORM_HOME: home, PA_TASK_OWNER: "PRIVATE", PA_AGY_BIN: "PRIVATE", NO_COLOR: "1" };
  const effects = join(home, "effects");
  process.env.PA_REGISTRY_DB = join(home, "registry.db");
  process.env.PA_AI_USAGE_HOME = join(home, "usage");
  for (const name of ["git", "treehouse", "ppa", "cpa", "cxpa"]) {
    writeFileSync(join(dir, name), `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(effects)}, "${name}");`, { mode: 0o700 });
  }
  process.env.PA_TREEHOUSE_BINARY = join(dir, "treehouse");
  const run = (args: string[], ok = false) => {
    const result = spawnSync(process.execPath, [...launcher, "run", "agy", ...args], { cwd: dir, encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, ok ? 0 : 1, result.stderr);
    assert.equal(ok ? result.stderr : result.stdout, "");
    if (!ok) diagnostic(result.stderr);
    assert.doesNotMatch(result.stdout, /PRIVATE|\x1b/);
    return ok ? result.stdout : result.stderr;
  };
  const fake = (body: string) => writeFileSync(binary, `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify([process.argv.slice(2),process.cwd(),Object.keys(process.env)])+"\\n");
${body}`, { mode: 0o700 });
  const success = `console.error("Fetching available models..."); process.stdout.write(${JSON.stringify(listing)});`;
  assert.match(run(["--dry-run"]), /Model inventory[\s\S]+could not locate a usable agy executable[\s\S]+command search path/);
  fake(success);
  assert.match(run(["--help"], true), /--team NAME[\s\S]+Optional compatibility flag[\s\S]+No result declared[\s\S]+--result answer-only[\s\S]+--result-ref/);
  for (const args of [["--team", "builder"], ["--team", "builder", "--mode", "protected"], ["--mode", "unknown"],
    ["--team", "builder", "--mode", "missing"], ["--ticket", "bad"], ["--headless"], ["--", "--model", "PRIVATE"],
    ["--result-ref", "PRIVATE"], ["--result", "answer-only", "--result-ref", "PRIVATE"],
    ["--result-ref=PRIVATE", "--result-ref=PRIVATE"], ["--result=answer-only", "--result=answer-only"],
    ["--model", "carbon", "--model=neon"], ["--effort=low", "--effort=high"], ["--effort", "maxx"],
    ["--model", "gemini-4-carbon-high", "--effort", "xhigh"], ["--model", "PRIVATE\nReason:\x1b" + "x".repeat(3000)]]) {
    run(["--dry-run", ...args]);
  }
  for (const size of [2000, 2001]) run(["--dry-run", "--model", "x".repeat(size)]);
  process.env.PA_TICKET_ID = "PAP-464";
  assert.match(run(["--dry-run", "--ticket-worktree"]), /explicit --ticket/);
  const owner: DeclarationOwner = { verify: options => options["result-ref"] === "PRIVATE" && options.ticket === "PAP-464" ? "pair" : undefined };
  for (const args of [[], ["--result=answer-only"], ["--result-ref=PRIVATE"], ["--result-ref=wrong", "--ticket=PAP-464"]]) {
    const result = planAgy(["--dry-run", ...args], owner);
    assert.ok("error" in result);
    diagnostic(result.error);
  }
  for (const mode of [[], ["--headless"]]) {
    for (const result of [[], ["--result=answer-only"]]) {
      const message = run([...mode, "--objective", "PRIVATE", "--ticket-worktree", ...result]);
      assert.match(message, result.length ? /Result: answer only/ : /No result declared/);
      assert.match(message, /current checkout/);
    }
  }
  assert.deepEqual(readdirSync(home), []);
  assert.equal(readFileSync(calls, "utf8"), "");
  for (const mode of [[], ["--headless"]]) {
    const args = [...mode, "--objective", "PRIVATE\nReason: secret", "--ticket=PAP-464", "--ticket-worktree"];
    for (const dry of [[], ["--dry-run"]]) {
      const plan = planAgy([...args, ...dry, "--result-ref=PRIVATE"], owner);
      const text = "output" in plan ? plan.output : plan.error;
      assert.match(text, /Required results: 2/);
      assert.doesNotMatch(text, /PRIVATE/);
      assert.equal("output" in plan, !!dry.length);
    }
    const preview = (...extra: string[]) => run([...args, "--dry-run", ...extra], true);
    assert.match(preview(), /No result declared[\s\S]*ticket worktree requested[\s\S]*gemini-4-neon-medium/);
    for (const choice of [["--team=analyst"], ["--effort=xhigh"]]) {
      const text = preview("--model=carbon", ...choice, "--result=answer-only");
      assert.match(text, /Result: answer only[\s\S]*Requested: carbon, effort xhigh[\s\S]*Selected: gemini-4-carbon-high[\s\S]*highest lower/);
      assert.ok(text.includes("Proposed command: agy --model gemini-4-carbon-high " + (mode.length ? "-p" : "-i") + " <private prompt>"));
    }
    for (const id of ["gemini-4-carbon-high", "gemini-helium-xhigh"]) {
      const text = preview("--team=analyst", "--model", id);
      assert.ok(text.includes("Selected: " + id));
      assert.doesNotMatch(text, /lower/);
    }
  }
  for (const [team, mode, level] of [["analyst", "", "xhigh"], ["builder", "manager", "high"], ["builder", "implement", "medium"]]) {
    assert.ok(run(["--dry-run", "--team", team, ...(mode ? ["--mode", mode] : [])], true).includes("Selected: gemini-4-neon-" + level));
  }
  assert.match(run(["--dry-run", "--model=gemini-4-carbon-xhigh"]), /exact variant is absent/);
  fake(`process.stdout.write(${JSON.stringify(listing + "gemini-4-carbon-xhigh\tNew\n")});`);
  assert.match(run(["--dry-run", "--model=carbon", "--effort=xhigh"], true), /Selected: gemini-4-carbon-xhigh/);
  for (const [body, reason] of [['console.log("PRIVATE")', /invalid model list/], ['process.exit(1)', /query failed/],
    [success + 'console.error("PRIVATE")', /unexpected diagnostic/], [success + 'fs.appendFileSync(process.argv[1], " ");', /same agy executable/],
    ['process.stdout.write("x".repeat(40000))', /32 KiB/]] as const) {
    fake(body);
    assert.match(run(["--dry-run"]), reason);
  }
  const log = readFileSync(calls, "utf8").trim().split("\n");
  assert.equal(log.length, 22);
  for (const line of log) assert.deepEqual(JSON.parse(line), [["models"], "/", ["HOME"]]);
  assert.deepEqual(readdirSync(home), []);
  assert.equal(readFileSync(join(dir, "builder.yaml"), "utf8"), builder);
});

const skip = "--dangerously-skip-permissions";
const skipRow = "  --dangerously-skip-permissions  Auto-approve all tool permission requests without prompting\n";
const serverRow = "  --no-server                     Run with an embedded language server instead of attaching to or starting a shared server\n";
const nativeHelp = "Usage of agy:\n  --add-dir                       Add a directory (repeatable) (default [])\n" +
  "  -i                              Short alias for --prompt-interactive\n" + skipRow + serverRow +
  "  --server                        Attach to a running shared CLI server (fail if none is running)\n\n" +
  "Available subcommands:\n  models          List available models\n  server          Manage the shared local CLI server\n";
const warning = "All tool permission requests will be auto-approved if agy honors this flag. PA requests a dedicated helper, not a sandbox. " +
  "PA hooks are absent. Use only in an environment you have isolated. PA does not check isolation.";
const ordinary = "A live run uses native permissions without PA hooks.";

test("PAP-493 accepts only the complete verified agy help layout", () => {
  assert.equal(readDeclarations(nativeHelp, ""), "supported");
  assert.equal(readDeclarations("", nativeHelp), "supported");
  assert.equal(readDeclarations(" \n", nativeHelp), "supported");
  // The unchanged output of agy 1.6.3, captured from stderr on 2026-12-30.
  const captured = readFileSync(new URL("./fixtures/agy-1.6.3-help.txt", import.meta.url), "utf8");
  assert.equal(readDeclarations("", captured), "supported");
  assert.equal(readDeclarations(captured, ""), "supported");
  const note = "  Note: all options above are ignored in this build\n";
  const command = "  all  options above are ignored in this build\n";
  for (const help of [note, command].flatMap(text => [captured + text, captured + "\n" + text, captured.replace("  acp ", text + "  acp ")])
    .concat(captured + "\n" + command.replace("all  ", "all             "), captured.replace("  models ", "\n  models "), captured + "\n",
      captured.slice(0, captured.indexOf("  acp ")))) {
    assert.equal(readDeclarations("", help), "layout");
    assert.equal(readDeclarations(help, ""), "layout");
  }
  // A note among the options must also share their column. One aligned like an option passes, see the guide.
  const optionNote = (name: string, column: number) => captured.replace("\n\n", "\n" + `  ${name}`.padEnd(column) + "All options above are ignored in this build\n\n");
  for (const [help, expected] of [[optionNote("--note", 10), "layout"], [optionNote("-n", 33), "layout"], [optionNote("--note", 35), "layout"],
    [optionNote("--note", 34), "supported"]] as const) {
    assert.equal(readDeclarations("", help), expected);
    assert.equal(readDeclarations(help, ""), expected);
  }
  const [options, commands] = nativeHelp.split("\n\n");
  for (const [name, stdout, stderr] of [
    ["empty", "", ""], ["both streams", nativeHelp, nativeHelp], ["split block", options + "\n", "\n" + commands],
    ["split row", nativeHelp.replace(serverRow, ""), serverRow],
    ["prefix", "Note\n" + nativeHelp, ""], ["blank first line", "\n" + nativeHelp, ""], ["other header", nativeHelp.replace("agy:", "agy2:"), ""],
    ["duplicate skip row", nativeHelp.replace(skipRow, skipRow + skipRow), ""], ["duplicate server row", nativeHelp.replace(serverRow, serverRow + serverRow), ""],
    ["row prefix", nativeHelp.replace(serverRow, "[old]" + serverRow), ""], ["prose in block", nativeHelp.replace(serverRow, serverRow + "Deprecated options follow\n"), ""],
    ["no blank line", nativeHelp.replace("\n\n", "\n"), ""], ["no subcommands header", nativeHelp.replace("Available subcommands:\n", ""), ""],
    ["early blank line", nativeHelp.replace(skipRow, "\n" + skipRow), ""], ["text after subcommands", nativeHelp + "Done\n", ""],
    ["note on same stream", nativeHelp + "--no-server is no longer supported\n", ""], ["indented note", nativeHelp + "  --no-server is no longer supported\n", ""],
    ["note on other stream", nativeHelp, "--no-server is no longer supported\n"], ["note on stdout", "--no-server is no longer supported\n", nativeHelp],
    ["note in another row", nativeHelp.replace("(fail if none is running)", "(replaces --no-server)"), ""],
    ["undashed note", nativeHelp.replace("Add a directory", "Add a directory (dangerously-skip-permissions is ignored)"), ""],
    ["note in other case", nativeHelp.replace("Add a directory", "Add a directory (see --No-Server)"), ""],
    ["changed spacing", nativeHelp.replace("--no-server  ", "--no-server "), ""], ["no options", "Usage of agy:\n\n" + commands, ""],
    ["control character", nativeHelp.replace("List available", "List \x1b[31mavailable"), ""], ["carriage return", nativeHelp.replaceAll("\n", "\r\n"), ""],
  ] as const) assert.equal(readDeclarations(stdout, stderr), "layout", name);
  for (const [name, help, missing] of [
    ["skip absent", nativeHelp.replace(skipRow, ""), [skip]], ["server absent", nativeHelp.replace(serverRow, ""), ["--no-server"]],
    ["both absent", nativeHelp.replace(skipRow + serverRow, ""), [skip, "--no-server"]],
    ["lookalike option", nativeHelp.replace("--no-server      ", "--no-server-cache"), ["--no-server"]],
    ["longer description", nativeHelp.replace("a shared server\n", "a shared server (deprecated)\n"), ["--no-server"]],
    ["changed description", nativeHelp.replace("Auto-approve all", "Auto-approve some"), [skip]],
  ] as const) assert.deepEqual(readDeclarations("", help), { missing }, name);
});

test("PAP-493 bounds the help query and rechecks the executable", t => {
  const dir = mkdtempSync(join(tmpdir(), "agy-help-"));
  const original = process.env;
  t.after(() => { process.env = original; rmSync(dir, { recursive: true, force: true }); });
  process.env = { PATH: dir, HOME: dir };
  const binary = join(dir, "agy");
  const check = (body: string) => {
    writeFileSync(binary, `#!${process.execPath}\nconst fs = require("node:fs");\nconst help = ${JSON.stringify(nativeHelp)};\n${body}`, { mode: 0o700 });
    return checkSkipSupport(bindTrackedExecutable("agy", "/", process.env, true)!);
  };
  const pad = (total: number) => `fs.writeSync(2, help + "  x               " + "y".repeat(${total} - help.length - 19) + "\\n");`;
  // The limit also holds for an agy that ignores a stop request and leaves its output open in another process.
  const from = Date.now();
  assert.equal(check(`process.on("SIGTERM", () => {});
    require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "inherit" }); setTimeout(() => {}, 20000);`), "timeout");
  const waited = Date.now() - from;
  assert.ok(waited >= 5_000 && waited < 10_000, `waited ${waited} ms`);
  assert.equal(check(pad(65_536)), "supported");
  assert.equal(check(pad(65_537)), "failed");
  // Each stream is within the limit. Together they are not.
  assert.equal(check(`fs.writeSync(1, " ".repeat(40000)); ${pad(25_536)}`), "supported");
  assert.equal(check(`fs.writeSync(1, " ".repeat(40000)); ${pad(25_537)}`), "failed");
  assert.equal(check("fs.writeSync(2, help); fs.writeSync(2, Buffer.from([0x20, 0x20, 0xff, 0x0a]));"), "failed");
  assert.equal(check("fs.writeSync(2, Buffer.from([0xef, 0xbb, 0xbf])); fs.writeSync(2, help);"), "layout");
  assert.equal(check("fs.writeSync(2, help); process.exit(3);"), "failed");
  assert.equal(check('fs.writeSync(2, help); process.kill(process.pid, "SIGTERM"); setInterval(() => {}, 1000);'), "failed");
  assert.equal(check('fs.writeSync(2, help); fs.appendFileSync(process.argv[1], " ");'), "changed");
  assert.equal(check("fs.writeSync(2, help); fs.unlinkSync(process.argv[1]);"), "changed");
});

test("PAP-493 previews the explicit permission skip and refuses every other form", { timeout: 120_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "agy-skip-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const built = fileURLToPath(new URL("../../dist/cli/launcher.js", import.meta.url));
  const launcher = existsSync(built) ? [built] :
    ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../cli/launcher.ts", import.meta.url))];
  const say = (text: string) => `process.stderr.write(${JSON.stringify(text)});`;
  let count = 0;
  const run = async (args: readonly string[], { help = say(nativeHelp), env = {}, team = teamYaml } = {}) => {
    const dir = join(root, String(count++)), home = join(dir, "home"), work = join(dir, "work"), calls = join(dir, "calls");
    for (const path of [dir, home, work]) mkdirSync(path);
    writeFileSync(calls, "");
    writeFileSync(join(dir, "analyst.yaml"), team);
    writeFileSync(join(dir, "agy"), `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify([process.argv.slice(2), process.cwd(), Object.keys(process.env)]) + "\\n");
if (process.argv[2] === "models") process.stdout.write(${JSON.stringify(listing)}); else { ${help} }`, { mode: 0o700 });
    const child = spawn(process.execPath, [...launcher, "run", "agy", ...args], { cwd: work, stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: dir, HOME: home, NO_COLOR: "1", PA_PLATFORM_CONFIG: home, PA_PLATFORM_HOME: home, PA_PLATFORM_TEAMS: dir,
        PA_REGISTRY_DB: join(home, "registry.db"), PA_AI_USAGE_HOME: join(home, "usage"), ...env } });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const status = await new Promise(done => child.once("close", done));
    // Every case here is a preview or a refusal. Neither may leave a file.
    assert.deepEqual([readdirSync(home), readdirSync(work)], [[], []], args.join(" "));
    assert.doesNotMatch(stdout + stderr, /PRIVATE|\x1b/);
    return { status, stdout, stderr, calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) };
  };
  const cases: (() => Promise<void>)[] = [];
  const query = (name: string) => [[name], "/", ["HOME"]];
  const objective = ["--objective", "PRIVATE"];

  for (const args of [[skip, "--dry-run", ...objective], ["--dry-run", skip, ...objective], ["--dry-run", ...objective, skip],
    ["--dry-run", skip, "--team", "analyst"], ["--dry-run", skip, ...objective, "--ticket=PAP-493", "--ticket-worktree"]]) {
    for (const mode of [[], ["--headless"]]) {
      cases.push(async () => {
        // The mode goes first, so that the switch keeps its first, middle or last position.
        const result = await run(args[0] === skip ? [...args, ...mode] : [...mode, ...args]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stderr, "");
        const model = "gemini-4-neon-" + (args.includes("analyst") ? "xhigh" : "medium");
        assert.ok(result.stdout.includes(`\nProposed command: agy --model ${model} ${skip} --no-server ${mode.length ? "-p" : "-i"} <private prompt>\n`), result.stdout);
        assert.match(result.stdout, /No job started[\s\S]*No result declared/);
        assert.ok(result.stdout.includes(warning));
        assert.doesNotMatch(result.stdout, /native permissions|--sandbox/);
        assert.deepEqual(result.calls, [query("models"), query("--help")]);
      });
    }
  }
  const preview = ["--dry-run", ...objective];
  for (const args of [
    [...preview, skip, skip], [...preview, skip + "=true"], [...preview, skip + "="], [...preview, skip + "=false"], [...preview, skip, "true"],
    [...preview, "--yolo"], [...preview, "--skip-permissions"], [...preview, "--Dangerously-Skip-Permissions"], [...preview, "-dangerously-skip-permissions"],
    [...preview, skip, "--no-server"], [...preview, skip, "--server"], [...preview, "--no-server"], [...preview, skip, "--sandbox"],
    [...preview, skip, "extra"], [...preview, skip, "--", "-p"], [...preview, "--", skip], ["--dry-run", "--objective", skip], ["--dry-run", "--objective=" + skip],
    [skip, "--help"],
    // Existing blocked combinations stay blocked.
    [skip, "--dry-run", "--headless"], [skip, "--dry-run", "--mode", "implement"], [skip, "--dry-run", "--team", "missing"],
    [skip, "--dry-run", "--tracking-only"], [skip, "--dry-run", "--ticket", "bad"], [skip, "--dry-run", "--ticket-worktree"],
    [skip, "--dry-run", "--result", "answer-only", "--result-ref", "PRIVATE"], [skip, "--dry-run", "--result-ref", "PRIVATE"],
    [skip, "--ticket=PAP-493", "--ticket-worktree"], [skip, "--result", "answer-only"],
  ]) cases.push(async () => {
    const result = await run(args);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.stdout, "");
    diagnostic(result.stderr);
    assert.deepEqual(result.calls, [], args.join(" "));
  });
  // Only the exact argument opts in. The same text elsewhere is data.
  for (const mode of [[], ["--headless"]]) cases.push(async () => {
    const args = ["--dry-run", "--team", "analyst", ...mode, "--objective"];
    const expected = await run([...args, "PRIVATE"]);
    const result = await run([...args, `PRIVATE use ${skip} --no-server`], {
      team: teamYaml.replace("objective: Demo", `objective: "Use ${skip}"`),
      env: { PA_AGY_SKIP_PERMISSIONS: "1", PA_TASK_OWNER: skip, PA_AGY_ARGS: skip, AGY_FLAGS: skip },
    });
    assert.equal(expected.status, 0, expected.stderr);
    assert.deepEqual(result, expected);
    assert.deepEqual(result.calls, [query("models")]);
    assert.ok(result.stdout.includes(`Proposed command: agy --model gemini-4-neon-xhigh ${mode.length ? "-p" : "-i"} <private prompt>\n`));
    assert.ok(result.stdout.endsWith(ordinary + "\n"));
    assert.doesNotMatch(result.stdout, /auto-approved|dangerously|--no-server/);
  });
  cases.push(async () => {
    const help = await run(["--help"]);
    assert.equal(help.status, 0);
    assert.deepEqual(help.calls, []);
    assert.match(help.stdout, /--dangerously-skip-permissions\n[\s\S]*For this run only[\s\S]*interactive and headless[\s\S]*not a sandbox[\s\S]*PA does not check isolation[\s\S]*Ordinary native permissions apply unless[\s\S]*Only available in preview:/);
  });
  const reasons = new Set<string>();
  const faults: [string, RegExp][] = [
    ["setInterval(() => {}, 1000);", /within five seconds/],
    ['console.error("PRIVATE"); process.exit(3);', /query failed/],
    [say("PRIVATE\n" + nativeHelp), /does not recognise the layout/],
    [say(nativeHelp + "  Note: all options above are ignored in this build\n"), /does not recognise the layout/],
    [say(nativeHelp.replace("--no-server      ", "--no-server-cache")), /does not list --no-server in the form/],
    [say(nativeHelp.replace(skipRow, "")), /does not list --dangerously-skip-permissions in the form/],
    [say(nativeHelp.replace(skipRow + serverRow, "")), /does not list --dangerously-skip-permissions or --no-server in the form/],
    [say(nativeHelp) + 'fs.appendFileSync(process.argv[1], " ");', /executable changed/],
  ];
  for (const [help, reason] of faults) cases.push(async () => {
    const result = await run([...preview, skip], { help });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    diagnostic(result.stderr);
    assert.match(result.stderr, reason);
    assert.match(result.stderr, /Check the output of agy --help with the installation owner/);
    assert.deepEqual(result.calls, [query("models"), query("--help")]);
    reasons.add(/Reason: (.*) Correction:/.exec(result.stderr)![1]);
  });
  // Each case owns its directory, so cases can overlap.
  const pending = cases.values();
  await Promise.all(Array.from({ length: 4 }, async () => { for (const next of pending) await next(); }));
  assert.equal(reasons.size, faults.length - 1, "two faults share the layout reason");
});

test("PAP-493 leaves ordinary argv and controlled assignments without the skip", t => {
  assert.deepEqual(agyArgv("M", false, false, "P"), ["--model", "M", "-i", "P"]);
  assert.deepEqual(agyArgv("M", true, false, "P"), ["--model", "M", "-p", "P"]);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-assign-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const primary = join(dir, "primary"), checkout = join(dir, "checkout"), brief = join(dir, skip + ".md");
  mkdirSync(primary);
  mkdirSync(checkout);
  writeFileSync(brief, skip);
  const start = "a".repeat(40);
  const effect = { id: "phase", owner: "owner", kind: "phase", target: checkout, operation: "change", before: start, expected: skip } as const;
  const { args } = planAssignment({
    assignment: { intent: "intent", parent: "d-aaaaaa", issuer: "pi", child: "agy", route: "background", ticket: "PAP-493", version: "v1",
      project: "pa-platform", phase: "P1", attempt: 1, obligation: "phase", primary, checkout, branch: "feature/x", start, brief,
      digest: fileDigest(brief), paths: ["a"], generated: [], checks: [skip],
      declaration: { kind: "pair", ref: "result-1", effects: [effect, { ...effect, id: "report", kind: "report", operation: "ensure" }] } },
    manager: { id: "d-aaaaaa", runtime: "pi", project: "pa-platform", primary, ticket: "PAP-493", team: "builder", mode: "manager", status: "running", process: "1" },
    accepted: { ticket: "PAP-493", project: "pa-platform", version: "v1", branch: "feature/x" },
    guide: "guide", adapter: "adapter",
  });
  assert.ok(args.some(arg => arg.includes(skip)), "the brief path carries the text as data");
  assert.ok(!args.includes(skip) && !args.includes("--no-server"));
  const parsed = parseAgyOptions(args);
  assert.ok(parsed && !Object.hasOwn(parsed, "dangerously-skip-permissions"));
});

/** The start time tells a process from a later one that was given the same ID. */
const startOf = (pid: number): string | undefined => {
  try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop()!.split(" ")[19]; } catch { return undefined; }
};
/** Processes to stop when a test ends early. A process that has gone, or now has another start time, is never signalled. */
function leftovers(start = startOf, kill: (pid: number, signal: "SIGKILL") => void = process.kill) {
  const known = new Map<number, string>();
  return {
    add: (pid: number) => { const time = start(pid); if (time) known.set(pid, time); },
    stop: () => {
      for (const [pid, time] of known) if (start(pid) === time) { try { kill(pid, "SIGKILL"); } catch { /* Already stopped. */ } }
      known.clear();
    },
  };
}

/** A private PA home with one fake agy. Metadata queries answer at once; a native run executes `body`. */
function skipFixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-live-")));
  const home = join(dir, "home"), usage = join(home, "usage"), calls = join(dir, "calls"), settings = join(home, "settings.json");
  const original = process.env;
  const survivors = leftovers();
  t.after(() => {
    survivors.stop();
    closeDb();
    process.env = original;
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(join(home, "teams"), { recursive: true });
  writeFileSync(join(home, "teams/analyst.yaml"), teamYaml);
  writeFileSync(settings, '{"permissions":"ask"}');
  writeFileSync(calls, "");
  process.env = { PATH: dir, HOME: home, NO_COLOR: "1", PA_PLATFORM_CONFIG: home, PA_PLATFORM_HOME: home,
    PA_REGISTRY_DB: join(home, "registry.db"), PA_AI_USAGE_HOME: usage };
  const fake = (body = "", help = nativeHelp, models = listing) => writeFileSync(join(dir, "agy"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, pid: process.pid, cwd: process.cwd(), env: Object.keys(process.env),
  warned: !!process.env.LAUNCHER_STDERR && fs.readFileSync(process.env.LAUNCHER_STDERR, "utf8").includes(${JSON.stringify(warning)}) }) + "\\n");
if (args[0] === "models") process.stdout.write(${JSON.stringify(models)});
else if (args[0] === "--help") process.stderr.write(${JSON.stringify(help)});
else { process.stderr.write("PRIVATE native stderr\\n"); ${body} }
`, { mode: 0o700 });
  fake();
  const built = fileURLToPath(new URL("../../dist/cli/launcher.js", import.meta.url));
  const launcher = existsSync(built) ? [built] :
    ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../cli/launcher.ts", import.meta.url))];
  let starts = 0;
  const start = (...args: string[]) => {
    const errors = join(dir, `stderr-${starts++}`), fd = openSync(errors, "a");
    const child = spawn(process.execPath, [...launcher, "run", "agy", ...args],
      { cwd: dir, env: { ...process.env, LAUNCHER_STDERR: errors }, stdio: ["ignore", "pipe", fd] });
    closeSync(fd);
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    const done = new Promise<{ status: number | null; stdout: string; stderr: string; id: string }>(resolve => child.once("exit", status => setTimeout(() => {
      const stderr = readFileSync(errors, "utf8");
      resolve({ status, stdout, stderr, id: /(?:for|status) (d-[a-f0-9]{6})/.exec(stdout + stderr)?.[1] ?? "" });
    }, 50)));
    return { child, done };
  };
  const log = () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  const native = () => log().filter(call => call.args[0] === "--model");
  const until = async <T>(read: () => T | undefined | null | false, what: string): Promise<T> => {
    for (const end = Date.now() + 20_000; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 25))) {
      const value = read();
      if (value) return value;
    }
    throw new Error("timed out: " + what);
  };
  const settled = (id: string) => until(() => { const row = queryDeploymentStatus(id); return row?.status !== "running" && row; }, "settlement of " + id);
  const names = (id: string) => getDeploymentEvents(id).map(event => event.event);
  return { dir, usage, settings, calls, fake, run: (...args: string[]) => start(...args).done, start, log, native, until, settled, names, survivors };
}
const live = { ordinary: "Ordinary native permissions apply.", once: (text: string, part: string) => assert.equal(text.split(part).length, 2, text) };

/** Registered launches for the in-process routes, and the messages they print. */
function launches(t: TestContext, f: ReturnType<typeof skipFixture>) {
  const errors: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => { errors.push(String(chunk)); return true; });
  let next = 0x100000;
  const register = (change: Record<string, unknown> = {}, primer = true) => {
    const id = "d-" + (next++).toString(16), dir = join(f.usage, "deployments", id);
    mkdirSync(dir, { recursive: true });
    if (primer) writeFileSync(join(dir, "primer.md"), "PRIVATE prompt");
    emitTrackedStart({ deploymentId: id, team: "unassigned", runtime: "agy", binary: "agy", primer: join(dir, "primer.md"),
      models: { agy: "M" }, repo: process.cwd(), mode: "tracking-only", agents: [] });
    const launch = { id, executable: bindTrackedExecutable("agy", "/", process.env, true)!, model: "M", team: "unassigned",
      mode: "tracking-only", hasTeam: false, skipPermissions: true, ...change } as Launch;
    return { id, dir, launch };
  };
  const message = () => { const text = errors.join(""); errors.length = 0; return text; };
  return { register, message };
}

test("PAP-493 test cleanup signals only the process it recorded", async t => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = new Promise(resolve => child.once("exit", resolve)), signalled: number[] = [];
  let time = "1";
  const own = leftovers(), reused = leftovers(() => time, pid => signalled.push(pid));
  t.after(() => own.stop());
  own.add(child.pid!);
  reused.add(child.pid!);
  time = "2";
  reused.stop();
  assert.deepEqual(signalled, []);
  own.stop();
  await exited;
  assert.equal(child.signalCode, "SIGKILL");
});

test("PAP-493 delivers the skip once in both modes and leaves every other run ordinary", { timeout: 180_000 }, async t => {
  const f = skipFixture(t);
  const objective = `PRIVATE mention ${skip} and --no-server`;
  const before = readFileSync(f.settings);
  // A refusal in the private output with a clean exit is still only a partial outcome.
  f.fake('process.stderr.write("PRIVATE permission denied by policy");');
  for (const [args, flag] of [
    [["--objective", objective, skip], "-i"], [[skip, "--headless", "--objective", objective], "-p"],
    [["--team", "analyst", skip], "-i"], [["--tracking-only", "--headless", skip, "--team", "analyst"], "-p"],
  ] as const) {
    writeFileSync(f.calls, "");
    const result = await f.run(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.id);
    const row = await f.settled(result.id);
    assert.equal(row.status, "partial");
    assert.deepEqual(f.names(result.id), ["started", "pid", "completed"]);
    const [models, help, native, ...rest] = f.log();
    assert.deepEqual(rest, []);
    assert.deepEqual([models.args, help.args], [["models"], ["--help"]]);
    for (const query of [models, help]) assert.deepEqual([query.cwd, query.env], ["/", ["HOME"]]);
    assert.deepEqual(native.args.slice(0, 5), ["--model", row.models?.agy, skip, "--no-server", flag]);
    assert.equal(native.args.length, 6);
    assert.equal(native.pid, row.pid);
    assert.equal(native.warned, true, "the warning comes before the native start");
    assert.ok(!native.env.some((name: string) => /SKIP|PERMISSION/.test(name)));
    // One warning on stderr before anything starts, one in the private primer, no ordinary wording.
    const file = join(f.usage, "deployments", result.id, "primer.md"), primer = readFileSync(file, "utf8");
    assert.equal(native.args[5], args.every(arg => arg !== "--team") ? primer
      : `Read the PA primer at ${JSON.stringify(file)} first. Follow its instructions and begin the assigned work.`);
    for (const text of [result.stderr, primer]) {
      live.once(text, warning);
      assert.doesNotMatch(text, /[Oo]rdinary native permissions|uses native permissions/);
    }
    if (flag === "-i") assert.ok(result.stderr.indexOf(warning) < Math.min(result.stderr.indexOf("PRIVATE native stderr"), result.stderr.indexOf("Started agy tracking")));
    else {
      assert.match(result.stdout, /^Started agy tracking in the background for d-[a-f0-9]{6}\. [^\n]+\nPrivate output: [^\n]+headless\.log\n$/);
      assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE/);
    }
    assert.doesNotMatch(JSON.stringify(getDeploymentEvents(result.id)), /PRIVATE/);
  }

  // Overlap in both orders. The option never leaves its own run.
  const release = join(f.dir, "release");
  f.fake(`if (args.includes("-p")) { const poll = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) clearInterval(poll); }, 20); setTimeout(() => process.exit(9), 60000).unref(); }`);
  // A background start returns once the PID is saved. Wait for the native call before the log is reused.
  const logged = async (...args: string[]) => {
    writeFileSync(f.calls, "");
    const result = await f.run(...args);
    assert.equal(result.status, 0, result.stderr);
    await f.until(() => f.native()[0], "native call");
    return result;
  };
  const plainRun = async (...args: string[]) => {
    const result = await logged("--objective", objective, ...args);
    assert.deepEqual(f.log().map(call => call.args[0]), ["models", "--model"]);
    const [native] = f.native();
    assert.deepEqual(native.args.slice(0, 3), ["--model", "gemini-4-neon-medium", args.length ? "-p" : "-i"]);
    assert.equal(native.args.length, 4);
    live.once(result.stderr, live.ordinary);
    assert.doesNotMatch(result.stderr, /auto-approved|dedicated helper/);
    return result.id;
  };
  const open = [(await logged(skip, "--headless", "--objective", "x")).id];
  await plainRun();
  open.push(await plainRun("--headless"));
  open.push((await logged("--headless", skip, "--objective", "x")).id);
  for (const id of open) assert.equal(queryDeploymentStatus(id)?.status, "running", id);
  writeFileSync(release, "");
  for (const id of open) assert.equal((await f.settled(id)).status, "partial");
  await plainRun();
  assert.deepEqual(readFileSync(f.settings), before);

  // A live request rechecks support. An unsupported agy leaves no trace.
  const deployments = readdirSync(join(f.usage, "deployments"));
  f.fake("", nativeHelp.replace(serverRow, ""));
  for (const mode of [[], ["--headless"]]) {
    writeFileSync(f.calls, "");
    const result = await f.run(skip, ...mode, "--objective", objective);
    assert.deepEqual([result.status, result.stdout], [1, ""]);
    diagnostic(result.stderr);
    assert.match(result.stderr, /does not list --no-server in the form/);
    assert.deepEqual(f.log().map(call => call.args), [["models"], ["--help"]]);
  }
  assert.deepEqual(readdirSync(join(f.usage, "deployments")), deployments);
});

test("PAP-493 reports a confirmed no-start and keeps uncertain records untouched", { timeout: 180_000 }, async t => {
  const f = skipFixture(t);
  const { register, message } = launches(t, f);
  const routes = [["foreground", (launch: Launch) => runForeground(launch)],
    ["headless", (launch: Launch) => detach(launch, "/private/headless.log")]] as const;
  const envelope = (text: string, id: string) => {
    assert.ok(text.length <= 2000 && text.includes(id) && !/PRIVATE|Started agy/.test(text), text);
    for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) live.once(text, label + ": ");
  };
  for (const [route, launchRun] of routes) {
    // Confirmed before a native process existed: one crash on the original ID and a clear message.
    const badInterpreter = () => { writeFileSync(join(f.dir, "agy"), "#!/absent/interpreter\n", { mode: 0o700 }); return {}; };
    for (const [name, change, reason, primer] of [
      ["missing choice", () => ({ skipPermissions: undefined }), /permission choice/, true],
      ["text false", () => ({ skipPermissions: "false" }), /permission choice/, true],
      ["number", () => ({ skipPermissions: 1 }), /permission choice/, true],
      ["null", () => ({ skipPermissions: null }), /permission choice/, true],
      ["late drift", () => ({ executable: { ...bindTrackedExecutable("agy", "/", process.env, true)!, stamp: "old" } }), /executable changed/, true],
      ["no primer", () => ({}), /could not prepare/, false],
      ["no interpreter", badInterpreter, /could not be started/, true],
    ] as const) {
      const { id, launch } = register(change(), primer);
      assert.equal(await launchRun(launch), route === "foreground" ? 127 : 1, `${route} ${name}`);
      const text = message();
      assert.ok(text.startsWith("agy session did not start.\n"), text);
      assert.match(text, /Fix the cause, then start a new run\. PA checks a new run again and does not repeat this one/);
      assert.doesNotMatch(text, /reconcile/);
      envelope(text, id);
      assert.match(text, reason, `${route} ${name}`);
      assert.deepEqual(f.names(id), ["started", "crashed"], `${route} ${name}`);
      assert.match(getDeploymentEvents(id)[1].error!, /agy did not start\.$/);
      assert.equal(getDeploymentEvents(id)[1].exit_code, 127);
      f.fake();
    }
    assert.deepEqual(f.native(), []);

    // Unproven ownership: no terminal record, no native run, no claim that nothing started.
    const claimed = register();
    writeFileSync(join(claimed.dir, "agy-spawning"), "");
    const other = register({ model: "N" });
    for (const { id, launch } of [claimed, other, { ...claimed, launch: { ...claimed.launch, skipPermissions: "false" } as unknown as Launch }]) {
      assert.equal(await launchRun(launch), 1);
      const text = message();
      assert.ok(text.startsWith("agy tracking state is uncertain.\n"), text);
      assert.match(text, /Condition: PA could not confirm the launch for [\s\S]*reconcile its state before requesting a new launch/);
      envelope(text, id);
      assert.deepEqual(f.names(id), ["started"]);
    }
    assert.ok(!existsSync(join(other.dir, "agy-spawning")));
    assert.deepEqual(f.native(), []);
  }

  // A supervisor that never existed is a settled no-start too.
  const unsupervised = register(), node = process.execPath;
  const withoutNode = async (launch: Launch) => {
    process.execPath = join(f.dir, "absent-node");
    try { return await detach(launch, "/private/headless.log"); } finally { process.execPath = node; }
  };
  assert.equal(await withoutNode(unsupervised.launch), 127);
  const refused = message();
  envelope(refused, unsupervised.id);
  assert.match(refused, /^agy session did not start\.[\s\S]*supervisor startup failure[\s\S]*Fix the cause, then start a new run/);
  assert.deepEqual(f.names(unsupervised.id), ["started", "crashed"]);
  assert.deepEqual(f.native(), []);

  // Without proven ownership it leaves the record alone, also while the owner still works.
  const release = join(f.dir, "release");
  f.fake(`const poll = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) process.exit(0); }, 20);`);
  const owned = register(), mismatched = register({ model: "N" });
  assert.equal(await detach(owned.launch, "/private/headless.log"), 0);
  for (const { id, launch } of [owned, mismatched]) {
    const events = f.names(id);
    message();
    assert.equal(await withoutNode(launch), 1);
    const text = message();
    assert.match(text, /^agy tracking state is uncertain\.[\s\S]*another launcher may own this run/);
    assert.doesNotMatch(text, /session did not start|start a new run/);
    envelope(text, id);
    assert.deepEqual(f.names(id), events);
  }
  writeFileSync(release, "");
  await f.settled(owned.id);
  assert.deepEqual(f.names(owned.id), ["started", "pid", "completed"]);
  rmSync(release);
  f.fake();
  writeFileSync(f.calls, "");

  // The same marker allows one of two overlapping workers.
  const shared = register();
  const codes = await Promise.all([runForeground(shared.launch), detach(shared.launch, "/private/headless.log")]);
  assert.equal(codes.filter(code => code === 0).length, 1, String(codes));
  await f.settled(shared.id);
  assert.equal(f.native().length, 1);
  assert.deepEqual(f.names(shared.id), ["started", "pid", "completed"]);
  message();

  // Another writer settles first, or the settlement reply is lost. PA keeps the record and says so.
  f.fake(`const poll = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) process.exit(Number(fs.readFileSync(${JSON.stringify(release)}, "utf8"))); }, 20);`);
  const race = register();
  const racing = runForeground(race.launch);
  await f.until(() => f.names(race.id).includes("pid"), "native PID");
  reconcileTerminalRegistryEventIfAbsent({ deployment_id: race.id, team: "unassigned", event: "crashed", timestamp: new Date().toISOString(), exit_code: 5, error: "other owner" });
  message();
  writeFileSync(release, "");
  assert.equal(await racing, 1);
  let text = message();
  const unsettled = /^agy tracking state is uncertain\.\nCondition: PA could not confirm the final record for /;
  assert.match(text, unsettled);
  assert.doesNotMatch(text, /partial outcome/);
  assert.deepEqual(f.names(race.id), ["started", "pid", "crashed"]);
  assert.equal(getDeploymentEvents(race.id)[2].error, "other owner");

  // Every record of an end has to match. PA confirms nothing from the first one alone.
  const same = (id: string): RegistryEvent => ({ deployment_id: id, team: "unassigned", event: "completed", timestamp: new Date().toISOString(), exit_code: 0,
    status: "partial", summary: "agy exited normally. PA recorded a partial outcome because the result is unverified." });
  const other = (id: string): RegistryEvent => ({ deployment_id: id, team: "unassigned", event: "crashed", timestamp: new Date().toISOString(), exit_code: 5, error: "other owner" });
  for (const [ends, code] of [[[same], 0], [[same, same], 0], [[same, other], 1], [[other, same], 1]] as const) {
    rmSync(release);
    const { id, launch } = register(), running = runForeground(launch);
    await f.until(() => f.names(id).includes("pid"), "native PID");
    for (const end of ends) appendRegistryEvent(end(id));
    const kept = getDeploymentEvents(id);
    message();
    writeFileSync(release, "");
    assert.equal(await running, code);
    text = message();
    if (code) { assert.match(text, unsettled); envelope(text, id); } else assert.match(text, /^agy exited normally\. PA recorded a partial outcome/);
    assert.deepEqual(getDeploymentEvents(id), kept);
  }

  // The kind of end is not enough. PA confirms another writer's record only if every detail is the same.
  // The registry itself refuses an end from another team.
  const failed = (id: string): RegistryEvent => ({ deployment_id: id, team: "unassigned", event: "crashed", timestamp: new Date().toISOString(), exit_code: 9, error: "The native agy process exited with code 9." });
  for (const [end, exit, changes] of [
    [same, 0, [{ status: "success" }, { exit_code: 3 }, { summary: "other" }]],
    [failed, 9, [{}, { exit_code: 3 }, { error: "other" }]],
  ] as const) for (const change of changes) {
    rmSync(release);
    const { id, launch } = register(), running = runForeground(launch), label = `${exit} ${JSON.stringify(change)}`;
    await f.until(() => f.names(id).includes("pid"), "native PID");
    appendRegistryEvent({ ...end(id), ...change });
    const kept = getDeploymentEvents(id), changed = Object.keys(change).length > 0;
    message();
    writeFileSync(`${release}.new`, String(exit));
    renameSync(`${release}.new`, release);
    assert.equal(await running, changed ? 1 : exit, label);
    assert.match(message(), changed ? unsettled : /^PA recorded an agy process failure/, label);
    assert.deepEqual(getDeploymentEvents(id), kept, label);
  }

  rmSync(release);
  const lost = register();
  const losing = runForeground(lost.launch);
  await f.until(() => f.names(lost.id).includes("pid"), "native PID");
  const registry = process.env.PA_REGISTRY_DB;
  closeDb();
  process.env.PA_REGISTRY_DB = f.dir;
  message();
  writeFileSync(release, "");
  assert.equal(await losing, 1);
  text = message();
  assert.match(text, unsettled);
  envelope(text, lost.id);
  closeDb();
  process.env.PA_REGISTRY_DB = registry;
  assert.deepEqual(f.names(lost.id), ["started", "pid"]);
  assert.equal(f.native().length, 13);

  // The same cases after an acknowledged background start. Nobody listens any more, so PA leaves a private notice.
  const notice = /^PRIVATE native stderr\n\n(agy tracking state is uncertain\.\nCondition: PA could not confirm the final record for [\s\S]+)$/;
  // A tool that outlives agy keeps the private log open. Its later output must not damage the notice.
  const speak = join(f.dir, "speak"), tool = `const poll = setInterval(() => { if (!fs.existsSync(${JSON.stringify(speak)})) return;
    process.stderr.write("late tool line\\n"); process.exit(0); }, 20); setTimeout(() => process.exit(1), 60000); const fs = require("node:fs");`;
  f.fake(`require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(tool)}], { detached: true, stdio: "inherit" }).unref();
    const poll = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) process.exit(0); }, 20);`);
  for (const outcome of ["refused", "other owner", "two records"]) {
    rmSync(release);
    rmSync(speak, { force: true });
    const { id, dir, launch } = register(), log = join(dir, "headless.log");
    assert.equal(await detach(launch, log), 0);
    message();
    if (outcome === "refused") getDb().exec("CREATE TRIGGER refuse_end BEFORE INSERT ON registry_events WHEN NEW.event = 'completed' BEGIN SELECT RAISE(ABORT, 'refused'); END");
    else for (const end of outcome === "two records" ? [same, other] : [other]) appendRegistryEvent(end(id));
    const kept = getDeploymentEvents(id);
    writeFileSync(release, "");
    text = await f.until(() => notice.exec(readFileSync(log, "utf8"))?.[1], "notice of an unconfirmed end");
    envelope(text, id);
    assert.match(text, /reconcile its state before requesting a new launch/);
    assert.equal(statSync(log).mode & 0o777, 0o600);
    const record = await f.until(() => readFileSync(join(dir, "activity.jsonl"), "utf8").split("\n").find(line => line.includes("final record")), "activity notice");
    assert.ok(record.includes(id));
    // pa status --activity shortens long texts. This one must arrive whole.
    assert.ok(readDeploymentActivity(id).some(({ body }) => body === text));
    assert.deepEqual(getDeploymentEvents(id), kept);
    writeFileSync(speak, "");
    const full = await f.until(() => { const now = readFileSync(log, "utf8"); return now.includes("late tool line\n") && now; }, "late tool output");
    assert.equal(full, "PRIVATE native stderr\n\n" + text + "late tool line\n");
    getDb().exec("DROP TRIGGER IF EXISTS refuse_end");
  }
  assert.equal(f.native().length, 16);
});

test("PAP-493 stops when agy changes between the support check and the start", { timeout: 180_000 }, async t => {
  const f = skipFixture(t);
  for (const [mode, code] of [[[skip], 127], [[skip, "--headless"], 1], [[], 127], [["--headless"], 1]] as const) {
    f.fake();
    writeFileSync(f.calls, "");
    const chosen = mode.some(arg => arg === skip);
    // Preparation asks git about the checkout after the help check and before the start.
    writeFileSync(join(f.dir, "git"), `#!/bin/sh\necho >> "${join(f.dir, "agy")}"\nexit 128\n`, { mode: 0o700 });
    const result = await f.run(...mode, "--objective", "PRIVATE");
    assert.deepEqual([result.status, result.stdout], [code, ""], result.stderr);
    assert.deepEqual(f.log().map(call => call.args), chosen ? [["models"], ["--help"]] : [["models"]]);
    const notice = result.stderr.indexOf(chosen ? warning : live.ordinary);
    assert.ok(notice >= 0 && notice < result.stderr.indexOf("agy session did not start."));
    assert.match(result.stderr, /The agy executable changed after PA checked it\. PA recorded the failure/);
    assert.doesNotMatch(result.stderr, /PRIVATE|Started agy/);
    const id = /for (d-[a-f0-9]{6})/.exec(result.stderr)![1];
    assert.deepEqual(f.names(id), ["started", "crashed"]);
    assert.equal(getDeploymentEvents(id)[1].exit_code, 127);
  }
});

test("PAP-493 calls the state uncertain when the start acknowledgement is lost", { timeout: 180_000 }, async t => {
  const f = skipFixture(t);
  f.fake('process.on("SIGTERM", () => {}); setTimeout(() => process.exit(9), 60000);');
  const { register, message } = launches(t, f);
  const uncertain = (text: string, id: string) => {
    assert.match(text, new RegExp(`^agy tracking state is uncertain\\.\\n[\\s\\S]*${id}[\\s\\S]*reconcile its state before requesting a new launch`));
    assert.doesNotMatch(text, /did not start\.|Started agy|PRIVATE/);
  };

  // The worker holds the run but never answers. It either dies or outlasts the caller.
  const silent = () => {
    const launch = register({}, false);
    assert.equal(spawnSync(mkfifo, [join(launch.dir, "primer.md")]).status, 0);
    return launch;
  };
  const workerOf = async (dir: string) => {
    await f.until(() => existsSync(join(dir, "agy-spawning")), "claimed run");
    const workers = () => readFileSync(`/proc/self/task/${process.pid}/children`, "utf8").trim().split(" ").filter(Boolean).map(Number)
      .filter(pid => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("agy-tracking"); } catch { return false; } });
    return f.until(() => workers()[0], "worker");
  };
  for (const dies of [true, false]) {
    const { id, dir, launch } = silent();
    const answer = detach(launch, "/private/headless.log");
    const worker = await workerOf(dir);
    f.survivors.add(worker);
    if (dies) process.kill(worker, "SIGKILL");
    assert.equal(await answer, 1);
    uncertain(message(), id);
    assert.deepEqual(f.names(id), ["started"]);
    if (!dies) process.kill(worker, "SIGKILL");
  }
  assert.deepEqual(f.native(), []);

  // The caller gave up, and the run starts afterwards. It takes effect once and settles once.
  f.fake();
  const late = silent();
  assert.equal(await detach(late.launch, "/private/headless.log"), 1);
  uncertain(message(), late.id);
  writeFileSync(join(late.dir, "primer.md"), "PRIVATE late prompt");
  assert.equal((await f.settled(late.id)).status, "partial");
  assert.deepEqual(f.names(late.id), ["started", "pid", "completed"]);
  assert.deepEqual(f.native().map(call => call.args.at(-1)), ["PRIVATE late prompt"]);
  f.fake('process.on("SIGTERM", () => {}); setTimeout(() => process.exit(9), 60000);');

  // The native process exists, but its PID cannot be saved. PA stops it and never says that it did not start.
  const refused = [register(), register()];
  getDb().exec("CREATE TRIGGER refuse_pid BEFORE INSERT ON registry_events WHEN NEW.event = 'pid' BEGIN SELECT RAISE(ABORT, 'refused'); END");
  assert.equal(await runForeground(refused[0].launch), 137);
  const text = message();
  assert.match(text, new RegExp(`^PA recorded an agy process failure for ${refused[0].id}\\.`));
  assert.doesNotMatch(text, /did not start|Started agy/);
  assert.equal(await detach(refused[1].launch, "/private/headless.log"), 1);
  uncertain(message(), refused[1].id);
  for (const { id } of refused) {
    await f.settled(id);
    assert.deepEqual(f.names(id), ["started", "crashed"]);
    // Exit code 137 is the end PA observed after it killed the native process.
    const { error, exit_code } = getDeploymentEvents(id)[1];
    assert.deepEqual([error, exit_code], ["PA could not confirm the native process record.", 137]);
  }
});

test("PAP-493 starts nothing after someone else has ended or changed the run", { timeout: 60_000 }, async t => {
  const f = skipFixture(t);
  f.fake();
  const { register, message } = launches(t, f);
  const end = (id: string): RegistryEvent => ({ deployment_id: id, team: "unassigned", event: "crashed", timestamp: new Date().toISOString(), exit_code: 5, error: "other owner" });
  const check = (id: string, ended = true) => {
    assert.match(message(), new RegExp(`^agy tracking state is uncertain\\.\\nCondition: PA could not confirm the launch for ${id}[\\s\\S]*reconcile its state before requesting a new launch`));
    assert.deepEqual(f.names(id), ended ? ["started", "crashed"] : ["started"]);
    if (ended) assert.equal(getDeploymentEvents(id)[1].error, "other owner");
    assert.deepEqual(f.native(), []);
  };
  // A registered run that differs from this launch in one point belongs to someone else. PA does not even claim it.
  for (const column of ["runtime", "team", "mode", "repo", "ticket_id", "models"]) {
    const { id, dir, launch } = register();
    getDb().prepare(`UPDATE deployments SET ${column} = ? WHERE deployment_id = ?`).run(column === "models" ? '{"agy":"N"}' : "other", id);
    assert.equal(await runForeground(launch), 1, column);
    check(id, false);
    assert.ok(!existsSync(join(dir, "agy-spawning")), column);
  }
  for (const skipPermissions of [true, false]) {
    // PA reads the permission choice after it has claimed the run. The other end arrives at that moment.
    const { id, launch } = register();
    Object.defineProperty(launch, "skipPermissions", { get: () => {
      if (f.names(id).length === 1) appendRegistryEvent(end(id));
      return skipPermissions;
    } });
    assert.equal(await runForeground(launch), 1);
    check(id);

    // The run still counts as running but no longer matches this launch. PA neither starts nor ends it.
    const moved = register();
    Object.defineProperty(moved.launch, "skipPermissions", { get: () => {
      getDb().prepare("UPDATE deployments SET ticket_id = 'OTHER-1' WHERE deployment_id = ?").run(moved.id);
      return skipPermissions;
    } });
    assert.equal(await runForeground(moved.launch), 1);
    check(moved.id, false);

    // The worker waits for its primer while the other end arrives.
    const late = register({ skipPermissions }, false);
    assert.equal(spawnSync(mkfifo, [join(late.dir, "primer.md")]).status, 0);
    const answer = detach(late.launch, "/private/headless.log");
    await f.until(() => existsSync(join(late.dir, "agy-spawning")), "claimed run");
    appendRegistryEvent(end(late.id));
    writeFileSync(join(late.dir, "primer.md"), "PRIVATE late prompt");
    assert.equal(await answer, 1);
    check(late.id);
  }

  // The same holds when the preparation itself fails. Someone moves the run first, so PA records no crash on it.
  const move = (id: string) => getDb().prepare("UPDATE deployments SET ticket_id = 'OTHER-1' WHERE deployment_id = ?").run(id);
  const agy = join(f.dir, "agy");
  const failures = { choice: () => {}, change: () => appendFileSync(agy, "\n"), primer: () => {}, interpreter: () => {} };
  for (const moves of [true, false]) for (const [name, fail] of Object.entries(failures)) {
    f.fake();
    if (name === "interpreter") writeFileSync(agy, "#!/absent/interpreter\n", { mode: 0o700 });
    const { id, launch } = register({}, name !== "primer");
    let act = () => { if (moves) move(id); fail(); };
    Object.defineProperty(launch, "skipPermissions", { get: () => { act(); act = () => {}; return name === "choice" ? undefined : true; } });
    // The system refuses this agy only after the last check, so the change comes after that too.
    if (name === "interpreter") act = () => {};
    const answer = runForeground(launch);
    if (name === "interpreter" && moves) move(id);
    assert.equal(await answer, moves ? 1 : 127, name);
    if (moves) check(id, false);
    else {
      assert.match(message(), /^agy session did not start\./, name);
      assert.deepEqual(f.names(id), ["started", "crashed"], name);
    }
  }

  // The background worker stops the same way.
  for (const moves of [true, false]) {
    f.fake();
    const { id, dir, launch } = register({}, false);
    assert.equal(spawnSync(mkfifo, [join(dir, "primer.md")]).status, 0);
    const answer = detach(launch, "/private/headless.log");
    await f.until(() => existsSync(join(dir, "agy-spawning")), "claimed run");
    if (moves) move(id);
    appendFileSync(agy, "\n");
    writeFileSync(join(dir, "primer.md"), "PRIVATE late prompt");
    assert.equal(await answer, 1);
    if (moves) check(id, false);
    else {
      assert.match(message(), /^agy session did not start\./);
      assert.deepEqual(f.names(id), ["started", "crashed"]);
    }
  }
});

test("PAP-493 repeats nothing when the final record is saved but its confirmation is lost", { timeout: 120_000 }, async t => {
  const f = skipFixture(t);
  const { register, message } = launches(t, f);
  // Every PA process that this test starts loses the reply right after an end was committed.
  const lose = join(f.dir, "lose.mjs");
  writeFileSync(lose, `import { createRequire } from "node:module";
    const Database = createRequire(${JSON.stringify(import.meta.url)})("better-sqlite3"), real = Database.prototype.transaction;
    Database.prototype.transaction = function (body) {
      const run = real.call(this, body), { immediate } = run;
      const lossy = (...args) => run(...args);
      lossy.immediate = (...args) => {
        const result = immediate(...args);
        if (["completed", "crashed"].includes(result?.event?.event)) throw new Error("reply lost");
        return result;
      };
      return lossy;
    };`);
  process.env.NODE_OPTIONS = `--import=${lose}`;
  const uncertain = (text: string, id: string) => {
    assert.match(text, new RegExp(`agy tracking state is uncertain\\.\\n[\\s\\S]*${id}[\\s\\S]*reconcile its state before requesting a new launch`));
    assert.doesNotMatch(text, /did not start|partial outcome|process failure|PRIVATE objective/);
  };
  for (const mode of [[], ["--headless"]]) {
    writeFileSync(f.calls, "");
    const { status, stderr, stdout, id } = await f.run(skip, ...mode, "--objective", "PRIVATE objective");
    assert.equal(status, mode.length ? 0 : 1, stderr + stdout);
    const log = join(f.usage, "deployments", id, "headless.log");
    uncertain(mode.length ? await f.until(() => { const text = readFileSync(log, "utf8"); return text.includes("uncertain") && text; }, "late notice") : stderr, id);
    assert.deepEqual(f.names(id), ["started", "pid", "completed"]);
    assert.equal(f.native().length, 1);
  }
  // The same loss before any start was acknowledged.
  const { id, launch } = register({ skipPermissions: undefined });
  assert.equal(await detach(launch, "/private/headless.log"), 1);
  uncertain(message(), id);
  assert.deepEqual(f.names(id), ["started", "crashed"]);
  assert.equal(f.native().length, 1);
});

test("PAP-493 settles an interrupted run by what the launcher observed", { timeout: 180_000 }, async t => {
  const f = skipFixture(t);
  const descendant = join(f.dir, "descendant");
  const parentOf = (pid: number) => Number(/\) \S (\d+)/.exec(readFileSync(`/proc/${pid}/stat`, "utf8"))![1]);
  // The native run starts a tool that outlives it, then waits. `trap` turns that signal into exit zero.
  const body = (trap?: string) => `${trap ? `process.on("${trap}", () => process.exit(0));` : ""}
    const tool = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    tool.unref(); fs.writeFileSync(${JSON.stringify(descendant)} + process.pid, String(tool.pid)); setTimeout(() => process.exit(9), 60000);`;
  for (const mode of [[], ["--headless"]]) for (const [target, signal, trap, status, code] of [
    ["launcher", "SIGTERM", false, "crashed", 143], ["launcher", "SIGTERM", true, "crashed", 143],
    ["launcher", "SIGINT", true, "crashed", 130], ["launcher", "SIGHUP", true, "crashed", 129],
    ["native", "SIGTERM", false, "crashed", 143], ["native", "SIGTERM", true, "partial", 0],
  ] as const) {
    f.fake(body(trap ? signal : undefined));
    writeFileSync(f.calls, "");
    const { child, done } = f.start(skip, ...mode, "--objective", "x");
    const native = await f.until(() => f.native()[0], "native run");
    const tool = await f.until(() => existsSync(descendant + native.pid) && Number(readFileSync(descendant + native.pid, "utf8")), "native tool");
    f.survivors.add(tool);
    const started = mode.length ? await done : undefined;
    const launcher = mode.length ? parentOf(native.pid) : child.pid!;
    const id = started?.id ?? await f.until(() => readdirSync(join(f.usage, "deployments")).find(name => queryDeploymentStatus(name)?.pid === native.pid), "PID record");
    assert.equal(queryDeploymentStatus(id)?.status, "running");
    process.kill(target === "native" ? native.pid : launcher, signal);
    const label = [target, signal, trap, ...mode].join(" ");
    assert.equal((await f.settled(id)).status, status, label);
    if (!started) assert.equal((await done).status, code, label);
    const events = getDeploymentEvents(id);
    assert.deepEqual(events.map(event => event.event), ["started", "pid", status === "partial" ? "completed" : "crashed"], label);
    assert.equal(events[2].exit_code, code, label);
    // The record is about agy only. The surviving tool stays visible to the host, and PA claims nothing about it.
    assert.doesNotThrow(() => process.kill(tool, 0), label);
    assert.doesNotMatch(events[2].error ?? events[2].summary ?? "", /success|all tools|stopped every/i);
    assert.equal(f.native().length, 1);
    process.kill(tool, "SIGKILL");
  }

  // Nothing is passed on or recorded when the launcher is killed by force.
  for (const mode of [[], ["--headless"]]) {
    f.fake(body());
    writeFileSync(f.calls, "");
    const { child, done } = f.start(skip, ...mode, "--objective", "x");
    const { pid } = await f.until(() => f.native()[0], "native run");
    const tool = await f.until(() => existsSync(descendant + pid) && Number(readFileSync(descendant + pid, "utf8")), "native tool");
    f.survivors.add(tool);
    f.survivors.add(pid);
    if (mode.length) await done;
    const launcher = mode.length ? parentOf(pid) : child.pid!;
    const id = await f.until(() => readdirSync(join(f.usage, "deployments")).find(name => queryDeploymentStatus(name)?.pid === pid), "PID record");
    process.kill(launcher, "SIGKILL");
    await f.until(() => parentOf(pid) !== launcher, "end of the launcher");
    assert.deepEqual(f.names(id), ["started", "pid"]);
    assert.equal(queryDeploymentStatus(id)?.status, "running");
    assert.doesNotThrow(() => process.kill(pid, 0));
  }
});

test("agy tracking registers one private native run in each mode and settles only on exit", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agy-tracking-"));
  const original = process.env;
  const home = join(dir, "home");
  const usage = join(home, "usage");
  const release = join(dir, "release");
  const calls = join(dir, "calls");
  const binary = join(dir, "agy");
  const objective = "PRIVATE objective\nReason: secret; $(touch absent)";
  const survivors = leftovers();
  t.after(() => {
    survivors.stop();
    closeDb();
    process.env = original;
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(home);
  process.env = { PATH: dir, HOME: home, NO_COLOR: "1", PA_PLATFORM_CONFIG: home, PA_PLATFORM_HOME: home,
    PA_REGISTRY_DB: join(home, "registry.db"), PA_AI_USAGE_HOME: usage, PA_DEPLOYMENT_ID: "d-000000",
    PA_TICKET_ID: "PAP-464", PA_TASK_SOCKET: "PRIVATE", PA_TRACK_ONLY: "1",
    PA_PI_EXECUTION_MODE: "foreground", PA_CODEX_LAUNCH: "PRIVATE", PA_AGY_TRACKING_ONLY: "1",
    PA_STATUS_WAIT_TIMEOUT: "60" };
  const built = fileURLToPath(new URL("../../dist/cli/launcher.js", import.meta.url));
  const launcher = existsSync(built) ? [built] :
    ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../cli/launcher.ts", import.meta.url))];
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [...launcher, "run", "agy", ...args], { cwd: dir, encoding: "utf8", timeout: 15_000 });
    assert.ifError(result.error);
    return result;
  };
  const core = async (args: string[], wait = false) => {
    const lines: string[] = [];
    let elapsed = 0;
    const code = await runCoreCommand(args, {
      io: { stdout: line => lines.push(line), stderr: line => lines.push(line) },
      // A missing native PID cannot authorize the status observer to settle.
      ...(wait ? { processAlive: () => false, clock: () => elapsed, sleep: async () => {
        await new Promise(resolve => setTimeout(resolve, 20));
        elapsed += 1000;
      } } : {}),
    });
    return { code, text: lines.join("\n") };
  };
  const fake = (exit = "") => writeFileSync(binary, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "models") { process.stdout.write(${JSON.stringify(listing)}); }
else {
  fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, pid: process.pid, cwd: process.cwd(), pa:
    Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("PA_"))) }) + "\\n");
  process.stdout.write("PRIVATE native stdout\\n");
  process.stderr.write("PRIVATE native stderr\\n");
  if (args[2] === "-p") {
    const poll = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) clearInterval(poll); }, 20);
    setTimeout(() => process.exit(9), 8000).unref();
  }
  ${exit}
}
`, { mode: 0o700 });
  const teams = join(home, "teams");
  mkdirSync(teams);
  writeFileSync(join(teams, "rogue-one.yaml"), teamYaml.replace("analyst", "rogue-one")
    .replace("Demo\nagents", "Handle the request for {{DEPLOY_ID}}\nagents") + `default_mode: rogue-one
deploy_modes:
  - id: rogue-one
    label: General
    mode_type: interactive
    agents: []
`);
  writeFileSync(join(teams, "desk.yaml"), builder.replace("builder", "desk")
    .replace("id: implement", "id: triage").replace("default_mode: implement", "default_mode: triage")
    .replace("label: Manager", "label: Manager\n    objective: Review {{TICKET_ID}}"));
  const prose = "Compare Array<string>, Promise<number> and Set<boolean>.";
  mkdirSync(join(home, "docs"), { recursive: true });
  writeFileSync(join(home, "docs/guide.md"), prose);
  writeFileSync(join(home, "docs/empty.md"), "  \n");
  writeFileSync(join(teams, "analyst.yaml"), teamYaml + "global_docs: [docs/guide.md]\n");
  writeFileSync(join(teams, "empty.yaml"), teamYaml.replace("analyst", "empty") + "global_docs: [docs/empty.md]\n");
  writeFileSync(join(teams, "missing.yaml"), teamYaml.replace("analyst", "missing") + "instruction: docs/missing.md\n");
  fake();
  delete process.env.PA_TICKET_ID;
  for (const args of [
    ["--team", "desk"], ["--team", "desk", "--mode", "protected"], ["--mode", "manager"],
    ["--team", "missing"], ["--team", "empty"], ["--team", "unknown"], ["--team", "rogue-one", "--mode", "unknown"],
    ["--result", "answer-only"], ["--ticket-worktree", "--ticket", "PAP-464"],
    ["--headless"], ["--objective", "--tracking-only"], ["--objective=--tracking-only"],
    ["--tracking-only=1"], ["--tracking-only", "--tracking-only"], ["--tracking-only", "--headless"],
    ["--tracking-only", "--team", "builder"], ["--tracking-only", "--mode", "implement"],
    ["--tracking-only", "--dry-run"], ["--tracking-only", "--ticket-worktree", "--ticket", "PAP-464"],
    ["--tracking-only", "--result", "answer-only"], ["--tracking-only", "--result-ref", "PRIVATE"],
    ["--tracking-only", "--ticket", "bad"], ["--tracking-only", "--", "--auto"],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    diagnostic(result.stderr);
  }
  assert.equal(run("--dry-run", "--objective", objective).status, 0);
  assert.ok(!existsSync(calls));
  assert.ok(!existsSync(usage));

  process.env.PA_TICKET_ID = "PAP-464";
  const foreground = run("--objective", objective, "--model", "carbon", "--effort", "xhigh");
  assert.equal(foreground.status, 0, foreground.stderr);
  assert.equal(foreground.stdout, "PRIVATE native stdout\n");
  assert.match(foreground.stderr, /PA hooks and protection are absent[\s\S]*No result declared[\s\S]*gemini-4-carbon-high[\s\S]*highest lower[\s\S]*PRIVATE native stderr[\s\S]*partial outcome/);
  const foregroundId = /Started agy tracking for (d-[a-f0-9]{6})/.exec(foreground.stderr)?.[1];
  assert.ok(foregroundId);
  assert.equal(queryDeploymentStatus(foregroundId)?.status, "partial");
  assert.equal(queryDeploymentStatus(foregroundId)?.log_file, undefined);

  const background = run("--tracking-only", "--headless", "--objective", objective, "--ticket", "PAP-123");
  assert.equal(background.status, 0, background.stderr);
  const id = /background for (d-[a-f0-9]{6})/.exec(background.stdout)?.[1];
  assert.ok(id);
  assert.notEqual(id, foregroundId);
  const active = queryDeploymentStatus(id);
  assert.equal(active?.runtime, "agy");
  assert.equal(active?.repo, dir);
  assert.equal(active?.status, "running");
  assert.equal(active?.models?.agy, "gemini-4-neon-medium");
  assert.ok(active.pid);
  survivors.add(active.pid);
  const log = join(usage, "deployments", id, "headless.log");
  assert.equal(active.log_file, log);
  assert.match(background.stdout, /Private output: /);
  assert.doesNotMatch(background.stdout + background.stderr, /PRIVATE|\x1b/);
  assert.equal(getDeploymentsByTicketId("PAP-123")[0]?.deploy_id, id);
  const status = await core(["status", id]);
  assert.ok(status.text.includes(log));
  assert.ok((await core(["status", "--running"])).text.includes(id));
  assert.ok(!(await core(["status", "--running"])).text.includes(foregroundId));
  const staged = await core(["registry", "complete", id, "--status", "success", "--summary", "PRIVATE"]);
  assert.equal(staged.code, 1);
  assert.doesNotMatch(staged.text, /PRIVATE/);
  assert.deepEqual(getDeploymentEvents(id).map(event => event.event), ["started", "pid"]);

  const wait = core(["status", "--wait", id], true);
  writeFileSync(release, "");
  const terminal = await wait;
  assert.equal(terminal.code, 0);
  assert.match(terminal.text, /partial/);
  assert.doesNotMatch(terminal.text, /PRIVATE/);
  assert.equal(queryDeploymentStatus(id)?.log_file, log);
  assert.equal(readFileSync(log, "utf8"), "PRIVATE native stdout\nPRIVATE native stderr\n");
  assert.equal(statSync(log).mode & 0o777, 0o600);
  assert.equal(statSync(join(usage, "deployments", id)).mode & 0o777, 0o700);
  const primer = join(usage, "deployments", id, "primer.md");
  assert.equal(statSync(primer).mode & 0o777, 0o600);
  assert.ok(readFileSync(primer, "utf8").includes(objective));
  assert.deepEqual(getDeploymentEvents(id).map(event => event.event), ["started", "pid", "completed"]);
  assert.doesNotMatch(JSON.stringify(getDeploymentEvents(id)), /PRIVATE/);
  assert.equal((await core(["registry", "complete", id, "--status", "success"])).code, 1);
  assert.equal(queryDeploymentStatus(id)?.status, "partial");
  assert.ok(!existsSync(join(dir, "absent")));
  assert.ok(!existsSync(join(usage, "deployments", "d-000000")));
  const native = readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(native.length, 2);
  assert.equal(native[1].pid, active.pid);
  for (const [entry, launchId, ticket, flag, model] of [[native[0], foregroundId, "PAP-464", "-i", "gemini-4-carbon-high"],
    [native[1], id, "PAP-123", "-p", "gemini-4-neon-medium"]] as const) {
    assert.equal(entry.cwd, dir);
    assert.deepEqual(entry.args.slice(0, 3), ["--model", model, flag]);
    assert.equal(entry.args.length, 4);
    assert.ok(entry.args[3].includes(objective));
    assert.ok(entry.args[3].includes(`deployment_id: ${launchId}`));
    assert.deepEqual(Object.keys(entry.pa).sort(), ["PA_AI_USAGE_HOME", "PA_DEPLOYMENT_ID", "PA_PLATFORM_CONFIG", "PA_PLATFORM_HOME", "PA_REGISTRY_DB", "PA_TICKET_ID"]);
    assert.equal(entry.pa.PA_DEPLOYMENT_ID, launchId);
    assert.equal(entry.pa.PA_TICKET_ID, ticket);
  }

  // Real user syntax and the compatibility flag both use the same tracked team path.
  for (const [args, team, mode, level, text] of [
    [["--team", "rogue-one", "--objective", "testing"], "rogue-one", "rogue-one", "xhigh", "testing"],
    [["--tracking-only", "--team", "desk", "--mode", "manager", "--headless"], "desk", "manager", "high", "Review PAP-464"],
    [["--team", "analyst"], "analyst", undefined, "xhigh", "Demo"],
    [["--team", "desk", "--headless"], "desk", "triage", "medium", "Demo"],
  ] as const) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr.split("PA hooks").length, 2);
    const teamId = /for (d-[a-f0-9]{6})/.exec(result.stdout + result.stderr)?.[1];
    assert.ok(teamId);
    assert.equal((await core(["status", "--wait", teamId], true)).code, 0);
    const record = queryDeploymentStatus(teamId);
    assert.equal(record?.team, team);
    assert.equal(record?.mode, mode);
    assert.equal(record?.ticket_id, "PAP-464");
    assert.equal(record?.status, "partial");
    assert.equal(record?.models?.agy, "gemini-4-neon-" + level);
    const events = getDeploymentEvents(teamId);
    assert.deepEqual(events.map(event => event.team), [team, team, team]);
    const entry = JSON.parse(readFileSync(calls, "utf8").trim().split("\n").at(-1)!);
    const path = join(usage, "deployments", teamId, "primer.md");
    const instructions = readFileSync(path, "utf8");
    assert.ok(instructions.includes(text));
    assert.ok(instructions.includes("team_name: " + team));
    assert.ok(instructions.includes("mode: " + (mode ?? "none")));
    if (team === "rogue-one") assert.ok(instructions.includes("Handle the request for " + teamId));
    if (team === "analyst") assert.ok(instructions.includes(prose));
    assert.ok(entry.args[3].includes(path));
    assert.ok(!entry.args[3].includes(text));
    assert.equal(entry.pa.PA_DEPLOYMENT_ID, teamId);
    assert.equal(entry.pa.PA_TEAM, team);
    assert.equal(entry.pa.PA_MODE, mode ?? "");
    assert.equal(entry.pa.PA_TASK_SOCKET, undefined);
    assert.equal(entry.pa.PA_CODEX_LAUNCH, undefined);
  }

  // PAP-248: the operator's text is saved exactly, next to configured text that still adapts.
  const literal = ["Run `pa status` and <runtime-adapter> status for {{TICKET_ID}}.", "\tUse `todo` && AskUserQuestion; keep $5, $&, $$ and \"quotes\".",
    "cwd: /look/alike", "C:\\temp\\new caf\u00e9 \u65e5\u672c", "```md", "## Additional Instructions", "pa status", "```", "## Additional Instructions", "End."];
  for (const eol of ["\n", "\r\n"]) for (const [args, configured] of [
    [["--team", "desk", "--mode", "manager"], "Review PAP-464"], [["--team", "rogue-one"], "Handle the request for d-"], [[], ""],
  ] as const) {
    const text = literal.join(eol);
    const result = run(...args, "--objective", text);
    assert.equal(result.status, 0, result.stderr);
    const literalId = /for (d-[a-f0-9]{6})/.exec(result.stdout + result.stderr)?.[1];
    assert.ok(literalId);
    const saved = readFileSync(join(usage, "deployments", literalId, "primer.md"), "utf8");
    const start = saved.indexOf("\n## Objective\n") + "\n## Objective\n".length;
    assert.equal(saved.slice(start, start + text.length + 1 + (configured ? 1 + configured.length : 0)), text + "\n" + (configured ? "\n" + configured : ""));
    assert.ok(saved.includes(`\ncwd: ${JSON.stringify(dir)}\n`));
    if (!configured) assert.equal(JSON.parse(readFileSync(calls, "utf8").trim().split("\n").at(-1)!).args[3], saved);
  }

  for (const [body, exit] of [["process.exit(23)", 23], ['process.kill(process.pid, "SIGTERM")', 143]] as const) {
    fake(body);
    const failure = run("--tracking-only");
    assert.equal(failure.status, exit);
    const failedId = /Started agy tracking for (d-[a-f0-9]{6})/.exec(failure.stderr)?.[1];
    assert.ok(failedId);
    assert.equal(queryDeploymentStatus(failedId)?.status, "crashed");
    assert.equal(getDeploymentEvents(failedId).filter(event => event.event === "crashed").length, 1);
    assert.doesNotMatch(JSON.stringify(getDeploymentEvents(failedId)), /PRIVATE/);
  }
});

// PAP-511: literal lists and expectations, written apart from the reader under test.
const baseline = ["gemini-4-carbon-high", "gemini-4-carbon-low", "gemini-4-carbon-medium",
  "gemini-4-hydrogen-high", "gemini-4-hydrogen-low", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-xhigh",
  "gemini-4-neon-high", "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-xhigh",
  "gemini-helium-high", "gemini-helium-low", "gemini-helium-medium", "gemini-helium-xhigh",
  "gemini-pro-orchestrator", "gemini-pro-orchestrator-neon"];
const maxRows = ["gemini-4-carbon-max", "gemini-4-hydrogen-max", "gemini-4-neon-max", "gemini-helium-max"];
const additions = ["claude-opus-5-5-high", "claude-opus-5-5-low", "claude-opus-5-5-medium",
  "claude-sonnet-5-5-high", "claude-sonnet-5-5-low", "claude-sonnet-5-5-medium"];
const extra = "future.7_x-1";
const offer = (ids: readonly string[], label = "Label") => ids.map(id => `${id}\t${label}\n`).join("");
// The unchanged output of agy 1.6.3, captured from stdout on 2027-01-02.
const capturedModels = readFileSync(new URL("./fixtures/agy-1.6.3-models.txt", import.meta.url), "utf8");
const without = (...ids: string[]) => capturedModels.split("\n").filter(row => !ids.includes(row.split("\t")[0])).join("\n");

/** A private home whose fake agy answers each query with the list saved in that home. */
function catalog(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-models-"))), home = join(dir, "home"), calls = join(dir, "calls");
  const original = process.env;
  t.after(() => { process.env = original; rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(home);
  const settings = (model: string, effort: string) => `agy_model: ${model}\nagy_reasoning_effort: ${effort}\n`;
  writeFileSync(join(dir, "analyst.yaml"), teamYaml + settings("carbon", "high"));
  writeFileSync(join(dir, "builder.yaml"), builder.replace("default_mode:", settings("neon", "medium") + "default_mode:")
    .replace("reasoning_effort: high", "agy_reasoning_effort: high\n    require_ticket: true"));
  process.env = { PATH: dir, HOME: home, NO_COLOR: "1", PA_PLATFORM_CONFIG: home, PA_PLATFORM_HOME: home, PA_PLATFORM_TEAMS: dir,
    PA_REGISTRY_DB: join(home, "registry.db"), PA_AI_USAGE_HOME: join(home, "usage") };
  const fake = (before = "") => writeFileSync(join(dir, "agy"), `#!${process.execPath}
const fs = require("node:fs"), home = process.env.HOME;
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify([process.argv.slice(2), process.cwd(), Object.keys(process.env)]) + "\\n");
${before}
process.stderr.write("Fetching available models...\\n");
process.stdout.write(fs.readFileSync(home + "/models"));`, { mode: 0o700 });
  fake();
  const save = (models: string | Buffer, to = home) => writeFileSync(join(to, "models"), models);
  /** The recognized IDs of one real query in this process, sorted, or why there are none. */
  const live = (models: string | Buffer) => {
    save(models);
    const found = currentInventory();
    return typeof found === "string" ? found : [...found.ids].sort();
  };
  const built = fileURLToPath(new URL("../../dist/cli/launcher.js", import.meta.url));
  const launcher = existsSync(built) ? [built] :
    ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../cli/launcher.ts", import.meta.url))];
  const command = (args: readonly string[]) => [...launcher, "run", "agy", "--dry-run", ...args];
  /** The selected ID, with "<" and the requested level after a downgrade, or the source of a refusal. */
  const read = (status: number | null, stdout: string, stderr: string) => {
    assert.doesNotMatch(stdout + stderr, /[Cc]laude|future|[Oo]rchestrator|lookalike|PRIVATE|\x1b/);
    if (status !== 0) {
      assert.deepEqual([status, stdout], [1, ""]);
      diagnostic(stderr);
      return /Source: (\w+ \w+)/.exec(stderr)![1];
    }
    assert.equal(stderr, "");
    const requested = /^Requested: \S+, effort (\w+)\.$/m.exec(stdout)![1];
    const [, model, level] = /^Selected: (\S+), effort (\w+)\.$/m.exec(stdout)!;
    assert.ok(model.endsWith("-" + level));
    assert.ok(stdout.split("\n").includes(`Proposed command: agy --model ${model} -i <private prompt>`), stdout);
    assert.equal(stdout.split("highest lower level").length, level === requested ? 1 : 2);
    return level === requested ? model : `${model} < ${requested}`;
  };
  /** One preview by the launcher against `models`, with the number of queries it made. */
  const preview = (models: string | Buffer, ...args: string[]) => {
    save(models);
    writeFileSync(calls, "");
    const result = spawnSync(process.execPath, command(args), { cwd: dir, encoding: "utf8" });
    assert.ifError(result.error);
    const log = readFileSync(calls, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
    for (const call of log) assert.deepEqual(call, [["models"], "/", ["HOME"]]);
    return [read(result.status, result.stdout, result.stderr), log.length];
  };
  return { dir, home, fake, save, live, preview, command, read };
}

test("PAP-511 reads the supported IDs from every well-formed live list", t => {
  const { live } = catalog(t);
  assert.equal(capturedModels.split("\n").length, 24);
  const middle = (row: string) => capturedModels.replace("gemini-helium-high\t", row + "gemini-helium-high\t");
  const added = offer([extra]);
  for (const models of [offer(baseline), capturedModels, added + capturedModels, middle(added), capturedModels + added]) {
    assert.deepEqual(live(models), baseline);
  }
  for (const optional of ["gemini-4-carbon-xhigh", ...maxRows]) {
    const expected = [...baseline, optional].sort();
    assert.deepEqual(live(offer(expected)), expected);
    assert.deepEqual(live(capturedModels + offer([optional])), expected);
    assert.deepEqual([...parseInventory(offer(expected))!].sort(), expected);
  }
  const all = [...baseline, "gemini-4-carbon-xhigh", ...maxRows].sort();
  assert.equal(all.length, 22);
  assert.deepEqual(live(offer(all)), all);
  assert.deepEqual([...parseInventory(offer(all))!].sort(), all);
});

test("PAP-511 keeps the saved-inventory reader strict about the same lists", () => {
  for (const id of [...additions, extra]) assert.equal(parseInventory(offer([...baseline, id])), undefined, id);
  for (const id of baseline) assert.equal(parseInventory(offer(baseline.filter(other => other !== id))), undefined, id);
  assert.equal(parseInventory(capturedModels), undefined);
  assert.deepEqual([...parseInventory(offer(baseline))!].sort(), baseline);
});

test("PAP-511 checks every live row, also the ones it ignores", t => {
  const { live, preview } = catalog(t);
  const long = "a".repeat(128), good = offer([extra]);
  for (const id of ["a", "7", long, "a.b_c-D", "Gemini-4-carbon-high"]) {
    assert.deepEqual(live(capturedModels + offer([id])), baseline, id);
    assert.deepEqual(live(offer([id])), [], id);
  }
  const broken: (string | Buffer)[] = ["\n", "\tPRIVATE\n", "a\n", "a PRIVATE\n", "a\t\n", "a\t \n", "a\tPRIVATE\r\n", "a\tPRIVATE\tb\n", "a\tPRIVATE\t\n",
    "a\tPRIVATE\x1b[31m\n", "a\tPRIVATE\u200b\n", "a\tPRIVATE\uFFFD\n", Buffer.from("a\tPRIVATE\xff\n", "latin1"), Buffer.from("a\xff\tPRIVATE\n", "latin1"),
    ...[long + "a", "-x", " a", "a b", "a\x07", "a/b", "a:b", "\u00e9", "\ufeffa", "gemini-4-carbon-high "].map(id => id + "\tPRIVATE\n")];
  for (const row of broken) {
    const name = JSON.stringify(row.toString()), list = Buffer.from(capturedModels), added = Buffer.from(row);
    for (const models of [added, Buffer.concat([list, added]), Buffer.concat([added, list])]) assert.equal(live(models), "malformed", name);
  }
  assert.equal(live(""), "empty");
  assert.equal(live(capturedModels.slice(0, -1)), "malformed");
  assert.equal(live(capturedModels.replace("gemini-helium-high\t", "\ngemini-helium-high\t")), "malformed");
  for (const id of ["gemini-4-carbon-high", "claude-opus-5-5-high"]) assert.equal(live(capturedModels + offer([id], "PRIVATE")), "malformed", id);

  // A match or a fallback candidate earlier in the list does not excuse a later row.
  for (const [args, expected] of [
    [["--model=gemini-4-carbon-high"], "gemini-4-carbon-high"], [["--model=carbon", "--effort=xhigh"], "gemini-4-carbon-high < xhigh"],
  ] as const) {
    const match = offer(["gemini-4-carbon-high"]);
    assert.deepEqual(preview(match + good, ...args), [expected, 1]);
    for (const rest of [good + offer([extra], "PRIVATE"), offer(["-PRIVATE"]), "PRIVATE\n", good.slice(0, -1)]) {
      assert.deepEqual(preview(match + rest, ...args), ["Model inventory", 1], rest);
    }
  }
});

test("PAP-511 needs no roster, order or minimum and keeps nothing from another list", async t => {
  const { dir, home, fake, save, live, preview, command, read } = catalog(t);
  const rows = capturedModels.slice(0, -1).split("\n");
  assert.equal(rows.length, 23);
  for (const row of rows) {
    const id = row.split("\t")[0];
    assert.deepEqual(live(without(id)), baseline.filter(other => other !== id), id);
  }
  assert.deepEqual(live(capturedModels), baseline);
  for (const order of [[...rows].reverse(), [...rows].sort(), [...rows.slice(9), ...rows.slice(0, 9)]]) {
    assert.deepEqual(live(order.join("\n") + "\n"), baseline);
  }
  assert.deepEqual(live(offer(["gemini-helium-low"])), ["gemini-helium-low"]);
  assert.deepEqual(live(offer(additions)), []);
  assert.deepEqual(preview(offer(["gemini-helium-low"]), "--model=helium"), ["gemini-helium-low < medium", 1]);
  assert.deepEqual(preview(offer(additions)), ["Model availability", 1]);
  assert.deepEqual(preview(""), ["Model inventory", 1]);

  // A failed query between two good ones leaves nothing behind, in one process and between launches.
  const failed = offer(["gemini-4-neon-high"]) + "PRIVATE\n";
  assert.deepEqual([live(capturedModels), live(failed), live(offer(["gemini-4-neon-low"])), live(capturedModels)],
    [baseline, "malformed", ["gemini-4-neon-low"], baseline]);
  assert.deepEqual([preview(capturedModels), preview(failed), preview(capturedModels)],
    [["gemini-4-neon-medium", 1], ["Model inventory", 1], ["gemini-4-neon-medium", 1]]);

  // Neither query answers before both have started. One whose partner never starts ends by itself.
  const homes = ["one", "two"].map(name => join(dir, name));
  fake(`fs.writeFileSync(home + "/started", "");
const end = Date.now() + 15000;
while (!${JSON.stringify(homes)}.every(path => fs.existsSync(path + "/started"))) if (Date.now() > end) process.exit(1); else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);`);
  const lists = [without("gemini-4-carbon-high"), without("gemini-4-carbon-medium")];
  for (const [i, path] of homes.entries()) {
    mkdirSync(path);
    save(lists[i], path);
  }
  const ended = await Promise.all(homes.map(async path => {
    const child = spawn(process.execPath, command(["--model=carbon", "--effort=high"]),
      { cwd: dir, env: { ...process.env, HOME: path }, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const status = await new Promise<number | null>(done => child.once("close", done));
    return [status, stdout, stderr] as const;
  }));
  assert.deepEqual(ended.map(result => read(...result)), ["gemini-4-carbon-medium < high", "gemini-4-carbon-high"]);
  assert.deepEqual(readdirSync(home), ["models"]);
});

test("PAP-511 selects only a listed level at or below the request in the same family", t => {
  const { preview } = catalog(t);
  const high = "gemini-4-carbon-high", xhigh = offer(["gemini-4-carbon-xhigh"]), carbon = ["--model=carbon", "--effort=xhigh"];
  const manager = ["--team=builder", "--mode=manager", "--ticket=PAP-464"];
  for (const [args, expected] of [
    [[], "gemini-4-neon-medium"], [["--team=analyst"], high], [["--team=builder", "--ticket=PAP-464"], "gemini-4-neon-medium"],
    [manager, "gemini-4-neon-high"], [["--model=" + high], high], [carbon, high + " < xhigh"],
    // The command wins over mode and team, and the mode over its team.
    [[...manager, "--model=helium"], "gemini-helium-high"], [["--team=analyst", "--effort=low"], "gemini-4-carbon-low"],
  ] as const) assert.deepEqual(preview(capturedModels, ...args), [expected, 1], args.join(" "));
  assert.deepEqual(preview(capturedModels + xhigh, ...carbon), ["gemini-4-carbon-xhigh", 1]);

  // Carbon High requested as a family and as an exact ID.
  const family = ["--team=analyst"], literal = ["--model=" + high];
  const helium = ["gemini-helium-low", "gemini-helium-medium", "gemini-helium-high", "gemini-helium-xhigh"];
  const lower = ["gemini-4-carbon-medium", "gemini-4-carbon-low"];
  for (const [models, byFamily, byLiteral] of [
    [without(...helium), high, high],
    [without(high), "gemini-4-carbon-medium < high", "Model availability"],
    [without(high, "gemini-4-carbon-medium"), "gemini-4-carbon-low < high", "Model availability"],
    [without(high, ...lower) + xhigh + offer(["gemini-4-carbon-max"]), "Model availability", "Model availability"],
    [without(high, ...lower), "Model availability", "Model availability"],
    // Labels never decide. Only the identical ID matches.
    [capturedModels.replace("Gemini Carbon (High)", "Gemini Carbon (Low) lookalike"), high, high],
    [without(high) + offer([high + "-lookalike", "Gemini-4-carbon-high"], "Gemini Carbon (High)"), "gemini-4-carbon-medium < high", "Model availability"],
  ] as const) {
    assert.deepEqual(preview(models, ...family), [byFamily, 1]);
    assert.deepEqual(preview(models, ...literal), [byLiteral, 1]);
  }

  const max = ["--model=neon", "--effort=max"], exact = ["--model=gemini-4-neon-max"];
  for (const models of [offer([...baseline, "gemini-4-neon-max"]), offer([...baseline, "gemini-4-carbon-xhigh", ...maxRows])]) {
    for (const args of [max, exact]) assert.deepEqual(preview(models, ...args), ["gemini-4-neon-max", 1]);
  }
  assert.deepEqual(preview(offer(baseline), ...max), ["gemini-4-neon-xhigh < max", 1]);
  assert.deepEqual(preview(offer(baseline), ...exact), ["Model availability", 1]);
});

test("PAP-511 refuses an absent literal after the query and unsupported settings before it", t => {
  const { preview } = catalog(t);
  assert.deepEqual(preview(capturedModels, "--model=gemini-4-carbon-xhigh"), ["Model availability", 1]);
  assert.deepEqual(preview(capturedModels, "--model=gemini-4-carbon-high", "--effort=medium"), ["Model settings", 0]);
  for (const id of [...additions, "gemini-pro-orchestrator", "gemini-pro-orchestrator-neon"]) {
    assert.deepEqual(preview(capturedModels, "--model=" + id), ["Model settings", 0], id);
  }
});

test("PAP-511 starts agy with exactly the model selected from the live list", { timeout: 120_000 }, async t => {
  const f = skipFixture(t), teams = join(f.dir, "home/teams");
  writeFileSync(join(teams, "analyst.yaml"), teamYaml + "agy_model: carbon\nagy_reasoning_effort: high\n");
  writeFileSync(join(teams, "builder.yaml"), builder.replace("default_mode:", "agy_model: neon\nagy_reasoning_effort: medium\ndefault_mode:")
    .replace("reasoning_effort: high", "agy_reasoning_effort: high"));
  const high = "gemini-4-carbon-high", carbon = ["--model=carbon", "--effort=xhigh", "--objective=x"];
  for (const [models, args, expected, lowered] of [
    [capturedModels, ["--objective=x"], "gemini-4-neon-medium", false],
    [capturedModels, ["--team=analyst"], high, false],
    [capturedModels, ["--team=builder", "--ticket=PAP-464"], "gemini-4-neon-medium", false],
    [capturedModels, ["--team=builder", "--mode=manager", "--ticket=PAP-464"], "gemini-4-neon-high", false],
    [capturedModels, ["--model=" + high, "--objective=x"], high, false],
    [capturedModels, carbon, high, true],
    [capturedModels + offer(["gemini-4-carbon-xhigh"]), carbon, "gemini-4-carbon-xhigh", false],
  ] as const) {
    f.fake("", nativeHelp, models);
    writeFileSync(f.calls, "");
    const result = await f.run(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(f.log().map(call => [call.args.length, ...call.args.slice(0, 3)]), [[1, "models"], [4, "--model", expected, "-i"]]);
    assert.equal(result.stderr.split("highest lower level").length, lowered ? 2 : 1);
    const primer = readFileSync(join(f.usage, "deployments", result.id, "primer.md"), "utf8");
    assert.doesNotMatch(JSON.stringify(f.log()) + result.stdout + result.stderr + primer, /claude-|orchestrator/i);
  }
  f.fake("", nativeHelp, offer(additions));
  writeFileSync(f.calls, "");
  const refused = await f.run("--objective=x");
  assert.deepEqual([refused.status, f.log().map(call => call.args)], [1, [["models"]]]);
  assert.match(refused.stderr, /Model availability/);
});

// PAP-511 P2: what PA says and does when the live list cannot be used, and both ways to start a run.
const progress = "Fetching available models...\n";
const inspect = " If authorized, run agy models privately. Impact: read-only. Actor: operator. Approval: none. Prerequisite: same installation.";
// The approved texts, written apart from the product table: reason, first action, retry and whether the second action follows.
const causeTexts = {
  unavailable: ["PA could not locate a usable agy executable, so it could not request models",
    "Ask the installation owner to check the agy installation and command search path", "Retry once the owner confirms PA can find agy", false],
  changed: ["PA could no longer verify the same agy executable after the query, so it discarded the list",
    "Ask the installation owner to check whether the active agy installation changed", "Retry once the owner confirms the same installation is available throughout the check", false],
  timeout: ["The model query timed out at 60 seconds, so PA has no verified list",
    "Ask the service owner to investigate model list response time", "Retry once the owner confirms the listing completes within 60 seconds", true],
  command: ["The model query failed, so PA could not verify the list",
    "Ask the installation owner to investigate why the model query failed", "Retry once the query can complete successfully", true],
  oversize: ["The model query exceeded the 32 KiB output limit, so PA discarded the result",
    "Ask the PA maintainer to review the output size and supported limit", "Retry once the maintainer confirms the output fits the supported limit", false],
  stderr: ["The model query wrote an unexpected diagnostic, so PA could not verify the list",
    "Ask the installation owner to review why the model query emitted an unexpected diagnostic", "Retry once the command returns only expected diagnostics", false],
  malformed: ["PA received an invalid model list, so it could not verify the selection",
    "Ask the PA maintainer to check the model list format and duplicate entries", "Retry once the maintainer confirms the list is valid", true],
  empty: ["The model query returned no entries, so PA cannot select a model",
    "Ask the installation owner to check why the model list is empty", "Retry once the model query returns a valid list", true],
  unknown: ["PA could not verify the model list. The cause is unknown",
    "Ask the PA maintainer to investigate the model check", "Retry once the maintainer confirms the check can be repeated", false],
} as const;
type Cause = keyof typeof causeTexts;
const causeMessage = (cause: Cause) => {
  const [reason, ask, retry, second] = causeTexts[cause];
  return `agy session did not start.\nCondition: PA did not start an agy job. Source: Model inventory. Reason: ${reason}. ` +
    `Correction: ${ask}. Impact: none. Actor: operator. Approval: none. Prerequisite: original request.${second ? inspect : ""} ` +
    `Resume Action: ${retry}. PA checks again.\n`;
};
const settingsMessage = "agy session did not start.\nCondition: PA did not start an agy job. Source: Model settings. " +
  "Reason: PA could not read a valid model and effort pair from the command, mode, team or PA settings. Use neon, carbon, hydrogen, helium or their supported exact variants. An explicit effort must match an exact ID. " +
  "Correction: Check the request and selected settings with the configuration owner. Compare with pa run agy --help for supported names and effort levels. " +
  "Impact: read-only. Actor: operator. Approval: none. Prerequisite: the original request. " +
  "Resume Action: Retry after the settings are readable and supported. PA checks again.\n";
const availabilityMessage = "agy session did not start.\nCondition: PA did not start an agy job. Source: Model availability. " +
  "Reason: The exact variant is absent or this family has no listed level at or below your request. " +
  "Correction: If authorized, run agy models privately. Compare only the listed variants of neon, carbon, hydrogen or helium with the intended ID and effort. " +
  "Impact: read-only. Actor: operator. Approval: none. Prerequisite: access to the same installation. " +
  "Resume Action: Retry when the intended choice is available. PA checks again.\n";

/** Loaded into the launcher and its worker by these tests only. AGY_AT names the one place where it interferes. */
const probe = `import { createRequire, syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import cp from "node:child_process";
const { AGY_AT: at, AGY_DIR: dir } = process.env, agy = dir + "/agy";
const Database = createRequire(${JSON.stringify(import.meta.url)})("better-sqlite3");
const { mkdirSync, writeFileSync, statSync, appendFileSync, existsSync } = fs, { spawn, spawnSync } = cp, native = fs.realpathSync.native;
const { prepare, transaction } = Database.prototype;
const die = () => process.kill(process.pid, "SIGKILL");
const trace = text => appendFileSync(dir + "/trace", text + "\\n");
// A pause ends by itself long before the test does.
const hold = here => { if (at !== here) return; writeFileSync(dir + "/held", "");
  for (const end = Date.now() + 15000; !existsSync(dir + "/go");) { if (Date.now() > end) process.exit(97); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); } };
let claimed = false, bound = false, read = false, primer = false;
fs.mkdirSync = (path, ...rest) => { if (at === "stop-folder" && String(path).endsWith("/deployments")) die(); return mkdirSync(path, ...rest); };
fs.writeFileSync = (path, ...rest) => { const result = writeFileSync(path, ...rest);
  if (String(path).endsWith("/primer.md")) { primer = true; if (at === "stop-primer") die(); }
  if (String(path).endsWith("/agy-spawning")) { claimed = true; trace("claim"); }
  return result; };
fs.realpathSync.native = (path, ...rest) => { if (claimed && !bound && path === agy) hold("before-bind"); return native(path, ...rest); };
fs.statSync = (path, ...rest) => { const result = statSync(path, ...rest);
  if (claimed && !bound && path === agy) { bound = true; trace("bind"); hold("after-bind"); }
  return result; };
Database.prototype.prepare = function (sql) { if (bound && !read && sql.startsWith("SELECT * FROM deployments WHERE")) { hold("before-read"); read = true; trace("read"); } return prepare.call(this, sql); };
Database.prototype.transaction = function (body) { const run = transaction.call(this, body), { immediate } = run, db = this;
  const lossy = (...args) => run(...args);
  lossy.immediate = (...args) => { const result = immediate(...args);
    if (primer && at?.startsWith("reply-") && prepare.call(db, "SELECT 1 FROM registry_events WHERE event = 'started'").get()) { if (at === "reply-stop") die(); throw new Error("PRIVATE reply lost"); }
    return result; };
  return lossy; };
cp.spawn = (file, ...rest) => { if (claimed && file === agy) { hold("after-read"); trace("spawn"); } return spawn(file, ...rest); };
cp.spawnSync = (file, args, options) => { if (args?.[0] !== "models") return spawnSync(file, args, options);
  writeFileSync(dir + "/options", JSON.stringify(options));
  if (at === "query-throws") throw new Error("PRIVATE exception");
  if (at !== "query-short") { const result = spawnSync(file, args, options); return at === "query-odd" ? { ...result, error: new Error("PRIVATE error") } : result; }
  const result = spawnSync(file, args, { ...options, timeout: 4000 });
  writeFileSync(dir + "/seen", result.stdout); return result; };
syncBuiltinESMExports();
`;

/** Private folders with their own fake agy, so that cases can overlap. */
function arenas(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-arena-"))), original = process.env;
  t.after(() => { closeDb(); process.env = original; rmSync(root, { recursive: true, force: true }); });
  writeFileSync(join(root, "probe.mjs"), probe);
  const built = fileURLToPath(new URL("../../dist/cli/launcher.js", import.meta.url));
  const launcher = existsSync(built) ? [built] :
    ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../cli/launcher.ts", import.meta.url))];
  let count = 0;
  const arena = (models: string | Buffer = capturedModels) => {
    const dir = join(root, String(count++)), home = join(dir, "home"), teams = join(dir, "teams"), calls = join(dir, "calls");
    const local = join(dir, "local"), external = join(dir, "external"), usage = join(home, "usage"), agy = join(dir, "agy");
    for (const path of [dir, home, teams, local, external]) mkdirSync(path);
    writeFileSync(join(teams, "analyst.yaml"), teamYaml);
    writeFileSync(calls, "");
    const env: NodeJS.ProcessEnv = { PATH: dir, HOME: home, NO_COLOR: "1", PA_PLATFORM_CONFIG: local, PA_PLATFORM_HOME: external, PA_PLATFORM_TEAMS: teams,
      PA_REGISTRY_DB: join(home, "registry.db"), PA_AI_USAGE_HOME: usage };
    const list = (next: string | Buffer) => writeFileSync(join(dir, "models"), next);
    /** `query` replaces the normal answer to one model query. */
    const fake = (query = "say(); list();") => writeFileSync(agy, `#!${process.execPath}
const fs = require("node:fs"), dir = ${JSON.stringify(dir)}, args = process.argv.slice(2), stderr = process.env.LAUNCHER_STDERR;
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, cwd: process.cwd(), env: Object.keys(process.env), seen: stderr ? fs.readFileSync(stderr, "utf8") : "" }) + "\\n");
const say = (text = ${JSON.stringify(progress)}) => fs.writeSync(2, text), list = (text = fs.readFileSync(dir + "/models")) => fs.writeSync(1, text);
if (args[0] === "models") { ${query} }
else if (args[0] === "--help") say(${JSON.stringify(nativeHelp)});
`, { mode: 0o700 });
    writeFileSync(join(dir, "git"), `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(calls)}, '{"args":["git"]}\\n'); process.exit(128);`, { mode: 0o700 });
    list(models);
    fake();
    let starts = 0;
    const start = (args: readonly string[], at = "") => {
      const errors = join(dir, `stderr-${starts++}`), fd = openSync(errors, "a");
      const child = spawn(process.execPath, [...launcher, "run", "agy", ...args], { cwd: dir, stdio: ["ignore", "pipe", fd],
        env: { ...env, LAUNCHER_STDERR: errors, ...(at ? { AGY_AT: at, AGY_DIR: dir, NODE_OPTIONS: `--import=${join(root, "probe.mjs")}` } : {}) } });
      closeSync(fd);
      let stdout = "";
      child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
      return new Promise<{ status: number | null; signal: string | null; stdout: string; stderr: string }>(done =>
        child.once("close", (status, signal) => done({ status, signal, stdout, stderr: readFileSync(errors, "utf8") })));
    };
    const log = () => readFileSync(calls, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { args: string[]; cwd: string; env: string[]; seen: string });
    const native = () => log().filter(call => call.args[0] === "--model");
    /** Runs at once in this arena's registry. Nothing else can run in between. */
    const registry = <T>(action: () => T): T => {
      closeDb();
      process.env = env;
      try { return action(); } finally { closeDb(); process.env = original; }
    };
    const ids = () => existsSync(join(usage, "deployments")) ? readdirSync(join(usage, "deployments")) : [];
    const events = (id: string) => registry(() => getDeploymentEvents(id));
    const until = async <T>(check: () => T | undefined | false, what: string): Promise<T> => {
      for (const end = Date.now() + 20_000; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 25))) {
        const value = check();
        if (value) return value;
      }
      throw new Error("timed out: " + what);
    };
    const settled = (id: string) => until(() => { const row = registry(() => queryDeploymentStatus(id)); return row && row.status !== "running" && row; }, "end of " + id);
    return { dir, home, usage, local, external, teams, calls, agy, env, list, fake, start, log, native, registry, ids, events, until, settled,
      clear: () => writeFileSync(calls, ""), folder: (id: string) => join(usage, "deployments", id) };
  };
  return arena;
}
type Arena = ReturnType<ReturnType<typeof arenas>>;
async function together(cases: readonly (() => Promise<void>)[], width = 6) {
  const pending = cases.values(), failures: unknown[] = [];
  // Every started case ends before the test does, also after a failure.
  await Promise.all(Array.from({ length: width }, async () => { for (const next of pending) await next().catch(error => { failures.push(error); }); }));
  if (failures.length) throw failures[0];
}
const forms = { foreground: ["--objective", "test"], headless: ["--headless", "--objective", "test"],
  "tracking-only": ["--tracking-only", "--objective", "test"], "dry-run": ["--dry-run", "--objective", "test"] } as const;
const modelsCall = (call: { args: string[]; cwd: string; env: string[] }) => assert.deepEqual([call.args, call.cwd, call.env], [["models"], "/", ["HOME"]]);

test("PAP-511 names the one proven cause of an unusable list and starts nothing", { timeout: 180_000 }, async t => {
  const arena = arenas(t), cases: (() => Promise<void>)[] = [];
  const wait = "setTimeout(() => process.exit(0), 10000);";
  const faults: [name: string, expected: Cause | "availability", fault: string | ((a: Arena) => void), at?: string][] = [
    ["no executable", "unavailable", a => rmSync(a.agy)],
    ["file without execute permission", "unavailable", a => chmodSync(a.agy, 0o600)],
    ["changed during the query", "changed", 'say(); list(); fs.appendFileSync(process.argv[1], " ");'],
    ["removed during the query", "changed", "say(); list(); fs.unlinkSync(process.argv[1]);"],
    ["timeout after a full list", "timeout", "say(); list(); " + wait, "query-short"],
    ["nonzero exit", "command", "say(); list(); process.exit(1);"],
    ["signal", "command", 'say(); list(); process.kill(process.pid, "SIGTERM"); ' + wait],
    ["missing interpreter", "command", a => writeFileSync(a.agy, "#!/absent/interpreter\n", { mode: 0o700 })],
    ["output over the limit", "oversize", 'say(); list(); list("x\\tLabel\\n".repeat(5000));'],
    ["diagnostic over the limit", "oversize", 'list(); say("PRIVATE ".repeat(5000));'],
    ["diagnostic after the progress line", "stderr", 'say(); list(); say("PRIVATE\\x1b[31m\\n");'],
    ["diagnostic alone", "stderr", 'list(); say("PRIVATE\\n");'],
    ["no output", "empty", "say();"],
    ["broken encoding", "malformed", 'say(); list(); list(Buffer.from("extra\\tPRIVATE\\xff\\n", "latin1"));'],
    ["invalid late row", "malformed", 'say(); list(); list("PRIVATE\\n");'],
    ["repeated late row", "malformed", 'say(); list(); list("gemini-4-neon-low\\tPRIVATE\\n");'],
    // Several faults at once: the process comes before its diagnostic, the executable and the data.
    ["exit, diagnostic, change and bad row", "command", 'say(); list(); say("PRIVATE\\n"); list("PRIVATE\\n"); fs.appendFileSync(process.argv[1], " "); process.exit(1);'],
    ["diagnostic, change and bad row", "stderr", 'say(); list(); say("PRIVATE\\n"); list("PRIVATE\\n"); fs.appendFileSync(process.argv[1], " ");'],
    ["change and bad row", "changed", 'say(); list(); list("PRIVATE\\n"); fs.appendFileSync(process.argv[1], " ");'],
    ["thrown failure", "unknown", "", "query-throws"],
    ["failure without a code", "unknown", "", "query-odd"],
    ["no candidate", "availability", a => a.list(offer(additions))],
  ];
  const seen = new Map<string, string>();
  for (const [name, expected, fault, at] of faults) for (const args of [["--dry-run"], [skip, "--headless", "--objective", "PRIVATE"]]) cases.push(async () => {
    const a = arena(), label = `${name} ${args[0]}`;
    const before = () => [readdirSync(a.home), readdirSync(a.local), readdirSync(a.external)];
    const empty = before();
    const control = await a.start(["--dry-run"]);
    assert.deepEqual([control.status, control.stderr], [0, ""], label);
    assert.match(control.stdout, /\nSelected: gemini-4-neon-medium, effort medium\.\n/);
    assert.deepEqual(a.log().map(call => call.args), [["models"]]);
    a.clear();
    if (typeof fault === "string") { if (fault) a.fake(fault); } else fault(a);
    const result = await a.start(args, at ?? "observe");
    assert.deepEqual([result.status, result.stdout], [1, ""], label);
    assert.equal(result.stderr, expected === "availability" ? availabilityMessage : causeMessage(expected), label);
    diagnostic(result.stderr);
    assert.equal(result.stderr.split("run agy models privately").length - 1, expected === "availability" || causeTexts[expected][3] ? 1 : 0, label);
    // Only a query that could start was logged by the fake. No help query, native start, checkout action or file follows.
    const started = !["unavailable", "unknown"].includes(expected) && name !== "missing interpreter" || name === "failure without a code";
    assert.deepEqual(a.log().map(call => call.args), started ? [["models"]] : [], label);
    a.log().forEach(modelsCall);
    assert.deepEqual(before(), empty, label);
    assert.equal(existsSync(join(a.dir, "options")), expected !== "unavailable", label);
    if (expected !== "unavailable") {
      const { env, ...options } = JSON.parse(readFileSync(join(a.dir, "options"), "utf8"));
      assert.deepEqual(env, { HOME: a.home });
      assert.deepEqual(options, { cwd: "/", shell: false, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 32_768 });
    }
    if (at === "query-short") assert.equal(readFileSync(join(a.dir, "seen"), "utf8"), capturedModels, "the full list arrived before the stop");
    seen.set(expected, result.stderr);
  });
  await together(cases);
  assert.deepEqual([...seen.keys()].sort(), [...Object.keys(causeTexts), "availability"].sort());
  assert.equal(new Set(seen.values()).size, 10);
});

test("PAP-511 keeps a timeout apart from its data at every step", { timeout: 60_000 }, t => {
  const { fake, save } = catalog(t), real = childProcess.spawnSync;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  save(capturedModels);
  const results: ReturnType<typeof real>[] = [];
  t.mock.method(childProcess, "spawnSync", ((file: string, args: string[], options: { timeout: number }) => {
    assert.equal(options.timeout, 60_000);
    results.push(real(file, args, { ...options, timeout: 4_000 }));
    return results.at(-1);
  }) as typeof real);
  syncBuiltinESMExports();
  fake('fs.writeSync(2, "Fetching available models...\\n"); fs.writeSync(1, fs.readFileSync(home + "/models")); setTimeout(() => process.exit(0), 10000); return;');
  assert.equal(currentInventory(), "timeout");
  assert.deepEqual(planAgy(["--dry-run"]), { error: causeMessage("timeout").slice(0, -1) });
  assert.match(causeMessage("timeout"), /timed out/);
  assert.deepEqual(results.map(result => [String(result.stdout), (result.error as NodeJS.ErrnoException).code]), [[capturedModels, "ETIMEDOUT"], [capturedModels, "ETIMEDOUT"]]);
  // A missing executable never gets timeout advice.
  process.env.PATH = "/absent";
  assert.equal(currentInventory(), "unavailable");
  const missing = planAgy(["--dry-run"]);
  assert.ok("error" in missing);
  assert.doesNotMatch(missing.error, /time|second/i);
  assert.equal(results.length, 2);
});

test("PAP-511 applies the 32 KiB limit to both streams together", t => {
  const { fake, save } = catalog(t);
  const list = (size: number) => { const last = offer([extra], ""); return capturedModels + last.slice(0, -1) + "x".repeat(size - Buffer.byteLength(capturedModels) - last.length) + "\n"; };
  for (const [said, size, passes] of [["", 32_768, true], ["", 32_769, false], [progress, 32_739, true], [progress, 32_740, false],
    [progress, 32_768, false], [progress, 32_769, false]] as const) {
    assert.equal(Buffer.byteLength(list(size)), size);
    save(list(size));
    fake(`fs.writeSync(2, ${JSON.stringify(said)}); fs.writeSync(1, fs.readFileSync(home + "/models")); return;`);
    const found = currentInventory();
    assert.equal(typeof found === "string" ? found : found.ids.size, passes ? 17 : "oversize", `${said.length} + ${size}`);
  }
  assert.equal(Buffer.byteLength(progress), 29);
});

test("PAP-511 accepts the progress line with and without its line break", t => {
  const { fake, save } = catalog(t);
  save(capturedModels);
  for (const said of ["", "\n", progress.trimEnd(), progress]) {
    fake(`fs.writeSync(2, ${JSON.stringify(said)}); fs.writeSync(1, fs.readFileSync(home + "/models")); return;`);
    const found = currentInventory();
    assert.equal(typeof found === "string" ? found : found.ids.size, 17, JSON.stringify(said));
  }
});

test("PAP-511 keeps every refusal whole and within 2,000 units whatever the input holds", { timeout: 120_000 }, async t => {
  const arena = arenas(t), a = arena();
  // Every fixed text arrives uncut. The formatter itself fills the space it is given and never more.
  for (const cause of Object.keys(causeTexts) as Cause[]) assert.ok(causeMessage(cause).length <= 2000 && !causeMessage(cause).includes("..."));
  const huge = "PRIVATE ".repeat(1000);
  for (const max of [1972, 1973]) assert.equal(formatBoundedFiveFieldDiagnostic({ condition: huge, source: huge, reason: huge, correction: huge, resumeAction: huge }, max).length, max);
  assert.equal("agy session did not start.\n".length + 1972 + 1, 2000);
  const hostile = (size: number) => ("PRIVATE\x1b[31m\nReason: PRIVATE " + "x".repeat(size)).slice(0, size);
  for (const size of [2000, 2001]) {
    assert.equal(hostile(size).length, size);
    for (const args of [["--model", hostile(size)], ["--effort", hostile(size)], ["--team", hostile(size)], ["--objective", hostile(size), "--model=carbon", "--effort=maxx"]]) {
      const { status, stdout, stderr } = await a.start(["--dry-run", ...args]);
      assert.deepEqual([status, stdout], [1, ""]);
      diagnostic(stderr);
    }
    a.fake(`list(${JSON.stringify(hostile(size))}); process.exit(3);`);
    assert.equal((await a.start(["--dry-run", "--objective", hostile(size)])).stderr, causeMessage("command"));
    a.fake(`list(${JSON.stringify(hostile(size))});`);
    assert.equal((await a.start(["--dry-run"])).stderr, causeMessage("malformed"));
    a.fake(`say(${JSON.stringify(hostile(size))});`);
    assert.equal((await a.start(["--dry-run"])).stderr, causeMessage("stderr"));
  }
  assert.equal(a.log().length, 6);
});

test("PAP-511 reports unsupported or unreadable settings before any query", { timeout: 120_000 }, async t => {
  const arena = arenas(t), cases: (() => Promise<void>)[] = [];
  const team = (text: string) => (a: Arena) => writeFileSync(join(a.teams, "analyst.yaml"), text);
  const local = (text: string) => (a: Arena) => writeFileSync(join(a.local, "config.yaml"), text);
  const external = (text: string) => (a: Arena) => writeFileSync(join(a.external, "config.yaml"), text);
  const none = () => {}, moded = (text: string) => team(teamYaml + `default_mode: one\ndeploy_modes:\n  - id: one\n    label: One\n    ${text}\n`);
  for (const [name, prepare, args, source] of [
    ["local Claude default", local("defaults:\n  agy_model: claude-opus-5-5-high\n"), [], "Model settings"],
    ["external Claude default", external("defaults:\n  agy_model: claude-opus-5-5-high\n"), [], "Model settings"],
    ["local effort", local("defaults:\n  agy_reasoning_effort: ultra\n"), [], "Model settings"],
    ["pair policy", local("defaults:\n  require_tracked_pair: sometimes\n"), [], "Model settings"],
    ["settings that are a list", external("- PRIVATE\n"), [], "Model settings"],
    ["broken YAML", external("defaults: [PRIVATE\n"), [], "Model settings"],
    ["team effort", team(teamYaml.replace("xhigh", "ultra")), ["--team=analyst"], "Model settings"],
    ["mode effort", moded("reasoning_effort: ultra"), ["--team=analyst"], "Model settings"],
    ["mode model", moded("agy_model: claude-opus-5-5-high"), ["--team=analyst"], "Model settings"],
    ["effort option", none, ["--effort", "maxx"], "Model settings"],
    ["conflicting literal", none, ["--model=gemini-4-carbon-high", "--effort=low"], "Model settings"],
    ["Claude option", none, ["--model=claude-opus-5-5-high"], "Model settings"],
    // Earlier checks keep their own source, also next to unusable settings.
    ["unknown option", none, ["--PRIVATE", "--effort=maxx"], "Option check"],
    ["unknown team", none, ["--team=absent", "--effort=maxx"], "Team and mode check"],
    ["bad ticket", none, ["--ticket=bad", "--effort=maxx"], "Ticket and session check"],
  ] as const) for (const form of [["--dry-run"], ["--headless", "--objective=PRIVATE"]]) cases.push(async () => {
    const a = arena();
    prepare(a);
    const { status, stdout, stderr } = await a.start([...form, ...args]);
    assert.deepEqual([status, stdout, a.log()], [1, "", []], name);
    diagnostic(stderr);
    if (source === "Model settings") assert.equal(stderr, settingsMessage, name);
    else assert.ok(stderr.includes(`Source: ${source}. `), name);
    assert.deepEqual(readdirSync(a.home), [], name);
  });
  await together(cases);
});

test("PAP-511 asks agy outside the caller's folder and environment", async t => {
  const a = arenas(t)();
  a.fake(`say(); const high = "gemini-4-carbon-high\\tHigh\\n", medium = "gemini-4-carbon-medium\\tMedium\\n";
    list(process.cwd() === "/" && Object.keys(process.env).join() === "HOME" ? medium : high + medium);`);
  const { status, stdout } = await a.start(["--dry-run", "--model=carbon", "--effort=high"]);
  assert.equal(status, 0);
  assert.match(stdout, /\nSelected: gemini-4-carbon-medium, effort medium\.\n/);
});

test("PAP-511 refuses a failed query between two good ones and reads a fresh list afterwards", async t => {
  const a = arenas(t)(), ask = async () => { const { status, stdout, stderr } = await a.start(["--dry-run", "--model=carbon", "--effort=high"]);
    return [status, /^Selected: .*$/m.exec(stdout)?.[0] ?? stderr]; };
  assert.deepEqual(await ask(), [0, "Selected: gemini-4-carbon-high, effort high."]);
  a.fake("say(); list(); process.exitCode = 1;");
  assert.deepEqual(await ask(), [1, causeMessage("command")]);
  a.fake();
  a.list(without("gemini-4-carbon-high"));
  assert.deepEqual(await ask(), [0, "Selected: gemini-4-carbon-medium, effort medium."]);
  assert.equal(a.log().length, 3);
});

test("PAP-511 previews and starts the same selection in every form", { timeout: 240_000 }, async t => {
  const arena = arenas(t), cases: (() => Promise<void>)[] = [];
  const family = ["--model=carbon", "--effort=high"], literal = ["--model=gemini-4-carbon-high"];
  const reversed = capturedModels.slice(0, -1).split("\n").reverse().join("\n") + "\n";
  const noHigh = without("gemini-4-carbon-high"), high = ["gemini-4-carbon-high", "high"], medium = ["gemini-4-carbon-medium", "medium"];
  const none = () => {};
  // What to ask, and by hand: the requested name and level, then the selected ID and level, or nothing when PA must refuse.
  for (const [name, models, request, requested, level, selected, prepare = none] of [
    ["17 rows", offer(baseline), family, "carbon", "high", high], ["23 rows", capturedModels, family, "carbon", "high", high],
    ["24 rows", capturedModels + offer([extra]), family, "carbon", "high", high], ["reordered", reversed, family, "carbon", "high", high],
    ["reduced", noHigh, family, "carbon", "high", medium], ["unsupported only", offer(additions), family, "carbon", "high", undefined],
    ["reduced, exact", noHigh, literal, "gemini-4-carbon-high", "high", undefined], ["23 rows, exact", capturedModels, literal, "gemini-4-carbon-high", "high", high],
    ["23 rows, skip", capturedModels, [...family, skip], "carbon", "high", high], ["reduced, skip", noHigh, [...family, skip], "carbon", "high", medium],
    ["unsupported only, skip", offer(additions), [...family, skip], "carbon", "high", undefined],
    ["no settings", capturedModels, [], "neon", "medium", ["gemini-4-neon-medium", "medium"]],
    ["team", noHigh, ["--team=analyst", "--model=gemini-4-carbon"], "gemini-4-carbon", "xhigh", medium],
    ["mode", without("gemini-4-neon-high"), ["--team=builder", "--mode=manager", "--ticket=PAP-464"], "neon", "high", ["gemini-4-neon-medium", "medium"],
      (a: Arena) => writeFileSync(join(a.teams, "builder.yaml"), builder)],
    ["external settings", capturedModels, [], "helium", "max", ["gemini-helium-xhigh", "xhigh"],
      (a: Arena) => writeFileSync(join(a.external, "config.yaml"), "defaults:\n  agy_model: helium\n  agy_reasoning_effort: max\n")],
    ["local over external settings", capturedModels, [], "hydrogen", "low", ["gemini-4-hydrogen-low", "low"], (a: Arena) => {
      writeFileSync(join(a.external, "config.yaml"), "defaults:\n  agy_model: helium\n  agy_reasoning_effort: max\n");
      writeFileSync(join(a.local, "config.yaml"), "defaults:\n  agy_model: hydrogen\n  agy_reasoning_effort: low\n");
    }],
  ] as const) for (const [form, options] of Object.entries(forms)) cases.push(async () => {
    const a = arena(models), label = `${name}, ${form}`, skips = request.some(arg => arg === skip), team = request.some(arg => arg.startsWith("--team"));
    prepare(a);
    const before = [readdirSync(a.home), readdirSync(a.local), readdirSync(a.external)];
    const untouched = () => {
      assert.deepEqual([readdirSync(a.home), readdirSync(a.local), readdirSync(a.external)], before, label);
      assert.ok(a.log().every(call => call.args[0] === "models" || call.args[0] === "--help"), label);
    };
    const { status, stdout, stderr } = await a.start([...options, ...request]);
    const queries = [["models"], ...(skips && selected ? [["--help"]] : [])];
    a.log().slice(0, 1).forEach(modelsCall);
    if (!selected) {
      assert.deepEqual([status, stdout, stderr], [1, "", availabilityMessage], label);
      assert.deepEqual(a.log().map(call => call.args), queries, label);
      return untouched();
    }
    assert.equal(status, 0, `${label}: ${stderr}`);
    const [id, applied] = selected, flag = form === "headless" ? "-p" : "-i", lowered = level !== applied;
    const head = ["--model", id, ...(skips ? [skip, "--no-server"] : []), flag];
    if (form === "dry-run") {
      assert.equal(stderr, "", label);
      assert.deepEqual(stdout.split("\n").filter(line => /^(Requested|Selected|Proposed command|The requested level)/.test(line)), [
        `Requested: ${requested}, effort ${level}.`, `Selected: ${id}, effort ${applied}.`,
        ...(lowered ? ["The requested level is unavailable. Preview uses the highest lower level in this family. Check the selection before relying on it."] : []),
        `Proposed command: agy ${head.join(" ")} <private prompt>`,
      ], label);
      assert.deepEqual(a.log().map(call => call.args), queries, label);
      return untouched();
    }
    const [deployment, ...others] = a.ids();
    assert.deepEqual(others, [], label);
    const row = await a.settled(deployment);
    assert.deepEqual([row.status, row.models], ["partial", { agy: id }], label);
    assert.deepEqual(a.events(deployment).map(event => event.event), ["started", "pid", "completed"], label);
    const file = join(a.folder(deployment), "primer.md"), primer = readFileSync(file, "utf8");
    // Preparation asks git about the checkout between the last query and the one native start.
    const calls = a.log().filter(call => call.args[0] !== "git");
    assert.deepEqual(calls.map(call => call.args), [...queries, [...head, team
      ? `Read the PA primer at ${JSON.stringify(file)} first. Follow its instructions and begin the assigned work.` : primer]], label);
    const line = `Requested: ${requested}, effort ${level}. Selected: ${id}, effort ${applied}.`;
    const notice = "The requested level is unavailable. PA selected the highest lower level in the same family.";
    for (const text of [stderr, primer, calls.at(-1)!.seen]) {
      assert.deepEqual(text.split("\n").filter(part => part.startsWith("Requested:") || part.startsWith("The requested level")), [line, ...(lowered ? [notice] : [])], label);
      assert.doesNotMatch(text, /claude|future|orchestrator|\x1b/i);
    }
  });
  await together(cases);
});

test("PAP-511 leaves exactly what a stopped launcher had saved and never repeats it", { timeout: 120_000 }, async t => {
  const arena = arenas(t), cases: (() => Promise<void>)[] = [];
  const end = (id: string): RegistryEvent => ({ deployment_id: id, team: queryDeploymentStatus(id)!.team, event: "crashed", timestamp: "2027-01-02T00:00:00.000Z", exit_code: 5, error: "other owner" });
  for (const form of ["foreground", "headless"] as const) for (const [at, ends] of [
    ["stop-folder", false], ["stop-primer", false], ["reply-stop", true], ["reply-lost", true], ["reply-stop", false], ["reply-lost", false],
  ] as const) cases.push(async () => {
    const a = arena(noHighList), label = `${form} ${at} ${ends}`;
    const { status, signal, stdout, stderr } = await a.start([...forms[form], "--model=carbon", "--effort=high"], at);
    assert.deepEqual([status, signal, stdout], at === "reply-lost" ? [1, null, ""] : [null, "SIGKILL", ""], label);
    assert.deepEqual(a.native(), [], label);
    if (at === "stop-folder") {
      assert.ok(!existsSync(a.usage) && !existsSync(join(a.home, "registry.db")), label);
      return;
    }
    const [id, ...others] = a.ids();
    assert.deepEqual(others, [], label);
    const files = () => readdirSync(a.folder(id)).map(name => [name, readFileSync(join(a.folder(id), name), "utf8")]);
    const saved = files();
    assert.deepEqual(saved.map(([name]) => name), ["primer.md"], label);
    assert.ok(saved[0][1].includes("Selected: gemini-4-carbon-medium, effort medium."));
    const registered = at.startsWith("reply-");
    const kept = a.events(id);
    assert.deepEqual(kept.map(event => event.event), registered ? ["started"] : [], label);
    if (!registered) return;
    assert.equal(a.registry(() => queryDeploymentStatus(id))?.models?.agy, "gemini-4-carbon-medium", label);
    if (at === "reply-lost") assert.match(stderr, new RegExp(`agy session did not start\\.\\nCondition: PA did not start a native session for ${id}\\. [\\s\\S]*could not reserve the private files or confirm registration`));
    if (!ends) {
      // No command takes up a saved record. By its functions it still holds its one start, and never a second.
      assert.equal(await replay(a, id, form), 0, label);
      await a.settled(id);
      assert.equal(await replay(a, id, form), 1, label);
      assert.equal(a.native().length, 1, label);
      assert.deepEqual([a.events(id)[0], a.events(id).map(event => event.event)], [kept[0], ["started", "pid", "completed"]], label);
      assert.equal(readFileSync(join(a.folder(id), "primer.md"), "utf8"), saved[0][1], label);
      return;
    }
    // Another owner ends the record. Neither route then starts, settles or rewrites it, however often it is asked.
    a.registry(() => appendRegistryEvent(end(id)));
    const ended = a.events(id);
    assert.deepEqual(ended.slice(0, 1), kept, label);
    assert.deepEqual(ended.slice(1).map(event => [event.event, event.error]), [["crashed", "other owner"]], label);
    for (const again of [1, 2]) {
      assert.equal(await replay(a, id, form), 1, `${label} ${again}`);
      assert.deepEqual([a.events(id), files(), a.native()], [ended, saved, []], `${label} ${again}`);
    }
  });
  await together(cases);
});
const noHighList = without("gemini-4-carbon-high");

/** A second attempt on a saved record, by the same functions in a separate process. */
function replay(a: Arena, id: string, form: "foreground" | "headless"): Promise<number | null> {
  const built = new URL("../../dist/deploy/", import.meta.url), ready = existsSync(new URL("agy-tracking.js", built));
  const from = (name: string) => JSON.stringify(ready ? new URL(name + ".js", built).href : new URL(`../deploy/${name}.ts`, import.meta.url).href);
  const row = a.registry(() => queryDeploymentStatus(id))!;
  const launch = { id, model: row.models!.agy, team: row.team, mode: row.mode, hasTeam: false, skipPermissions: false };
  const code = `import { runForeground, detach } from ${from("agy-tracking")}; import { bindTrackedExecutable } from ${from("tracked-effort")};
    const launch = { ...${JSON.stringify(launch)}, executable: bindTrackedExecutable("agy", "/", process.env, true) };
    process.exitCode = await ${form === "headless" ? 'detach(launch, "/private/headless.log")' : "runForeground(launch)"};`;
  // A file, because a background worker inherits the options of this process and could not run inline code.
  const file = join(a.dir, "replay.mjs");
  writeFileSync(file, code);
  const child = spawn(process.execPath, [...(ready ? [] : ["--import", import.meta.resolve("tsx")]), file], { cwd: a.dir, env: a.env, stdio: "ignore" });
  return new Promise(done => child.once("close", done));
}

test("PAP-511 stops at a changed executable or an ended run, and shows what a later change does", { timeout: 120_000 }, async t => {
  const arena = arenas(t), cases: (() => Promise<void>)[] = [], observed: string[] = [];
  const end = (id: string): RegistryEvent => ({ deployment_id: id, team: queryDeploymentStatus(id)!.team, event: "crashed", timestamp: "2027-01-02T00:00:00.000Z", exit_code: 5, error: "other owner" });
  // The two last observations are not a lock. A change after them can still meet the one native start.
  for (const form of ["foreground", "headless"] as const) for (const [at, fault, children, order, names] of [
    // This read follows the refusal. PA confirms that the run is still its own before it records the crash.
    ["before-bind", "change", 0, ["claim", "bind", "read"], ["started", "crashed"]],
    ["after-bind", "change", 1, ["claim", "bind", "read", "spawn"], ["started", "pid", "completed"]],
    ["before-read", "end", 0, ["claim", "bind", "read"], ["started", "crashed"]],
    ["after-read", "end", 1, ["claim", "bind", "read", "spawn"], ["started", "crashed", "pid"]],
  ] as const) cases.push(async () => {
    const a = arena(noHighList), label = `${form} ${at}`;
    const running = a.start([...forms[form], "--model=carbon", "--effort=high"], at);
    await a.until(() => existsSync(join(a.dir, "held")), "pause " + label);
    const [id] = a.ids();
    assert.deepEqual(a.native(), [], label);
    if (fault === "change") appendFileSync(a.agy, "\n"); else a.registry(() => appendRegistryEvent(end(id)));
    writeFileSync(join(a.dir, "go"), "");
    const { status, stdout, stderr } = await running;
    if (children) await a.until(() => a.native().length > 0, "native start " + label);
    await a.until(() => a.events(id).length >= names.length, "records " + label);
    const late = at === "after-read" && form === "headless"
      ? await a.until(() => { const text = readFileSync(join(a.folder(id), "headless.log"), "utf8"); return text.includes("uncertain") && text; }, "late notice") : "";
    const events = a.events(id);
    assert.equal(a.native().length, children, label);
    assert.deepEqual(events.map(event => event.event), names, label);
    assert.deepEqual(readFileSync(join(a.dir, "trace"), "utf8").trim().split("\n"), order, label);
    assert.ok(existsSync(join(a.folder(id), "agy-spawning")), label);
    if (fault === "end") assert.deepEqual([events[1].error, events[1].exit_code], ["other owner", 5], "the other owner's end stays");
    assert.ok(stderr.includes("The requested level is unavailable. PA selected the highest lower level in the same family."), label);
    const notice = stdout + stderr + late;
    if (at === "before-bind") assert.match(notice, /^agy session did not start\.$[\s\S]*The agy executable changed after PA checked it\. PA recorded the failure/m);
    if (at === "before-read") assert.match(notice, /^agy tracking state is uncertain\.$[\s\S]*could not confirm the launch/m);
    if (at === "after-bind") assert.match(notice, form === "headless" ? /^Started agy tracking in the background/m : /^Started agy tracking[\s\S]*partial outcome/m);
    if (at === "after-read") assert.match(notice, /^Started agy tracking[\s\S]*^agy tracking state is uncertain\.$[\s\S]*could not confirm the final record/m);
    if (!children) assert.doesNotMatch(notice, /Started agy/);
    assert.equal(status, { "before-bind": [127, 1], "after-bind": [0, 0], "before-read": [1, 1], "after-read": [1, 0] }[at][form === "headless" ? 1 : 0], label);
    observed.push(`${form} | ${fault} | ${at} | expected ${children} | actual ${a.native().length} | ${events.map(event => event.event).join(",")} | exit ${status}`);
  });
  await together(cases);
  for (const row of observed.sort()) t.diagnostic(row);
});

test("PAP-511 help names only supported choices and asks agy nothing", async t => {
  const a = arenas(t)();
  for (const args of [["--help"], ["-h"], ["help"]]) {
    const { status, stdout, stderr } = await a.start(args);
    assert.deepEqual([status, stderr, a.log()], [0, "", []]);
    assert.match(stdout, /neon \(default\), carbon, hydrogen, helium or a supported exact variant:\s+gemini-4-neon-LEVEL, gemini-4-carbon-LEVEL, gemini-4-hydrogen-LEVEL\s+or gemini-helium-LEVEL\./);
    assert.ok(stdout.replace(/\s+/g, " ").includes("With authorized access to the same working installation, run agy models privately to inspect listed IDs. " +
      "PA selects only supported variants of the four supported families. A separate query can differ."));
    assert.doesNotMatch(stdout, /claude|orchestrator/i);
  }
  assert.deepEqual(readdirSync(a.home), []);
});
