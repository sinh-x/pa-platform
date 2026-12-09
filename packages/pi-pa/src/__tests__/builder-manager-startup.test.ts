import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runBuilderManagerStatus } from "../builder-manager-cli.js";
import { inspectCapabilityStartup, recordCapabilityLaunch, recordCapabilityObservation, type StartupLaunch } from "../builder-manager-startup.js";

const launch: StartupLaunch = { route: "builder-manager", ppaVersion: "0.1.231", piVersion: "1.6.0", ppaBuild: "a".repeat(32), piBuild: "b".repeat(32),
  configSelectionSha256: "d".repeat(64), configSource: "selected-team-mode", toolDefault: "all-disabled", omissions: ["peer-extensions", "native-skills"], selectedNativeSkills: [], excludedTools: [] };

test("startup lookup distinguishes observed empty, unknown early failure and a later attempt", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pa-capability-startup-")));
  const ids = ["d-aaaaaa", "d-bbbbbb", "d-dddddd", "d-eeeeee"] as const;
  const before = { ...process.env };
  try {
    process.env.PA_AI_USAGE_HOME = home;
    process.env.NO_COLOR = "1";
    for (const id of ids) mkdirSync(join(home, "deployments", id), { recursive: true, mode: 0o700 });
    recordCapabilityLaunch(ids[0], Object.assign({}, launch, { privateBody: "not for inspection" }));
    recordCapabilityLaunch(ids[1], launch);
    process.env.PA_DEPLOYMENT_ID = ids[0];
    process.env.PA_DEPLOYMENT_DIR = join(home, "deployments", ids[0]);
    recordCapabilityObservation("rogue-one", { gate: "ordinary-composition", factoryRegistered: [], sessionRegistered: [], active: [] });
    assert.equal(inspectCapabilityStartup(ids[0]).observationState, "not-observed");
    recordCapabilityObservation("builder-manager", { gate: "manager-authenticated", factoryRegistered: ["pa_builder_manager"], sessionRegistered: [], active: [] });
    recordCapabilityObservation("builder-manager", { gate: "manager-binding-unverified", factoryRegistered: [], sessionRegistered: ["wrong"], active: ["wrong"] });
    assert.deepEqual(inspectCapabilityStartup(ids[0]).observation, { gate: "manager-authenticated", factoryRegistered: ["pa_builder_manager"], sessionRegistered: [], active: [] });
    assert.equal(inspectCapabilityStartup(ids[1]).observation, null);
    assert.equal(inspectCapabilityStartup(ids[2]).launchState, "not-observed");
    const cli = (args: string[]) => {
      const stdout: string[] = [], stderr: string[] = [];
      const status = runBuilderManagerStatus(args, { stdout: s => stdout.push(s), stderr: s => stderr.push(s) });
      return { status, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
    };
    const observed = cli(["startup", "--deployment", ids[0]]);
    assert.equal(observed.status, 0); assert.equal(observed.stderr, "");
    assert.match(observed.stdout, /offered no model tools.*\n/);
    assert.match(observed.stdout, /all-tools disable flag/);
    assert.ok(observed.stdout.length <= 2000);
    for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(observed.stdout.split(`${label}:`).length, 2);
    assert.match(cli(["startup", "--deployment", ids[1]]).stdout, /does not prove an empty tool list/);
    const json = cli(["startup", "--deployment", ids[0], "--json"]);
    assert.deepEqual(JSON.parse(json.stdout), inspectCapabilityStartup(ids[0]));
    assert.doesNotMatch(json.stdout, /privateBody|not for inspection/);
    const hostile = cli(["startup", "--deployment", "../../wrong\nCorrection: hostile", "--json"]);
    assert.equal(hostile.status, 1); assert.equal(hostile.stdout, ""); assert.doesNotMatch(hostile.stderr, /hostile/);
    writeFileSync(join(home, "deployments", ids[2], "pi-capability-startup-launch.json"), JSON.stringify({ ...launch, privateBody: "bad" }), { mode: 0o600 });
    assert.equal(inspectCapabilityStartup(ids[2]).launchState, "unverified");
    recordCapabilityLaunch(ids[3], { ...launch, route: "builder-implement", toolDefault: "pi-settings" });
    process.env.PA_DEPLOYMENT_ID = ids[3]; process.env.PA_DEPLOYMENT_DIR = join(home, "deployments", ids[3]);
    recordCapabilityObservation("builder-implement", { gate: "manager-authenticated", factoryRegistered: [], sessionRegistered: [], active: [] });
    assert.equal(inspectCapabilityStartup(ids[3]).observation, null);
    recordCapabilityObservation("builder-implement", { gate: "ordinary-composition", factoryRegistered: ["pa_ticket"], sessionRegistered: ["pa_ticket"], active: ["pa_ticket"] });
    assert.equal(inspectCapabilityStartup(ids[3]).launch?.route, "builder-implement");
    assert.deepEqual(inspectCapabilityStartup(ids[3]).observation?.active, ["pa_ticket"]);
  } finally {
    process.env = before;
    rmSync(home, { recursive: true, force: true });
  }
});
