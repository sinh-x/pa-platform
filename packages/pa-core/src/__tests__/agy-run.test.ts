import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { selectRun } from "../cli/launcher.js";
import { planAgy } from "../deploy/agy-run.js";
import { agyIntent, selectAgyModel } from "../deploy/agy-model.js";
import { parseInventory } from "../deploy/agy-inventory.js";
import type { DeclarationOwner } from "../deploy/agy-options.js";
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

test("built launcher, isolated metadata and declaration owner preserve privacy and refuse unqualified starts", t => {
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
  assert.match(run(["--dry-run"]), /inventory/);
  fake(success);
  assert.match(run(["--help"], true), /--result answer-only[\s\S]+--result-ref[\s\S]+No result declared/);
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
      const message = run([...mode, "--objective", "PRIVATE", ...result]);
      assert.match(message, result.length ? /Result: answer only/ : /No result declared/);
      assert.match(message, /starts are disabled/);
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
