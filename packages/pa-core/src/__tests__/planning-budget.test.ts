import assert from "node:assert/strict";
import test from "node:test";
import { deployControlRoutes } from "../agent-api/routes/deploy-control.js";
import { parseDeployArgs } from "../cli/commands/deploy.js";
import { parseEvaluateArgs } from "../cli/commands/evaluate.js";
import { nativeStartAuthoritySeconds } from "../deploy/execution-restart.js";
import { parseDeployPlanningSeconds, resolveDeployPlanningBudget } from "../deploy/planning-budget.js";
import { parseTeamYamlContent } from "../yaml-parser.js";

const team = parseTeamYamlContent(`name: example\ntimeout: 10800\ndeploy_modes:\n  - { id: long, timeout: 86400 }\n`);
const mode = team.deploy_modes![0]!;
const env = { PA_MAX_RUNTIME: "7200" };

test("planning resolution selects explicit, then mode, team, inherited environment and default", () => {
  assert.deepEqual(resolveDeployPlanningBudget({ timeout: 1, mode, team, env }), { seconds: 1, source: "request" });
  assert.deepEqual(resolveDeployPlanningBudget({ mode, team, env }), { seconds: 86400, source: "mode" });
  assert.deepEqual(resolveDeployPlanningBudget({ team, env }), { seconds: 10800, source: "team" });
  assert.deepEqual(resolveDeployPlanningBudget({ env }), { seconds: 7200, source: "environment" });
  assert.deepEqual(resolveDeployPlanningBudget({ env: {} }), { seconds: 3600, source: "default" });
  assert.deepEqual(resolveDeployPlanningBudget({ timeout: Number.MAX_SAFE_INTEGER, mode, team, env }), { seconds: Number.MAX_SAFE_INTEGER, source: "request" });
});

test("only the winning budget is validated; malformed present values do not fall through", () => {
  assert.deepEqual(resolveDeployPlanningBudget({ timeout: 0, mode, team, env }), { invalid: "request" });
  assert.deepEqual(resolveDeployPlanningBudget({ mode: { timeout: NaN }, team, env }), { invalid: "mode" });
  assert.deepEqual(resolveDeployPlanningBudget({ team: { timeout: Infinity }, env }), { invalid: "team" });
  for (const value of ["", " ", "-1", "1.00000000000000001", "9007199254740992", "Infinity", "0x50", "60\n"]) {
    const invalidEnv = { PA_MAX_RUNTIME: value };
    assert.deepEqual(resolveDeployPlanningBudget({ env: invalidEnv }), { invalid: "environment" });
    assert.deepEqual(resolveDeployPlanningBudget({ mode, env: invalidEnv }), { seconds: 86400, source: "mode" });
  }
});

test("decimal budget parsing checks exact whole seconds before numeric conversion", () => {
  for (const [text, seconds] of [["1", 1], ["86400", 86400], ["9007199254740991", Number.MAX_SAFE_INTEGER], [".864e5", 86400], ["1000e-3", 1], ["1.00000", 1]] as const) {
    assert.equal(parseDeployPlanningSeconds(text), seconds);
  }
  for (const text of ["0", "-1", "9007199254740990.9", "9007199254740992", "1e99999999999999999999999", "6.00000000000000001e1", "NaN", "60junk"]) {
    assert.ok(Number.isNaN(parseDeployPlanningSeconds(text)), text);
  }
});

test("YAML budget validation preserves invalid winners (including aliased rounded scalars)", () => {
  const rounded = parseTeamYamlContent(`name: example\ntimeout: &rounded 60.000000000000000001\ndeploy_modes:\n  - { id: alias, timeout: *rounded }\n  - { id: exact, timeout: 8.640_0e4 }\n  - { id: invalid, timeout: null }\n`);
  const [alias, exact, invalid] = rounded.deploy_modes!;
  assert.deepEqual(resolveDeployPlanningBudget({ team: rounded, mode: alias, env }), { invalid: "mode" });
  assert.deepEqual(resolveDeployPlanningBudget({ team: rounded, mode: invalid, env }), { invalid: "mode" });
  assert.deepEqual(resolveDeployPlanningBudget({ team: rounded, env }), { invalid: "team" });
  assert.deepEqual(resolveDeployPlanningBudget({ team: rounded, mode: exact, env }), { seconds: 86400, source: "mode" });
  assert.deepEqual(resolveDeployPlanningBudget({ team: rounded, timeout: 1, mode: alias, env }), { seconds: 1, source: "request" });
});

test("deploy, evaluate and Agent API reject fractional input that would round to an integer", async () => {
  const fractional = "60.000000000000000001";
  const deploy = parseDeployArgs(["example", "--timeout", fractional]);
  assert.ok("fields" in deploy && Number.isNaN(deploy.fields.timeout));
  assert.ok("error" in parseEvaluateArgs(["d-123abc", "--timeout", fractional]));
  const app = deployControlRoutes();
  const result = await app.request("/api/deploy", { method: "POST", body: `{"team":"example","time\\u006fut":${fractional}}` });
  assert.equal(result.status, 400);
  assert.equal((await result.json()).code, "BAD_REQUEST");
  const accepted = parseEvaluateArgs(["d-123abc", "--timeout", "9007199254740991"]);
  assert.ok("action" in accepted && accepted.action === "launch");
  assert.equal(accepted.request.timeout, Number.MAX_SAFE_INTEGER);
});

test("finite start binding supports historical rows but cannot use a new invalid authority value or oversized planning input", () => {
  assert.equal(nativeStartAuthoritySeconds({ effective_timeout_seconds: 7200 }), 7200);
  for (const planning of [86400, Number.MAX_SAFE_INTEGER]) {
    assert.equal(nativeStartAuthoritySeconds({ effective_timeout_seconds: planning, authority_timeout_seconds: 1800 }), 1800);
    assert.throws(() => nativeStartAuthoritySeconds({ effective_timeout_seconds: planning }));
  }
  assert.throws(() => nativeStartAuthoritySeconds({ effective_timeout_seconds: 1800, authority_timeout_seconds: NaN }));
  assert.throws(() => nativeStartAuthoritySeconds({ effective_timeout_seconds: 1800, authority_timeout_seconds: 86400 }));
});
