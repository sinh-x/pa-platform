// Post-build process test, no installed client or model call. The optional
// PAPC fixture is read from Git objects into disposable state, never edited.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { appendRegistryEvent, closeDb, queryDeploymentStatus, runTrackedWorkerCommand, TicketStore } from "../packages/pa-core/dist/index.js";
import { getDb } from "../packages/pa-core/dist/registry/db.js";
import { statusVersion } from "../packages/pa-core/dist/tickets/status-intent.js";
import { builderFixture, clearPaEnvironment, git } from "../packages/pa-core/src/__tests__/builder-session-fixture.js";

clearPaEnvironment();
for (const runtime of ["pi", "claudecode"] as const) test(`${runtime}: detached worker uses ordinary adapter and Manager reads original result`, { timeout: 30000 }, async () => {
  const f = builderFixture(), parent = "d-aaaaaa", cli = runtime === "pi" ? "ppa" : "cpa";
  const paired = process.env.WORKER_TEST_PAPC_REPO;
  try {
    if (paired) {
      const revision = process.env.WORKER_TEST_PAPC_REV ?? "HEAD";
      assert.match(revision, /^(?:HEAD|[a-f0-9]{40})$/);
      const tree = git(["rev-parse", revision], paired);
      const archive = execFileSync("git", ["-C", paired, "archive", tree, "teams/builder.yaml", "docs/workflow"], { maxBuffer: 4*1024*1024 });
      execFileSync("tar", ["-xf", "-", "-C", process.env.PA_PLATFORM_HOME!], { input: archive });
      console.log(`${runtime} fixture PAPC ${tree}`);
    } else {
      const teams = join(process.env.PA_PLATFORM_HOME!, "teams"); mkdirSync(teams);
      writeFileSync(join(teams, "builder.yaml"), JSON.stringify({ name: "builder", description: "fixture", objective: "fixture", agents: [{ name: "builder", role: "worker" }], deploy_modes: [{ id: "implement", label: "Implement", mode_type: "interactive" }] }));
    }
    const ticket = new TicketStore().create({ project: "fixture", title: "Fixture", summary: "unit", description: "fixture phase", status: "pending-implementation", priority: "medium", type: "feature", estimate: "S", assignee: "sinh", from: "", to: "", tags: [], blockedBy: [], comments: [], doc_refs: [] });
    const branch = `feature/${ticket.id}-fixture`; git(["switch", "-c", branch], f.checkout);
    const startSha = git(["rev-parse", "HEAD"], f.checkout);
    const assignment = { request: "first", phase: "P0", project: "fixture", ticket: ticket.id, ticketVersion: statusVersion(ticket), checkout: f.checkout, branch, startSha, objective: "Update fixture", requiredChecks: ["unit"], allowedPaths: ["allowed"], dependencies: [] };
    process.env.PA_DEPLOYMENT_ID = parent;
    f.deploymentDirectory(parent);
    appendRegistryEvent({ deployment_id: parent, team: "builder", event: "started", runtime, binary: cli, mode: "manager", timestamp: new Date().toISOString(), repo: f.checkout, worktree_root: f.checkout, repo_root: f.repo, ticket_id: ticket.id, note: `${cli}-run/v1 track-only` });
    appendRegistryEvent({ deployment_id: parent, team: "builder", event: "pid", pid: process.pid, timestamp: new Date().toISOString() });
    const binary = join(f.dir, "fake-client.mjs"), marker = join(f.dir, "calls"), release = join(f.dir, "release");
    // Wait for the Manager's post-start observation. This proves start returns
    // before exit, not that a command line could theoretically be launched.
    writeFileSync(binary, `#!${process.execPath}\nimport fs from 'node:fs'; import {execFileSync} from 'node:child_process';
const args = process.argv.slice(2), dir = process.env.PA_DEPLOYMENT_DIR;
if (!args.includes('--print') || !args.includes(${JSON.stringify(runtime === "pi" ? "--extension" : "--settings")}) || process.env.PA_MODE !== 'implement' || process.env.PA_TRACK_ONLY !== '1') process.exit(7);
const primer = fs.readFileSync(dir+'/primer.md','utf8'); if (!primer.includes('Assignment:') || !primer.includes('waiting-for-input')) process.exit(8);
fs.appendFileSync(${JSON.stringify(marker)},process.env.PA_DEPLOYMENT_ID+'\\n');
for(let n=0;!fs.existsSync(${JSON.stringify(release)});n++){if(n>300)process.exit(9);await new Promise(r=>setTimeout(r,50));}
fs.writeFileSync('outside','fixture'); execFileSync('git',['add','outside']); execFileSync('git',['commit','-qm','fixture']);
const endSha=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
console.log(JSON.stringify(${runtime === "pi" ? `{state:'returned',baseSha:'${startSha}',endSha,checks:[{name:'unit',sha:'${startSha}',result:'passed'}],residual:['rerun unit']}` : `{state:'waiting-for-input',question:'Which fixture should change?'}`}));`, { mode: 0o755 });
    const pkg = runtime === "pi" ? "pi-pa" : "claudecode-pa";
    const entry = join(f.dir, "fixture-entry.mjs");
    writeFileSync(entry, `import {serveTrackedWorker} from ${JSON.stringify(new URL("../packages/pa-core/dist/index.js", import.meta.url).href)};
import {${runtime === "pi" ? "piTrackedRuntime" : "claudeTrackedRuntime"} as make} from ${JSON.stringify(new URL(`../packages/${pkg}/dist/run.js`, import.meta.url).href)};
serveTrackedWorker(make({binary:${JSON.stringify(binary)}}));`);
    const host = { runtime, qualifiedEntry: pathToFileURL(entry) };
    const call = async (action: string) => {
      let answer = "", error = "";
      const code = await runTrackedWorkerCommand([action, "--stdin"], host, { stdout: s => answer = s, stderr: s => error = s }, async () => Buffer.from(JSON.stringify(assignment)));
      assert.equal(code, 0, error); return JSON.parse(answer);
    };
    const [first, duplicate] = await Promise.all([call("start"), call("start")]);
    assert.equal(first.child, duplicate.child);
    assert.equal((await call("observe")).state, "started");
    writeFileSync(release, "done");
    let seen; for (let n=0;n<150;n++) { seen = await call("observe"); if (["waiting-for-input", "returned", "failed"].includes(seen.state)) break; await sleep(50); }
    assert.equal(seen.child, first.child);
    if (runtime === "pi") { assert.equal(seen.state, "returned"); assert.deepEqual(seen.handback.outsideAssignment, ["outside"]); assert.deepEqual(seen.handback.staleChecks, ["unit"]); }
    else { assert.equal(seen.state, "waiting-for-input"); assert.match(seen.question, /Which fixture/); }
    assert.equal((await call("start")).child, first.child);
    assert.equal(readFileSync(marker, "utf8"), first.child + "\n");
    for (let n=0;n<80 && queryDeploymentStatus(first.child)?.status === "running";n++) await sleep(50);
    assert.notEqual(queryDeploymentStatus(first.child)?.status, "running");
    if (runtime === "pi") {
      // An explicit next assignment may reuse the now clean target even when
      // P0 returned advisory discrepancies. Fail the NEW immutable start write
      // after reservation: ordinary tracked-run fallback must never spawn it.
      Object.assign(assignment, { phase: "P1", request: "next", startSha: git(["rev-parse", "HEAD"], f.checkout) });
      getDb().exec(`CREATE TRIGGER fixture_no_start BEFORE INSERT ON registry_events WHEN NEW.event='started' BEGIN SELECT RAISE(ABORT,'fixture'); END`);
      const next = await call("start"); assert.equal(next.state, "failed"); assert.notEqual(next.child, first.child);
      assert.deepEqual(await call("observe"), next);
      assert.equal(readFileSync(marker, "utf8"), first.child + "\n");
    }
  } finally { delete process.env.PA_DEPLOYMENT_ID; closeDb(); f.cleanup(); }
});
