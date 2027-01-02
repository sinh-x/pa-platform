import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import { disclosure, fileDigest, plan, sha, type Runtime } from "../deploy/agy-assignment.js";
import { observeChecks, type Link, type PhaseEvidence } from "../deploy/agy-phase.js";
import { classify, type Job, type Readbacks } from "../deploy/agy-result.js";
import { planAgy } from "../deploy/agy-run.js";
import { supervisor, type Host, type Launch, type Registration } from "../deploy/agy-supervisor.js";

function events(job: Job, ...names: string[]) {
  let turn = 0;
  return Buffer.from(names.map((event, i) => {
    if (event === "begin") turn++;
    return JSON.stringify({ job, sequence: i + 1, turn, event, question: event === "question" ? "q" : undefined }) + "\n";
  }).join(""));
}

function expectedObjective(a: Launch["scope"]["assignment"]) {
  return `${a.ticket} ${a.phase} parent ${a.parent} start ${a.start}: follow brief ${a.brief} sha256 ${a.digest}`;
}

function fixture(t: TestContext, pane = false) {
  const root = mkdtempSync(join(tmpdir(), "agy-supervision-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const primary = join(root, "primary ' repo"), checkout = join(root, "target"), brief = join(root, "brief ' $(false)");
  function git(cwd: string, ...args: string[]) {
    return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args],
      { cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  }
  git(root, "init", "-q", "-b", "main", primary);
  writeFileSync(join(primary, "code"), "before");
  git(primary, "add", "code");
  git(primary, "commit", "-qm", "base");
  git(primary, "worktree", "add", "-q", "-b", "feature/FIX-1", checkout);
  const start = git(checkout, "rev-parse", "HEAD");
  writeFileSync(brief, "Fix code and verify behavior. Supply a report and update FIX-1.");
  const parent = "d-111111", intent = "original", ticket = "FIX-1", project = "fixture", branch = "feature/FIX-1";
  const launch: Launch = {
    scope: {
      assignment: { intent, parent, issuer: "agy", child: "agy", ticket, version: "v1", project, phase: "P4",
        attempt: 1, primary, checkout, branch, start, brief, digest: fileDigest(brief), obligation: "fix",
        route: pane ? "pane" : "background", paths: ["code"], generated: ["generated"], checks: ["behavior"],
        declaration: { kind: "pair", ref: "owner-ref", effects: [
          { kind: "phase", target: checkout, before: start, operation: "change", id: "fix", owner: "builder", expected: "fixed" },
          { kind: "ticket", target: "fixture/FIX-1", before: "v1", operation: "change", id: "update", owner: "tickets", expected: "v2" },
        ] } },
      manager: { id: parent, runtime: "agy", primary, project, ticket, team: "builder", mode: "manager", status: "running", process: "manager-start" },
      accepted: { ticket, version: "v1", project, branch }, adapter: "paired", guide: "v1",
      ...(pane ? { direction: { parent, intent, operator: "operator", pane: "p1" } } : {}),
    },
    account: "fixture", binary: "binary", release: "paired", permissions: "unchanged", job: "job", root: "conversation",
    lease: "original", model: "carbon", effort: "xhigh", selected: { model: "gemini-4-carbon-high", level: "high" },
    inventory: ["gemini-pro-orchestrator", "gemini-pro-orchestrator-neon",
      ...["4-neon", "4-carbon", "4-hydrogen", "helium"].flatMap(family =>
        ["low", "medium", "high", "xhigh"].filter(level => family !== "4-carbon" || level !== "xhigh")
          .map(level => "gemini-" + family + "-" + level))].map(id => id + "\tDisplay\n").join(""),
  };
  const a = launch.scope.assignment;
  const rows: Registration[] = [], notices: string[] = [];
  let exit: ReturnType<Host["exit"]>;
  const evidence: ReturnType<Host["read"]> = { responses: new Map(), effects: new Map() };
  const host: Host = {
    current: () => launch, acknowledged: () => rows[0], registered: () => rows, running: () => exit ? undefined : rows[0],
    announce: (_, notice) => notices.push(notice), exit: () => exit, read: () => evidence,
  };
  function open() {
    const db = new Database(join(root, "private.db"), process.env.PA_SQLITE_NATIVE_BINDING
      ? { nativeBinding: process.env.PA_SQLITE_NATIVE_BINDING } : {});
    t.after(() => db.close());
    return db;
  }
  const connect = () => supervisor(open(), host);
  const db = open(), s = supervisor(db, host);
  function reserve() {
    const key = s.reserve(launch);
    rows.push({ child: "d-222222", pid: 17, process: "17-start", runtime: a.child, job: launch.job,
      checkout: a.checkout, branch: a.branch, start, parent, key, intent, args: plan(launch.scope).args, ...(pane ? { pane: { name: "p1", foreground: [17] } } : {}) });
  }
  function begin() {
    reserve();
    s.register(intent);
    return s.takeover(intent);
  }
  function finish(job: Job, names = ["begin", pane ? "idle" : "result"], reason: "clean" | "abandoned" = "clean") {
    exit = { job, registration: rows[0], exit: reason, bytes: events(job, ...names) };
  }
  function fix(link: Link, job: Job, extra = false) {
    writeFileSync(join(checkout, "code"), "fixed");
    if (extra) writeFileSync(join(checkout, "other"), "outside");
    git(checkout, "add", "code", ...(extra ? ["other"] : []));
    git(checkout, "commit", "-qm", "fix");
    writeFileSync(join(checkout, "generated"), "input");
    const commit = git(checkout, "rev-parse", "HEAD");
    const tested = observeChecks(a, link, (_, cwd) => readFileSync(join(cwd, "code"), "utf8") === "fixed" ? 0 : 1);
    const path = "reports/builder-session.html";
    mkdirSync(join(root, "reports"));
    writeFileSync(join(root, path), "<h1>Fix " + commit + "</h1>");
    const proof: PhaseEvidence = { tested, change: { link, commit, objective: "fixed" },
      report: { root, path, producer: link.child, digest: fileDigest(join(root, path)), link, commit } };
    evidence.phaseEvidence = proof;
    const effect = a.declaration.effects[1];
    // Disposable ticket owner records the attributable operation and
    // independently reads back its current revision.
    const ticketPath = join(root, "ticket.json");
    writeFileSync(ticketPath, JSON.stringify({ project, ticket, version: "v1" }));
    const previous = JSON.parse(readFileSync(ticketPath, "utf8"));
    assert.equal(previous.version, effect.before);
    writeFileSync(ticketPath, JSON.stringify({ ...previous, version: "v2", operation: { job, effect } }));
    const current = JSON.parse(readFileSync(ticketPath, "utf8"));
    const state = { kind: "ticket" as const, expected: current.version,
      target: current.project + "/" + current.ticket, owner: "tickets" };
    evidence.effects = new Map([[effect.id, { state, receipt: current.operation }]]);
    return proof;
  }
  return { launch, a, intent, db, s, connect, reserve, begin, finish, fix, git, host, evidence, rows, notices };
}

for (const pane of [false, true]) {
  for (const [issuer, child] of [["agy", "agy"], ...["pi", "claudecode", "codex"].flatMap(r =>
    [["agy", r], [r, "agy"]])] as [Runtime, Runtime][]) {
    test(issuer + " to " + child + (pane ? " directed pane" : " background"), t => {
      const f = fixture(t, pane);
      const { scope } = f.launch;
      scope.manager.runtime = f.a.issuer = issuer;
      f.a.child = child;
      const printed = plan(scope);
      assert.deepEqual(plan(scope, child), printed);
      assert.equal(printed.args.includes("--result-ref"), child === "agy");
      const echo = "pa() { printf '%s\\n' \"$@\"; }\n" + printed.command;
      const expectedArgs = ["--team", "builder", "--mode", "implement", "--ticket", f.a.ticket, "--ticket-worktree",
        ...(!pane ? ["--headless"] : []), "--objective", expectedObjective(f.a),
        ...(child === "agy" ? ["--result-ref", f.a.declaration.ref] : [])];
      assert.deepEqual(printed.args, expectedArgs);
      assert.deepEqual(execFileSync("/bin/sh", ["-c", echo], { encoding: "utf8" }).trimEnd().split("\n"),
        ["run", child === "claudecode" ? "claude" : child, ...expectedArgs]);
      if (child === "agy") assert.ok("error" in planAgy(printed.args));
      assert.throws(() => f.s.read(f.intent));
      assert.deepEqual(f.notices, []);
      const { native } = f.begin();
      assert.deepEqual(f.notices, ["Required results: 2"]);
      assert.deepEqual(native, child === "agy" ? ["--model", "gemini-4-carbon-high", pane ? "-i" : "-p"] : undefined);
      assert.throws(() => f.s.takeover(f.intent));
    });
  }

  test("registration, pane process and takeover must still match " + pane, t => {
    const f = fixture(t, pane);
    f.reserve();
    const row = f.rows.pop()!;
    assert.throws(() => f.s.register(f.intent));
    f.rows.push({ ...row, pid: 0 });
    assert.throws(() => f.s.register(f.intent));
    if (pane) {
      f.rows[0] = { ...row, pane: { name: "p1", foreground: [77] } };
      assert.throws(() => f.s.register(f.intent));
    }
    f.rows[0] = row;
    f.s.register(f.intent);
    f.host.acknowledged = () => undefined;
    assert.throws(() => f.s.takeover(f.intent));
    f.host.acknowledged = () => row;
    const saved = structuredClone(f.launch);
    for (const key of ["binary", "release", "account", "inventory", "model", "job", "lease", "permissions"] as const) {
      f.launch[key] += "changed";
      assert.throws(() => f.s.takeover(f.intent));
      f.launch[key] = saved[key];
    }
    f.launch.selected.level = "low";
    assert.throws(() => f.s.takeover(f.intent));
    f.launch.selected.level = "high";
    row.process = "replacement";
    assert.throws(() => f.s.takeover(f.intent));
    row.process = "17-start";
    f.a.declaration.ref = "replacement";
    assert.throws(() => f.s.takeover(f.intent));
    f.a.declaration.ref = "owner-ref";
    writeFileSync(f.a.brief, "changed");
    assert.throws(() => f.s.takeover(f.intent));
    assert.deepEqual(f.notices, []);
  });
}

test("PAP-511 the saved inventory stays strict at reservation and at takeover", t => {
  const row = (id: string) => id + "\tDisplay\n";
  const additions = ["claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5-5-high",
    "claude-sonnet-5-5-low", "claude-sonnet-5-5-medium", "claude-sonnet-5-5-high"].map(row);
  const unproven = (saved: string) => [saved + additions.join(""), ...additions.map(added => saved + added),
    saved.replace(row("gemini-helium-low"), ""), saved.replace(row("gemini-pro-orchestrator"), "")];

  // Each refused launch differs from the accepted one in its inventory only.
  const first = fixture(t), { inventory } = first.launch;
  for (const changed of unproven(inventory)) {
    assert.notEqual(changed, inventory);
    first.launch.inventory = changed;
    assert.throws(() => first.s.reserve(first.launch));
  }
  first.launch.inventory = inventory;
  // An altered snapshot can be valid by itself. It still has to equal the current one.
  const altered = inventory.replace("Display", "Other label");
  assert.throws(() => first.s.reserve({ ...first.launch, inventory: altered }));
  first.s.reserve(first.launch);
  const other = fixture(t);
  other.launch.inventory = altered;
  other.s.reserve(other.launch);

  const f = fixture(t);
  f.reserve();
  f.s.register(f.intent);
  const store = (saved: string) => {
    const { claim } = f.s.read(f.intent);
    claim.launch.inventory = saved;
    f.db.prepare("UPDATE agy_claims SET value=? WHERE intent=?").run(JSON.stringify(claim), f.intent);
  };
  // The saved and the current launch agree, so only the strict reader can refuse them.
  for (const changed of unproven(inventory)) {
    f.launch.inventory = changed;
    store(changed);
    assert.throws(() => f.s.takeover(f.intent));
  }
  store(inventory);
  f.launch.inventory = altered;
  assert.throws(() => f.s.takeover(f.intent));
  assert.deepEqual(f.notices, []);
  f.launch.inventory = inventory;
  assert.deepEqual(f.s.takeover(f.intent).native, ["--model", "gemini-4-carbon-high", "-p"]);
});

for (const child of ["agy", "codex"] as const) {
  test(`Builder objective limit counts UTF-16 units for an ${child} child`, t => {
    const { a, launch } = fixture(t);
    a.child = child;
    const brief = `${a.brief}-🚀`;
    writeFileSync(brief, readFileSync(a.brief));
    a.brief = brief;
    a.phase += "x".repeat(1024 - expectedObjective(a).length);
    const objective = expectedObjective(a);
    assert.equal(objective.length, 1024);
    const { args } = plan(launch.scope);
    assert.equal(args[args.indexOf("--objective") + 1], objective);

    a.phase += "x";
    const tooLong = expectedObjective(a);
    assert.equal(tooLong.length, 1025);
    assert.equal([...tooLong].length, 1024);
    assert.throws(() => plan(launch.scope));
  });
}

test("unverified directions, wrong manager, missing brief and declaration cannot downgrade", t => {
  const f = fixture(t, true);
  const scope = f.launch.scope;
  for (const alter of [
    (s: typeof scope) => delete s.direction,
    (s: typeof scope) => s.manager.id = "d-000000",
    (s: typeof scope) => s.accepted.version = "v2",
    (s: typeof scope) => s.assignment.brief += "\nunsafe",
    (s: typeof scope) => s.assignment.declaration.effects.pop(),
    (s: typeof scope) => s.assignment.child = s.manager.runtime = s.assignment.issuer = "pi" as const,
  ]) {
    const bad = structuredClone(scope);
    alter(bad);
    assert.throws(() => plan(bad));
  }
  assert.throws(() => plan(scope, "pi"));
});

test("lost claim reply holds the physical target across connections, disjoint work proceeds", t => {
  const f = fixture(t);
  const second = f.connect();
  f.reserve();
  assert.throws(() => second.reserve(f.launch));
  const other = structuredClone(f.launch);
  f.host.current = () => other;
  const a = other.scope.assignment;
  a.child = "codex";
  a.attempt++;
  a.intent = other.job = "other";
  assert.throws(() => second.reserve(other));
  assert.equal(second.settle(f.intent), undefined);
  a.checkout += "-other";
  a.declaration.effects[0].target = a.checkout;
  other.scope.accepted.branch = a.branch = "feature/FIX-1-other";
  f.git(a.primary, "worktree", "add", "-q", "-b", a.branch, a.checkout);
  assert.notEqual(second.reserve(other), f.s.read(f.intent).claim.key);
});

test("exit, durable settlement, interrupted acknowledgement and independent parent credit", t => {
  const f = fixture(t);
  const { job, link } = f.begin();
  f.s.stage(f.intent, "success");
  assert.equal(f.s.settle(f.intent), undefined);
  const proof = f.fix(link, job);
  f.finish(job);
  const read = f.host.read;
  f.host.read = () => { throw Error(); };
  assert.throws(() => f.s.settle(f.intent));
  assert.equal(f.s.read(f.intent).terminal, undefined);
  f.host.read = read;
  f.s.settle(f.intent);
  const other = f.connect();
  f.host.exit = () => { throw Error(); };
  const end = { outcome: "success", questions: [], commit: proof.change.commit };
  assert.deepEqual(other.settle(f.intent), end);
  assert.deepEqual(other.credit(f.intent, f.launch.scope), { obligation: "fix", commit: end.commit });
  for (const alter of [
    (p: PhaseEvidence) => p.tested.inputs.commit = f.a.start,
    (p: PhaseEvidence) => p.tested.inputs.tree = f.a.start,
    (p: PhaseEvidence) => p.tested.checks[0].exit = 1,
    (p: PhaseEvidence) => p.report.producer = "d-aaaaaa",
    (p: PhaseEvidence) => p.change.link.attempt++,
  ]) {
    const changed = structuredClone(proof);
    alter(changed);
    f.evidence.phaseEvidence = changed;
    assert.throws(() => other.credit(f.intent, f.launch.scope));
  }
  f.evidence.phaseEvidence = proof;
  writeFileSync(join(f.a.checkout, "generated"), "new input");
  assert.throws(() => other.credit(f.intent, f.launch.scope));
  writeFileSync(join(f.a.checkout, "generated"), "input");
  writeFileSync(join(f.a.checkout, "code"), "dirty");
  assert.throws(() => other.credit(f.intent, f.launch.scope));
  f.git(f.a.checkout, "update-index", "--assume-unchanged", "code");
  assert.throws(() => other.credit(f.intent, f.launch.scope));
  assert.deepEqual(f.s.read(f.intent).terminal, end);
});

test("additional path, extra parent and wrong parent cannot earn phase credit", t => {
  const f = fixture(t);
  const { link, job } = f.begin();
  assert.throws(() => f.fix(link, job, true));
  const cwd = f.a.checkout;
  const first = f.git(cwd, "rev-parse", "HEAD");
  f.a.paths.push("other");
  for (const parents of [["-p", first], ["-p", first, "-p", f.a.start]]) {
    const commit = f.git(cwd, "commit-tree", "HEAD^{tree}", ...parents, "-m", "invalid");
    f.git(cwd, "update-ref", "HEAD", commit);
    assert.throws(() => observeChecks(f.a, link, () => 0));
  }
});

test("pending questions survive exit and only proven abandonment permits crash settlement", t => {
  const f = fixture(t);
  const { job } = f.begin();
  f.s.stage(f.intent, "success");
  f.finish(job, ["begin", "question", "result"]);
  assert.equal(f.s.settle(f.intent)?.outcome, "partial");
  assert.deepEqual(f.connect().handback(f.intent)?.questions, ["q"]);
  const g = fixture(t, true);
  const other = g.begin();
  g.rows.length = 0;
  assert.equal(g.s.settle(g.intent), undefined);
  g.rows.push(g.s.read(g.intent).claim.registration!);
  g.finish(other.job, [], "abandoned");
  assert.equal(g.s.settle(g.intent)?.outcome, "crashed");
  assert.equal(g.connect().settle(g.intent)?.outcome, "crashed");
});

for (const mode of ["interactive", "print"] as const) {
  test("ordered proof, answer delivery and failures in " + mode, () => {
    const job: Job = { mode, root: "root", intent: "intent", attempt: 2, job: "job", key: "key", child: "d-111111", digest: sha("brief") };
    const answer = { kind: "answer" as const, digest: sha("answer") };
    const owner: Readbacks = { delivery: { job, turn: 1, digest: answer.digest },
      responses: new Map(), effects: new Map(), phase: () => undefined };
    const final = mode === "print" ? "result" : "idle";
    const bytes = events(job, "begin", final);
    const outcome = (data: Buffer) => classify(job, answer, "success", { job, bytes: data, exit: "clean" }, owner).outcome;
    assert.equal(disclosure({ result: "answer-only" }, answer), "Result: answer only");
    assert.match(disclosure({}, { kind: "undeclared" }), /cannot report success/);
    assert.throws(() => disclosure({}, answer));
    assert.equal(outcome(bytes), "success");
    for (const stage of [undefined, "partial"] as const)
      assert.equal(classify(job, answer, stage, { job, bytes, exit: "clean" }, owner).outcome, "partial");
    assert.equal(outcome(events(job, "begin", "optional-refusal", final)), "success");
    assert.equal(outcome(events(job, "begin", "question", final)), "partial");
    owner.responses = new Map([["q", { job, question: "q", turn: 1 }]]);
    assert.equal(outcome(events(job, "begin", "question", final)), "success");
    assert.equal(outcome(events(job, "begin", "open", final)), "partial");
    assert.equal(outcome(events(job, "begin")), "partial");
    for (const invalid of [bytes.subarray(0, -1), Buffer.concat([bytes, Buffer.from("{")]), Buffer.alloc(1048577),
      events({ ...job, attempt: 1 }, "begin", final), events(job, "begin", "required-refusal"),
      events(job, "begin", "error"), events(job, "begin", final, final), events(job, "begin", "unknown")])
      assert.equal(outcome(invalid), "failed");
    if (mode === "interactive") {
      assert.equal(outcome(events(job, "begin", "idle", "begin")), "partial");
    }
    owner.delivery = { job, turn: 1, digest: sha("different") };
    assert.equal(outcome(bytes), "failed");
    owner.delivery = undefined;
    assert.equal(outcome(bytes), "partial");
    const proof = { job, bytes, exit: "clean" as const };
    assert.equal(classify(job, answer, "failed", proof, owner).outcome, "failed");
    assert.equal(classify(job, answer, "success", { ...proof, exit: "signal" }, owner).outcome, "crashed");
    assert.equal(classify(job, { kind: "undeclared" }, "success", proof, owner).outcome, "partial");
  });
}

test("only ensure can reuse existing evidence, a mismatched receipt fails", t => {
  const f = fixture(t);
  const { job, link } = f.begin();
  const { report: artifact } = f.fix(link, job);
  const pair = structuredClone(f.a.declaration);
  const [file, report] = pair.effects;
  Object.assign(file, { kind: "file", operation: "ensure", target: f.a.brief, expected: f.a.digest });
  Object.assign(report, { kind: "report", operation: "ensure", target: artifact.path, expected: artifact.digest });
  const owner: Readbacks = { effects: new Map(pair.effects.map(({ id, owner, kind, target, expected }) =>
    [id, { state: { owner, kind, target, expected } }])), responses: new Map(), phase: () => undefined };
  owner.effects.get(report.id)!.artifact = { ...artifact, reference: job.child + "/" + artifact.path };
  const result = () => classify(job, pair, "success", { job, exit: "clean", bytes: events(job, "begin", "result") }, owner);
  assert.equal(result().outcome, "success");
  file.operation = "change";
  assert.equal(result().outcome, "partial");
  owner.effects.get(file.id)!.receipt = { job: { ...job, attempt: 0 }, effect: file };
  assert.equal(result().outcome, "failed");
});

test("a contradictory candidate check fails child settlement even after staged success", t => {
  const f = fixture(t);
  const { job, link } = f.begin();
  const proof = f.fix(link, job);
  proof.tested.inputs.commit = f.a.start;
  f.s.stage(f.intent, "success");
  f.finish(job);
  assert.equal(f.s.settle(f.intent)?.outcome, "failed");
  assert.throws(() => f.s.credit(f.intent, f.launch.scope));
});

test("missing linkage stays partial and unaccounted input cannot earn credit", t => {
  const f = fixture(t);
  const { job, link } = f.begin();
  f.fix(link, job);
  f.evidence.effects = new Map();
  f.s.stage(f.intent, "success");
  f.finish(job);
  assert.equal(f.s.settle(f.intent)?.outcome, "partial");
  writeFileSync(join(f.a.checkout, "extra"), "unmapped");
  assert.throws(() => observeChecks(f.a, link, () => 0));
});

test("a required refusal ends failed with the checkout preserved", t => {
  const f = fixture(t);
  const { job } = f.begin();
  f.s.stage(f.intent, "success");
  f.finish(job, ["begin", "required-refusal"]);
  assert.equal(f.s.settle(f.intent)?.outcome, "failed");
  assert.equal(f.git(f.a.checkout, "rev-parse", "HEAD"), f.a.start);
  assert.equal(readFileSync(join(f.a.checkout, "code"), "utf8"), "before");
});
