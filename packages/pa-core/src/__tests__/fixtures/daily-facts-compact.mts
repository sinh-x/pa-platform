import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { verifyDailyFactsChild, verifyFixturePaths } from "../../../../../scripts/dev/daily-facts-isolated.mjs";

verifyDailyFactsChild();
assert.throws(() => readFileSync(process.env.DAILY_FACTS_TEST_DECOY!), { code: "ENOENT" });

const { compactByteLimit, decodeCompactFacts } = await import("../../facts/compact-model.js");
const { inspectCompactDay, readCompactDay, withCompactWriter } = await import("../../facts/compact-store.js");
type CompactFacts = import("../../facts/compact-model.js").CompactFacts;

const date = "2026-12-26";
const now = Date.parse("2026-12-27T10:00:00.000Z");
const makeFacts = (): CompactFacts => ({
  version: 1, date, timezone: "Asia/Ho_Chi_Minh", observedAt: new Date(now).toISOString(),
  coverage: { tickets: "complete", deployments: "complete" }, tickets: [], deployments: [],
});
const decode = (facts: CompactFacts) => decodeCompactFacts(Buffer.from(JSON.stringify(facts)), date, now);

test("validates compact fields and dated relationships from the stored bytes", () => {
  const facts = makeFacts();
  assert.deepEqual(JSON.parse(JSON.stringify(decode(facts))), facts);
  assert.throws(() => decodeCompactFacts(Buffer.from(JSON.stringify(facts).replace('"version":1', '"version":1,"vers\\u0069on":1')), date, now), /duplicate-key/);
  assert.throws(() => decode({ ...facts, coverage: { tickets: "unavailable", deployments: "unavailable" } }), /coverage/);
  const linked: CompactFacts = {
    ...facts,
    coverage: { tickets: "partial", deployments: "complete" },
    tickets: [{ id: "APP-18", project: "app", title: "Synthetic ticket", created: false, done: false, work: "linked" }],
    deployments: [{
      id: "d-000001", links: [{ ticketId: "APP-18", role: "launch" }], linkGaps: { current: "withheld" },
      startedAt: "2026-12-25T16:00:00.000Z", endedAt: "2026-12-25T17:15:00.000Z", result: "successful",
    }],
  };
  assert.deepEqual(JSON.parse(JSON.stringify(decode(linked))), linked);
  assert.throws(() => decode({ ...linked, deployments: [] }), /unlinked-ticket/);
  assert.throws(() => decode({ ...linked, deployments: [{ ...linked.deployments[0]!, endedAt: "2026-12-25T17:00:00.000Z" }] }), /interval/);
  assert.throws(() => decode({ ...linked, deployments: [{ ...linked.deployments[0]!, linkGaps: { launch: "unknown" } }] }), /link-gap/);
});

test("compact decoding accepts the exact byte limit and refuses one byte more", () => {
  const bytes = Buffer.alloc(compactByteLimit + 1, 0x20);
  bytes.write(JSON.stringify(makeFacts()));
  assert.deepEqual(decodeCompactFacts(bytes.subarray(0, compactByteLimit), date, now), makeFacts());
  assert.throws(() => decodeCompactFacts(bytes, date, now), /compact-size/);
});

test("recovery checks current durability under the lock, including the first absent tree", async () => {
  const base = process.env.PA_AI_USAGE_HOME!;
  const root = () => base;
  const statistics = join(base, "statistics");
  const folder = join(statistics, "daily-facts/dashboard");
  const saved = join(folder, date + ".json");
  assert.deepEqual(await inspectCompactDay(root, date, now), { state: "absent" });
  assert.equal(existsSync(statistics), false);
  let installed: string | undefined;
  await withCompactWriter(root, async writer => {
    assert.deepEqual(writer.reconcile(date, now, null), { state: "absent" });
    assert.equal(existsSync(statistics), false);
    await assert.rejects(inspectCompactDay(root, date, now), { reason: "busy" });
    assert.deepEqual(readCompactDay(root, date, now), { state: "absent" });
    const first = writer.publish(date, now, null, makeFacts());
    assert.equal(first.state, "observed");
    installed = first.version;
    await assert.rejects(inspectCompactDay(root, date, now), { reason: "busy" });
    assert.deepEqual(readCompactDay(root, date, now), first);
    assert.deepEqual(writer.reconcile(date, now, first.version), first);
    assert.throws(() => writer.publish(date, now, null, makeFacts()), { reason: "conflict" });
  });
  const prior = readFileSync(saved);
  const substitute = join(folder, "substitute");
  writeFileSync(substitute, prior, { mode: 0o600 });
  renameSync(substitute, saved);
  assert.notEqual((await inspectCompactDay(root, date, now) as { version: string }).version, installed);
  await assert.rejects(withCompactWriter(root, writer => writer.reconcile(date, now, installed)), { reason: "conflict" });
  assert.deepEqual(readFileSync(saved), prior);

  chmodSync(statistics, 0o770);
  await assert.rejects(inspectCompactDay(root, date, now), { reason: "unsafe" });
  assert.deepEqual(readFileSync(saved), prior);
});

test("read and recovery refuse linked directories and leave their targets alone", async () => {
  const base = join(process.env.PA_AI_USAGE_HOME!, "unsafe");
  const external = join(process.env.TMPDIR!, "external");
  mkdirSync(base, { mode: 0o755 });
  mkdirSync(external, { mode: 0o755 });
  symlinkSync(external, join(base, "statistics"));
  await assert.rejects(inspectCompactDay(() => base, date, now), { reason: "unsafe" });
  await assert.rejects(withCompactWriter(() => base, writer => writer.reconcile(date, now)), { reason: "unsafe" });
  assert.equal(existsSync(join(external, "daily-facts")), false);
});

test("standalone PA dispatch saves a compact day, checks status and reuses a completed day", async () => {
  const { appendRegistryEvent } = await import("../../registry/index.js");
  const { closeDb } = await import("../../registry/db.js");
  const { runCoreCommand } = await import("../../cli/core-command.js");
  const fixture = join(process.env.TMPDIR!, "command");
  const usage = join(fixture, "usage");
  const config = join(fixture, "config");
  const tickets = join(usage, "tickets");
  const deployments = join(usage, "deployments");
  const repo = join(fixture, "repo");
  for (const path of [tickets, deployments, config, join(repo, ".git")]) mkdirSync(path, { recursive: true });
  const env = {
    PA_AI_USAGE_HOME: usage, PA_PLATFORM_CONFIG: config, PA_REGISTRY_DB: join(deployments, "registry.db"),
  };
  verifyFixturePaths({ ...env, tickets, deployments, repo });
  const savedEnv = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    writeFileSync(join(repo, ".git/HEAD"), "ref: refs/heads/develop\n");
    writeFileSync(join(config, "config.yaml"), JSON.stringify({ repos: { app: { path: repo, prefix: "APP" } } }));
    writeFileSync(join(tickets, ".ticket-store-transaction.lock"), "", { mode: 0o600 });
    writeFileSync(join(tickets, "APP-18.json"), JSON.stringify({ id: "APP-18", project: "app", title: "Synthetic ticket", status: "done" }));
    writeFileSync(join(tickets, "APP-19.json"), JSON.stringify({ id: "APP-19", project: "app", title: "Pending ticket", status: "implementing" }));
    const audit = join(tickets, "audit.jsonl");
    writeFileSync(audit, [
      { timestamp: "2026-12-26T00:00:00.000Z", ticket_id: "APP-18", actor: "fixture", action: "commented", changes: { comments: [0, 1] } },
      { timestamp: "2026-12-26T01:00:00.000Z", ticket_id: "APP-18", actor: "fixture", action: "updated", changes: { status: ["implementing", "done"] } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    const identity = { deployment_id: "d-000018", team: "builder", mode: "implement", runtime: "codex", binary: "cxpa", ticket_id: "APP-18", repo, repo_root: repo } as const;
    appendRegistryEvent({ ...identity, event: "started", timestamp: "2026-12-25T16:30:00.000Z" });
    appendRegistryEvent({ deployment_id: identity.deployment_id, team: identity.team, event: "completed",
      timestamp: "2026-12-25T17:15:00.000Z", status: "success", exit_code: 0 });
    closeDb();
    const original = join(usage, "statistics/daily-facts", date + ".json");
    mkdirSync(join(usage, "statistics/daily-facts"), { recursive: true });
    writeFileSync(original, "full report sentinel");
    const call = async (command: string, extra: string[] = [], binaryName = "cpa") => {
      const stdout: string[] = [], stderr: string[] = [];
      const code = await runCoreCommand(["facts", command, "--date", date, "--json", ...extra], {
        binaryName, now: new Date(now), io: { stdout: text => stdout.push(text), stderr: text => stderr.push(text) },
      });
      return { code, stdout, stderr };
    };
    const { runCompactFactsCommand } = await import("../../facts/compact-command.js");
    const selection = {
      version: "pa-facts-selection/v1", date, operation: "create", expectedVersion: null,
      requestId: "test-request", visitAt: new Date(now).toISOString(),
    };
    const select = async (body: string) => {
      const stdout: string[] = [], stderr: string[] = [];
      const code = await runCompactFactsCommand("ensure", ["--date", date, "--json", "--selection-stdin"],
        { stdout: value => stdout.push(value), stderr: value => stderr.push(value) }, () => now, Readable.from([body]));
      return { code, stdout, stderr };
    };
    const malformed = [
      JSON.stringify(selection).replace('"date":', '"version":"fake","date":'),
      JSON.stringify({ ...selection, requestId: "" }),
      " ".repeat(4097),
    ];
    for (const body of malformed) {
      const attempted = await select(body);
      assert.equal(attempted.code, 1);
      assert.equal(attempted.stdout.length, 1);
      assert.equal(JSON.parse(attempted.stdout[0]!).saved, false);
      assert.equal(attempted.stderr.length, 1);
      assert.match(attempted.stderr[0]!, /^PA rejected the Daily Facts request\.\nCondition: /);
      assert.doesNotMatch(attempted.stderr[0]!, /test-request|fake|fixture/);
      assert.equal((attempted.stderr[0]!.match(/Condition:|Source:|Reason:|Correction:|Resume Action:/g) ?? []).length, 5);
    }
    const absent = await call("status");
    assert.deepEqual(JSON.parse(absent.stdout[0]!), { version: "pa-facts-status/v1", date, state: "absent" });
    assert.equal(absent.code, 0);
    assert.equal(existsSync(join(usage, "statistics/daily-facts/dashboard")), false);
    const mutex = join(tickets, ".ticket-store-transaction.lock");
    const held = spawn("/bin/flock", ["--exclusive", mutex, "/bin/sh", "-c",
      "printf 'locked\\n'; IFS= read -r line"], { stdio: ["pipe", "pipe", "ignore"] });
    const exited = once(held, "exit");
    try {
      const ready = await Promise.race([once(held.stdout, "data"), exited.then(() => [])]);
      assert.equal(String(ready[0]), "locked\n");
      const settled = readFileSync(audit);
      try {
        const pending = JSON.stringify({ timestamp: "2026-12-26T16:59:59.000Z", ticket_id: "APP-19",
          actor: "fixture", action: "commented", changes: { comments: [0, 1] } });
        writeFileSync(audit, pending + "\n", { flag: "a" });
        const whileUnsettled = await call("ensure");
        assert.equal(whileUnsettled.code, 1);
        assert.equal(JSON.parse(whileUnsettled.stdout[0]!).outcome, "busy");
        assert.match(whileUnsettled.stderr[0]!, /^PA could not complete the Daily Facts operation\.\nCondition: .*Wait for the other PA operation to finish/);
        assert.equal(existsSync(join(usage, "statistics/daily-facts/dashboard")), false);
      } finally { writeFileSync(audit, settled); }
    } finally {
      held.stdin.end("release\n");
      await exited;
    }
    const result = await call("ensure");
    assert.equal(result.code, 0, result.stderr.join("\n"));
    assert.deepEqual(JSON.parse(result.stdout[0]!), {
      version: "pa-facts-ensure/v1", date, outcome: "created", saved: true, observedAt: new Date(now).toISOString(),
    });
    const file = join(usage, "statistics/daily-facts/dashboard", date + ".json");
    const first = readFileSync(file);
    const facts = decodeCompactFacts(first, date, now);
    assert.deepEqual(facts.tickets.map(ticket => ticket.id), ["APP-18"]);
    assert.equal(facts.tickets[0]?.work, "comment_and_change");
    assert.equal(facts.tickets[0]?.done, true);
    assert.deepEqual(facts.deployments[0], { id: "d-000018", links: [{ ticketId: "APP-18", role: "both" }],
      startedAt: "2026-12-25T16:30:00.000Z", endedAt: "2026-12-25T17:15:00.000Z", result: "successful" });
    const stable = await call("ensure", ["--reconcile-only"], "ppa");
    assert.equal(stable.code, 0, stable.stderr.join("\n"));
    assert.equal(JSON.parse(stable.stdout[0]!).outcome, "stable-present");
    const reused = await call("ensure", [], "ppa");
    assert.equal(reused.code, 0, reused.stderr.join("\n"));
    assert.equal(JSON.parse(reused.stdout[0]!).outcome, "reused");
    assert.deepEqual(readFileSync(file), first);
    assert.equal(readFileSync(original, "utf8"), "full report sentinel");
    // A claimed visit can wait behind a long collection without losing
    // its original visit time. A much older pipe record is invalid.
    const stale = await select(JSON.stringify({ ...selection, visitAt: new Date(now - 93 * 60_000).toISOString() }));
    assert.equal(stale.code, 1);
    const restricted = await select(JSON.stringify({ ...selection, visitAt: new Date(now - 70_000).toISOString() }));
    assert.equal(restricted.code, 0, restricted.stderr.join("\n"));
    assert.equal(JSON.parse(restricted.stdout[0]!).saved, false);
    assert.equal(JSON.parse(restricted.stdout[0]!).publication, undefined);
    writeFileSync(file, "{}\n");
    try {
      for (const command of ["status", "ensure"]) {
        const broken = await call(command);
        assert.equal(broken.code, 1);
        assert.equal(JSON.parse(broken.stdout[0]!).reason, "invalid");
        assert.match(broken.stderr[0]!, /PA owner with read access to inspect the date and saved summary/);
        assert.doesNotMatch(broken.stderr[0]!, /pa facts --help|rejected the Daily Facts request/);
        assert.equal(readFileSync(file, "utf8"), "{}\n");
      }
    } finally { writeFileSync(file, first); }
  } finally {
    closeDb();
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("Daily Facts diagnostics keep opaque thrown values off both command streams", async () => {
  const { runCompactFactsCommand } = await import("../../facts/compact-command.js");
  const marker = "synthetic-secret-marker";
  const inaccessible = Object.defineProperty(new Error(marker), "name", { get() { throw Error(marker); } });
  const hostile = new Proxy({}, {
    get() { throw Error(marker); },
    getPrototypeOf() { throw Error(marker); },
    ownKeys() { throw Error(marker); },
  });
  const values = [undefined, null, marker, inaccessible, hostile,
    new Error(`${marker}\n\u001b[31m${"😀".repeat(4000)}`, { cause: { marker } })];
  for (const value of values) {
    const stdout: string[] = [], stderr: string[] = [];
    const code = await runCompactFactsCommand("ensure", ["--date", date, "--json", "--selection-stdin"],
      { stdout: text => stdout.push(text), stderr: text => stderr.push(text) }, () => now, {
        [Symbol.asyncIterator]() { throw value; },
      });
    assert.equal(code, 1);
    assert.equal(stdout.length, 1);
    assert.deepEqual(JSON.parse(stdout[0]!), { version: "pa-facts-ensure/v1", date, outcome: "unsafe", saved: false, reason: "unsafe" });
    assert.equal(stderr.length, 1);
    assert.equal(stderr[0]!.match(/Condition:|Source:|Reason:|Correction:|Resume Action:/g)?.length, 5);
    assert.ok(stderr[0]!.length <= 2000);
    assert.match(stderr[0]!, /^PA could not complete the Daily Facts operation\.\nCondition: [^\r\n]+$/);
    assert.doesNotMatch(stderr[0]!, /synthetic-secret-marker|[\r\u001b]/);
    assert.match(stderr[0]!, /pa facts status --date 2026-12-26 --json/);
  }
  const stdout: string[] = [], stderr: string[] = [];
  const code = await runCompactFactsCommand("ensure", ["--date", marker, "--json"],
    { stdout: text => stdout.push(text), stderr: text => stderr.push(text) }, () => now);
  assert.equal(code, 1);
  assert.deepEqual(stdout.map(line => JSON.parse(line)), [{ version: "pa-facts-ensure/v1", outcome: "invalid", saved: false, reason: "invalid" }]);
  assert.equal(stderr.length, 1);
  assert.doesNotMatch(stderr[0]!, /synthetic-secret-marker|pa facts status --date/);
  assert.match(stderr[0]!, /pa facts --help/);
  for (const operation of ["status", "ensure"] as const) {
    for (const flags of [[], ["--json", "--json"], ["--json", "--date", date]]) {
      const out: string[] = [], err: string[] = [];
      const result = await runCompactFactsCommand(operation, ["--date", date, ...flags],
        { stdout: text => out.push(text), stderr: text => err.push(text) }, () => now);
      assert.equal(result, 1);
      assert.equal(out.length, 1);
      assert.deepEqual(JSON.parse(out[0]!), operation === "status"
        ? { version: "pa-facts-status/v1", date, state: "invalid", reason: "invalid" }
        : { version: "pa-facts-ensure/v1", date, outcome: "invalid", saved: false, reason: "invalid" });
      assert.equal(err.length, 1);
      assert.match(err[0]!, /^PA rejected the Daily Facts request\.\nCondition: .*pa facts --help.*--date YYYY-MM-DD and --json exactly once/);
      assert.doesNotMatch(err[0]!, /storage|pa facts status --date|reconcile-only/);
      assert.ok(err[0]!.length <= 2000);
    }
  }
});

test("a malformed native return or an opaque exception after rename keeps the save unconfirmed", async () => {
  const require = createRequire(import.meta.url);
  const path = require.resolve("../../../dist/daily-facts.node");
  const native = require(path);
  const moduleRecord = require.cache[path]!;
  const { runCompactFactsCommand } = await import("../../facts/compact-command.js");
  const configured = process.env.PA_AI_USAGE_HOME!;
  const registry = process.env.PA_REGISTRY_DB!;
  try {
    for (const throws of [false, true]) {
      const usage = join(process.env.TMPDIR!, "uncertain-" + throws);
      const db = join(usage, "deployments/registry.db");
      verifyFixturePaths({ usage, db });
      mkdirSync(join(usage, "tickets"), { recursive: true });
      mkdirSync(join(usage, "deployments"));
      process.env.PA_AI_USAGE_HOME = usage;
      process.env.PA_REGISTRY_DB = db;
      const { appendRegistryEvent } = await import("../../registry/index.js");
      const { closeDb } = await import("../../registry/db.js");
      appendRegistryEvent({ deployment_id: "d-000055", team: "builder", event: "started", timestamp: "2026-12-01T00:00:00.000Z" });
      closeDb();
      const stdout: string[] = [], stderr: string[] = [];
      let writes = 0;
      const publish = (...args: unknown[]) => {
        writes++;
        native.publishChild(...args);
        if (throws) throw new Proxy({}, { get() { throw Error("synthetic-secret-marker"); } });
        return { secret: "synthetic-secret-marker" };
      };
      moduleRecord.exports = Object.create(native, { publishChild: { value: publish } });
      const code = await runCompactFactsCommand("ensure", ["--date", date, "--json"],
        { stdout: text => stdout.push(text), stderr: text => stderr.push(text) }, () => now);
      assert.equal(code, 1);
      assert.equal(writes, 1);
      assert.deepEqual(stdout.map(line => JSON.parse(line)), [{ version: "pa-facts-ensure/v1", date,
        outcome: "unconfirmed", saved: false, reason: "unconfirmed" }]);
      assert.equal(stderr.length, 1);
      assert.doesNotMatch(stderr[0]!, /synthetic-secret-marker/);
      assert.match(stderr[0]!, /read-only, no new approval/);
      assert.match(stderr[0]!, /^PA could not confirm the Daily Facts save\.\nCondition: /);
      assert.doesNotMatch(stderr[0]!, /\.{3}/);
      assert.match(stderr[0]!, /ask the PA owner/);
      assert.match(stderr[0]!, /Leave the file in place/);
      assert.ok(stderr[0]!.length <= 2000);
      assert.match(stderr[0]!, /Once the prior writer exits.*pa facts ensure --date 2026-12-26 --json --reconcile-only/);
      assert.equal(readCompactDay(() => usage, date, now).state, "observed");
    }
  } finally {
    moduleRecord.exports = native;
    process.env.PA_AI_USAGE_HOME = configured;
    process.env.PA_REGISTRY_DB = registry;
  }
});

test("all first-publication sync boundaries hold failures and keep complete bytes", async () => {
  const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const sync = fs.fsyncSync;
  const close = fs.closeSync;
  for (let failure = 0; failure <= 11; failure++) {
    const root = join(process.env.TMPDIR!, "sync-" + failure);
    const dateFile = join(root, "statistics", "daily-facts", "dashboard", date + ".json");
    mkdirSync(root, { mode: 0o700 });
    const trace: string[] = [];
    let syncCount = 0;
    const filename = (fd: number) => basename(readlinkSync(`/proc/self/fd/${fd}`)).replace(/^\.daily-facts-.*\.tmp$/, "<stage>");
    fs.fsyncSync = fd => {
      trace.push(filename(fd));
      if (++syncCount === failure) throw Object.assign(Error("synthetic sync failure"), { code: "EIO" });
      if (failure === 0 && syncCount === 8) assert.equal(existsSync(dateFile), true);
      sync(fd);
    };
    fs.closeSync = fd => {
      if (filename(fd) === "<stage>") trace.push("close stage");
      close(fd);
    };
    syncBuiltinESMExports();
    try {
      const attempt = withCompactWriter(() => root, writer => writer.publish(date, now, null, makeFacts()));
      if (!failure) {
        assert.equal((await attempt).state, "observed");
        assert.deepEqual(trace, ["statistics", "sync-0", "daily-facts", "statistics", "dashboard",
          "daily-facts", "<stage>", "close stage", "dashboard", "daily-facts", "statistics", "sync-0"]);
      } else {
        await assert.rejects(attempt, failure <= 7 ? /synthetic sync failure/ : { reason: "unconfirmed" });
        if (failure <= 7) assert.equal(existsSync(dateFile), false);
        else assert.deepEqual(JSON.parse(readFileSync(dateFile, "utf8")), makeFacts());
      }
    } finally {
      fs.fsyncSync = sync;
      fs.closeSync = close;
      syncBuiltinESMExports();
    }
    const before = existsSync(dateFile) ? readFileSync(dateFile) : undefined;
    const observation = await inspectCompactDay(() => root, date, now);
    const reconciled = await withCompactWriter(() => root, writer => writer.reconcile(date, now));
    assert.deepEqual(reconciled, observation);
    if (before) assert.deepEqual(readFileSync(dateFile), before);
  }
});

test("replacement sync boundaries preserve the earlier bytes or leave a complete unconfirmed file", async () => {
  const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const sync = fs.fsyncSync;
  const next = { ...makeFacts(), observedAt: new Date(now + 1000).toISOString() };
  for (let failure = 1; failure <= 5; failure++) {
    const root = join(process.env.TMPDIR!, "replace-sync-" + failure);
    const file = join(root, "statistics", "daily-facts", "dashboard", date + ".json");
    verifyFixturePaths({ root, file });
    mkdirSync(root, { mode: 0o700 });
    const first = await withCompactWriter(() => root, writer => writer.publish(date, now, null, makeFacts()));
    assert.equal(first.state, "observed");
    const earlier = readFileSync(file);
    let count = 0;
    fs.fsyncSync = fd => {
      if (++count === failure) throw Object.assign(Error("synthetic replacement sync failure"), { code: "EIO" });
      sync(fd);
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(withCompactWriter(() => root, writer => writer.publish(date, now + 1000, first.version, next)),
        failure === 1 ? /synthetic replacement sync failure/ : { reason: "unconfirmed" });
    } finally {
      fs.fsyncSync = sync;
      syncBuiltinESMExports();
    }
    if (failure === 1) assert.deepEqual(readFileSync(file), earlier);
    else assert.deepEqual(decodeCompactFacts(readFileSync(file), date, now + 1000), next);
    const before = readFileSync(file);
    assert.deepEqual(await withCompactWriter(() => root, writer => writer.reconcile(date, now + 1000)),
      readCompactDay(() => root, date, now + 1000));
    assert.deepEqual(readFileSync(file), before);
  }
});

test("a fresh status call reconciles only current storage after the writer is killed", async () => {
  const entry = fileURLToPath(new URL("./daily-facts-interrupt.mts", import.meta.url));
  const loader = fileURLToPath(new URL("../../../node_modules/tsx/dist/loader.mjs", import.meta.url));
  for (const phase of ["before-rename", "after-rename", "after-sync"]) {
    const root = join(process.env.TMPDIR!, phase);
    mkdirSync(root, { mode: 0o700 });
    const outcome = spawnSync(process.execPath, ["--import", loader, entry, root, phase], { stdio: "inherit" });
    assert.ifError(outcome.error);
    assert.equal(outcome.signal, "SIGKILL");
    const observation = await inspectCompactDay(() => root, date, now);
    assert.equal(observation.state, phase === "before-rename" ? "absent" : "observed");
    assert.deepEqual(await withCompactWriter(() => root, writer => writer.reconcile(date, now)), observation);
  }
});
