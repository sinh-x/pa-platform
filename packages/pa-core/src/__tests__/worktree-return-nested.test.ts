// PAP-433 P1 repair (review d-55f592 item 4): a real grandchild submodule
// (superproject -> mods/alpha -> deep/gamma) in a disposable Treehouse pool.
// Clean and pinned is ready; dirty, wrong pin, deinitialized, locked, unknown
// ignored and aliased grandchildren each give one reason with the full nested
// path. Lock and operation state precede secondary read failures.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { TreehouseLeaseEvidence } from "../deploy/treehouse.js";
import { evaluateWorktreeReturn, type EligibilityInput } from "../worktree-return/eligibility.js";
import type { WorktreeBinding } from "../worktree-return/state.js";
import { fixtureRows, createTreehousePoolFixture, POOL_GRANDCHILD, POOL_REPO_KEY, type TreehousePoolFixture } from "./treehouse-pool-fixture.js";

describe("PAP-433 P1 repair: grandchild submodule (disposable Treehouse pool)", () => {
  let pool: TreehousePoolFixture;
  let lease: TreehouseLeaseEvidence;
  let gamma: string;
  let gammaGitDir: string;
  let topGitDir: string;
  const branch = "feature/PAP-1-nested";
  const bindings: WorktreeBinding[] = [];
  const git = (args: readonly string[], cwd: string) => pool.git(args, cwd);
  const evaluate = (extra: Partial<EligibilityInput> = {}) => {
    const rows = fixtureRows(pool);
    const result = evaluateWorktreeReturn({ repoKey: POOL_REPO_KEY, repoRoot: pool.repo, targetBranch: "develop", slot: rows.find(row => row.path === lease.path)!, pool: rows,
      bindings, manifest: [], ticketStatus: () => "done", owners: () => [], processAlive: () => false, gitEnv: pool.env, ...extra });
    return [result.verdict, result.reason, ...(result.generated.length ? [result.generated] : [])];
  };
  /** Restores a file even when the case failed midway. */
  const withFile = (path: string, content: string | Buffer, run: () => void) => {
    const saved = existsSync(path) ? readFileSync(path) : undefined;
    writeFileSync(path, content);
    try { run(); } finally { if (saved === undefined) rmSync(path); else writeFileSync(path, saved); }
  };

  before(() => {
    pool = createTreehousePoolFixture({ grandchild: true });
    lease = pool.lease("PAP-1");
    git(["checkout", "-q", "-b", branch], lease.path);
    writeFileSync(join(lease.path, "one.txt"), "one\n");
    git(["add", "one.txt"], lease.path);
    git(["commit", "-q", "-m", "one"], lease.path);
    git(["merge", "-q", "--no-ff", "-m", "merge PAP-1", branch], pool.repo);
    bindings.push({ repoKey: POOL_REPO_KEY, ticket: "PAP-1", leaseId: lease.leaseId, leaseHolder: lease.leaseHolder, path: lease.path, branch });
    gamma = join(lease.path, POOL_GRANDCHILD);
    gammaGitDir = git(["rev-parse", "--absolute-git-dir"], gamma);
    topGitDir = git(["rev-parse", "--absolute-git-dir"], lease.path);
  });
  after(() => pool?.cleanup());

  it("the Treehouse hook initialized the grandchild inside mods/alpha's module gitdir", () => {
    assert.equal(readFileSync(join(gamma, "README.md"), "utf8"), "deep/gamma\n");
    assert.ok(gammaGitDir.startsWith(`${git(["rev-parse", "--absolute-git-dir"], join(lease.path, "mods/alpha"))}/modules/`), gammaGitDir);
  });

  it("clean and pinned grandchild -> ready", () => {
    assert.deepEqual(evaluate(), ["ready", "integrated, clean and idle"]);
  });

  it("dirty grandchild -> needs-review naming the full nested path", () => {
    withFile(join(gamma, "README.md"), "changed\n", () =>
      assert.deepEqual(evaluate(), ["needs-review", `submodule ${POOL_GRANDCHILD} has changes (${POOL_GRANDCHILD}/README.md)`]));
    withFile(join(gamma, "notes.txt"), "draft\n", () =>
      assert.deepEqual(evaluate(), ["needs-review", `submodule ${POOL_GRANDCHILD} has changes (${POOL_GRANDCHILD}/notes.txt)`]));
  });

  it("grandchild at another commit -> needs-review 'not at its pinned commit'", () => {
    const pinned = git(["rev-parse", "HEAD"], gamma);
    git(["commit", "-q", "--allow-empty", "-m", "drift"], gamma);
    try { assert.deepEqual(evaluate(), ["needs-review", `submodule ${POOL_GRANDCHILD} is not at its pinned commit`]); }
    finally { git(["checkout", "-q", "--detach", pinned], gamma); }
    assert.deepEqual(evaluate(), ["ready", "integrated, clean and idle"]);
  });

  it("unknown ignored file in the grandchild -> needs-review with its full path; a covering manifest makes it generated", () => {
    withFile(join(gamma, "build.log"), "log\n", () => {
      assert.deepEqual(evaluate(), ["needs-review", `unknown ignored path ${POOL_GRANDCHILD}/build.log`]);
      assert.deepEqual(evaluate({ manifest: [`${POOL_GRANDCHILD}/*.log`] }), ["generated-to-move", "integrated; 1 generated path to move", [`${POOL_GRANDCHILD}/build.log`]]);
    });
  });

  it("grandchild index.lock -> needs-review 'Git lock index.lock in submodule <full path>'", () => {
    withFile(join(gammaGitDir, "index.lock"), "", () =>
      assert.deepEqual(evaluate(), ["needs-review", `Git lock index.lock in submodule ${POOL_GRANDCHILD}`]));
  });

  it("lock and operation state precede a secondary index read failure", () => {
    withFile(join(gammaGitDir, "index"), "not an index\n", () => {
      assert.deepEqual(evaluate(), ["needs-review", `could not observe index in submodule ${POOL_GRANDCHILD}`]);
      withFile(join(gammaGitDir, "index.lock"), "", () =>
        assert.deepEqual(evaluate(), ["needs-review", `Git lock index.lock in submodule ${POOL_GRANDCHILD}`]));
      withFile(join(topGitDir, "index.lock"), "", () =>
        assert.deepEqual(evaluate(), ["needs-review", "Git lock index.lock"]));
      withFile(join(topGitDir, "MERGE_HEAD"), `${git(["rev-parse", "HEAD"], lease.path)}\n`, () =>
        assert.deepEqual(evaluate(), ["needs-review", "Git operation MERGE_HEAD in progress"]));
    });
  });

  it("a symlinked grandchild directory is not a physical directory", () => {
    const aside = join(pool.dir, "gamma-aside");
    renameSync(gamma, aside);
    symlinkSync(aside, gamma);
    try { assert.deepEqual(evaluate(), ["needs-review", `submodule ${POOL_GRANDCHILD} is not a physical directory`]); }
    finally { rmSync(gamma); renameSync(aside, gamma); }
    assert.deepEqual(evaluate(), ["ready", "integrated, clean and idle"]);
  });

  it("deinitialized grandchild -> needs-review 'not initialized'", () => {
    git(["submodule", "deinit", "-q", "-f", "--", "deep/gamma"], join(lease.path, "mods/alpha"));
    try { assert.deepEqual(evaluate(), ["needs-review", `submodule ${POOL_GRANDCHILD} is not initialized`]); }
    finally { mkdirSync(gamma, { recursive: true }); git(["submodule", "update", "-q", "--init", "--", "deep/gamma"], join(lease.path, "mods/alpha")); }
    assert.deepEqual(evaluate(), ["ready", "integrated, clean and idle"]);
  });
});
