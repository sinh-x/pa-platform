import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, statSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runCoreCommand } from "../cli/core-command.js";
import { closeDb } from "../registry/db.js";
import { getDeploymentEvents, getDeploymentsByTicketId, queryDeploymentStatus } from "../registry/index.js";
import { selectRun } from "../cli/launcher.js";
import { planAgy } from "../deploy/agy-run.js";
import { agyIntent, selectAgyModel } from "../deploy/agy-model.js";
import { fileDigest, plan as planAssignment } from "../deploy/agy-assignment.js";
import { parseInventory } from "../deploy/agy-inventory.js";
import { parseAgyOptions, type DeclarationOwner } from "../deploy/agy-options.js";
import { agyArgv, checkSkipSupport, readDeclarations } from "../deploy/agy-permissions.js";
import { bindTrackedExecutable } from "../deploy/tracked-effort.js";
import { parseTeamYamlContent } from "../yaml-parser.js";

const rows = ["gemini-pro-orchestrator", "gemini-pro-orchestrator-neon",
  ...["4-neon", "4-carbon", "4-hydrogen", "helium"].flatMap(family =>
    ["low", "medium", "high", "xhigh"].filter(level => family !== "4-carbon" || level !== "xhigh")
      .map(level => `gemini-${family}-${level}`))];
const listing = rows.map(id => id + "\tDisplay name\n").join("");
const plain = { local: {}, external: {} };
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
  assert.ok(text.length <= 2000 && text.startsWith("agy session did not start.\n"), text);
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
  assert.match(run(["--dry-run"]), /Model inventory[\s\S]+within 60 seconds[\s\S]+Run agy models/);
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
  for (const body of ['console.log("PRIVATE")', 'process.exit(1)', success + 'console.error("PRIVATE")',
    success + 'fs.appendFileSync(process.argv[1], " ");', 'process.stdout.write("x".repeat(40000))']) {
    fake(body);
    assert.match(run(["--dry-run"]), /inventory/);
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
    ["undashed note", nativeHelp + "  Dangerously-Skip-Permissions is ignored\n", ""],
    ["control character", nativeHelp.replace("List available", "List \x1b[31mavailable"), ""], ["carriage return", nativeHelp.replaceAll("\n", "\r\n"), ""],
  ] as const) assert.equal(readDeclarations(stdout, stderr), "layout", name);
  for (const [name, help, missing] of [
    ["skip absent", nativeHelp.replace(skipRow, ""), [skip]], ["server absent", nativeHelp.replace(serverRow, ""), ["--no-server"]],
    ["both absent", nativeHelp.replace(skipRow + serverRow, ""), [skip, "--no-server"]],
    ["lookalike option", nativeHelp.replace("--no-server ", "--no-server-cache "), ["--no-server"]],
    ["longer description", nativeHelp.replace("a shared server\n", "a shared server (deprecated)\n"), ["--no-server"]],
    ["changed description", nativeHelp.replace("Auto-approve all", "Auto-approve some"), [skip]],
    ["changed spacing", nativeHelp.replace("--no-server  ", "--no-server "), ["--no-server"]],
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
  const pad = (total: number) => `fs.writeSync(2, help + "  x " + "y".repeat(${total} - help.length - 5) + "\\n");`;
  assert.equal(check(pad(65_536)), "supported");
  assert.equal(check(pad(65_537)), "failed");
  // Each stream is within the limit. Together they are not.
  assert.equal(check(`fs.writeSync(1, " ".repeat(40000)); ${pad(25_536)}`), "supported");
  assert.equal(check(`fs.writeSync(1, " ".repeat(40000)); ${pad(25_537)}`), "failed");
  assert.equal(check("fs.writeSync(2, help); fs.writeSync(2, Buffer.from([0x20, 0x20, 0xff, 0x0a]));"), "failed");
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
    assert.doesNotMatch(result.stderr, /only available in preview/);
    assert.deepEqual(result.calls, [], args.join(" "));
  });
  for (const args of [[skip], [skip, ...objective], [...objective, "--headless", skip], [skip, "--tracking-only"], [skip, "--headless", "--team", "analyst"]]) {
    cases.push(async () => {
      const result = await run(args);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      diagnostic(result.stderr);
      assert.match(result.stderr, /only available in preview[\s\S]*Use --dry-run/);
      assert.deepEqual(result.calls, []);
    });
  }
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
    assert.match(help.stdout, /Only available in preview:[\s\S]*--dangerously-skip-permissions\n[\s\S]*interactive or headless[\s\S]*Without this option nothing changes[\s\S]*not a sandbox[\s\S]*PA does not check isolation/);
  });
  const reasons = new Set<string>();
  const faults: [string, RegExp][] = [
    ["setInterval(() => {}, 1000);", /within five seconds/],
    ['console.error("PRIVATE"); process.exit(3);', /query failed/],
    [say("PRIVATE\n" + nativeHelp), /does not recognise the layout/],
    [say(nativeHelp.replace("--no-server ", "--no-server-cache ")), /does not list --no-server in the form/],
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
  assert.equal(reasons.size, faults.length);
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

test("agy tracking registers one private native run in each mode and settles only on exit", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agy-tracking-"));
  const original = process.env;
  const home = join(dir, "home");
  const usage = join(home, "usage");
  const release = join(dir, "release");
  const calls = join(dir, "calls");
  const binary = join(dir, "agy");
  const objective = "PRIVATE objective\nReason: secret; $(touch absent)";
  let runningPid: number | undefined;
  t.after(() => {
    if (runningPid) { try { process.kill(runningPid, "SIGKILL"); } catch { /* Already stopped. */ } }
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
  runningPid = active.pid;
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
  runningPid = undefined;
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
