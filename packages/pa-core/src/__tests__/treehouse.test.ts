// PAP-406 V-2: the Treehouse client boundary, now owned by pa-core.
import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_TREEHOUSE_JSON_BYTES, SUPPORTED_TREEHOUSE_VERSION, TreehouseClient, TreehouseCommandExitError, deriveTreehouseLeaseHolder,
  type TreehouseCommandResult, type TreehouseCommandRunner,
} from "../deploy/treehouse.js";

const VERSION = `v${SUPPORTED_TREEHOUSE_VERSION}\n`;
const HOLDER = "pa:registered:PAP-1";
const free = { name: "1", path: "/tmp/treehouse/free", status: "free", flavor: "git", lease_id: "", lease_holder: "", leased_at: null, processes: [] };
const lease = { path: "/tmp/treehouse/one", status: "leased", leased: true, lease_id: "lease-1", lease_holder: HOLDER, leased_at: "2026-09-17T00:00:00Z" };
const evidence = { path: lease.path, leaseId: "lease-1", leaseHolder: HOLDER, leasedAt: "2026-09-17T00:00:00Z" };

function result(stdout: unknown, status = 0, stderr = ""): TreehouseCommandResult {
  const bytes = Buffer.isBuffer(stdout) ? stdout : Buffer.from(typeof stdout === "string" ? stdout : JSON.stringify(stdout));
  return { status, stdout: bytes, stderr: Buffer.from(stderr) };
}

/** A client whose `--version` probe passes; `answer` serves every other command. */
function client(answer: (args: readonly string[], cwd: string) => TreehouseCommandResult, calls: string[][] = []): TreehouseClient {
  const run: TreehouseCommandRunner = (args, cwd) => {
    calls.push([...args]);
    return args[0] === "--version" ? result(VERSION) : answer(args, cwd);
  };
  return new TreehouseClient({ run });
}

function assertDiagnostic(error: unknown, pattern: RegExp): true {
  assert.ok(error instanceof Error);
  assert.match(error.message, pattern);
  assert.match(error.message, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
  assert.ok(error.message.length <= 2_000);
  return true;
}

test("the lease holder is pa:<repoKey>:<ticket> and malformed inputs are refused", () => {
  assert.equal(deriveTreehouseLeaseHolder("registered", "PAP-1"), "pa:registered:PAP-1");
  assert.equal(deriveTreehouseLeaseHolder("pa-platform", "PAP-406"), "pa:pa-platform:PAP-406");
  assert.equal(deriveTreehouseLeaseHolder("my.repo_2", "AB-12"), "pa:my.repo_2:AB-12");
  for (const [repoKey, ticket] of [["", "PAP-1"], ["-repo", "PAP-1"], ["re po", "PAP-1"], ["a:b", "PAP-1"], ["a/b", "PAP-1"], ["repo", ""], ["repo", "pap-1"], ["repo", "PAP-"], ["repo", "PAP-1a"], ["repo", "PAP1"], ["repo", " PAP-1"]] as const) {
    assert.throws(() => deriveTreehouseLeaseHolder(repoKey, ticket), error => assertDiagnostic(error, /deterministic lease holder inputs are malformed/), `${repoKey}/${ticket}`);
  }
});

test("acquireOrReuse acquires with the deterministic holder when no lease exists", () => {
  const calls: string[][] = [];
  const cwds: string[] = [];
  const acquire = client((args, cwd) => { cwds.push(cwd); return args[0] === "status" ? result([free]) : result(lease); }, calls);
  const got = acquire.acquireOrReuse("/repo", "registered", "PAP-1");
  assert.deepEqual(got, evidence);
  assert.ok(Object.isFrozen(got));
  assert.deepEqual(calls.filter(args => args[0] !== "--version"), [["status", "--json"], ["get", "--lease", "--lease-holder", HOLDER, "--json"]]);
  assert.deepEqual(calls.map(args => args[0]), ["--version", "status", "--version", "get"], "the version is probed before every JSON command");
  assert.deepEqual(cwds, ["/repo", "/repo"]);

  const empty = client(args => args[0] === "status" ? result([]) : result({ path: "/tmp/treehouse/new", lease_id: "lease-9", lease_holder: HOLDER }));
  assert.deepEqual(empty.acquireOrReuse("/repo", "registered", "PAP-1"), { path: "/tmp/treehouse/new", leaseId: "lease-9", leaseHolder: HOLDER });

  const otherTicket = { ...lease, path: "/tmp/treehouse/two", lease_id: "lease-2", lease_holder: "pa:registered:PAP-2" };
  const calls2: string[][] = [];
  const beside = client(args => args[0] === "status" ? result([otherTicket]) : result(lease), calls2);
  assert.equal(beside.acquireOrReuse("/repo", "registered", "PAP-1").leaseId, "lease-1", "another ticket's lease is not reused");
  assert.ok(calls2.some(args => args[0] === "get"));
});

test("acquireOrReuse reuses the one existing lease of the holder and never allocates", () => {
  const calls: string[][] = [];
  const reuse = client(() => result([free, lease]), calls);
  assert.deepEqual(reuse.acquireOrReuse("/repo", "registered", "PAP-1"), evidence);
  assert.deepEqual(reuse.acquireOrReuse("/repo", "registered", "PAP-1"), evidence, "idempotent");
  assert.equal(calls.some(args => args[0] === "get"), false);
  assert.equal(calls.some(args => ["return", "prune", "destroy", "force"].includes(args[0] ?? "")), false, "no destructive Treehouse lifecycle command");
});

test("acquireOrReuse refuses a get answer that names another holder", () => {
  const wrong = client(args => args[0] === "status" ? result([free]) : result({ ...lease, lease_holder: "pa:registered:PAP-2" }));
  assert.throws(() => wrong.acquireOrReuse("/repo", "registered", "PAP-1"), error => assertDiagnostic(error, /Treehouse returned holder pa:registered:PAP-2 instead of pa:registered:PAP-1/));
  const rejectedAllocations: Array<readonly [unknown, RegExp]> = [
    [[lease], /lease allocation JSON is not an object/],
    [{ ...lease, status: "free" }, /status contradicts allocation/],
    [{ ...lease, leased: false }, /leased must be true/],
    [{ ...lease, lease_id: "" }, /lease_id is missing or malformed/],
    [{ ...lease, path: "relative" }, /absolute normalized path/],
    [{ ...lease, unexpected: 1 }, /unexpected field/],
    [{ ...lease, leased_at: "not a time" }, /not a valid timestamp/],
  ];
  for (const [answer, pattern] of rejectedAllocations) {
    const bad = client(args => args[0] === "status" ? result([free]) : result(answer));
    assert.throws(() => bad.acquireOrReuse("/repo", "registered", "PAP-1"), error => assertDiagnostic(error, pattern), String(pattern));
  }
});

test("status parses leased and free rows", () => {
  assert.deepEqual(client(() => result([free, lease])).status("/repo"), [{ path: "/tmp/treehouse/free", leased: false }, { path: lease.path, leased: true, leaseId: "lease-1", leaseHolder: HOLDER, leasedAt: "2026-09-17T00:00:00Z" }]);
  assert.deepEqual(client(() => result([])).status("/repo"), []);
  assert.equal(client(() => result([{ ...lease, leased: undefined }])).status("/repo")[0]?.leased, true, "status alone marks a lease");
  assert.equal(client(() => result([{ ...lease, leased: undefined, status: undefined }])).status("/repo")[0]?.leased, true, "without flag and status, complete metadata marks a lease");
  assert.deepEqual(client(() => result([{ path: "/tmp/treehouse/free" }])).status("/repo"), [{ path: "/tmp/treehouse/free", leased: false }]);
  const rows = client(() => result([lease])).status("/repo");
  assert.ok(Object.isFrozen(rows) && Object.isFrozen(rows[0]));
});

test("malformed or contradictory status evidence is refused with a bounded five-field diagnostic", () => {
  let statusCalls = 0, getCalls = 0;
  const invalidFree = client((args) => {
    if (args[0] === "get") getCalls += 1; else statusCalls += 1;
    return result([{ ...free, lease_id: "stale-lease" }]);
  });
  assert.throws(() => invalidFree.acquireOrReuse("/repo", "registered", "PAP-1"), /non-leased state while retaining lease metadata/);
  assert.deepEqual([statusCalls, getCalls], [1, 0], "contradictory status evidence rejects before get --lease");

  const rejected: Array<readonly [unknown, RegExp]> = [
    [[lease, { ...lease, path: "/tmp/treehouse/two", lease_id: "lease-2" }], /found 2 leases/],
    [[lease, { ...lease }], /repeats path/],
    [[lease, { ...lease, path: "/tmp/treehouse/two", lease_holder: "pa:registered:PAP-2" }], /repeats lease ID/],
    [[{ ...lease, path: "relative" }], /absolute normalized path/],
    [[{ ...lease, path: "/tmp/treehouse/../one" }], /absolute normalized path/],
    [[{ ...lease, leased: "yes" }], /unexpected type/],
    [[{ ...lease, unexpected: true }], /unexpected field/],
    [[{ ...lease, leased: false }], /non-leased state while retaining lease metadata/],
    [[{ ...lease, lease_holder: undefined }], /leased entries require both lease_id and lease_holder/],
    [[{ ...free, status: "leased" }], /leased entries require both lease_id and lease_holder/],
    [[{ ...free, leased: true }], /contradicts status/],
    [[{ ...lease, status: "free" }], /non-leased state while retaining lease metadata/],
    [[{ ...lease, leased_at: "yesterday-ish" }], /not a valid timestamp/],
    [[{ ...lease, owner_pid: 0 }], /owner_pid is malformed/],
    [[{ ...lease, path: undefined }], /path is missing or malformed/],
    [{ worktrees: [lease] }, /one top-level array/],
    [null, /one top-level array/],
    [[[lease]], /status\[0\] is not an object/],
    ["[", /not one valid UTF-8 JSON value/],
    [Buffer.from([0x5b, 0xc3, 0x28, 0x5d]), /not one valid UTF-8 JSON value/],
    [Buffer.concat([Buffer.from("[]"), Buffer.from([0])]), /contains NUL bytes/],
    [Buffer.alloc(MAX_TREEHOUSE_JSON_BYTES + 1, 0x20), /exceeded 1048576 bytes/],
    [Buffer.alloc(0), /returned empty stdout/],
  ];
  for (const [answer, pattern] of rejected) {
    const calls: string[][] = [];
    const bad = client(() => result(answer), calls);
    assert.throws(() => bad.acquireOrReuse("/repo", "registered", "PAP-1"), error => assertDiagnostic(error, pattern), String(pattern));
    assert.equal(calls.some(args => ["return", "prune", "destroy", "force"].includes(args[0] ?? "")), false);
  }
  assert.throws(() => client(() => result("[")).status("/repo"), error => assertDiagnostic(error, /status --json stdout is not one valid UTF-8 JSON value/));
});

test("a failed command surfaces its exit, its stderr or its spawn error", () => {
  assert.throws(() => client(() => result("", 2)).status("/repo"), error => assertDiagnostic(error, /treehouse status --json failed: exit 2/));
  assert.throws(() => client(() => result("[]", 1, "  pool is locked\n")).status("/repo"), error => assertDiagnostic(error, /treehouse status --json failed: pool is locked/));
  assert.throws(() => client(() => ({ status: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), error: new Error("spawn ETIMEDOUT") })).status("/repo"), (error) => {
    assertDiagnostic(error, /treehouse status --json failed: spawn ETIMEDOUT/);
    assert.equal(((error as Error).cause as Error).message, "spawn ETIMEDOUT");
    return true;
  });
  assert.throws(() => client(() => result("", 127)).status("/repo"), (error) => {
    assertDiagnostic(error, /failed: exit 127/);
    assert.equal(((error as Error).cause as { code?: string }).code, "COMMAND_UNAVAILABLE");
    return true;
  });
  const long = client(() => result("", 1, "x".repeat(5_000)));
  assert.throws(() => long.status("/repo"), error => assertDiagnostic(error, /treehouse status --json failed: x+\.\.\./));
  const failingGet = client(args => args[0] === "status" ? result([free]) : result("", 3, "no free worktree"));
  assert.throws(() => failingGet.acquireOrReuse("/repo", "registered", "PAP-1"), error => assertDiagnostic(error, /treehouse get --lease --lease-holder pa:registered:PAP-1 --json failed: no free worktree/));
  assert.throws(() => client(() => result([lease])).status("repo"), error => assertDiagnostic(error, /canonical repository root must be an absolute normalized path/));
});

test("an unsupported or unreadable Treehouse version stops before any JSON command", () => {
  const cases: Array<readonly [TreehouseCommandResult | Error, RegExp]> = [
    [result("v3.1.3\n"), /expected Treehouse v3\.1\.8; executable .*; actual v3\.1\.3/],
    [result("3.1.8\n"), /actual 3\.1\.8/],
    [result("treehouse built with secret-token\n"), /actual unrecognized version output/],
    [result(VERSION, 1), /actual version probe failed/],
    [result("x".repeat(300)), /actual invalid bounded version output/],
    [result(Buffer.from([0xc3, 0x28])), /actual invalid UTF-8 version output/],
    [new Error("ENOENT"), /actual unavailable executable/],
  ];
  for (const [probe, pattern] of cases) {
    const calls: string[][] = [];
    const bad = new TreehouseClient({ binary: "treehouse-fixture", run: (args) => {
      calls.push([...args]);
      if (probe instanceof Error) throw probe;
      return args[0] === "--version" ? probe : result([lease]);
    } });
    assert.throws(() => bad.acquireOrReuse("/repo", "registered", "PAP-1"), (error) => {
      assertDiagnostic(error, pattern);
      assert.doesNotMatch((error as Error).message, /secret-token/);
      return true;
    }, String(pattern));
    assert.deepEqual(calls, [["--version"]]);
  }
  const exact = new TreehouseClient({ run: args => args[0] === "--version" ? result(`v${SUPPORTED_TREEHOUSE_VERSION}`) : result([lease]) });
  assert.equal(exact.status("/repo").length, 1, "the version without a trailing newline is accepted");
});

test("tracked command exits identify get separately from verification status without probes", () => {
  const calls: string[] = [];
  const tracked = new TreehouseClient({ protocol: "validated-json", run: ([operation]) => {
    calls.push(operation!);
    return result("", 1, "command failed");
  } });
  for (const operation of ["get", "status"]) {
    assert.throws(() => operation === "get" ? tracked.getLease("/repo", HOLDER) : tracked.status("/repo"), (error) => {
      assert.ok(error instanceof TreehouseCommandExitError);
      assert.equal(error.operation, operation);
      assert.equal(error.status, 1);
      assert.equal(error.cause, undefined);
      return assertDiagnostic(error, /command failed/);
    });
  }
  assert.deepEqual(calls, ["get", "status"]);
});

const spawnError = new Error("spawn failed");
const timeout = new Error("timed out");
const ordinaryFailures: [string, TreehouseCommandResult][] = [
  ["spawn error with numeric status", { ...result("", 1), error: spawnError }],
  ["timeout", { ...result(""), status: null, error: timeout }],
  ["signal or null status", { ...result(""), status: null }],
  ["exit 127", result("", 127)],
  ["empty success", result("")],
  ["malformed success", result("{")],
  ["oversized success", result(Buffer.alloc(MAX_TREEHOUSE_JSON_BYTES + 1))],
];
for (const [label, response] of ordinaryFailures) {
  test(`tracked get excludes ${label} from completed exit evidence`, () => {
    const calls: string[][] = [];
    const tracked = new TreehouseClient({ protocol: "validated-json", run: (args) => {
      calls.push([...args]);
      return response;
    } });
    assert.throws(() => tracked.getLease("/repo", HOLDER, { noFetch: true }), (error) => {
      assert.ok(error instanceof Error && !(error instanceof TreehouseCommandExitError));
      if (response.error) assert.equal(error.cause, response.error);
      if (response.status === 127) assert.match((error.cause as Error).message, /command unavailable/);
      return assertDiagnostic(error, /Treehouse/);
    });
    assert.deepEqual(calls, [["get", "--lease", "--lease-holder", HOLDER, "--json", "--no-fetch"]]);
  });
}

test("failed pinned version probe is not a get exit", () => {
  const calls: string[][] = [];
  const pinned = new TreehouseClient({ run: (args) => {
    calls.push([...args]);
    return result("", 1);
  } });
  assert.throws(() => pinned.getLease("/repo", HOLDER), (error) =>
    error instanceof Error && !(error instanceof TreehouseCommandExitError));
  assert.deepEqual(calls, [["--version"]]);
});
