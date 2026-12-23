#!/usr/bin/env node
// Isolated A/B/C trial of an installed PA and the real approved PAPC closure.
// The PA commands, supervisor, evaluator and release files are the installed
// ones. Only the AI hosts are stand-ins, so this never qualifies a host.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { activate, approvedManifest, candidate, compareFiles, describeDispatcher, initialize, locate, publish, retire, status, verifyManifest, withdraw } from './hook-release.mjs';
import { identityOf, sha256 } from '../../packages/pa-core/dist/tracked-hooks/installation.js';

const checkout = fileURLToPath(new URL('../../', import.meta.url));
const runtimes = ['pi', 'claudecode', 'codex'];
const routes = runtimes.flatMap(runtime => [{ runtime, headless: false }, { runtime, headless: true }]);
const name = route => route.runtime + (route.headless ? '.headless' : '.interactive');
const duties = { 'pi.interactive': 4, 'pi.headless': 3, 'claudecode.interactive': 3, 'claudecode.headless': 2, 'codex.interactive': 3, 'codex.headless': 1 };
const pause = ms => new Promise(done => setTimeout(done, ms));

/** Extract the approved archive after checking its digest. */
export function approvedClosure(archive, target) {
  const bytes = readFileSync(archive);
  const manifest = JSON.parse(readFileSync(approvedManifest, 'utf8'));
  assert.equal(sha256(bytes), manifest.archive, 'The archive is not the approved PAPC runtime');
  mkdirSync(target, { recursive: true });
  execFileSync('tar', ['-xf', '-', '-C', target], { input: bytes });
  assert.deepEqual(verifyManifest(target, manifest), []);
  return target;
}

/** A separate copy of the built packages, with the checkout's dependencies. */
export function localInstallation(target) {
  mkdirSync(join(target, 'packages'), { recursive: true });
  symlinkSync(join(checkout, 'node_modules'), join(target, 'node_modules'));
  for (const pkg of ['pa-core', 'pi-pa', 'claudecode-pa', 'codex-pa']) {
    const from = join(checkout, 'packages', pkg), to = join(target, 'packages', pkg);
    mkdirSync(to);
    for (const item of ['dist', 'package.json', 'node_modules']) {
      cpSync(join(from, item), join(to, item), { recursive: true, verbatimSymlinks: true, filter: path => !path.includes('/dist/__tests__') });
    }
  }
  const hooks = JSON.parse(readFileSync(join(checkout, 'packages/codex-pa/hooks.json'), 'utf8'));
  for (const event of Object.values(hooks.hooks)) for (const { hooks } of event) for (const hook of hooks) {
    hook.command = `'${process.execPath}' '${join(target, 'packages/codex-pa/dist/bridge/hook.js')}'`;
  }
  writeFileSync(join(target, 'codex-hooks.json'), JSON.stringify(hooks));
  const node = path => [process.execPath, join(target, 'packages', path)];
  return { kind: 'local', packages: realpathSync(join(target, 'packages')), codexHooks: join(target, 'codex-hooks.json'),
    commands: { pi: node('pi-pa/dist/cli.js'), claudecode: node('claudecode-pa/dist/cli.js'), codex: node('codex-pa/dist/cli.js') } };
}

export function nixInstallation(output) {
  return { kind: 'nix', packages: realpathSync(join(output, 'share/pa-platform/packages')), codexHooks: join(output, 'share/pa-codex/hooks.json'),
    commands: { pi: [join(output, 'bin/ppa')], claudecode: [join(output, 'bin/cpa')], codex: [join(output, 'bin/cxpa')] } };
}

function laboratory(root, installation) {
  const bin = join(root, 'bin'), work = join(root, 'work'), control = join(root, 'control');
  for (const dir of [bin, work, control, join(root, 'home'), join(root, 'config'), join(root, 'usage')]) mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', work]);
  const host = fileURLToPath(new URL('hook-trial-host.mjs', import.meta.url));
  for (const [file, runtime] of [['pi', 'pi'], ['claude', 'claudecode'], ['codex', 'codex']]) {
    writeFileSync(join(bin, file), `#!/bin/sh\nexec '${process.execPath}' '${host}' ${runtime} "$@"\n`, { mode: 0o755 });
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PA_|CLAUDE|CODEX|NODE_OPTIONS)/.test(key)));
  Object.assign(env, { HOME: join(root, 'home'), PATH: bin + ':' + env.PATH, NO_COLOR: '1', PA_AI_USAGE_HOME: join(root, 'usage'),
    PA_REGISTRY_DB: join(root, 'usage/registry.db'), PA_PLATFORM_CONFIG: join(root, 'config'), PA_PLATFORM_HOME: join(root, 'home'),
    HOOK_TRIAL_DIR: control, HOOK_TRIAL_CODEX_HOOKS: installation.codexHooks });
  const sessions = [];

  async function launch(route, extra = {}) {
    const before = Date.now();
    const [binary, ...prefix] = installation.commands[route.runtime];
    // PA refuses a second background session for the same folder.
    const cwd = join(work, String(sessions.length));
    mkdirSync(cwd);
    const child = spawn(binary, [...prefix, 'run', ...(route.headless ? ['--headless', '--objective', 'Trial'] : [])],
      { cwd, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    const session = { route, child, out: '', err: '', step: 0 };
    sessions.push(session);
    child.stdout.on('data', data => { session.out += data; });
    child.stderr.on('data', data => { session.err += data; });
    session.ended = new Promise(done => child.once('close', done));
    for (;;) {
      const id = /d-[0-9a-f]{6}/.exec(/(?:Deployment|background): (d-[0-9a-f]{6})/.exec(session.out)?.[0] ?? '')?.[0];
      const ready = id && join(control, id, 'ready.json');
      if (ready && existsSync(ready)) {
        Object.assign(session, { id, dir: join(control, id), ...JSON.parse(readFileSync(ready, 'utf8')) });
        break;
      }
      assert.ok(Date.now() - before < 45_000 && (child.exitCode === null || (route.headless && child.exitCode === 0)),
        `${name(route)} did not start: ${session.err.slice(0, 1500)} ${session.out.slice(0, 500)}`);
      await pause(20);
    }
    if (route.headless) await session.ended;
    return session;
  }

  async function check(session, input, tool = 'Read') {
    const step = ++session.step;
    const path = join(session.dir, `step-${step}.json`), reply = join(session.dir, `reply-${step}.json`);
    writeFileSync(path + '.tmp', JSON.stringify({ tool, input }));
    renameSync(path + '.tmp', path);
    const before = Date.now();
    while (!existsSync(reply)) {
      assert.ok(Date.now() - before < 20_000, 'The stand-in host did not answer');
      await pause(10);
    }
    const result = JSON.parse(readFileSync(reply, 'utf8'));
    assert.equal(result.broken, false, result.denied);
    return result;
  }

  async function finish(session) {
    if (session.finished) return;
    session.finished = true;
    const path = join(session.dir, `step-${++session.step}.json`);
    writeFileSync(path + '.tmp', JSON.stringify({ exit: true }));
    renameSync(path + '.tmp', path);
    if (!session.headless) await session.ended;
    const before = Date.now();
    const record = join(root, 'usage/deployments', session.id, 'activity.jsonl');
    while (!(existsSync(record) && /Session finished|"kind":"error","source":"codex"/.test(readFileSync(record, 'utf8'))) && Date.now() - before < 15_000) await pause(20);
  }
  /** The command that a launch would use. It starts and records nothing. */
  function preview(runtime, extra = {}) {
    const [binary, ...prefix] = installation.commands[runtime];
    return execFileSync(binary, [...prefix, 'run', ...(runtime === 'codex' ? ['--auto'] : []), '--dry-run'], { cwd: work, env: { ...env, ...extra }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }
  // A background start refuses a registry whose SQLite side files are just
  // being created or removed. One open reader keeps them in place, as any
  // running PA session does, so simultaneous launches do not meet that moment.
  let registry;
  function prepare() {
    const [binary, ...prefix] = installation.commands.claudecode;
    execFileSync(binary, [...prefix, 'registry', 'list', '--json'], { cwd: work, env, stdio: 'pipe' });
    registry = new DatabaseSync(env.PA_REGISTRY_DB);
    registry.prepare('SELECT count(*) FROM deployments').get();
    for (const suffix of ['-wal', '-shm']) assert.ok(existsSync(env.PA_REGISTRY_DB + suffix));
  }
  return { launch, check, finish, prepare, preview, sessions, async stop() {
    for (const session of sessions) if (session.pid && !session.finished) await finish(session).catch(() => {});
    registry?.close();
  } };
}

const allowed = result => { assert.equal(result.denied, null); assert.equal(result.checks, 1); };
const denied = (result, pattern) => { assert.match(result.denied ?? 'allowed', pattern); assert.equal(result.checks, 1); };
const protectedPath = /protected resource/, unavailable = /could not|unavailable|verify/i;
const ordinary = { file_path: 'notes.txt', path: 'notes.txt' };
const secondOperand = { path: 'notes.txt', file_path: 'nested/.env' };
const marker = { file_path: 'pap463-b-marker.txt', path: 'pap463-b-marker.txt' };

function variant(source, target, edits) {
  cpSync(source, target, { recursive: true });
  execFileSync('chmod', ['-R', 'u+w', target]);
  for (const [file, change] of Object.entries(edits)) {
    const path = join(target, file);
    const before = readFileSync(path, 'utf8'), after = change(before);
    assert.notEqual(before, after);
    writeFileSync(path, after);
  }
  return target;
}

/** Synthetic approval for this disposable authority only. */
const decide = (item, reviewed = false) => ({ schema: 'pa-hook-decision/v1', decision: 'approved', purpose: 'isolated-trial', owner: 'isolated trial',
  record: item.id, ...(reviewed ? { capabilities: item.capabilities } : {}) });

export async function trial({ installation, closure, authority, root, report = () => {} }) {
  const evidence = { installation: installation.kind, packages: installation.packages, node: process.version, observations: [] };
  const began = Date.now();
  const note = (step, value) => { evidence.observations.push({ step, ...value }); report(step + ' · ' + ((Date.now() - began) / 1000).toFixed(1) + ' s'); };
  const lab = laboratory(root, installation);
  const packages = [installation.packages];
  const make = (generation, path, more = {}) => ({ ...candidate({ closure: path, packages, generation, origin: 'isolated trial', ...more }), path });
  const offer = (item, decision = decide(item)) => publish(authority, { closure: item.path, record: item.bytes, decision });
  const every = (list, act) => Promise.all(list.map(act));
  const startAll = extra => every(routes, route => lab.launch(route, extra));
  const lost = session => {
    assert.equal(session.duties, '');
    assert.equal(session.err.match(/PA will continue with native permissions/g)?.length, 1, session.err);
    assert.match(session.err, /PA tool protection is unavailable/);
  };
  try {
    initialize(authority, 'isolated-trial');
    if (installation.kind === 'local') {
      const [without] = await every([routes[2]], route => lab.launch(route));
      lost(without);
      assert.match(without.err, /PAPC installation owner/);
      await lab.finish(without);
      locate(installation.packages, authority, 'isolated-trial');
      note('no location', { result: 'started without hooks and with one warning' });
    }
    const bound = JSON.parse(readFileSync(join(installation.packages, 'pa-core/dist/tracked-hooks/installation.json'), 'utf8'));
    assert.deepEqual([bound.authority, bound.purpose], [authority, 'isolated-trial']);

    const sentinel = join(root, 'handler-ran');
    const count = kind => existsSync(sentinel) ? readFileSync(sentinel, 'utf8').split('\n').filter(line => line === kind).length : 0;
    const index = 'hooks/shared/tool-check/index.mjs', rules = 'hooks/shared/tool-check/rules.mjs';
    const pathB = variant(closure, join(root, 'b'), { [rules]: text => text.replace('/^\\.npmrc$/i,\n  /^\\.pypirc$/i,', '/^\\.npmrc$/i,\n  /^pap463-b-marker/i,\n  /^\\.pypirc$/i,') });
    const pathC = variant(closure, join(root, 'c'), { [index]: text => 'import { appendFileSync } from "node:fs";\nappendFileSync(' + JSON.stringify(sentinel) + ', "import\\n");\n' +
      text.replace('export function evaluate(request, context) {', 'export function evaluate(request, context) {\n  if (request.paths.some(path => path.includes("trial-hang"))) while (true) {}\n  appendFileSync(' + JSON.stringify(sentinel) + ', "evaluate\\n");') });
    const a = make('a', closure), b = make('b', pathB), c = make('c', pathC);
    assert.equal(a.capabilities, b.capabilities);
    assert.notEqual(a.capabilities, c.capabilities);
    assert.deepEqual(a.record.dispatchers, b.record.dispatchers);
    assert.throws(() => offer(a, { ...decide(a, true), record: b.id }), /No approval/);
    assert.throws(() => offer(a, { ...decide(a, true), purpose: 'installation' }), /different kind/);
    assert.throws(() => offer(a), /feature review/);
    offer(a, decide(a, true));
    assert.throws(() => activate(authority, 'b'), /not published/);
    activate(authority, 'a');
    note('release A', { record: a.id, closure: identityOf(a.record.files), scope: a.capabilities });

    lab.prepare();
    const footer = lab.preview('codex', { PA_RUN_CONTEXT: '1' });
    assert.match(footer, /tui\.status_line_provider=[^]*pa-task-status/);
    assert.ok(footer.includes(join(installation.packages, 'codex-pa/dist/statusline.js')));
    assert.match(footer, /codex --approve-for-me --no-daemon/);
    assert.doesNotMatch(lab.preview('codex', { PA_RUN_CONTEXT: '0' }), /tui\.status_line_provider=/);
    const pi = lab.preview('pi'), extension = file => pi.includes(join(installation.packages, 'pi-pa/dist', file));
    assert.match(pi, /pi --session-id /);
    assert.ok(extension('track-extension.js') && extension('session-utilities-extension.js'), pi);
    assert.deepEqual(status(authority).releases.map(item => item.sessions), [0]);
    note('previews', { piExtensions: 2, codexFooter: 'shown with a release, absent with PA_RUN_CONTEXT=0', heldReleases: 0 });

    // Release A on every route. Keep these sessions open through later steps.
    const first = await startAll();
    await every(first, async session => {
      assert.equal(session.duties.split(',').length, duties[name(session.route)], session.err);
      if (session.runtime === 'claudecode') {
        assert.ok(!session.duties.includes('accepted-task-events'));
        assert.match(session.err, /Unavailable for this launch: accepted task updates\./);
      } else assert.doesNotMatch(session.err, /PA will continue with native permissions/);
      allowed(await lab.check(session, ordinary));
      denied(await lab.check(session, secondOperand), protectedPath);
      allowed(await lab.check(session, { command: 'pwd' }, 'Bash'));
      allowed(await lab.check(session, marker));
    });
    note('A on six routes', { routes: first.map(session => ({ route: name(session.route), duties: session.duties.split(',') })) });
    assert.throws(() => retire(authority, 'a'), /still selected/);

    // Routine B changes PAPC only. The same PA files and native definitions stay in place.
    offer(b);
    activate(authority, 'b');
    assert.throws(() => retire(authority, 'a'), /still uses/);
    const second = await startAll();
    await every(second, async session => { allowed(await lab.check(session, ordinary)); denied(await lab.check(session, marker), protectedPath); });
    await every(first, async session => allowed(await lab.check(session, marker)));
    for (const [i, session] of first.entries()) assert.deepEqual(second[i].registrations, session.registrations, name(session.route));
    assert.deepEqual(describeDispatcher(installation.packages).files, a.record.dispatchers[0].files);
    note('B without rebuilding PA', { newLaunches: 'B', runningLaunches: 'A', nativeDefinitions: 'identical', definitions: sha256(JSON.stringify(first.map(s => s.registrations))) });

    // C reaches a new module. No label, forged ledger or package claim admits it.
    assert.throws(() => offer(c), /feature review/);
    const relabelled = JSON.parse(c.bytes);
    relabelled.capabilities = { ...a.record.capabilities };
    const label = { bytes: JSON.stringify(relabelled, null, 2) + '\n', path: pathC };
    label.id = sha256(label.bytes);
    assert.throws(() => offer(label), /does not describe/);
    const ledger = join(authority, 'ledger.json'), saved = readFileSync(ledger);
    writeFileSync(join(authority, 'releases/c.json'), c.bytes);
    cpSync(pathC, join(authority, 'closures', identityOf(c.record.files)), { recursive: true });
    const forged = JSON.parse(saved);
    writeFileSync(ledger, JSON.stringify({ ...forged, current: 'c', releases: { ...forged.releases, c: c.id } }));
    const refused = await every(routes.filter(route => !route.headless), route => lab.launch(route));
    await every(refused, async session => { lost(session); const result = await lab.check(session, ordinary); assert.equal(result.denied, null); });
    assert.equal(count('import'), 0);
    writeFileSync(ledger, saved);
    rmSync(join(authority, 'releases/c.json'));
    rmSync(join(authority, 'closures', identityOf(c.record.files)), { recursive: true });
    offer(c, decide(c, true));
    activate(authority, 'c');
    const third = await every(routes.filter(route => !route.headless), route => lab.launch(route));
    await every(third, async session => allowed(await lab.check(session, ordinary)));
    // Each valid call used one worker and one evaluation. No other provider ran.
    assert.deepEqual([count('import'), count('evaluate')], [3, 3]);
    // A stuck evaluator cannot delay the denial or damage the next call.
    const stuck = await every(third, async session => {
      const hang = await lab.check(session, { file_path: 'trial-hang', path: 'trial-hang' });
      denied(hang, unavailable);
      assert.ok(hang.ms < 3500, 'The denial took ' + hang.ms + ' ms');
      let healthy;
      // Each refusal is final for its call. A later call needs the old worker gone.
      for (let i = 0; i < 20 && (healthy = await lab.check(session, ordinary)).denied; i++) await pause(50);
      allowed(healthy);
      return { runtime: session.runtime, denialMs: hang.ms };
    });
    note('stuck evaluator', { stuck });
    note('C feature review', { beforeReview: { imports: 0 }, afterReview: { imports: 3, evaluations: 3, validCalls: 3 } });

    const imports = count('import');

    // Withdraw B while it runs, then roll back to A.
    withdraw(authority, 'b');
    await every(second, async session => denied(await lab.check(session, ordinary), unavailable));
    await every(first, async session => allowed(await lab.check(session, ordinary)));
    activate(authority, 'a');
    assert.throws(() => activate(authority, 'b'), /not eligible/);
    const again = make('b2', pathB);
    assert.throws(() => offer(again), /withdrawn/);
    assert.equal(status(authority).withdrawn.length, 1);
    const [rolled] = await every([routes[2]], route => lab.launch(route));
    allowed(await lab.check(rolled, marker));
    denied(await lab.check(rolled, secondOperand), protectedPath);
    note('withdraw B and roll back to A', { runningB: 'blocked', runningA: 'allowed', newLaunches: 'A', bAgain: 'refused, also under a new name' });

    // Changed bytes, a missing or extra sibling, and a wrong PA target.
    const installed = join(authority, 'closures', identityOf(a.record.files));
    const file = join(installed, rules), folder = dirname(file), original = readFileSync(file);
    const open = act => { chmodSync(folder, 0o755); chmodSync(file, 0o644); act(); };
    const damage = { 'changed byte': () => writeFileSync(file, Buffer.concat([original, Buffer.from(' ')])),
      'missing sibling': () => rmSync(file), 'extra sibling': () => writeFileSync(join(folder, 'extra.mjs'), '') };
    for (const act of Object.values(damage)) {
      open(act);
      await every(first, async session => denied(await lab.check(session, ordinary), unavailable));
      const fresh = await every(runtimes.map(runtime => ({ runtime, headless: false })), route => lab.launch(route));
      for (const session of fresh) {
        assert.ok(!session.duties.includes('tool-check') && session.duties.length > 0, session.duties);
        assert.match(session.err, /Unavailable for this launch: the tool check/);
      }
      await every(fresh, session => lab.finish(session));
      rmSync(join(folder, 'extra.mjs'), { force: true });
      writeFileSync(file, original);
      await every(first, async session => allowed(await lab.check(session, ordinary)));
    }
    assert.throws(() => activate(authority, 'wrong'), /not published/);
    const wrong = JSON.parse(a.bytes);
    wrong.generation = 'wrong';
    wrong.dispatchers[0].root = join(root, 'elsewhere');
    const wrongBytes = JSON.stringify(wrong, null, 2) + '\n';
    publish(authority, { closure, record: wrongBytes, decision: decide({ id: sha256(wrongBytes) }) });
    assert.throws(() => activate(authority, 'wrong'));
    const selected = JSON.parse(readFileSync(ledger));
    writeFileSync(ledger, JSON.stringify({ ...selected, current: 'wrong' }));
    const [misplaced] = await every([routes[0]], route => lab.launch(route));
    lost(misplaced);
    writeFileSync(ledger, JSON.stringify(selected));
    if (installation.kind === 'local') {
      const target = join(installation.packages, 'claudecode-pa/dist/bridge/hook.js'), bytes = readFileSync(target);
      writeFileSync(target, Buffer.concat([bytes, Buffer.from('\n')]));
      assert.throws(() => activate(authority, 'a'));
      const [drifted] = await every([routes[2]], route => lab.launch(route));
      lost(drifted);
      writeFileSync(target, bytes);
      await lab.finish(drifted);
    }
    assert.equal(count('import'), imports);
    note('tampering', { closure: Object.keys(damage), dispatcher: installation.kind === 'local' ? ['wrong path', 'changed byte'] : ['wrong path'], healthyAfterRestore: true });

    // Withdraw the only selected release. Sessions still start on every route.
    withdraw(authority, 'a');
    await every(first, async session => denied(await lab.check(session, ordinary), unavailable));
    const bare = await startAll();
    for (const session of bare) {
      lost(session);
      if (session.runtime === 'claudecode') assert.deepEqual([session.command, session.taskTools], [false, undefined]);
      if (session.route.headless) assert.doesNotMatch(readFileSync(join(root, 'usage/deployments', session.id, 'headless.log'), 'utf8'), /native permissions\. Unavailable/);
    }
    note('no eligible release', { routes: bare.map(session => name(session.route)), warnings: 'one per caller' });

    // Opt-outs narrow the healthy selection without removing the check.
    activate(authority, 'c');
    const optOut = await every(runtimes.map(runtime => ({ runtime, headless: false })), route => lab.launch(route, { PA_RUN_CONTEXT: '0', PA_RUN_UTILITIES: '0', CLAUDE_CODE_ENABLE_TODO_TOOLS: '' }));
    await every(optOut, async session => {
      allowed(await lab.check(session, ordinary));
      assert.ok(session.duties.includes('tool-check') && !session.duties.includes('context-view') && !session.duties.includes('utilities'));
      if (session.runtime === 'claudecode') assert.deepEqual([session.command, session.taskTools], [true, '']);
    });
    note('opt-outs', { routes: optOut.map(session => ({ route: name(session.route), duties: session.duties })) });

    await every(lab.sessions, session => lab.finish(session));
    const before = Date.now();
    while (status(authority).releases.some(item => item.sessions) && Date.now() - before < 10_000) await pause(50);
    assert.deepEqual(status(authority).releases.filter(item => item.sessions), []);
    retire(authority, 'b');
    assert.ok(!existsSync(join(authority, 'closures', identityOf(b.record.files))));
    assert.throws(() => offer(b), /withdrawn/);
    const leftovers = lab.sessions.filter(session => session.pid && existsSync('/proc/' + session.pid));
    assert.deepEqual(leftovers, []);
    note('orderly end', { heldReleases: 0, retiredB: true, sessions: lab.sessions.length });
    evidence.manifest = compareFiles(a.record.files, Object.fromEntries(JSON.parse(readFileSync(approvedManifest, 'utf8')).members.map(item => [item.path, item.sha256])));
    assert.deepEqual(evidence.manifest, []);
    evidence.files = a.record.files;
    evidence.dispatcher = { files: Object.keys(a.record.dispatchers[0].files).length, identity: identityOf(a.record.dispatchers[0].files) };
    evidence.result = 'passed';
    return evidence;
  } finally { await lab.stop(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const string = { type: 'string' };
  const { values } = parseArgs({ options: { archive: string, closure: string, output: string, authority: string, evidence: string } });
  if (!values.archive && !values.closure) { console.error('Usage: node scripts/release/hook-trial.mjs (--archive <approved PAPC archive> | --closure <its Nix output>) [--output <Nix output> --authority <its directory>] [--evidence <new file>]'); process.exit(2); }
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pa-hook-trial-')));
  const closure = values.closure ? realpathSync(values.closure) : approvedClosure(values.archive, join(root, 'a'));
  assert.deepEqual(verifyManifest(closure, JSON.parse(readFileSync(approvedManifest, 'utf8'))), []);
  const installation = values.output ? nixInstallation(values.output) : localInstallation(join(root, 'local'));
  const evidence = await trial({ installation, closure, authority: values.authority ?? join(root, 'authority'), root, report: step => console.log('ok ' + step) });
  if (values.evidence) writeFileSync(values.evidence, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
  console.log(`Trial passed on the ${installation.kind} installation with stand-in hosts. No real host was tested.\nWork files: ${root}`);
}
