// PAP-433 V0: the disposable Treehouse pool leases, inspects and returns a slot
// conditionally (non-force), and the readback proves the original lease is gone.
// V0 is a required gate: it never skips. A missing, wrong-version or failing
// Treehouse fails the pinned client preflight inside the fixture and the test
// fails with an actionable "V0 blocked" reason.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deriveTreehouseLeaseHolder, SUPPORTED_TREEHOUSE_VERSION } from "../deploy/treehouse.js";
import { createTreehousePoolFixture, POOL_REPO_KEY, POOL_SUBMODULES } from "./treehouse-pool-fixture.js";

test("disposable Treehouse pool with two submodules leases, inspects, returns conditionally and reads back", () => {
  const pool = createTreehousePoolFixture();
  try {
    // Isolation: the pool, Git state and lease records stay under the temp directory.
    assert.equal(pool.env["TREEHOUSE_ROOT"], pool.poolRoot);
    assert.ok(pool.poolRoot.startsWith(`${pool.dir}/`));
    assert.deepEqual(pool.git(["config", "--file", ".gitmodules", "--get-regexp", "path"], pool.repo).split("\n").map((line) => line.split(" ")[1]), [...POOL_SUBMODULES]);

    const lease = pool.lease("PAP-1");
    assert.equal(lease.leaseHolder, deriveTreehouseLeaseHolder(POOL_REPO_KEY, "PAP-1"));
    assert.ok(lease.leaseId, "lease ID recorded");
    assert.ok(lease.path.startsWith(`${pool.poolRoot}/`), `leased slot ${lease.path} is inside the disposable pool`);
    assert.equal(pool.git(["rev-parse", "HEAD"], lease.path), pool.git(["rev-parse", "HEAD"], pool.repo));
    for (const path of POOL_SUBMODULES) {
      assert.ok(existsSync(join(lease.path, path, "README.md")), `submodule ${path} is checked out in the slot`);
      assert.equal(readFileSync(join(lease.path, path, "README.md"), "utf8"), `${path}\n`);
    }

    const leased = pool.status().filter((entry) => entry.path === lease.path);
    assert.equal(leased.length, 1);
    assert.equal(leased[0]!.leased, true);
    assert.equal(leased[0]!.leaseId, lease.leaseId);
    assert.equal(pool.inspect(lease), "matches");

    // A stale identity is refused by Treehouse and changes nothing.
    assert.equal(pool.inspect({ ...lease, leaseId: "stale-lease" }), "changed");
    assert.equal(pool.returnConditionally({ ...lease, leaseId: "stale-lease" }), "unknown");
    assert.equal(pool.status().find((entry) => entry.path === lease.path)?.leaseId, lease.leaseId);

    assert.equal(pool.returnConditionally(lease), "released");
    const after = pool.status();
    assert.equal(after.some((entry) => entry.leaseId === lease.leaseId), false, "original lease ID is absent after return");
    const slot = after.find((entry) => entry.path === lease.path);
    assert.ok(slot, "returned slot stays in the pool");
    assert.equal(slot.leased, false);
    assert.equal(pool.inspect(lease), "changed");

    // The returned slot is reusable: a successor lease gets a new identity on the same path,
    // and the predecessor's identity can no longer return it.
    const successor = pool.lease("PAP-2");
    assert.equal(successor.path, lease.path);
    assert.notEqual(successor.leaseId, lease.leaseId);
    assert.equal(pool.returnConditionally(lease), "unknown");
    assert.equal(pool.status().find((entry) => entry.path === lease.path)?.leaseId, successor.leaseId);
    assert.equal(pool.returnConditionally(successor), "released");
  } finally {
    pool.cleanup();
  }
  assert.equal(existsSync(pool.dir), false);
});

test("V0 is blocked, not skipped, when pinned Treehouse is missing, wrong or failing", () => {
  const stubs = mkdtempSync(join(tmpdir(), "pa-treehouse-stub-"));
  const stub = (name: string, body: string): string => {
    const path = join(stubs, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  try {
    const cases = [
      { label: "missing", binary: join(stubs, "absent-treehouse"), actual: /unavailable executable/ },
      { label: "wrong version", binary: stub("wrong", "echo v3.1.7"), actual: /actual v3\.1\.7/ },
      { label: "failed probe", binary: stub("failing", "exit 3"), actual: /version probe failed/ },
    ];
    for (const { label, binary, actual } of cases) {
      assert.throws(() => createTreehousePoolFixture({ binary, tempParent: stubs }), (error: unknown) => {
        assert.ok(error instanceof Error, label);
        assert.match(error.message, /^PAP-433 V0 blocked: pinned Treehouse v3\.1\.8 preflight failed inside the disposable fixture/, label);
        assert.match(error.message, new RegExp(`exact Treehouse v${SUPPORTED_TREEHOUSE_VERSION.replace(/\./g, "\\.")} first on PATH`), label);
        assert.match(error.message, /V0 never skips/, label);
        assert.match(error.message, actual, label);
        return true;
      }, label);
    }
    const leaked = readdirSync(stubs).filter((name) => name.startsWith("pa-treehouse-pool-"));
    assert.deepEqual(leaked, [], "failed fixtures remove their disposable directory");
  } finally {
    rmSync(stubs, { recursive: true, force: true });
  }
});
