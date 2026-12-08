import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { deriveTreehouseLeaseHolder } from "../treehouse.js";
import { worktreesReader } from "../project-dashboard-worktrees.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "dashboard-worktrees-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "docs"), statePath = join(dir, "treehouse-state.json");
  mkdirSync(root);
  const first = { name: "1", path: join(dir, "one"), leased: true, lease_id: "a".repeat(32),
    lease_holder: deriveTreehouseLeaseHolder("docs", "DOC-42"), leased_at: "2026-12-04T10:00:00Z" };
  const second = { name: "2", path: join(dir, "two") };
  const rows = [{ name: "1", branch: "feature/writing", status: "leased" }, { name: "2", branch: "feature/DOC-91", status: "available" }];
  const output = { schema: "ppa-treehouse-dashboard/v1", base: "develop", baseOrigin: "configured", maxTrees: 16, statePath, presence: "present", rows };
  const write = (worktrees: unknown) => {
    const bytes = JSON.stringify({ version: 4, worktrees });
    writeFileSync(statePath, bytes);
    return createHash("sha256").update(bytes).digest("hex");
  };
  return { dir, root, first, second, rows, output, write };
}

test("scoped pool facts and lease joins publish only structurally valid and verified values", async t => {
  const { root, first, second, output, write } = fixture(t);
  const stateSha256 = write([first, second]);
  let calls = 0, queries = 0;
  const reader = worktreesReader({ repositories: () => ({ docs: { path: root } }),
    provider: async cwd => { assert.equal(cwd, root); calls++; return Buffer.from(JSON.stringify({ ...output, stateSha256 })); },
    ticketIdentity: (project, id) => { queries++; assert.deepEqual([project, id], ["docs", "DOC-42"]); return "revision"; },
  });
  assert.equal((await reader("foreign", () => true)).state, "unavailable");
  assert.equal((await reader("docs", () => false)).state, "unavailable");
  assert.equal(calls, 0);
  const result = await reader("docs", () => true);
  assert.equal(result.state, "complete");
  assert.equal(calls, 1);
  assert.equal(queries, 2);
  assert.deepEqual(result.data, { presence: "present", base: "develop", baseOrigin: "configured", maxTrees: 16, sampledCount: 2, rows: [
    { slot: "1", branch: "feature/writing", detached: false, status: "leased", ticket: { state: "verified", id: "DOC-42" } },
    { slot: "2", branch: "feature/DOC-91", detached: false, status: "available", ticket: { state: "no-active-lease" } },
  ] });
  assert.doesNotMatch(JSON.stringify(result), /statePath|leaseHolder|lease_id|"path"|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/);
});

test("ticket changes, missing lookups and duplicate lease claims do not imply absence", async t => {
  const { root, first, second, output, write } = fixture(t);
  let stateSha256 = write([first, second]);
  let calls = 0, match: "changed" | "missing" | "valid" = "changed";
  const read = worktreesReader({ repositories: () => ({ docs: { path: root } }),
    provider: async () => Buffer.from(JSON.stringify({ ...output, stateSha256 })),
    ticketIdentity: () => (calls++, match === "changed" ? String(calls) : match === "valid" ? "same" : null),
  });
  for (const mode of ["changed", "missing"] as const) {
    match = mode;
    const result = await read("docs", () => true);
    assert.equal(result.state, "complete");
    assert.deepEqual(result.data.rows[0]?.ticket, { state: "unknown" });
  }
  match = "valid";
  stateSha256 = write([first, { ...first, ...second, destroying: true }]);
  output.rows = output.rows.slice(0, 1);
  const duplicate = await read("docs", () => true);
  assert.equal(duplicate.state, "partial");
  assert.equal(duplicate.data.sampledCount, null);
  assert.deepEqual(duplicate.data.rows[0]?.ticket, { state: "unknown" });
});

test("same-slot reassignment invalidates the capture; fresh read can show new lease", async t => {
  const { root, first, second, output, write } = fixture(t);
  let stateSha256 = write([first, second]);
  let reassign = true;
  const read = worktreesReader({ repositories: () => ({ docs: { path: root } }),
    provider: async () => Buffer.from(JSON.stringify({ ...output, stateSha256 })),
    ticketIdentity: (_project, id) => {
      if (reassign) {
        assert.equal(id, "DOC-42"); reassign = false;
        stateSha256 = write([{ ...first, lease_id: "b".repeat(32), lease_holder: "pa:docs:DOC-18" }, second]);
      }
      return "revision";
    },
  });
  const result = await read("docs", () => true);
  assert.equal(result.state, "unavailable");
  assert.deepEqual(result.reasons, ["pool-changed"]);
  assert.doesNotMatch(JSON.stringify(result), /DOC-42/);
  const recovered = await read("docs", () => true);
  assert.equal(recovered.state, "complete");
  assert.deepEqual(recovered.data.rows[0]?.ticket, { state: "verified", id: "DOC-18" });
});

test("incompatible or ambiguous evidence never falls back to legacy status", async t => {
  const { dir, root, output } = fixture(t);
  let calls = 0;
  const reader = worktreesReader({ repositories: () => ({ docs: { path: root } }),
    provider: async () => { calls++; return Buffer.from(JSON.stringify({ ...output, schema: "treehouse-vNext" })); },
  });
  const incompatible = await reader("docs", () => true);
  assert.equal(incompatible.state, "unavailable");
  assert.deepEqual(incompatible.reasons, ["provider-unavailable"]);
  assert.equal(calls, 1);
  const emptyCandidate = worktreesReader({ repositories: () => ({ docs: { path: root }, "other-docs": { path: join(dir, "other", "docs") } }),
    provider: async () => Buffer.from(JSON.stringify({ ...output, presence: "absent", rows: [] })),
  });
  const ambiguous = await emptyCandidate("docs", () => true);
  assert.equal(ambiguous.state, "unavailable");
  assert.deepEqual(ambiguous.reasons, ["pool-unavailable"]);
});

test("absent, empty, unsupported statuses and invalid labels stay distinct", async t => {
  const { root, first, second, output, write } = fixture(t);
  let value: unknown = { ...output, presence: "absent", rows: [], base: "Unknown/$private" };
  const read = worktreesReader({ repositories: () => ({ docs: { path: root } }), provider: async () => Buffer.from(JSON.stringify(value)) });
  const absent = await read("docs", () => true);
  assert.equal(absent.state, "complete");
  assert.equal(absent.data.presence, "absent");
  assert.equal(absent.data.sampledCount, null);
  assert.equal(absent.data.base, null);
  value = { ...output, rows: [], stateSha256: write(null) };
  const empty = await read("docs", () => true);
  assert.equal(empty.state, "complete");
  assert.equal(empty.data.presence, "present");
  assert.equal(empty.data.sampledCount, 0);
  value = { ...output, rows: [{ name: "1", status: "busy-unmapped", branch: "abcdefghijklmnopqrstuvwxyzabcdef" }, { name: "private/slot", status: "available" }],
    stateSha256: write([first, { ...second, name: "private/slot" }]) };
  const partial = await read("docs", () => true);
  assert.equal(partial.state, "partial");
  assert.equal(partial.data.rows.length, 1);
  assert.equal(partial.data.rows[0]?.branch, "abcdefghijklmnopqrstuvwxyzabcdef");
  assert.equal(partial.data.rows[0]?.status, "unknown");
});
