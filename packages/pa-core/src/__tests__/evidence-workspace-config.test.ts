import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeRepoConfig } from "../config.js";
import { parseWorkspaceConfig, WorkspaceConfigError } from "../evidence-workspace-config.js";

const tracked = `evidence_workspaces:
  shared: { locator: team/shared }
  distinct: { locator: team/distinct }
repos:
  alpha: { path: /synthetic/alpha, evidenceWorkspace: shared }
  beta: { path: /synthetic/beta, evidenceWorkspace: shared }
  gamma: { path: /synthetic/gamma, evidenceWorkspace: distinct }
  delta: { path: /synthetic/delta }
`;
const local = "evidence_workspace_root: /synthetic/private\n";
const effective = Object.fromEntries(["alpha", "beta", "gamma", "delta"].map(key => [key, { path: `/synthetic/${key}` }]));
const bytes = (text: string | null) => text === null ? null : Buffer.from(text);
function parse(central: string | null, operator: string | null, repos = effective) {
  return parseWorkspaceConfig(bytes(central), bytes(operator), repos);
}

test("four repositories: share by ID, distinct assignment, unassigned, local-only root", () => {
  const config = parse(tracked, local);
  assert.equal(config.root, "/synthetic/private");
  assert.deepEqual([...config.workspaces], [["shared", "team/shared"], ["distinct", "team/distinct"]]);
  assert.deepEqual([...config.assignments].map(([key, a]) => [key, a.id]), [["alpha", "shared"], ["beta", "shared"], ["gamma", "distinct"]]);
  assert.equal(parse(tracked, null).root, undefined);
  assert.equal(parse("repos: { delta: { path: /synthetic/delta } }", null).assignments.size, 0);
  assert.deepEqual(normalizeRepoConfig({ path: "/synthetic/alpha", evidenceWorkspace: "shared", description: "example" }), { path: "/synthetic/alpha", description: "example" });
});

test("strict source, YAML and locator grammar; no arbitrary exception text", () => {
  const invalid = (central: string, operator = local) => assert.throws(() => parse(central, operator), { name: "Error", message: "configuration" });
  invalid(tracked, local + "evidence_workspace_root: /synthetic/other\n");
  invalid(tracked + local);
  invalid(tracked, local + "evidence_workspaces: {}\n");
  invalid(tracked, local + "repos: { alpha: { evidenceWorkspace: shared } }\n");
  invalid(tracked, local + "<<: { evidence_workspaces: {} }\n");
  invalid(tracked, "evidence_workspace_root: ~\n");
  invalid(tracked, "evidence_workspace_root: /synthetic/../private\n");
  invalid(tracked.replace("  distinct:", "  shared:"));
  invalid(tracked.replace("evidenceWorkspace: distinct", "evidenceWorkspace: unknown"));
  for (const locator of ["/absolute", "../escape", "double//slash", "a/.git", "a/./b", "a\\b", "a/%2e%2e", "trail.", ""]) {
    invalid(tracked.replace("team/shared", JSON.stringify(locator)));
  }
});

test("effective registry identity must be exact even with a local repository override", () => {
  for (const repos of [{ ...effective, beta: { path: "/synthetic/other" } }, { ...effective, beta: effective.alpha! }, { alpha: effective.alpha! }]) {
    assert.throws(() => parse(tracked, local, repos), (error) => error instanceof WorkspaceConfigError && error.reason === "registry-mismatch");
  }
  assert.equal(parse(tracked, local + "repos: { alpha: { path: /synthetic/alpha } }\n").assignments.get("alpha")?.id, "shared");
});
