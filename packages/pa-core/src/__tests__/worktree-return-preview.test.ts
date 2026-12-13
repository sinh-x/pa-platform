// PAP-433 V2: `worktree-return preview` is strictly read-only (AC4.8) and prints
// per-slot verdicts with separate totals (AC6.1). Runs on a disposable Treehouse
// pool; worktree-return state and tickets live in a temporary data directory.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { runCoreCommand } from "../cli/core-command.js";
import { runWorktreeReturnCommand, type WorktreeReturnPreviewHost } from "../cli/commands/worktree-return.js";
import type { TreehouseLeaseEvidence } from "../deploy/treehouse.js";
import { TicketStore } from "../tickets/store.js";
import type { PoolSlotObservation } from "../worktree-return/eligibility.js";
import { observeTreehousePool, WORKTREE_RETURN_PREVIEW_SCHEMA, type WorktreeReturnPreview } from "../worktree-return/preview.js";
import { readGeneratedPathManifest, readWorktreeBindings, WORKTREE_BINDING_SCHEMA, worktreeReturnStateDir } from "../worktree-return/state.js";
import { createTreehousePoolFixture, POOL_REPO_KEY, type TreehousePoolFixture } from "./treehouse-pool-fixture.js";

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/** Every path under `root` (ignored files and .git included) with type, mode, size and
 * content digest; `times` adds file mtimes for the stricter no-touch check. */
function fileList(root: string, times = false): string {
  const rows: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name), at = rel ? `${rel}/${name}` : name, stat = lstatSync(path);
      if (stat.isDirectory()) { rows.push(`d ${stat.mode.toString(8)} ${at}`); walk(path, at); }
      else if (stat.isSymbolicLink()) rows.push(`l ${at} -> ${readlinkSync(path)}`);
      else rows.push(`f ${stat.mode.toString(8)} ${stat.size}${times ? ` ${stat.mtimeMs}` : ""} ${sha(readFileSync(path))} ${at}`);
    }
  };
  walk(root, "");
  return rows.join("\n");
}

describe("PAP-433 V2 worktree-return preview (disposable Treehouse pool)", () => {
  let pool: TreehousePoolFixture;
  let dataDir: string;
  let ticketsDir: string;
  const leases: TreehouseLeaseEvidence[] = [];
  const git = (args: readonly string[], cwd: string) => pool.git(args, cwd);
  const commit = (dir: string, file: string, content: string, message: string) => {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), content);
    git(["add", "--", file], dir);
    git(["commit", "-q", "-m", message], dir);
  };
  const ticket = (id: string, status: string) => writeFileSync(join(ticketsDir, `${id}.json`), `${JSON.stringify({ id, project: POOL_REPO_KEY, title: id, status, priority: "medium", assignee: "sinh", summary: "", description: "" }, null, 2)}\n`);
  const host = (observePool?: () => readonly PoolSlotObservation[]): WorktreeReturnPreviewHost => ({
    resolveRepository: repoArg => {
      if (repoArg !== undefined && repoArg !== POOL_REPO_KEY) throw new Error(`unknown repository ${repoArg}`);
      return { repoKey: POOL_REPO_KEY, repoRoot: pool.repo, targetBranch: "develop" };
    },
    input: repo => ({
      ...repo, gitEnv: pool.env, processAlive: () => false,
      observePool: observePool ?? (() => observeTreehousePool(repo.repoRoot, { env: pool.env })),
      bindings: readWorktreeBindings(dataDir),
      manifest: readGeneratedPathManifest(repo.repoKey, dataDir),
      ticketStatus: id => TicketStore.readSummary(repo.repoKey, id, ticketsDir)?.status,
      owners: () => [],
    }),
  });
  const run = (argv: string[], observePool?: () => readonly PoolSlotObservation[]) => {
    const out: string[] = [], err: string[] = [];
    const code = runWorktreeReturnCommand(argv, { stdout: line => out.push(line), stderr: line => err.push(line) }, "cpa", host(observePool));
    return { code, out, err };
  };
  const snapshot = (options: { times: boolean; treehouse: boolean }) => {
    const gitDirs = leases.map(lease => git(["rev-parse", "--absolute-git-dir"], lease.path));
    const parts = {
      ...(options.treehouse ? { treehouseStatus: pool.runTreehouse(["status", "--json"]).stdout } : {}),
      refs: git(["for-each-ref", "--format=%(refname) %(objectname)"], pool.repo),
      files: leases.map(lease => fileList(lease.path, options.times)).join("\n--\n") + "\n--repo--\n" + fileList(pool.repo, options.times),
      gitdirIndex: gitDirs.map(dir => sha(readFileSync(join(dir, "index")))).join(","),
      tickets: fileList(ticketsDir, options.times),
      state: fileList(dataDir, options.times),
    };
    return { digests: Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, sha(value)])), parts };
  };
  /** Names the first differing rows so a write is reported, not just a digest mismatch. */
  const changedRows = (a: Record<string, string>, b: Record<string, string>) => Object.keys(a).flatMap(key => {
    if (a[key] === b[key]) return [];
    const left = new Set(a[key]!.split("\n")), right = new Set(b[key]!.split("\n"));
    return [`${key}: -${[...left].filter(row => !right.has(row)).slice(0, 5).join(" | ")} +${[...right].filter(row => !left.has(row)).slice(0, 5).join(" | ")}`];
  });

  before(() => {
    pool = createTreehousePoolFixture();
    dataDir = join(pool.dir, "pa-data");
    ticketsDir = join(pool.dir, "tickets");
    mkdirSync(worktreeReturnStateDir(dataDir), { recursive: true });
    mkdirSync(ticketsDir, { recursive: true });
    const bindings: string[] = [];
    const bound = (id: string, branch: string, status: string) => {
      const lease = pool.lease(id);
      leases.push(lease);
      git(["checkout", "-q", "-b", branch], lease.path);
      ticket(id, status);
      bindings.push(JSON.stringify({ schema: WORKTREE_BINDING_SCHEMA, repoKey: POOL_REPO_KEY, ticket: id, leaseId: lease.leaseId, leaseHolder: lease.leaseHolder, path: lease.path, branch }));
      return lease;
    };
    // PAP-11: squash-merged with generated data; PAP-12: open ticket; PAP-13: leased without binding.
    const squashed = bound("PAP-11", "feature/PAP-11-squash", "done");
    commit(squashed.path, ".gitignore", "dist/\n", "ignore dist");
    commit(squashed.path, "src/a.txt", "a\n", "a");
    git(["merge", "-q", "--squash", "feature/PAP-11-squash"], pool.repo);
    git(["commit", "-q", "-m", "squash PAP-11"], pool.repo);
    mkdirSync(join(squashed.path, "dist"));
    writeFileSync(join(squashed.path, "dist/out.js"), "out\n");
    bound("PAP-12", "feature/PAP-12-open", "implementing");
    const unbound = pool.lease("PAP-13");
    leases.push(unbound);
    ticket("PAP-13", "done");
    // One returned slot so "Available now" is observed, not assumed.
    const spare = pool.lease("PAP-14");
    assert.equal(pool.returnConditionally(spare), "released");
    writeFileSync(join(worktreeReturnStateDir(dataDir), "bindings.jsonl"), `${bindings.join("\n")}\n`);
    writeFileSync(join(worktreeReturnStateDir(dataDir), "policy.json"), `${JSON.stringify({ repos: { [POOL_REPO_KEY]: { manifest: ["dist/**"] } } })}\n`);
  });
  after(() => pool?.cleanup());

  it("AC4.8 preview (human and --json) leaves Treehouse status, refs, files incl. ignored, gitdir index, tickets and state byte-identical", (t) => {
    const before = snapshot({ times: false, treehouse: true });
    const human = run(["preview"]);
    const json = run(["preview", "--json", "--repo", POOL_REPO_KEY]);
    const after = snapshot({ times: false, treehouse: true });
    t.diagnostic(`V2 snapshot digests before: ${JSON.stringify(before.digests)}`);
    t.diagnostic(`V2 snapshot digests after:  ${JSON.stringify(after.digests)}`);
    assert.equal(human.code, 0, human.err.join("\n"));
    assert.equal(json.code, 0, json.err.join("\n"));
    assert.deepEqual(changedRows(before.parts, after.parts), []);
    assert.deepEqual(after.digests, before.digests);
    // Attribution evidence only (not asserted): mtime-level changes from a bare Treehouse status call.
    const quiet = snapshot({ times: true, treehouse: false });
    pool.runTreehouse(["status", "--json"]);
    t.diagnostic(`bare treehouse status mtime-level changes: ${JSON.stringify(changedRows(quiet.parts, snapshot({ times: true, treehouse: false }).parts))}`);
  });

  it("AC4.8 strict: PA's own checks touch nothing, not even mtimes (pool observed once, before the window)", (t) => {
    // Treehouse `status` may refresh index stat data of pool slots on its own;
    // this window excludes Treehouse so every remaining read is PA's.
    const observed = observeTreehousePool(pool.repo, { env: pool.env });
    const before = snapshot({ times: true, treehouse: false });
    const human = run(["preview"], () => observed);
    const json = run(["preview", "--json"], () => observed);
    const after = snapshot({ times: true, treehouse: false });
    t.diagnostic(`V2 strict digests before: ${JSON.stringify(before.digests)}`);
    t.diagnostic(`V2 strict digests after:  ${JSON.stringify(after.digests)}`);
    assert.deepEqual([human.code, json.code], [0, 0]);
    assert.ok(human.out.at(-1)!.startsWith("Returned 0 (verified)"));
    assert.deepEqual(changedRows(before.parts, after.parts), []);
    assert.deepEqual(after.digests, before.digests);
  });

  it("AC6.1 per-slot ticket/path/branch/tip/proof/verdict/reason and totals 'Returned N (verified) · Available now M'", (t) => {
    const json = run(["preview", "--json"]);
    assert.equal(json.code, 0);
    assert.deepEqual(json.err, []);
    const preview = JSON.parse(json.out.join("\n")) as WorktreeReturnPreview;
    assert.equal(preview.schema, WORKTREE_RETURN_PREVIEW_SCHEMA);
    const byTicket = Object.fromEntries(preview.slots.filter(slot => slot.kind === "leased").map(slot => [slot.ticket ?? slot.path, slot]));
    const squashed = byTicket["PAP-11"]!;
    const squashCommit = git(["rev-parse", "develop"], pool.repo);
    assert.deepEqual({ path: squashed.path, branch: squashed.branch, tip: squashed.tip, proof: squashed.proof, verdict: squashed.verdict, reason: squashed.reason, generated: squashed.generated },
      { path: leases[0]!.path, branch: "feature/PAP-11-squash", tip: git(["rev-parse", "HEAD"], leases[0]!.path), proof: `squash ${squashCommit}`, verdict: "generated-to-move", reason: "integrated; 1 generated path to move", generated: ["dist/"] });
    assert.deepEqual([byTicket["PAP-12"]!.verdict, byTicket["PAP-12"]!.reason], ["wait", "ticket is implementing"]);
    const unbound = byTicket[leases[2]!.path]!;
    assert.deepEqual([unbound.verdict, unbound.reason, unbound.ticket], ["needs-review", "no recorded binding - run adopt", undefined]);
    assert.deepEqual(preview.totals, { returnedVerified: 0, availableNow: 1, verdicts: { ready: 0, "generated-to-move": 1, "in-use": 0, wait: 1, "needs-review": 1 } });
    assert.equal(preview.slots.filter(slot => slot.kind === "free").length, 1);

    const human = run(["preview"]);
    assert.equal(human.code, 0);
    t.diagnostic(`human preview:\n${human.out.join("\n")}`);
    const text = human.out.join("\n");
    assert.match(human.out[0]!, /^Worktree return preview for fixture \(read-only; target develop; nothing was returned or changed\)$/);
    assert.ok(text.includes(`generated-to-move PAP-11  ${leases[0]!.path}`));
    assert.ok(text.includes(`  branch feature/PAP-11-squash · tip ${squashed.tip!.slice(0, 12)} · proof squash ${squashCommit}`));
    assert.ok(text.includes("  reason: integrated; 1 generated path to move"));
    assert.ok(text.includes("  generated: dist/"));
    assert.ok(text.includes("  reason: no recorded binding - run adopt"));
    assert.equal(human.out.at(-2), "Verdicts: ready 0 · generated-to-move 1 · in-use 0 · wait 1 · needs-review 1");
    assert.equal(human.out.at(-1), "Returned 0 (verified) · Available now 1");
  });

  it("failures keep streams and exit codes: usage and unreadable state go to stderr with exit 1 and no stdout", () => {
    const bad = run(["preview", "--bogus"]);
    assert.deepEqual([bad.code, bad.out], [1, []]);
    assert.deepEqual(bad.err, ["Unsupported option: --bogus"]);
    const unknown = run(["preview", "--repo", "other"]);
    assert.deepEqual([unknown.code, unknown.out], [1, []]);
    assert.equal(unknown.err[0], "Worktree return preview did not run: the repository could not be identified.");
    assert.match(unknown.err.at(-1)!, /Nothing was changed\.$/);
    const bindings = join(worktreeReturnStateDir(dataDir), "bindings.jsonl");
    const saved = readFileSync(bindings);
    writeFileSync(bindings, "not json\n");
    try {
      const broken = run(["preview"]);
      assert.deepEqual([broken.code, broken.out], [1, []]);
      assert.equal(broken.err[0], "Worktree return preview for fixture did not complete: the pool or worktree-return state could not be read.");
      assert.equal(broken.err[1], "bindings.jsonl line 1 is not JSON");
      assert.match(broken.err.at(-1)!, /Nothing was returned or changed\.$/);
    } finally { writeFileSync(bindings, saved); }
    assert.deepEqual(run(["preview"]).code, 0);
  });

  it("is reachable from runCoreCommand for both cpa and ppa", async () => {
    for (const binaryName of ["cpa", "ppa"]) {
      const out: string[] = [];
      const code = await runCoreCommand(["worktree-return", "--help"], { binaryName, io: { stdout: line => out.push(line), stderr: () => undefined } });
      assert.equal(code, 0);
      assert.equal(out[0], `Usage: ${binaryName} worktree-return preview [--repo K] [--json]`);
      const help: string[] = [];
      await runCoreCommand(["help"], { binaryName, io: { stdout: line => help.push(line), stderr: () => undefined } });
      assert.ok(help.some(line => line.startsWith("  worktree-return ")), binaryName);
    }
  });
});
