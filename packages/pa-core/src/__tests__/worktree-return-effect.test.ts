import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { TreehouseClient } from "../deploy/treehouse.js";
import { closeDb, getDb } from "../registry/db.js";
import { TicketStore } from "../tickets/store.js";
import { TrashStore } from "../trash/store.js";
import { ReturnEffect } from "../worktree-return/effect.js";
import type { ObserverSlot } from "../worktree-return/observer-protocol.js";
import { createTreehousePoolFixture, overlapDirectoryWriter } from "./treehouse-pool-fixture.js";

test("PAP-433 V3/V4 fenced manual return on a disposable pool", async t => {
  const old = { ...process.env };
  const pool = createTreehousePoolFixture();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    closeDb();
    process.env = old;
    pool.cleanup();
  });
  process.env.PA_AI_USAGE_HOME = join(pool.dir, "usage");
  process.env.PA_PLATFORM_CONFIG = join(pool.dir, "config");
  process.env.PA_REGISTRY_DB = join(pool.dir, "registry.db");
  getDb();
  closeDb();
  const ticket = "PAP-1", branch = "feature/PAP-1-fixture";
  const { path, leaseId, leaseHolder } = pool.lease(ticket);
  const binding = { repoKey: "fixture", path, leaseId, leaseHolder, branch, ticket };
  pool.git(["checkout", "-qb", branch], path);
  writeFileSync(join(path, ".gitignore"), "dist/\nnode_modules/\n");
  pool.git(["add", ".gitignore"], path);
  pool.git(["commit", "-qm", "ignore outputs"], path);
  pool.git(["commit", "--allow-empty", "-qm", "second feature commit"], path);
  pool.git(["merge", "--squash", branch], pool.repo);
  pool.git(["commit", "-qm", "strict squash"], pool.repo);
  const refs = () => pool.git(["for-each-ref"], pool.repo);
  const before = refs();
  const tip = pool.git(["rev-parse", "HEAD"], path);
  const proof = "squash " + pool.git(["rev-parse", "HEAD"], pool.repo);
  const commands: string[][] = [];
  for (const method of ["execFileSync", "spawnSync", "spawn"] as const) {
    const real = childProcess[method];
    t.mock.method(childProcess, method, (binary: string, args: string[], options: object) => {
      commands.push([binary, ...(Array.isArray(args) ? args : [])]);
      return Reflect.apply(real, childProcess, [binary, args, options]);
    });
  }
  syncBuiltinESMExports();
  const original = { path, leased: true, status: "leased", lease_id: leaseId, lease_holder: leaseHolder, processes: [] };
  const replacement = { ...original, lease_id: "successor", lease_holder: "someone-else" };
  const available = { path, leased: false, status: "available", processes: [] };
  await t.test("AC5.2 complete inventory, original absent and physical slot required", () => {
    for (const [rows, outcome] of [
      [[available, { path: pool.repo, leased: false, status: "in-use", processes: [42] }], "released"],
      [[replacement], "released"], [[available], "released"], [[], "unknown"], [[original], "unknown"],
      [[available, { ...original, path: pool.repo }], "unknown"], [[replacement, replacement], "unknown"],
      [[available, { path: pool.repo }], "unknown"], [[{ ...replacement, lease_id: "" }], "unknown"],
      [[{ ...available, status: "unknown" }], "unknown"], [[{ path, status: "available" }], "unknown"],
    ] as const) {
      const client = new TreehouseClient({ run(args) {
        commands.push(["treehouse", ...args]);
        return { status: 0, stdout: Buffer.from(args[0] === "--version" ? "v3.1.8\n" : JSON.stringify(rows)), stderr: Buffer.alloc(0) };
      } });
      assert.equal(client.requestConditionalReturn(pool.repo, binding, "absent"), outcome);
      if (rows[0] === replacement || (rows[0] === available && (rows as readonly { status?: string }[])[1]?.status === "in-use")) {
        assert.equal(client.requestConditionalReturn(pool.repo, binding), rows[0] === replacement ? "unknown" : "released");
      }
    }
  });

  await t.test("path refusal happens before any Treehouse request", () => {
    const alias = join(pool.dir, "alias");
    symlinkSync(path, alias);
    let invoked = false;
    const client = new TreehouseClient({ run() { invoked = true; throw new Error(); } });
    assert.equal(client.requestConditionalReturn(pool.repo, { ...binding, path: alias }), "refused");
    assert.equal(invoked, false);
  });
  const files = ["dist", "node_modules"];
  for (const fault of ["unknown", "empty", "prior replacement", "audit", "final audit", "partial", "manifest", "rollback", "lost audit", "refused", "policy", "owner", "lease", "receipt",
    "timeout", "failed", "ambiguous", "lost proof", "reuse", "dirty release", "real"]) {
    await t.test("AC5 " + fault, () => {
      const root = join(pool.dir, fault);
      const dir = join(root, "tickets");
      const tickets = new TicketStore(dir);
      const trash = new TrashStore(join(root, "trash"));
      writeFileSync(join(dir, ticket + ".json"), JSON.stringify({ id: ticket, project: "fixture", status: "done" }));
      for (const name of files) {
        mkdirSync(join(path, name), { recursive: true });
        writeFileSync(join(path, name, "output"), name);
      }
      const comments = () => tickets.get(ticket)!.comments;
      const events: string[] = [];
      const comment = tickets.comment.bind(tickets);
      t.mock.method(tickets, "comment", (...args: Parameters<typeof comment>) => {
        if (fault === "lost audit" && /"stage":"(staged|restored)"/.test(args[2])) throw new Error();
        if (fault === "audit" || (fault === "final audit" && args[2].includes('"stage":"prepared"'))) throw new Error();
        const result = comment(...args);
        events.push("audit");
        return result;
      });
      if (fault === "manifest" || fault === "rollback") {
        Object.defineProperty(trash, "writeRecoveryManifest", {value: () => {
          if (fault === "rollback") mkdirSync(join(path, files[0]!)); // Replacement prevents rollback.
          throw new Error("manifest");
        }});
      }
      const move = trash.moveRecoverable.bind(trash);
      t.mock.method(trash, "moveRecoverable", (...args: Parameters<typeof move>) => {
        if (fault === "partial" && events.includes("move")) throw new Error();
        const result = move(...args);
        events.push("move");
        return result;
      });
      const treehouse = new TreehouseClient({ run(args) {
        commands.push(["treehouse", ...args]);
        if (args[0] === "return") {
          events.push("return");
          if (fault === "dirty release") writeFileSync(join(path, "local-change"), "keep");
        }
        if (fault === "real") {
          const result = pool.runTreehouse(args);
          return { status: result.status, stdout: Buffer.from(result.stdout), stderr: Buffer.from(result.stderr) };
        }
        const rows = fault === "ambiguous" ? [] : [fault === "reuse" ? replacement : available];
        return { status: fault === "timeout" ? null : fault === "failed" ? 1 : 0,
          stdout: Buffer.from(args[0] === "--version" ? "v3.1.8\n" : JSON.stringify(rows)), stderr: Buffer.alloc(0) };
      } });
      if (fault === "refused") t.mock.method(treehouse, "requestConditionalReturn", () => "refused");
      function observe() {
        if (fault === "unknown" || (fault === "lost proof" && events.includes("return"))) return undefined;
        const changed = events.includes("move");
        const successor = fault === "prior replacement" || (fault === "lease" && changed) || (fault === "reuse" && events.includes("return"));
        const idle = events.includes("return") && !successor && fault !== "timeout";
        const common = { path, name: "1", checkoutIdentity: "a".repeat(64), processCount: 0,
          processCoverage: "complete", ownerState: "none", attention: [] } as const;
        const slot: ObserverSlot = idle ? { ...common, leased: false, state: "available" }
          : { ...common, leased: true, state: "leased", leaseId: successor ? "successor" : leaseId, holder: successor ? "someone-else" : leaseHolder };
        return { owners: [], slots: fault === "empty" ? [] : [slot], registry: (fault === "owner" && changed) || (fault === "reuse" && successor) ? "busy" as const : "clear" as const };
      }
      const owners: ConstructorParameters<typeof ReturnEffect>[0] = {
        observe, verify() {}, verifyRollback() {}, approval: { status: "done", tip, proof, generated: files.map(f => f + "/"), identity: "fixture" },
        tickets, treehouse, trash, bindings: () => [binding],
        policy: () => ({ mode: fault === "policy" && events.includes("move") ? "paused" : "auto",
          revision: 2, manifest: ["dist/**", "node_modules/**"] }),
        submitting(_repo, _lease, intent) {
          events.push("submitting");
          if (fault === "real") {
            const concurrent = new TrashStore(join(root, "trash"));
            assert.throws(() => concurrent.purge({ days: 0 }), /busy/);
            assert.equal(concurrent.list({ status: "trashed" }).length, 2);
          }
          const file = join(root, "submission.json");
          writeFileSync(file, JSON.stringify(intent), { flag: "wx", flush: true });
          return fault === "receipt" ? {} : JSON.parse(readFileSync(file, "utf8"));
        },
      };
      const run = () => new ReturnEffect(owners).run(pool.repo, "develop", binding);
      const result = run();
      const submitted = ["timeout", "failed", "ambiguous", "lost proof", "reuse", "dirty release", "real"].includes(fault);
      const expected = fault === "prior replacement" ? "superseded" : !submitted ? "needs-review"
        : ["reuse", "dirty release", "real"].includes(fault) ? "released" : "uncertain";
      assert.equal(result.outcome, expected, JSON.stringify({ result, events }));
      if (fault === "audit" || fault === "final audit") {
        assert.ok(result.outcome === "needs-review");
        assert.equal(result.reason, "audit write failed");
        if (fault === "final audit") assert.equal(trash.list().length, 2);
      }
      if (["unknown", "empty", "prior replacement", "audit"].includes(fault)) {
        assert.deepEqual(events, []);
        assert.equal(comments().length, 0);
      } else assert.equal(events[0], "audit");
      if (!submitted) {
        assert.ok(!events.includes("return"));
        if (["rollback", "owner", "lease"].includes(fault)) {
          assert.ok(result.outcome === "needs-review" && /Restore unverified.*T-001/.test(result.reason), JSON.stringify(result));
          assert.equal(existsSync(join(path, files[0]!, "output")), false);
          assert.ok(!comments().some(c => c.content.includes('"stage":"restored"')));
          assert.ok(comments().at(-1)?.content.includes('"stage":"restore-unverified"'));
          if (fault !== "owner") {
            const replay = run();
            assert.ok(replay.outcome === "needs-review" && replay.reason.includes("T-001"));
          }
          return;
        }
        if (fault === "lost audit") {
          const replay = run();
          assert.ok(replay.outcome === "needs-review" && replay.reason.includes("T-001") && replay.reason.includes("T-002"));
        }
        for (const name of files) assert.equal(readFileSync(join(path, name, "output"), "utf8"), name);
        assert.ok(trash.list().every(row => row.status === "restored"));
        if (["partial", "policy"].includes(fault)) assert.equal(trash.list().length, 1);
        if (["partial", "manifest", "refused", "policy", "final audit"].includes(fault)) {
          const beforeReplay = [...events];
          assert.equal(run().outcome, "needs-review");
          assert.deepEqual(events, beforeReplay);
        }
        return;
      }
      assert.deepEqual(events, ["audit", "audit", "move", "audit", "move", "audit", "submitting", "audit", "return"]);
      assert.ok(result.outcome === "released" || result.outcome === "uncertain");
      const content = comments().at(-1)!.content;
      assert.match(content, /^pa-worktree-return\/v2 [0-9a-f]{64} /);
      assert.ok(content.includes(result.operation));
      assert.deepEqual(JSON.parse(content.slice(content.indexOf("{"))), { stage: "prepared", policyRevision: 2, tip, proof,
        trash: trash.list().map((row, index) => ({ path: files[index] + "/", id: row.id })) });
      if (result.outcome === "released") assert.equal(result.availableNow, fault === "real");
      const prior = [...events];
      const replay = run();
      if (result.outcome === "uncertain" && fault !== "lost proof") assert.deepEqual(replay, result);
      assert.deepEqual(events, prior);
      assert.equal(refs(), before);
      if (fault === "dirty release") unlinkSync(join(path, "local-change"));
      if (fault === "real") {
        assert.ok(pool.status().every(row => row.leaseId !== leaseId));
        assert.equal(trash.list({ status: "trashed" }).length, 2);
        assert.equal(trash.purge({ days: 0 }).length, 2);
      }
    });
  }
  assert.ok(commands.some(([bin]) => bin === "git"));
  for (const [bin, ...args] of commands) {
    assert.ok(!args.some(arg => ["--force", "clean", "reset", "update-ref", "-d", "-D"].includes(arg)), args.join(" "));
    if (bin === "treehouse" && args[0] === "return")
      assert.deepEqual(args, ["return", "--if-lease-id=" + leaseId, "--if-lease-holder=" + leaseHolder, "--", path]);
  }
});

test("an ordinary Trash writer waits for contention and preserves a recoverable move", async t => {
  const pool = createTreehousePoolFixture();
  t.after(() => pool.cleanup());
  const root = join(pool.dir, "trash");
  const first = new TrashStore(root), second = new TrashStore(root);
  const a = join(pool.dir, "a"), b = join(pool.dir, "b");
  writeFileSync(a, "first");
  writeFileSync(b, "second");
  const ordinary = () => second.move({path: b, reason: "fixture", actor: "test"});
  const moved = first.moveRecoverable(a, "test", "fixture", () => assert.throws(ordinary, /busy/), () => {});
  let other!: ReturnType<typeof ordinary>;
  await overlapDirectoryWriter(root, () => { other = ordinary(); });
  assert.notEqual(moved.id, other.id);
  first.restore(moved.id);
  second.restore(other.id);
  assert.equal(readFileSync(a, "utf8"), "first");
  assert.equal(readFileSync(b, "utf8"), "second");
});
