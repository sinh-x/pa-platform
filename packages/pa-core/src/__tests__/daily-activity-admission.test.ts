import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { admitDeployment, admitFields, admitRepositories, admitTicket, type Admission } from "../daily-activity/admission.js";
import { ActivityBudget } from "../daily-activity/budget.js";
import { loadSensitivePatterns } from "../sensitive-patterns.js";
import { activityFixture } from "./daily-activity-fixture.js";

const admit = () => admitRepositories(new ActivityBudget());
const run = (repo_root: string | null, worktree_root: string | null = null, repo: string | null = worktree_root) => ({ repo_root, worktree_root, repo });
const names = (admission: Admission) => admission.repositories.map(({ key, aliases }) => ({ key, aliases }));

/** Two projects, a symlink alias to the first, and a linked worktree of it. */
function projects(t: TestContext) {
  const fixture = activityFixture(t);
  const alpha = fixture.repository("alpha"), beta = fixture.repository("beta");
  const alias = join(fixture.root, "alpha-link"), worktree = join(fixture.root, "slots", "alpha-1");
  symlinkSync(alpha, alias);
  fixture.git(alpha, "worktree", "add", "-q", "-b", "feature/AL-1-work", worktree);
  const all = { alpha: { path: alpha, prefix: "AL" }, "alpha-old": { path: alias, prefix: "AL" }, beta: { path: beta, prefix: "BE" } };
  fixture.register(all);
  return { ...fixture, alpha, beta, alias, worktree, all };
}

test("a repository, its alias and its worktree are one project", t => {
  const { alpha, alias, worktree } = projects(t);
  const admission = admit();
  assert.deepEqual(names(admission), [{ key: "alpha", aliases: ["alpha-old"] }, { key: "beta", aliases: [] }]);
  assert.deepEqual(admission.reasons, []);
  for (const row of [run(alpha), run(alpha, worktree), run(alias), run(null, null, alpha)]) assert.equal(admitDeployment(admission, row), "alpha");
  assert.equal(admitTicket(admission, { id: "AL-1", project: "alpha-old" }), "alpha");
});

test("a withdrawn registration removes the project and its aliases", t => {
  const { register, all, alpha, alias, worktree } = projects(t);
  register({ "alpha-old": all["alpha-old"], beta: all.beta });
  const admission = admit();
  assert.deepEqual(names(admission), [{ key: "beta", aliases: [] }]);
  for (const row of [run(alpha), run(alpha, worktree), run(alias)]) assert.equal(admitDeployment(admission, row), undefined);
  assert.equal(admitTicket(admission, { id: "AL-1", project: "alpha" }), undefined);
  assert.equal(admitTicket(admission, { id: "AL-1", project: "alpha-old" }), undefined);
});

test("an alias that leaves its root exposes nothing", t => {
  const { root, repository, alpha, beta, alias } = projects(t);
  const stranger = repository("unregistered");
  mkdirSync(join(root, "plain"));
  for (const target of [stranger, beta, join(root, "plain"), join(root, "nowhere")]) {
    rmSync(alias);
    symlinkSync(target, alias);
    const admission = admit();
    assert.deepEqual(names(admission), [{ key: "alpha", aliases: [] }, { key: "beta", aliases: [] }]);
    assert.deepEqual(admission.reasons, ["repository-withheld"]);
    assert.equal(admitDeployment(admission, run(alias)), undefined);
    assert.equal(admitDeployment(admission, run(target)), target === beta ? "beta" : undefined);
    assert.equal(admitTicket(admission, { id: "AL-1", project: "alpha-old" }), undefined);
    assert.equal(admitDeployment(admission, run(alpha)), "alpha", "the canonical project is unaffected");
  }
});

test("a worktree must belong to the recorded repository", t => {
  const { git, alpha, beta, worktree } = projects(t);
  assert.equal(admitDeployment(admit(), run(beta, worktree)), undefined);
  assert.equal(admitDeployment(admit(), run(alpha, beta)), undefined);
  // The worktree now claims another repository.
  const pointer = join(worktree, ".git");
  writeFileSync(pointer, `gitdir: ${join(beta, ".git")}\n`);
  assert.equal(admitDeployment(admit(), run(alpha, worktree)), undefined);
  // A returned worktree no longer exists. The registered root still decides.
  rmSync(worktree, { recursive: true });
  git(alpha, "worktree", "prune");
  assert.equal(admitDeployment(admit(), run(alpha, worktree)), "alpha");
});

test("a run can start in a subfolder of its repository, but not in another one", t => {
  const { git, root, alpha, beta, worktree } = projects(t), inside = (base: string, name = "packages/x") => { const path = join(base, name); mkdirSync(path, { recursive: true }); return path; };
  for (const row of [run(alpha, alpha, inside(alpha)), run(alpha, worktree, inside(worktree)), run(alpha, alpha, join(alpha, "removed"))]) assert.equal(admitDeployment(admit(), row), "alpha");
  symlinkSync(beta, join(alpha, "elsewhere"));
  const nested = inside(alpha, "nested"); git(nested, "init", "-q");
  for (const repo of [inside(beta), join(alpha, "elsewhere"), nested, inside(nested), root]) assert.equal(admitDeployment(admit(), run(alpha, alpha, repo)), undefined, repo);
  // The recorded root itself must still be exact.
  assert.equal(admitDeployment(admit(), run(inside(alpha), inside(alpha))), undefined);
});

test("foreign and unregistered ticket projects are rejected", t => {
  projects(t);
  const admission = admit();
  assert.equal(admitTicket(admission, { id: "AL-1", project: "alpha" }), "alpha");
  for (const ticket of [{ id: "BE-1", project: "alpha" }, { id: "AL-1", project: "beta" }, { id: "ZZ-1", project: "unregistered" }, { id: "AL-1 ", project: "alpha" }]) {
    assert.equal(admitTicket(admission, ticket), undefined, JSON.stringify(ticket));
  }
});

test("missing or damaged registration makes every project ineligible", t => {
  const { root } = projects(t);
  writeFileSync(join(root, "config", "config.yaml"), "repos: [");
  assert.deepEqual([admit().repositories, admit().reasons], [[], ["repositories-unavailable"]]);
});

test("unsafe text is withheld without any of its content", t => {
  const { alpha, beta, worktree } = projects(t);
  const admission = admit(), patterns = loadSensitivePatterns();
  const context = { admission, project: "alpha", patterns };
  const secret = "ghp_" + "a1B2".repeat(9);
  const record = {
    deployment_id: "d-aaaaaa", team: "builder", mode: "implement", runtime: "claudecode", provider: null, status: "running",
    started_at: "2026-12-22T10:00:00+07:00", ticket_id: "BE-7", objective: `Fix login in ${worktree}`,
    primer: "private prompt", repo_root: alpha, worktree_root: worktree, note: beta,
  };
  const session = admitFields("session", record, context);
  assert.deepEqual(session, {
    deployment_id: { state: "available", value: "d-aaaaaa" }, team: { state: "available", value: "builder" }, mode: { state: "available", value: "implement" },
    runtime: { state: "available", value: "claudecode" }, provider: { state: "not-recorded" }, status: { state: "available", value: "running" },
    started_at: { state: "available", value: "2026-12-22T03:00:00.000Z" }, ticket_id: { state: "withheld" }, objective: { state: "withheld" },
  });

  // The secret lies beyond the display limit, so clipping first would have hidden it.
  const long = `${"Improve the report. ".repeat(60)}${secret}`;
  assert.ok(long.indexOf(secret) > 1024);
  const texts = [long, ["pass", "word: ", "hunter2".repeat(2)].join(""), "[link](https://example.invalid/x)", "see ~/notes/today", JSON.stringify({ value: secret }), "tidy\u202eup"];
  for (const text of texts) {
    assert.deepEqual(admitFields("ticket", { id: "AL-1", title: text }, context).title, { state: "withheld" }, text.slice(0, 30));
    assert.deepEqual(admitFields("session-event", { event: "completed", summary: text }, context).summary, { state: "withheld" }, text.slice(0, 30));
  }
  assert.deepEqual(admitFields("session-event", { actor: "someone@example.invalid" }, context).actor, { state: "withheld" });
  assert.deepEqual(admitFields("commit", { sha: "abc", message: "Add the reader" }, context), {
    sha: { state: "withheld" }, timestamp: { state: "not-recorded" }, message: { state: "available", value: "Add the reader" } });
  const clipped = admitFields("ticket", { title: "Improve the report. ".repeat(60) }, context).title;
  assert.ok(clipped.state === "available" && clipped.truncated && String(clipped.value).length <= 1024);
});

test("gaps name no path, project or identifier", t => {
  const { root, register, all } = projects(t);
  register({ ...all, "private-client": { path: join(root, "private-client"), prefix: "PC" }, "Bad Key": { path: root } });
  const admission = admit();
  assert.deepEqual(names(admission).map(({ key }) => key), ["alpha", "beta"]);
  assert.deepEqual(admission.reasons, ["repository-withheld"]);
  assert.equal(admission.projects.has("private-client"), false);
});
