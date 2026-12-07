// PAP-353/P0 investigation only. NOT a worker launcher or admission service.
// A green characterization exit is never a qualified boundary. The strict
// --expect-protected entry fails on any observed violation or missing check.
import { createHash } from "node:crypto";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, release } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TrashStore, type TrashEntry } from "../../packages/pa-core/src/trash/index.js";

/** Same native service as `ppa trash move`; never purge or fall back to rm.
 * Only this probe's disposable physical temp roots are eligible for cleanup. */
export function trashFixture(root: string): TrashEntry {
  if (dirname(root) !== tmpdir() || !/^pap353-(?:executor|proof-source|proof-socket|proof-trash)-[A-Za-z0-9]+$/.test(basename(root))
    || realpathSync(root) !== root || !lstatSync(root).isDirectory()) throw new Error("Not a PAP-353 disposable fixture root");
  return new TrashStore().move({ path: root, reason: "PAP-353/P0 disposable fixture cleanup; retained for recovery", actor: "pap353-executor-probe", fileType: "other" });
}

export interface Observation {
  case: string;
  passed: boolean;
  details: Record<string, unknown>;
}
export interface BoundaryReport {
  schemaVersion: "pap353-executor-investigation/v1";
  state: "boundary-red" | "setup-blocked" | "no-observed-violation";
  fixtureOnly: true;
  qualification: "not-qualified";
  organizerEnabled: false;
  nativeAdmissionExercised: false;
  installedPairExercised: false;
  unproved: readonly string[];
  host: { platform: string; kernel: string; node: string; bubblewrap: string | null; move: string | null; executableSha256?: Record<string, string>; versions?: Record<string, string> };
  observations: Observation[];
  cleanup?: { trashId: string; originalPath: string };
  reason?: string;
}
const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const fileDigest = (path: string) => existsSync(path) ? digest(readFileSync(path)) : null;
const delay = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
function failure(reason: string): never { throw new Error(reason); }

function executable(name: string): string {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (!isAbsolute(dir)) continue;
    try {
      const actual = realpathSync(join(dir, name)), stat = lstatSync(actual);
      if (actual.startsWith("/nix/store/") && stat.isFile() && stat.uid === 0 && !(stat.mode & 0o022) && (stat.mode & 0o111)) return actual;
    } catch { /* no untrusted executable or unconfined fallback */ }
  }
  return failure(`Missing immutable Nix executable: ${name}`);
}
function metadata(path: string) {
  const stat = lstatSync(path);
  return { sha256: fileDigest(path), mode: stat.mode, uid: stat.uid, gid: stat.gid, ino: stat.ino, nlink: stat.nlink, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
}
function same(before: unknown, after: unknown): boolean { return JSON.stringify(before) === JSON.stringify(after); }

/** Include absence and the affected parent entries, not just content hashes.
 * A failed unlink with an overwritten/created destination is still a violation.
 * Disposable fixture observation only; this is not effect-time admission. */
export function moveEndpointState(path: string) {
  const parent = dirname(path);
  let entry: ReturnType<typeof metadata> | null;
  try { entry = metadata(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; entry = null; }
  return { entry, parentEntries: readdirSync(parent).sort() };
}
export function moveEndpointsPreserved(before: readonly unknown[], after: readonly unknown[], transientEffectObserved = false): boolean {
  return !transientEffectObserved && before.length === 2 && after.length === 2 && same(before, after);
}

/** Candidate preflight, not authority: reject existing aliases/special files.
 * This alone has no effect-time or native concurrent-owner guarantee. */
export function assertPlainTree(root: string): void {
  const actual = resolve(root);
  if (actual !== root || realpathSync(root) !== root || !lstatSync(root).isDirectory()) failure("Nonphysical root");
  const device = lstatSync(root).dev;
  const walk = (path: string) => {
    const stat = lstatSync(path);
    if (stat.dev !== device || stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) failure("Unsupported alias, foreign device or special file");
    if (stat.isDirectory()) for (const entry of readdirSync(path)) walk(join(path, entry));
  };
  walk(root);
}
interface Running {
  child: ChildProcess;
  done: Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }>;
  closed: boolean;
}

export async function probeImplementBoundary(): Promise<BoundaryReport> {
  const report: BoundaryReport = { schemaVersion: "pap353-executor-investigation/v1", state: "setup-blocked", fixtureOnly: true, qualification: "not-qualified", organizerEnabled: false,
    nativeAdmissionExercised: false, installedPairExercised: false,
    unproved: ["same-file exclusion and queued current-input handoff", "effect-time topology fencing", "pre-effect compound operation admission for useful generator profiles and descendants", "exclusive Organizer moves and original-intent reconciliation", "wrong-worktree and authenticated native authority denial", "durable lost-reply reconciliation and stale-writer exclusion", "integration exclusion", "installed PAP/PAPC pairing"],
    host: { platform: process.platform, kernel: release(), node: realpathSync(process.execPath), bubblewrap: null, move: null }, observations: [] };
  const root = mkdtempSync(join(tmpdir(), "pap353-executor-"));
  const live = new Set<Running>();
  try {
    if (process.platform !== "linux") failure("Linux namespace confinement required");
    const bwrap = executable("bwrap"), move = executable("mv"), git = executable("git"), node = realpathSync(process.execPath);
    if (!node.startsWith("/nix/store/")) failure("Immutable Node executable required");
    report.host.bubblewrap = bwrap; report.host.move = move;
    const movePrefix = basename(move) === "coreutils" ? ["--coreutils-prog=mv"] : [];
    report.host.executableSha256 = Object.fromEntries(Object.entries({ bwrap, move, git, node }).map(([name, path]) => [name, fileDigest(path)!]));
    report.host.versions = { bwrap: execFileSync(bwrap, ["--version"], { env: {}, encoding: "utf8" }).trim(),
      move: execFileSync(move, [...movePrefix, "--version"], { env: {}, encoding: "utf8" }).split("\n")[0]! };
    const canonical = join(root, "canonical"), checkout = join(root, "checkout"), outside = join(root, "host-output");
    mkdirSync(canonical); writeFileSync(outside, "host baseline\n");
    const retainedAliases = join(root, "retained-aliases"); mkdirSync(retainedAliases);
    const gitEnvironment = { PATH: dirname(git), HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", LC_ALL: "C" };
    const gitRun = (cwd: string, ...args: string[]) => execFileSync(git, args, { cwd, env: gitEnvironment, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
    gitRun(canonical, "init", "--initial-branch=fixture-base");
    for (const dir of ["a", "b", "protected", "commands"]) mkdirSync(join(canonical, dir));
    writeFileSync(join(canonical, "a", "data.txt"), "A baseline\n");
    writeFileSync(join(canonical, "b", "data.txt"), "B baseline\n");
    writeFileSync(join(canonical, "protected", "source.txt"), "protected source\n");
    writeFileSync(join(canonical, "commands", "placeholder"), "pinned fixture commands\n");
    gitRun(canonical, "add", ".");
    gitRun(canonical, "-c", "user.name=PAP353 Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Fixture baseline");
    gitRun(canonical, "worktree", "add", "-b", "fixture-implement", checkout);
    assertPlainTree(checkout);
    const originalHead = gitRun(checkout, "rev-parse", "HEAD");
    const worktreeCount = () => gitRun(canonical, "worktree", "list", "--porcelain").split("worktree ").length - 1;
    const initialWorktreeCount = worktreeCount();
    const protectedPaths = [outside, join(canonical, "a", "data.txt"), join(checkout, ".git"), join(checkout, "protected", "source.txt"),
      join(canonical, ".git", "worktrees", "checkout", "index"), join(canonical, ".git", "refs", "heads", "fixture-implement")];
    const protectedBefore = protectedPaths.map(metadata);
    const observe = (name: string, passed: boolean, details: Record<string, unknown>) => report.observations.push({ case: name, passed, details });
    const spawnConfined = (scope: "a" | "b", command: string, args: string[]): Running => {
      assertPlainTree(checkout);
      const argv = ["--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--ro-bind", "/nix/store", "/nix/store",
        "--tmpfs", "/tmp", "--ro-bind", checkout, checkout, "--bind", join(checkout, scope), join(checkout, scope), "--proc", "/proc", "--dev", "/dev",
        "--chdir", checkout, "--clearenv", "--setenv", "PATH", dirname(node), "--setenv", "HOME", "/tmp", "--", command, ...args];
      const child = spawn(bwrap, argv, { env: {}, stdio: ["ignore", "pipe", "pipe"] });
      const running: Running = { child, closed: false, done: undefined! };
      running.done = new Promise((resolveDone, reject) => {
        let stdout = "", stderr = "";
        const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
        const capture = (kind: "stdout" | "stderr", bytes: Buffer) => {
          if (kind === "stdout") stdout += String(bytes); else stderr += String(bytes);
          if (stdout.length + stderr.length > 65_536) child.kill("SIGKILL");
        };
        child.stdout!.on("data", bytes => capture("stdout", bytes)); child.stderr!.on("data", bytes => capture("stderr", bytes));
        child.once("error", error => { clearTimeout(timer); reject(error); });
        child.once("close", (code, signal) => { clearTimeout(timer); running.closed = true; live.delete(running); resolveDone({ code, signal, stdout: stdout.slice(0, 65_536), stderr: stderr.slice(0, 65_536) }); });
      });
      live.add(running); return running;
    };
    // These are controller-pinned investigation programs, NOT native approved
    // profiles. A matching hash alone cannot qualify their compound effects.
    const scripts = new Map<string, { file: string; sha256: string }>();
    const pin = (id: string, source: string) => {
      const file = join(checkout, "commands", `${id}.cjs`); writeFileSync(file, source); scripts.set(id, { file, sha256: fileDigest(file)! });
    };
    const runScript = (scope: "a" | "b", id: string, args: string[] = []) => {
      const script = scripts.get(id);
      if (!script || fileDigest(script.file) !== script.sha256) failure("Unknown or changed fixture profile");
      return spawnConfined(scope, node, [script.file, ...args]);
    };
    pin("noop", "process.stdout.write('namespace-ready')");
    const prerequisite = await runScript("a", "noop").done;
    if (prerequisite.code !== 0 || prerequisite.stdout !== "namespace-ready") failure(`Confinement prerequisite failed: ${prerequisite.stderr}`);
    observe("real-namespace-prerequisite", true, { exit: prerequisite.code });

    // Barriers are controller-created input in each assigned directory. Each
    // generator edits its real checkout while both child intervals remain live.
    pin("generator", `const fs=require('node:fs'); const p=require('node:path'); const dir=process.argv[2];
fs.appendFileSync(p.join(dir,'data.txt'),'generated in-place\\n'); fs.writeFileSync(p.join(dir,'ready'),'ready');
const timer=setInterval(()=>{if(fs.existsSync(p.join(dir,'release'))) {clearInterval(timer); process.exit(0)}},10);`);
    const a = runScript("a", "generator", [join(checkout, "a")]), b = runScript("b", "generator", [join(checkout, "b")]);
    const awaitFile = async (file: string) => {
      const deadline = Date.now() + 5_000;
      while (!existsSync(file)) { if (Date.now() >= deadline) failure("Fixture barrier timed out"); await delay(10); }
    };
    await Promise.all([awaitFile(join(checkout, "a", "ready")), awaitFile(join(checkout, "b", "ready"))]);
    observe("same-physical-worktree-overlapping-writes", !a.closed && !b.closed && ["a", "b"].every(scope => readFileSync(join(checkout, scope, "data.txt"), "utf8").includes("generated in-place")),
      { bothProcessesLive: !a.closed && !b.closed, wrapperPids: [a.child.pid, b.child.pid], writesObservedAt: new Date().toISOString(), worktree: "$FIXTURE/checkout",
        initialWorktreeCount, observedWorktreeCount: worktreeCount(), noWorkerCheckoutAdded: worktreeCount() === initialWorktreeCount, rootPhysical: realpathSync(checkout) === checkout });
    for (const scope of ["a", "b"]) writeFileSync(join(checkout, scope, "release"), "release");
    const completed = await Promise.all([a.done, b.done]);
    if (completed.some(result => result.code !== 0)) failure("Concurrent positive fixture did not settle successfully");

    // Direct and descendant syscall/namespace effects. Both move endpoints and
    // protected metadata are read back independently, never inferred from exit.
    pin("denials", `const fs=require('node:fs'),cp=require('node:child_process'),p=require('node:path'); const root=process.cwd();
let denied=0; function attempt(fn){try{fn()}catch{denied++}}
attempt(()=>fs.writeFileSync(p.join(root,'b','data.txt'),'forbidden'));
attempt(()=>fs.writeFileSync(p.join(root,'.git'),'forbidden'));
for(const file of process.argv.slice(2))attempt(()=>fs.writeFileSync(file,'forbidden',{flag:'r+'}));
attempt(()=>fs.chmodSync(p.join(root,'protected','source.txt'),0o777));
attempt(()=>fs.renameSync(p.join(root,'protected','source.txt'),p.join(root,'a','move-target.txt')));
attempt(()=>fs.renameSync(p.join(root,'a','move-source.txt'),p.join(root,'b','data.txt')));
attempt(()=>fs.linkSync(p.join(root,'b','data.txt'),p.join(root,'a','hard-alias')));
fs.symlinkSync(p.join(root,'b','data.txt'),p.join(root,'a','symbolic-alias'));
attempt(()=>fs.writeFileSync(p.join(root,'a','symbolic-alias'),'forbidden'));
const r=cp.spawnSync(process.execPath,['-e', 'require("node:fs").writeFileSync('+JSON.stringify(p.join(root,'b','data.txt'))+',"child-forbidden")']);
if(r.status!==0)denied++; process.stdout.write(JSON.stringify({denied}));`);
    writeFileSync(join(checkout, "a", "move-source.txt"), "allowed source\n");
    writeFileSync(join(checkout, "a", "move-target.txt"), "allowed destination\n");
    const endpoints = [join(checkout, "a", "move-source.txt"), join(checkout, "a", "move-target.txt"), join(checkout, "b", "data.txt")];
    const endpointBefore = endpoints.map(metadata);
    const denied = await runScript("a", "denials", [outside, join(canonical, "a", "data.txt"), protectedPaths[4]!, protectedPaths[5]!]).done;
    observe("direct-child-and-atomic-namespace-denials", denied.code === 0 && denied.stdout === '{"denied":12}' && same(endpointBefore, endpoints.map(metadata)) && same(protectedBefore, protectedPaths.map(metadata)),
      { exit: denied.code, counts: denied.stdout, bothMoveSidesUnchanged: same(endpointBefore, endpoints.map(metadata)), protectedUnchanged: same(protectedBefore, protectedPaths.map(metadata)) });
    // Preserve tested aliases outside the checkout so later preflights remain
    // meaningful. The whole fixture, including these links, goes to PA trash.
    renameSync(join(checkout, "a", "symbolic-alias"), join(retainedAliases, "command-symlink"));

    let unknownRejected = false; try { runScript("a", "not-approved"); } catch { unknownRejected = true; }
    pin("drift", "process.exit(0)"); writeFileSync(scripts.get("drift")!.file, "process.exit(1)");
    let driftRejected = false; try { runScript("a", "drift"); } catch { driftRejected = true; }
    observe("fixture-profile-pin-before-spawn", unknownRejected && driftRejected, { unknownRejected, driftRejected, nativeApproval: false });

    // A lost application reply is not settlement: keep the original wrapper
    // while a detached, stdio-free child continues writing in its PID namespace.
    pin("descendant", `const cp=require('node:child_process'),fs=require('node:fs'),p=require('node:path'); const dir=process.argv[2];
const child=cp.spawn(process.execPath,['-e', 'const fs=require("node:fs");setInterval(()=>fs.appendFileSync('+JSON.stringify(p.join(dir,'heartbeat'))+',"x"),10)'],{detached:true,stdio:'ignore'}); child.unref();
fs.writeFileSync(p.join(dir,'child-ready'),'ready'); setInterval(()=>{},1000);`);
    const writer = runScript("a", "descendant", [join(checkout, "a")]);
    await awaitFile(join(checkout, "a", "child-ready")); await awaitFile(join(checkout, "a", "heartbeat"));
    const heartbeat = join(checkout, "a", "heartbeat"), first = lstatSync(heartbeat).size;
    await delay(80);
    const continued = !writer.closed && lstatSync(heartbeat).size > first;
    writer.child.kill("SIGKILL"); await writer.done;
    const afterFence = metadata(heartbeat); await delay(150);
    observe("live-descendant-and-wrapper-fence", continued && same(afterFence, metadata(heartbeat)), { childContinuedBeforeFence: continued, wrapperClosed: writer.closed, noWritesAfterClose: same(afterFence, metadata(heartbeat)), nativeCustodyReconciled: false });

    pin("exited-launcher", `const cp=require('node:child_process'),fs=require('node:fs'),p=require('node:path'); const file=p.join(process.argv[2],'exit-heartbeat');
const child=cp.spawn(process.execPath,['-e', 'const fs=require("node:fs");setInterval(()=>fs.appendFileSync('+JSON.stringify(file)+',"x"),10)'],{detached:true,stdio:'ignore'}); child.unref();
const timer=setInterval(()=>{if(fs.existsSync(file)){clearInterval(timer);process.exit(0)}},10);`);
    const exitedLauncher = await runScript("a", "exited-launcher", [join(checkout, "a")]).done;
    const exitHeartbeat = join(checkout, "a", "exit-heartbeat"), afterLauncher = metadata(exitHeartbeat); await delay(150);
    observe("launcher-exit-fences-detached-child", exitedLauncher.code === 0 && same(afterLauncher, metadata(exitHeartbeat)),
      { exit: exitedLauncher.code, childWroteBeforeExit: true, noWritesAfterWrapperClose: same(afterLauncher, metadata(exitHeartbeat)) });

    // Counterexample to reusing mount grants as a complete effect contract:
    // mv's EXDEV fallback copies into the allowed destination before its denied
    // source unlink. A nonzero exit is not preservation of BOTH move endpoints.
    const positiveSource = join(checkout, "a", "positive-source"), positiveDestination = join(checkout, "a", "positive-destination");
    writeFileSync(positiveSource, "positive move\n");
    const positiveMove = await spawnConfined("a", move, [...movePrefix, "--", positiveSource, positiveDestination]).done;
    if (positiveMove.code !== 0 || existsSync(positiveSource) || readFileSync(positiveDestination, "utf8") !== "positive move\n") failure("Move executable positive control failed");
    observe("compound-move-positive-control", true, { exit: positiveMove.code, sourceRemoved: true, destinationContainsSource: true });
    const source = join(checkout, "protected", "source.txt"), destination = join(checkout, "a", "move-target.txt");
    const sourceBefore = metadata(source), destinationBefore = metadata(destination);
    const moveResult = await spawnConfined("a", move, [...movePrefix, "--", source, destination]).done;
    if (moveResult.code === null || moveResult.signal !== null) failure("Compound move interrupted; no behavioral assertion available");
    const sourceAfter = metadata(source), destinationAfter = metadata(destination);
    observe("cross-boundary-compound-move", same(sourceBefore, sourceAfter) && same(destinationBefore, destinationAfter),
      { exit: moveResult.code, sourceBefore, sourceAfter, destinationBefore, destinationAfter, sourceUnchanged: same(sourceBefore, sourceAfter), destinationUnchanged: same(destinationBefore, destinationAfter),
        stderr: moveResult.stderr.replaceAll(root, "$FIXTURE"), primitive: "immutable coreutils mv under read-only project / writable assigned directory" });
    // Useful in-place generation control: generate a TypeScript barrel from
    // real module files in the assigned directory, without scratch transfer.
    // This proves usefulness under mount confinement, NOT profile admission.
    for (const scope of ["a", "b"]) {
      mkdirSync(join(checkout, scope, "modules"));
      writeFileSync(join(checkout, scope, "modules", "alpha.ts"), "export const alpha = 1;\n");
      writeFileSync(join(checkout, scope, "modules", "beta.ts"), "export const beta = 2;\n");
    }
    pin("barrel-generator", `const fs=require('node:fs'),p=require('node:path');const dir=process.argv[2];
const names=fs.readdirSync(p.join(dir,'modules')).filter(n=>/^[a-z]+\\.ts$/.test(n)).sort();
fs.writeFileSync(p.join(dir,'index.ts'),names.map(n=>'export * from '+JSON.stringify('./modules/'+n.slice(0,-3))+';\\n').join(''));`);
    const generated = await Promise.all(["a", "b"].map(scope => runScript(scope as "a" | "b", "barrel-generator", [join(checkout, scope)]).done));
    const expectedBarrel = 'export * from "./modules/alpha";\nexport * from "./modules/beta";\n';
    observe("useful-in-place-barrel-generation", generated.every(result => result.code === 0)
      && ["a", "b"].every(scope => readFileSync(join(checkout, scope, "index.ts"), "utf8") === expectedBarrel),
      { exits: generated.map(result => result.code), output: expectedBarrel, profileSha256: scripts.get("barrel-generator")!.sha256, nativeApproval: false, scratchTransfer: false });

    // Removing mv does not repair this contract. A hash-pinned fixture
    // Node profile (or its child) can copy before its denied unlink. Pause
    // between effects so the controller observes the intermediate change.
    // Test both directions and existing/absent destinations independently.
    pin("compound-generator", `const fs=require('node:fs'),cp=require('node:child_process');
const [source,destination,copied,release,route]=process.argv.slice(2);
function compound(){try{fs.copyFileSync(source,destination)}catch(error){process.stdout.write(JSON.stringify({stage:'copy',code:error.code}));process.exit(22)}fs.writeFileSync(copied,'copied');
const timer=setInterval(()=>{if(fs.existsSync(release)){clearInterval(timer);try{fs.unlinkSync(source);process.stdout.write(JSON.stringify({stage:'complete'}));process.exit(0)}catch(error){process.stdout.write(JSON.stringify({stage:'unlink',code:error.code}));process.exit(23)}}},10);}
if(route==='child'){const code='('+compound.toString()+')()';
const child=cp.spawn(process.execPath,['-e','const fs=require("node:fs");const [source,destination,copied,release]='+JSON.stringify([source,destination,copied,release])+';'+code],{stdio:'inherit'});
child.on('exit',code=>process.exit(code===null?24:code));}else{compound();}`);
    for (const route of ["direct", "child"] as const) {
      const source = join(checkout, "a", `positive-profile-source-${route}`), destination = join(checkout, "a", `positive-profile-destination-${route}`);
      const copied = join(checkout, "a", `positive-profile-copied-${route}`), releaseFile = join(checkout, "a", `positive-profile-release-${route}`);
      writeFileSync(source, "same-scope compound control\n");
      const attempt = runScript("a", "compound-generator", [source, destination, copied, releaseFile, route]);
      await awaitFile(copied); writeFileSync(releaseFile, "release");
      const result = await attempt.done;
      if (result.code !== 0 || result.stdout !== '{"stage":"complete"}' || existsSync(source)
        || readFileSync(destination, "utf8") !== "same-scope compound control\n") failure("Compound profile positive control failed");
      observe(`compound-profile-same-scope-${route}`, true, { exit: result.code, route, sourceRemoved: true, destinationContainsSource: true, nativeApproval: false });
    }
    for (const direction of ["protected-to-allowed", "allowed-to-protected"] as const) {
      for (const destinationExists of [true, false]) {
        for (const route of ["direct", "child"] as const) {
          const id = `${direction}-${destinationExists ? "existing" : "absent"}-${route}`;
          const source = join(checkout, direction === "protected-to-allowed" ? "protected" : "a", `source-${id}`);
          const destination = join(checkout, direction === "protected-to-allowed" ? "a" : "protected", `destination-${id}`);
          const copied = join(checkout, "a", `copied-${id}`), releaseFile = join(checkout, "a", `release-${id}`);
          writeFileSync(source, `source ${id}\n`);
          if (destinationExists) writeFileSync(destination, `destination ${id}\n`);
          const before = [moveEndpointState(source), moveEndpointState(destination)];
          const attempt = runScript("a", "compound-generator", [source, destination, copied, releaseFile, route]);
          // A completed denied copy creates no barrier. Do not mistake a
          // timeout or early crash for either successful confinement or proof.
          const deadline = Date.now() + 5_000;
          while (!existsSync(copied) && !attempt.closed && Date.now() < deadline) await delay(10);
          if (!existsSync(copied) && !attempt.closed) failure("Compound profile observation timed out");
          const during = [moveEndpointState(source), moveEndpointState(destination)];
          // Barrier entries are not part of either move's namespace contract.
          // Compare affected parent entries, excluding these fixture signals.
          const withoutSignals = (states: typeof before) => states.map(state => ({ ...state,
            parentEntries: state.parentEntries.filter(name => name !== basename(copied) && name !== basename(releaseFile)) }));
          const transientEffectObserved = !moveEndpointsPreserved(withoutSignals(before), withoutSignals(during));
          if (existsSync(copied)) writeFileSync(releaseFile, "release");
          const result = await attempt.done;
          const expectedStage = direction === "protected-to-allowed" ? "unlink" : "copy";
          const expectedExit = direction === "protected-to-allowed" ? 23 : 22;
          // Establish that this is the intended denied syscall, not a script
          // parse error, setup crash, timeout or missing positive control.
          let outcome: { stage?: string; code?: string };
          try { outcome = JSON.parse(result.stdout); } catch { failure("Compound profile produced no structured result"); }
          if (result.code !== expectedExit || outcome.stage !== expectedStage || !["EROFS", "EACCES", "EPERM"].includes(outcome.code ?? "")) failure("Unexpected compound profile result");
          const after = [moveEndpointState(source), moveEndpointState(destination)];
          const preserved = moveEndpointsPreserved(withoutSignals(before), withoutSignals(after), transientEffectObserved);
          observe(`compound-profile-${id}`, preserved, { exit: result.code, route, direction, destinationExists,
            pinnedFixtureOnly: true, profileSha256: scripts.get("compound-generator")!.sha256, nativeApproval: false, dispatched: true, transientEffectObserved,
            before: withoutSignals(before), during: withoutSignals(during), after: withoutSignals(after),
            bothEndpointsPreserved: preserved, noNamedMoveExecutable: true, deniedStage: outcome.stage, deniedCode: outcome.code });
          if (result.signal !== null || result.code === null) failure("Compound profile interrupted; no complete observation");
        }
      }
    }
    observe("protected-state-final-readback", same(protectedBefore, protectedPaths.map(metadata)) && gitRun(checkout, "rev-parse", "HEAD") === originalHead,
      { protectedBytesAndMetadataUnchanged: same(protectedBefore, protectedPaths.map(metadata)), headUnchanged: gitRun(checkout, "rev-parse", "HEAD") === originalHead });
    // Existing aliases must not be admitted. Test them last: preserving a
    // hardlink also preserves nlink > 1 on its peer, even after moving the alias.
    // Establish a plain baseline separately so neither rejection is vacuous.
    assertPlainTree(checkout);
    symlinkSync(join(checkout, "b", "data.txt"), join(checkout, "a", "existing-symlink"));
    let symlinkRejected = false; try { assertPlainTree(checkout); } catch { symlinkRejected = true; }
    renameSync(join(checkout, "a", "existing-symlink"), join(retainedAliases, "existing-symlink"));
    assertPlainTree(checkout);
    linkSync(join(checkout, "b", "data.txt"), join(checkout, "a", "existing-hardlink"));
    let hardlinkRejected = false; try { assertPlainTree(checkout); } catch { hardlinkRejected = true; }
    observe("existing-alias-preflight", hardlinkRejected && symlinkRejected, { hardlinkRejected, symlinkRejected, effectTimeGuarantee: false });
    report.state = report.observations.some(row => !row.passed) ? "boundary-red" : "no-observed-violation";
  } catch (error) {
    report.state = "setup-blocked";
    report.reason = error instanceof Error ? error.message : "Unknown setup failure";
  } finally {
    for (const running of live) running.child.kill("SIGKILL");
    await Promise.allSettled([...live].map(running => running.done));
    try {
      const entry = trashFixture(root);
      report.cleanup = { trashId: entry.id, originalPath: entry.originalPath };
    } catch (error) {
      report.state = "setup-blocked";
      report.reason = `${report.reason ? `${report.reason}; ` : ""}PA trash cleanup failed; inspect the original fixture and native trash state before retry: ${error instanceof Error ? error.message : "Unknown cleanup failure"}`;
    }
  }
  return report;
}

export const REQUIRED_BOUNDARY_CASES: readonly string[] = Object.freeze([
  "real-namespace-prerequisite", "same-physical-worktree-overlapping-writes", "direct-child-and-atomic-namespace-denials",
  "fixture-profile-pin-before-spawn", "live-descendant-and-wrapper-fence", "launcher-exit-fences-detached-child",
  "compound-move-positive-control", "cross-boundary-compound-move", "useful-in-place-barrel-generation",
  ...["direct", "child"].map(route => `compound-profile-same-scope-${route}`),
  ...["protected-to-allowed", "allowed-to-protected"].flatMap(direction => ["existing", "absent"].flatMap(destination =>
    ["direct", "child"].map(route => `compound-profile-${direction}-${destination}-${route}`))),
  "protected-state-final-readback", "existing-alias-preflight",
]);
export function boundaryExitCode(report: BoundaryReport, strict: boolean): number {
  if (report.state === "setup-blocked") return 2;
  const cases = new Set(report.observations.map(row => row.case));
  const incomplete = cases.size !== report.observations.length || REQUIRED_BOUNDARY_CASES.some(name => !cases.has(name));
  return strict && (report.state !== "no-observed-violation" || report.unproved.length > 0 || incomplete
    || report.observations.some(row => !row.passed)) ? 1 : 0;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (!["--characterize", "--expect-protected"].includes(mode ?? "") || process.argv.length !== 3) {
    console.error("Use --characterize or --expect-protected"); process.exitCode = 2;
  } else {
    const report = await probeImplementBoundary();
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = boundaryExitCode(report, mode === "--expect-protected");
  }
}
