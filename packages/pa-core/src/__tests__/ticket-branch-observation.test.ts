import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getRegistryDbPath, getTicketsDir, TicketStore } from "../index.js";
import { BranchObservationError, ticketBranchObservation } from "../tickets/branch-observation.js";

function setup(run: (f: ReturnType<typeof fixture>) => void) {
  const env = process.env, root = mkdtempSync(join(tmpdir(), "pap362-branch-"));
  try { run(fixture(root)); } finally { process.env = env; rmSync(root, { recursive: true, force: true }); }
}
function fixture(root: string) {
  const config = join(root, "config"), repo = join(root, "repo");
  process.env = { ...process.env, PA_PLATFORM_CONFIG: config, PA_AI_USAGE_HOME: join(root, "usage"), PA_REGISTRY_DB: join(root, "test.db") };
  mkdirSync(config); mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "develop");
  const commit = (message: string) => { git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", message); return git("rev-parse", "HEAD"); };
  writeFileSync(join(config, "config.yaml"), `repos:\n  example:\n    path: ${repo}\n    prefix: EX\n`);
  const base = commit("base");
  const store = new TicketStore();
  const ticket = store.create({ project: "example", title: "Branch observer" } as Parameters<TicketStore["create"]>[0]).id;
  const branch = `feature/${ticket}-observer`, file = join(getTicketsDir(), `${ticket}.json`);
  const caller = { deploymentId: "d-362001", identitySha256: "a".repeat(64), repoKey: "example", repoRoot: repo, ticket };
  const request = { schemaVersion: "pa-ticket-branch/v1", repository: "example", ticket, action: "inspect" };
  const observe = (extra = {}, auth = () => caller) => ticketBranchObservation(JSON.stringify({ ...request, ...extra }), auth);
  const link = () => store.update(ticket, { add_linked_branch: { repo: "example", branch } });
  const code = (want: string) => (error: unknown) => error instanceof BranchObservationError && error.code === want;
  return { repo, base, branch, caller, commit, code, file, git, link, observe };
}

test("branch observation separates absence, collision, physical lineage and unauthenticated link attribution", () => setup(f => {
  const empty = f.observe({ branch: f.branch });
  assert.equal(empty.physical.state, "absent");
  assert.equal(empty.link.state, "absent");
  f.git("branch", f.branch, f.base);
  const collision = f.observe({ branch: f.branch });
  assert.equal(collision.physical.state, "present");
  assert.equal(collision.attribution, "unproven");
  assert.equal(collision.link.state, "absent");
  f.link();
  const head = f.commit("advanced"); f.git("update-ref", `refs/heads/${f.branch}`, head, f.base);
  // Occupied or unreadable worktree custody is immaterial to this ref/link read.
  const sentinel = join(f.repo, ".git", "pa-lease-fixture"); writeFileSync(sentinel, "not observed");
  const before = { tree: f.git("worktree", "list", "--porcelain"), head: f.git("branch", "--show-current"), refs: f.git("show-ref"),
    status: f.git("status", "--porcelain"), ticket: readFileSync(f.file), metadata: readdirSync(join(f.repo, ".git")).sort() };
  const advanced = f.observe();
  assert.deepEqual(advanced.physical, { state: "present", headSha: head, baseRelationship: "ancestor", recordedHeadRelationship: "ancestor" });
  assert.equal(advanced.link.state, "materialized");
  assert.equal(advanced.attribution, "unproven", "similar native link fields are not an approved operation");
  assert.equal(advanced.lease, "not-observed"); assert.equal(advanced.checkout, "not-observed");
  assert.equal(advanced.executionAdmitted, false);
  assert.deepEqual({ tree: f.git("worktree", "list", "--porcelain"), head: f.git("branch", "--show-current"), refs: f.git("show-ref"),
    status: f.git("status", "--porcelain"), ticket: readFileSync(f.file), metadata: readdirSync(join(f.repo, ".git")).sort() }, before);
  assert.equal(existsSync(getRegistryDbPath()), false);
}));

test("branch scope and effects reject; moving evidence and symbolic refs are not absence", () => setup(f => {
  assert.throws(() => f.observe({ repository: "elsewhere" }), f.code("BRANCH_DENIED"));
  assert.throws(() => f.observe({ ticket: "EX-999" }), f.code("BRANCH_DENIED"));
  assert.throws(() => f.observe({ branch: "refs/heads/develop" }), f.code("BRANCH_INPUT"));
  assert.throws(() => f.observe({ action: "complete-branch", branch: f.branch }), f.code("BRANCH_INPUT"));
  f.link();
  assert.equal(f.observe().link.state, "planned");
  let checks = 0;
  assert.throws(() => f.observe({}, () => { if (++checks === 3) f.git("branch", f.branch, f.base); return f.caller; }), f.code("BRANCH_CHANGED"));
  assert.equal(f.observe().link.state, "planned");
  assert.equal(f.observe().attribution, "unproven");
  f.git("symbolic-ref", `refs/heads/${f.branch}`, "refs/heads/develop");
  assert.equal(f.observe().physical.state, "unverified");
  const data = JSON.parse(readFileSync(f.file, "utf8"));
  delete data.linkedBranches[0].state; writeFileSync(f.file, JSON.stringify(data));
  assert.equal(f.observe().link.state, "unverified");
}));
