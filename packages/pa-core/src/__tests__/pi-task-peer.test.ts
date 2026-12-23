import { runCoreCommand } from "../cli/core-command.js";
import { randomUUID } from "node:crypto";
import { emitPidEvent, emitTrackedStart } from "../deploy/events.js";
import { closeDb } from "../registry/db.js";
import { createDeploymentTaskSnapshot, deploymentTaskSnapshotPath, writeDeploymentTaskSnapshot } from "../deploy/task-snapshot.js";
import { humanTaskPublication, recordTrackedPiChild } from "../deploy/pi-task-current.js";

import test, { type TestContext } from "node:test";
import { taskJournal } from "../deploy/task-journal.js";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import { mkdirSync, readFileSync, writeFileSync, renameSync, symlinkSync, existsSync, mkdtempSync, rmSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const addon = fileURLToPath(new URL("../../dist/pi-task-peer.node", import.meta.url));

test("Linux build stops without headers and cannot leave a stale task peer", { skip: process.platform !== "linux" }, () => {
  const root = mkdtempSync(join(tmpdir(), "pa-peer-build-"));
  try {
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "dist"));
    const output = join(root, "dist/pi-task-peer.node");
    const script = join(root, "scripts/build-task-peer.mjs");
    writeFileSync(output, "stale");
    writeFileSync(script, readFileSync(new URL("../../scripts/build-task-peer.mjs", import.meta.url)));
    const result = spawnSync(process.execPath, [script], { env: { PATH: "", NO_COLOR: "1" }, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /PA build stopped.*Node.js headers and C compiler/);
    assert.equal(existsSync(output), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("V14: a connected peer must be the pinned child, including after a crash", {
  skip: process.platform !== "linux" || !existsSync(addon), timeout: 10000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), "pa-peer-"));
  const path = join(root, "task-current.sock");
  const open = createRequire(import.meta.url)(addon);
  const child = spawn(process.execPath, ["-e", `
    const open = require(process.argv[1]);
    const fd = open(process.argv[2], 0);
    if (open.credentials(fd) !== undefined) throw Error("accepted listener");
    require("node:net").createServer(s => {
      s.on("data", data => { process.send({ data: data.toString(), peer: open.credentials(s._handle.fd) }); s.end("confirmed"); });
    }).listen({fd}, () => process.send("ready"));
  `, addon, path], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); rmSync(root, { recursive: true, force: true }); });
  assert.equal((await once(child, "message"))[0], "ready");
  const ino = lstatSync(path).ino;
  assert.equal(open(path, process.pid), undefined, "same user, wrong process");
  assert.equal(open(path, 0), undefined, "cannot replace another listener");
  const socket = new Socket({ fd: open(path, child.pid), readable: true, writable: true });
  const fd = (socket as unknown as { _handle: { fd: number } })._handle.fd;
  for (const invalid of [-1, NaN, Infinity, fd + 0.5, fd + 2 ** 32, String(fd), null]) {
    assert.equal(open.credentials(invalid), undefined);
  }
  assert.deepEqual(open.credentials(fd), { pid: child.pid, uid: process.getuid!() });
  const reply = once(socket, "data");
  const received = once(child, "message");
  socket.write("challenge");
  assert.deepEqual((await received)[0], { data: "challenge", peer: { pid: process.pid, uid: process.getuid!() } });
  assert.equal((await reply)[0].toString(), "confirmed");
  socket.destroy();
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  assert.equal(open(path, child.pid), undefined);
  assert.equal(open(path, 0), undefined);
  assert.equal(lstatSync(path).ino, ino);
});

function trackedFixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "pa-pi-"));
  const original = process.env;
  const id = "d-123abc", session = randomUUID(), repo = join(home, "repo");
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(join(home, "config.yaml"), "repos:\n  demo:\n    path: " + repo + "\n    prefix: EX\n");
  const dir = join(home, "deployments", id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  process.env = { ...original, PA_PLATFORM_CONFIG: home, PA_DEPLOYMENT_ID: id, PA_DEPLOYMENT_DIR: dir, PA_AI_USAGE_HOME: home, PA_REGISTRY_DB: join(home, "registry.db") };
  t.after(() => { closeDb(); process.env = original; rmSync(home, { recursive: true, force: true }); });
  writeFileSync(join(dir, "session-id-pi.txt"), session, { mode: 0o600 });
  const now = new Date();
  const earlier = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
  const startedAt = earlier(8);
  emitTrackedStart({ deploymentId: id, runtime: "pi", binary: "ppa", team: "demo", repo, repoRoot: repo, worktreeRoot: repo,
    startedAt, note: "ppa-run/v1 track-only" });
  const path = deploymentTaskSnapshotPath(dir);
  return { dir, id, path, repo, session, now, earlier, startedAt };
}

test("Pi journal timers require a live child on the same selection and revision", {
  skip: process.platform !== "linux" || !existsSync(addon), timeout: 20000,
}, async t => {
  const { dir, id, path, repo, startedAt } = trackedFixture(t);
  const journal = taskJournal(dir, id, "G", () => {});
  writeFileSync(join(dir, "task-owner.json"), JSON.stringify({ deployment: id, runtime: "pi", generation: "G" }), { mode: 0o600 });
  assert.equal(journal.submit("add", { action: "add", text: "Live work" }).state, "committed");
  assert.equal(journal.submit("start", { action: "start", id: 1 }).state, "committed");
  const view = journal.read();
  assert.equal(view.state, "current");
  const at = (minutes: number) => new Date(Date.parse(view.snapshot.updatedAt) + minutes * 60_000);
  const status = async (minutes: number) => {
    const out: string[] = [];
    assert.equal(await runCoreCommand(["status", id], { now: at(minutes),
      io: { stdout: line => out.push(line), stderr: line => assert.fail(line) } }), 0);
    return out.join("");
  };
  const module = new URL("../../dist/deploy/pi-task-current.js", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { startPiTaskPublisher } from "${module}";
    let peer, current, change, calls;
    process.on("message", msg => {
      peer ??= startPiTaskPublisher(process.argv[1], async () => {
        if (change && ++calls === 2) peer.invalidate();
        return current;
      });
      peer.invalidate();
      current = msg.token;
      change = msg.change;
      calls = 0;
      process.send("ready");
    });
  `, id], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => { child.kill(); });
  const select = async (token: string, change = false) => {
    const reply = once(child, "message");
    child.send({ token, change });
    assert.equal((await reply)[0], "ready");
  };
  const pid = child.pid!;
  const piTaskLaunchDigest = recordTrackedPiChild(id, pid, startedAt, repo);
  emitPidEvent({ deploymentId: id, team: "demo", pid, piTaskLaunchDigest });
  for (const minutes of [5, 8]) assert.match(await status(minutes), /saved 0s/);
  await select("0".repeat(64));
  assert.match(await status(8), /saved 0s/);
  await select(view.token, true);
  assert.match(await status(8), /saved 0s/);
  await select(view.token);
  assert.match(await status(8), /running 8m/);
  assert.equal(journal.submit("extra", { action: "add", text: "Next" }).state, "committed");
  assert.ok((await humanTaskPublication(path, id, "pi", true, at(8))).unverifiedSave);
});

test("a tracked child confirms only its live publication and loses authority on invalidation or replacement", {
  skip: process.platform !== "linux" || !existsSync(addon), timeout: 20000,
}, async t => {
  const { dir, id, path, repo, session, now, earlier, startedAt } = trackedFixture(t);
  const snapshot = createDeploymentTaskSnapshot({ deploymentId: id, updatedAt: earlier(5), nextId: 2,
    tasks: [{ id: 1, text: "Verify timing", startedAt: earlier(7), status: "in_progress", order: 1, dependencies: [] }] });
  writeDeploymentTaskSnapshot(path, snapshot);

  const read = () => humanTaskPublication(path, id, "pi", true, now);
  const module = new URL("../../dist/deploy/pi-task-current.js", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { startPiTaskPublisher } from "${module}";
    let publisher;
    process.on("message", msg => {
      try {
        publisher ??= startPiTaskPublisher(process.argv[1], process.argv[2]);
        publisher.invalidate();
        if (msg === "close") publisher.close();
        else if (msg !== "invalidate") publisher.published(msg);
        process.send("ready");
      } catch (error) { process.send(error.stack); }
    });
  `, id, session], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => { child.kill(); });
  const send = async (cmd: object | string) => {
    const reply = once(child, "message");
    child.send(cmd);
    assert.equal((await reply)[0], "ready");
  };
  const pid = child.pid!;
  const piTaskLaunchDigest = recordTrackedPiChild(id, pid, startedAt, repo);
  emitPidEvent({ deploymentId: id, team: "demo", pid, piTaskLaunchDigest });
  assert.ok((await read()).unverifiedSave);
  await send(snapshot);
  assert.equal((await read()).notice, undefined);
  const cli = async (args: string[], at = now) => {
    const out: string[] = [], errors: string[] = [];
    const exit = await runCoreCommand(args, { now: at, io: { stdout: line => out.push(line), stderr: line => errors.push(line) } });
    assert.deepEqual(errors, []);
    assert.equal(exit, 0);
    return out.join("");
  };
  const json = () => cli(["context", "--deployment", id, "--json"]).then(raw => JSON.parse(raw).todo);
  const tasks = await json();
  assert.deepEqual(tasks, { tasks: [{ id: 1, text: "Verify timing", status: "in_progress", order: 1, dependencies: [] }], total: 1, completed: 0 });
  assert.match(await cli(["status", id], new Date(earlier(4))), /running 3m/);
  const reads = [["status", id], ["context", "--deployment", id], ["context"]];
  for (const args of reads) assert.match(await cli(args), /running 7m/);
  await send("invalidate");
  for (const args of reads) assert.match(await cli(args), /saved 2m/);
  assert.deepEqual(await json(), tasks);
  assert.match((await read()).notice!, /age 5m/);
  await send(snapshot);
  assert.equal((await read()).frozenAt, undefined);
  const bytes = readFileSync(path);
  writeFileSync(path, bytes + " ");
  assert.ok((await read()).unverifiedSave);
  writeFileSync(path, bytes);
  assert.ok((await humanTaskPublication(path, id, "pi", true, now, performance.now() - 1)).unverifiedSave);
  assert.ok((await humanTaskPublication(path, id, "pi", false, now)).unverifiedSave);
  child.kill("SIGSTOP");
  try {
    const before = performance.now();
    assert.ok((await read()).unverifiedSave, "a stopped publisher cannot confirm a read");
    assert.ok(performance.now() - before < 500, "the exchange must release the caller");
  } finally { child.kill("SIGCONT"); }
  const receipt = join(dir, "pi-task-launch.json");
  renameSync(receipt, receipt + ".old");
  assert.ok((await read()).unverifiedSave);
  writeFileSync(receipt, readFileSync(receipt + ".old"), { mode: 0o600 });
  assert.ok((await read()).unverifiedSave, "replaced launch receipt");
  const endpoint = join(dir, "task-current.sock");
  renameSync(endpoint, endpoint + ".old");
  symlinkSync(endpoint + ".old", endpoint);
  assert.ok((await read()).unverifiedSave);
  await send("close");
  assert.ok(lstatSync(endpoint).isSymbolicLink(), "shutdown preserves a replacement");
});
