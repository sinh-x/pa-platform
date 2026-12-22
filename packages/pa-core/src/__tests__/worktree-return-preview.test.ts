// PAP-433 V2: `worktree-return preview` is strictly read-only (AC4.8) and prints
// per-slot verdicts with separate totals (AC6.1). Runs on a disposable Treehouse
// pool; worktree-return state and tickets live in a temporary data directory.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { runCoreCommand } from "../cli/core-command.js";
import { runWorktreeReturnCommand, type WorktreeReturnPreviewHost } from "../cli/commands/worktree-return.js";
import type { TreehouseLeaseEvidence } from "../deploy/treehouse.js";
import { TicketStore } from "../tickets/store.js";
import type { ObserverInputs } from "../worktree-return/observer-protocol.js";
import { WORKTREE_RETURN_PREVIEW_SCHEMA, type WorktreeReturnPreview } from "../worktree-return/preview.js";
import { readGeneratedPathManifest, readWorktreeBindings, WORKTREE_BINDING_SCHEMA, worktreeReturnStateDir } from "../worktree-return/state.js";
import { fixtureObserver, createTreehousePoolFixture, POOL_REPO_KEY, type TreehousePoolFixture } from "./treehouse-pool-fixture.js";

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

const TREEHOUSE_STATE = /treehouse-state\.json$/;
/** Every path under `root` (ignored files and .git included) with type, mode, size and
 * content digest; `times` adds file and directory mtimes for the stricter no-touch check. */
function fileList(root: string, times = false): string {
  const rows: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name), at = rel ? `${rel}/${name}` : name, stat = lstatSync(path);
      const mtime = times ? ` ${stat.ino} ${stat.mtimeMs}` : "";
      if (stat.isDirectory()) { rows.push(`d ${stat.mode.toString(8)}${mtime} ${at}`); walk(path, at); }
      else if (stat.isSymbolicLink()) rows.push(`l ${stat.mode}${mtime} ${at} -> ${readlinkSync(path)}`);
      else rows.push(`f ${stat.mode.toString(8)} ${stat.size}${mtime} ${sha(readFileSync(path))} ${at}`);
    }
  };
  walk(root, "");
  return rows.join("\n");
}

/** Every Git index (worktree gitdirs and nested module gitdirs) under a common dir. */
function indexFiles(dir: string): string[] {
  return readdirSync(dir).sort().flatMap(name => {
    const path = join(dir, name), stat = lstatSync(path);
    if (stat.isDirectory()) return name === "objects" ? [] : indexFiles(path);
    return name === "index" && stat.isFile() ? [path] : [];
  });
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
  let selection: ObserverInputs;
  const host = (): WorktreeReturnPreviewHost => ({
    resolveRepository: repoArg => {
      if (repoArg !== undefined && repoArg !== POOL_REPO_KEY) throw new Error(`unknown repository ${repoArg}`);
      return { repoKey: POOL_REPO_KEY, repoRoot: pool.repo, targetBranch: "develop" };
    },
    input: repo => ({
      ...repo,
      selection,
      bindings: readWorktreeBindings(dataDir),
      manifest: readGeneratedPathManifest(repo.repoKey, dataDir),
      ticketStatus: id => TicketStore.readSummary(repo.repoKey, id, ticketsDir)?.status,
      registry: () => ({ kind: "clear", owners: [] }),
    }),
  });
  const run = async (argv: string[]) => {
    const out: string[] = [], err: string[] = [];
    const code = await runWorktreeReturnCommand(argv, { stdout: line => out.push(line), stderr: line => err.push(line) }, "cpa", host());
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
    selection = fixtureObserver(pool, [
      ...leases.map(lease => ({ ...lease, state: "leased", leased: true, processes: 0 })),
      { path: spare.path, state: "available", leased: false, processes: 0 },
    ]).install();
    writeFileSync(join(worktreeReturnStateDir(dataDir), "bindings.jsonl"), `${bindings.join("\n")}\n`);
    writeFileSync(join(worktreeReturnStateDir(dataDir), "policy.json"), `${JSON.stringify({ repos: { [POOL_REPO_KEY]: { manifest: ["dist/**"] } } })}\n`);
  });
  after(() => pool?.cleanup());

  /** Makes every index stale against its tracked files (index mtime in the past, README
   * mtimes in the future) so the first Git status in each slot would refresh it if allowed. */
  const makeIndexesCold = () => {
    const future = Date.now() / 1000 + 60;
    const slots = readdirSync(pool.poolRoot, { recursive: true, encoding: "utf8" }).filter(rel => /(?:^|\/)README\.md$/.test(rel) && !rel.includes(".git/"));
    assert.ok(slots.length >= 6, `tracked files found in every slot and module (${slots.length})`);
    for (const rel of slots) utimesSync(join(pool.poolRoot, rel), future, future);
    const indexes = indexFiles(join(pool.repo, ".git"));
    assert.ok(indexes.length >= 1 + 3 * (leases.length + 1), `indexes of every slot, free slot and module (${indexes.length})`);
    for (const index of indexes) utimesSync(index, 1_000_000, 1_000_000);
    return indexes.length;
  };
  /** Whole disposable tree: repository and every gitdir, every pool slot (leased and free) and Treehouse
   * metadata, origin, HOME/XDG, tickets and PA state; with mtimes. No Treehouse call (no warming). */
  const coldSnapshot = () => {
    const parts = { refs: git(["for-each-ref", "--format=%(refname) %(objectname)"], pool.repo), tree: fileList(pool.dir, true) };
    return { digests: Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, sha(value)])), parts };
  };

  it("AC4.8 cold: the first preview through the isolated helper and Git (human and --json) changes no byte or mtime of any slot, gitdir, index, ref, ticket or PA state", async (t) => {
    const indexes = makeIndexesCold();
    const stateFile = readdirSync(pool.poolRoot, { recursive: true, encoding: "utf8" }).find(rel => TREEHOUSE_STATE.test(rel))!;
    const stateMtime = statSync(join(pool.poolRoot, stateFile)).mtimeMs;
    const before = coldSnapshot();
    const human = await run(["preview"]);
    assert.deepEqual(coldSnapshot().digests, before.digests);
    const json = await run(["preview", "--json", "--repo", POOL_REPO_KEY]);
    const after = coldSnapshot();
    t.diagnostic(`V2 cold snapshot (${indexes} indexes made stale, ${before.parts.tree.split("\n").length} entries) digests before: ${JSON.stringify(before.digests)}`);
    t.diagnostic(`V2 cold snapshot digests after:  ${JSON.stringify(after.digests)}`);
    t.diagnostic(`Treehouse state file ${stateFile}: bytes in snapshot; mtime ${statSync(join(pool.poolRoot, stateFile)).mtimeMs === stateMtime ? "unchanged" : "changed (Treehouse status rewrites it with identical bytes; its directory mtime changes with it)"}`);
    assert.equal(human.code, 0, human.err.join("\n"));
    assert.equal(json.code, 0, json.err.join("\n"));
    assert.deepEqual(changedRows(before.parts, after.parts), []);
    assert.deepEqual(after.digests, before.digests);
  });

  it("AC4.8 sensitivity: the same cold snapshot detects the index refresh of a Treehouse status run outside the vetted observer", async (t) => {
    makeIndexesCold();
    const before = coldSnapshot();
    assert.equal(pool.runTreehouse(["status", "--json"]).status, 0);
    const changed = changedRows(before.parts, coldSnapshot().parts);
    t.diagnostic(`bare treehouse status changes: ${JSON.stringify(changed).slice(0, 600)}`);
    assert.notDeepEqual(changed, [], "an unvetted status refreshes at least one cold index");
  });

  it("AC4.8 strict: PA's own checks touch nothing, not even mtimes (two private samples)", async (t) => {

    const before = snapshot({ times: true, treehouse: false });
    const human = await run(["preview"]);
    const json = await run(["preview", "--json"]);
    const after = snapshot({ times: true, treehouse: false });
    t.diagnostic(`V2 strict digests before: ${JSON.stringify(before.digests)}`);
    t.diagnostic(`V2 strict digests after:  ${JSON.stringify(after.digests)}`);
    assert.deepEqual([human.code, json.code], [0, 0]);
    assert.ok(human.out.at(-1)!.startsWith("Returned 0 (verified)"));
    assert.deepEqual(changedRows(before.parts, after.parts), []);
    assert.deepEqual(after.digests, before.digests);
  });

  it("AC6.1 per-slot ticket/path/branch/tip/proof/verdict/reason and totals 'Returned N (verified) · Available now M'", async (t) => {
    const json = await run(["preview", "--json"]);
    assert.equal(json.code, 0);
    assert.deepEqual(json.err, []);
    const preview = JSON.parse(json.out.join("\n")) as WorktreeReturnPreview;
    assert.equal(preview.schema, WORKTREE_RETURN_PREVIEW_SCHEMA);
    const byTicket = Object.fromEntries(preview.slots.filter(slot => slot.kind === "leased").map(slot => [slot.ticket ?? slot.path, slot]));
    const squashed = byTicket["PAP-11"]!;
    const squashCommit = git(["rev-parse", "develop"], pool.repo);
    assert.deepEqual({ path: squashed.path, branch: squashed.branch, tip: squashed.tip, proof: squashed.proof, verdict: squashed.verdict, reason: squashed.reason, generated: squashed.generated },
      { path: leases[0]!.path, branch: "feature/PAP-11-squash", tip: git(["rev-parse", "HEAD"], leases[0]!.path), proof: `squash ${squashCommit}`, verdict: "generated-to-move", reason: "integrated; 1 generated path to move", generated: ["dist/"] });
    assert.deepEqual([byTicket["PAP-12"]!.verdict, byTicket["PAP-12"]!.reason], ["wait", "ticket is implementing. The ticket owner should confirm completion before a fresh preview."]);
    const unbound = byTicket[leases[2]!.path]!;
    assert.deepEqual([unbound.verdict, unbound.reason, unbound.ticket], ["needs-review", "No recorded binding for this lease. The repository operator should verify the original assignment, then run worktree-return adopt --ticket T with that ticket ID. Confirmation records the lease and branch without returning the checkout.", undefined]);
    assert.deepEqual(preview.totals, { returnedVerified: 0, availableNow: 1, verdicts: { ready: 0, "generated-to-move": 1, "in-use": 0, wait: 1, "needs-review": 1 } });
    assert.equal(preview.slots.filter(slot => slot.kind === "free").length, 1);

    const human = await run(["preview"]);
    assert.equal(human.code, 0);
    t.diagnostic(`human preview:\n${human.out.join("\n")}`);
    const text = human.out.join("\n");
    assert.match(human.out[0]!, /^Worktree return preview for fixture \(read-only; target develop; no return was requested\)$/);
    assert.ok(text.includes(`generated-to-move PAP-11  ${leases[0]!.path}`));
    assert.ok(text.includes(`  branch feature/PAP-11-squash · tip ${squashed.tip!.slice(0, 12)} · proof squash ${squashCommit}`));
    assert.ok(text.includes("  reason: integrated; 1 generated path to move"));
    assert.ok(text.includes("  generated: dist/"));
    assert.ok(text.includes("  reason: No recorded binding for this lease. The repository operator should verify the original assignment, then run worktree-return adopt --ticket T with that ticket ID. Confirmation records the lease and branch without returning the checkout."));
    assert.ok(!/\u001b\[/.test(text), "no color");
    assert.equal(human.out.at(-2), "Verdicts: ready 0 · generated-to-move 1 · in-use 0 · wait 1 · needs-review 1");
    assert.equal(human.out.at(-1), "Returned 0 (verified) · Available now 1");
  });

  it("failures keep streams and exit codes: usage and unreadable state go to stderr with exit 1 and no stdout", async () => {
    const bad = await run(["preview", "--bogus"]);
    assert.deepEqual([bad.code, bad.out], [1, []]);
    assert.equal(bad.err[0], "Worktree return command did not run. Check the command line.");
    assert.ok(bad.err.includes("Reason: Option --bogus is not supported."));
    const unknown = await run(["preview", "--repo", "other"]);
    assert.deepEqual([unknown.code, unknown.out], [1, []]);
    assert.equal(unknown.err[0], "Worktree return preview did not run: the repository could not be identified.");
    assert.ok(unknown.err.includes("Reason: --repo other does not name exactly one registered repository."));
    const bindings = join(worktreeReturnStateDir(dataDir), "bindings.jsonl");
    const saved = readFileSync(bindings);
    writeFileSync(bindings, "not json\n");
    try {
      const broken = await run(["preview"]);
      assert.deepEqual([broken.code, broken.out], [1, []]);
      assert.equal(broken.err[0], "Worktree return preview for fixture did not complete: worktree-return state could not be read. No return was requested.");
      assert.ok(broken.err.some(line => line.startsWith("Reason: bindings.jsonl line 1 is not in the expected format.")), broken.err.join("\n"));
      assert.ok(!broken.err.join("\n").includes("not json"), "file content is not echoed");
    } finally { writeFileSync(bindings, saved); }
    assert.deepEqual((await run(["preview"])).code, 0);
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

it("OC15 and OC9: preserve unrecognized content and distinguish activity, binding, branch and integration holds", async t => {
  const pool = createTreehousePoolFixture();
  t.after(() => pool.cleanup());
  const spare = pool.lease("MVM-1");
  const lease = pool.lease("MVM-342");
  const second = pool.lease("MVM-321");
  const active = pool.lease("MVM-27");
  assert.equal(pool.returnConditionally(spare), "released");
  const bind = (ticket: string, row: TreehouseLeaseEvidence) => {
    const branch = "feature/" + ticket;
    pool.git(["checkout", "-qb", branch], row.path);
    return { ticket, branch, repoKey: POOL_REPO_KEY, ...row };
  };
  const a = bind("MVM-342", lease), b = bind("MVM-321", second);
  let bindings = [a, b];
  let status = "done";
  const run = async (busy = false, replacement = false, occupied = false) => {
    const helper = fixtureObserver(pool, [
      ...[lease, second, active].map(row => {
        const used = busy || row === active;
        return { ...row, leased: true, processes: used ? 1 : 0, state: used ? "in-use" : "leased" };
      }),
      { path: spare.path, leased: false, processes: occupied ? 1 : 0, state: occupied ? "in-use" : "available" },
    ]);
    const marker = join(pool.dir, "replacement-" + occupied);
    const selection = helper.install(replacement ? `
      const fs = require("node:fs"), marker = ${JSON.stringify(marker)};
      if (fs.existsSync(marker)) snapshot.slots[0].leaseId = "successor";
      else fs.writeFileSync(marker, "");
      process.stdout.write(JSON.stringify(snapshot));` : undefined);
    const out: string[] = [], err: string[] = [];
    const code = await runWorktreeReturnCommand(["preview", "--json"], { stdout: s => out.push(s), stderr: s => err.push(s) }, "ppa", {
      resolveRepository: () => ({ repoRoot: pool.repo, repoKey: POOL_REPO_KEY, targetBranch: "develop" }),
      input: repo => ({ ...repo, bindings, manifest: [], ticketStatus: () => status, selection, registry: () => ({ kind: "clear", owners: [] }) }),
    });
    if (replacement) {
      assert.deepEqual([code, out], [1, []]);
      assert.match(err.join("\n"), /Evidence changed/);
      return [];
    }
    assert.equal(code, 0, err.join("\n"));
    const result = JSON.parse(out.join("")) as WorktreeReturnPreview;
    assert.equal(result.totals.returnedVerified, 0);
    assert.equal(result.totals.availableNow, occupied ? 0 : 1);
    assert.equal(result.slots[2]!.verdict, "in-use");
    if (busy) {
      assert.ok(result.slots.slice(0, 3).every(row => row.verdict === "in-use"));
      assert.equal(result.slots[0]!.ticket, a.ticket);
      assert.equal(result.slots[0]!.branch, a.branch);
      assert.equal(result.slots[0]!.tip, undefined);
      assert.equal(result.slots[2]!.ticket, undefined);
    }
    return result.slots.map(row => row.reason);
  };
  const git = (args: string[]) => pool.git(args, lease.path);
  writeFileSync(join(pool.repo, ".git/info/exclude"), "*.secret\n");
  writeFileSync(join(lease.path, "private.secret"), "keep");
  const reasons = await run();
  assert.match(reasons[0]!, /^unknown ignored path private.secret\. The checkout owner/);
  assert.equal(reasons[1], "integrated, clean and idle");
  const longName = "a".repeat(232) + ".secret";
  writeFileSync(join(lease.path, longName), "keep");
  const longReason = (await run())[0]!;
  assert.match(longReason, /ignored path.*name omitted.*checkout owner/);
  assert.ok(longReason.length <= 300 && !longReason.includes("aaaa"));
  unlinkSync(join(lease.path, longName));
  bindings = [b];
  pool.git(["checkout", "-qb", "different"], second.path);
  const held = await run(false, false, true);
  assert.match(held[0]!, /repository operator/);
  assert.match(held[0]!, /adopt --ticket/);
  assert.doesNotMatch(held[2]!, /adopt/);
  bindings = [{ ...a, leaseId: "prior" }, b];
  assert.match((await run())[0]!, /earlier lease/);
  assert.doesNotMatch((await run())[0]!, /adopt/);
  bindings = [b];
  assert.match(held[1]!, /^branch differs from binding\. The checkout owner/);
  await run(false, true);
  await run(false, true, true);
  bindings = [a, b];
  git(["add", "-f", "private.secret"]);
  git(["commit", "-qm", "local"]);
  for (const [value, fact] of [["implementing", /ticket is implementing.*ticket owner/], ["done", /not integrated.*integration owner/],
    ["cancelled", /^cancelled, not integrated\. The ticket owner/]] as const) {
    status = value;
    assert.match((await run())[0]!, fact);
    await run(true);
  }
  const target = git(["rev-parse", "develop"]);
  const parent = git(["commit-tree", "develop^{tree}", "-p", target, "-m", "other"]);
  const conflict = git(["commit-tree", "HEAD^{tree}", "-p", parent, "-m", "conflict"]);
  git(["update-ref", "refs/heads/develop", conflict, target]);
  assert.match((await run())[0]!, /^exact tree without matching parent\. The integration owner/);
  await run(true);
  git(["update-ref", "refs/heads/develop", git(["rev-parse", "HEAD"]), conflict]);
  for (status of ["cancelled", "rejected"]) {
    assert.match((await run())[0]!, new RegExp("^" + status + ", integrated.*ticket owner"));
    await run(true);
  }
});

it("OC11 public preview counts only verified clean unleased checkouts", async t => {
  const pool = createTreehousePoolFixture();
  t.after(() => pool.cleanup());
  const clean = pool.lease("PAP-501"), dirty = pool.lease("PAP-502");
  for (const lease of [clean, dirty]) assert.equal(pool.returnConditionally(lease), "released");
  const selection = fixtureObserver(pool, [clean, dirty].map(({path}) =>
    ({path, leased: false, state: "available", processes: 0}))).install();
  const run = async (json: boolean) => {
    const out: string[] = [], err: string[] = [];
    const code = await runWorktreeReturnCommand(json ? ["preview", "--json"] : ["preview"],
      {stdout: s => out.push(s), stderr: s => err.push(s)}, "ppa", {
        resolveRepository: () => ({repoRoot: pool.repo, repoKey: POOL_REPO_KEY, targetBranch: "develop"}),
        input: repo => ({...repo, selection, bindings: [], manifest: [], ticketStatus: () => undefined,
          registry: () => ({kind: "clear", owners: []})}),
      });
    assert.equal(code, 0, err.join("\n"));
    assert.deepEqual(err, []);
    return out.join("\n");
  };
  assert.equal(JSON.parse(await run(true)).totals.availableNow, 2);
  const path = join(dirty.path, "README.md");
  writeFileSync(path, "uncommitted\n");
  const snapshot = () => [pool.repo, pool.poolRoot].map(dir => sha(fileList(dir, true)));
  const before = snapshot();
  const result = JSON.parse(await run(true)) as WorktreeReturnPreview;
  assert.deepEqual(result.slots.map(row => [row.kind, row.verdict, row.reason]),
    [["free", "free", "available"], ["free", "free", "unleased, checkout has local changes"]]);
  assert.equal(result.totals.availableNow, 1);
  assert.match(await run(false), /Returned 0 \(verified\) · Available now 1$/);
  assert.deepEqual(snapshot(), before);
  writeFileSync(join(clean.path, "mods/alpha/README.md"), "nested edit\n");
  assert.equal(JSON.parse(await run(true)).totals.availableNow, 0);
});

it("OC10 and OC4 public preview distinguishes provider locks and revalidates the configured target", async t => {
  const pool = createTreehousePoolFixture();
  t.after(() => pool.cleanup());
  const ticket = "PAP-503", branch = "feature/PAP-503-preview";
  const lease = pool.lease(ticket);
  pool.git(["branch", "other-target"], pool.repo);
  pool.git(["checkout", "-qb", branch], lease.path);
  writeFileSync(join(lease.path, "README.md"), "integrated\n");
  pool.git(["commit", "-qam", "change"], lease.path);
  pool.git(["merge", "--ff-only", branch], pool.repo);
  const admin = pool.git(["rev-parse", "--absolute-git-dir"], lease.path);
  const check = async (locked: boolean, json: boolean, changed = false) => {
    const helper = fixtureObserver(pool, [{...lease, leased: true, state: locked ? "locked" : "leased", processes: 0}]);
    const selection = helper.install(locked ? 'snapshot.slots[0].attention=["LOCKED"]; process.stdout.write(JSON.stringify(snapshot))' : undefined);
    const out: string[] = [], err: string[] = [];
    let calls = 0;
    const code = await runWorktreeReturnCommand(json ? ["preview", "--json"] : ["preview"],
      {stdout: s => out.push(s), stderr: s => err.push(s)}, "cpa", {
        resolveRepository: () => ({repoRoot: pool.repo, repoKey: POOL_REPO_KEY,
          targetBranch: ++calls > 1 && changed ? "other-target" : "develop"}),
        input: repo => ({...repo, selection, bindings: [{...lease, ticket, branch, repoKey: POOL_REPO_KEY}],
          manifest: [], ticketStatus: () => "done", registry: () => ({kind: "clear", owners: []})}),
      });
    assert.equal(calls, 2);
    if (changed) {
      assert.deepEqual([code, out], [1, []]);
      assert.match(err.join("\n"), /Evidence changed/);
      assert.equal(err.filter(s => s.startsWith("Condition:")).length, 1);
      return;
    }
    assert.equal(code, 0, err.join("\n"));
    assert.deepEqual(err, []);
    if (json) {
      const [slot] = (JSON.parse(out.join("")) as WorktreeReturnPreview).slots;
      assert.equal(slot!.verdict, locked ? "needs-review" : "ready");
      return slot!.reason;
    }
    return out.join("\n");
  };
  await check(false, true);
  for (const json of [true, false]) {
    for (const name of ["index.lock", "HEAD.lock", "locked"]) {
      const file = join(admin, name);
      writeFileSync(file, "");
      try {
        const reason = await check(true, json);
        if (name === "locked") {
          assert.match(reason!, /Treehouse reports state locked/);
          assert.doesNotMatch(reason!, /Git lock/);
        } else {
          assert.ok(reason!.includes("Git lock " + name));
          assert.match(reason!, /Leave the lock in place/);
        }
      } finally { unlinkSync(file); }
    }
    await check(false, json, true);
  }
});
