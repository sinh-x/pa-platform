import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareInventory, inventoryFile, scan } from '../release/hook-inventory.mjs';
import { installedObserver, receiptProblems, steps, unexplained, variants } from '../release/hook-receipt.mjs';
import { activate, approvedManifest, compareFiles, describeClosure, describeDispatcher, findDuplicates, initialize, moduleReach, publish, retire, status, verifyManifest, withdraw } from '../release/hook-release.mjs';
import { closureFiles, identityOf, openAuthority, pidNamespace, sha256 } from '../../packages/pa-core/dist/tracked-hooks/installation.js';

const manifest = JSON.parse(readFileSync(approvedManifest, 'utf8'));
const observerModule = 'pa-core/dist/worktree-return/observer-selection.js';
const tool = fileURLToPath(new URL('../release/hook-release.mjs', import.meta.url));

function folder(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pa-hook-release-')));
  t.after(() => spawnSync('chmod', ['-R', 'u+w', root]) && rmSync(root, { recursive: true }));
  return root;
}
test('dispatcher pins the Pi data worker and the helpers reached only through it', t => {
  const root = fileURLToPath(new URL('../../packages/', import.meta.url));
  const { files } = describeDispatcher(root);
  const copy = folder(t);
  for (const name of Object.keys(files)) {
    mkdirSync(dirname(join(copy, name)), { recursive: true });
    fs.copyFileSync(join(root, name), join(copy, name));
  }
  for (const file of ['run-data-worker.js', 'tracked-reference.js', 'pi-extension/tool-result.js']) {
    const name = 'pi-pa/dist/' + file;
    assert.ok(files[name], name);
    fs.appendFileSync(join(copy, name), ' ');
    assert.deepEqual(compareFiles(describeDispatcher(copy).files, files), [{ name, state: 'changed' }]);
    fs.copyFileSync(join(root, name), join(copy, name));
  }
});

function closure(root, name, edits = {}) {
  const target = join(root, name);
  for (const file of closureFiles) {
    mkdirSync(dirname(join(target, file)), { recursive: true });
    writeFileSync(join(target, file), edits[file] ?? (file.endsWith('.json') ? '{"routes":{"pi.interactive":[]}}' : `export const name = ${JSON.stringify(file)};\n`));
  }
  return target;
}
/** A synthetic release. It approves nothing outside its temporary folder. */
function release(path, packages, generation) {
  const { files, capabilities } = describeClosure(path);
  const record = JSON.stringify({ schema: 'pa-hook-release/v1', generation, origin: 'unit test', files, capabilities,
    dispatchers: [{ root: packages, files: { entry: sha256(readFileSync(join(packages, 'entry'))) } }] });
  const decision = { schema: 'pa-hook-decision/v1', decision: 'approved', purpose: 'isolated-trial', owner: 'unit test', record: sha256(record) };
  return { closure: path, record, decision, scope: identityOf(capabilities) };
}

test('every source registration needs its own inventory row', () => {
  const { rows } = JSON.parse(readFileSync(inventoryFile, 'utf8')), found = scan();
  assert.deepEqual(compareInventory(rows, found), []);
  for (const row of rows) {
    assert.deepEqual(compareInventory(rows.filter(item => item !== row), found), [{ id: row.id, problem: 'missing row' }]);
  }
  assert.deepEqual(compareInventory([...rows, { ...rows[0], id: 'switch:INVENTED' }], found), [{ id: 'switch:INVENTED', problem: 'not found in source' }]);
  assert.deepEqual(compareInventory([...rows, rows[0]], found), [{ id: rows[0].id, problem: 'duplicate row' }]);
  assert.deepEqual(compareInventory([{ ...rows[0], owner: '' }, ...rows.slice(1)], found), [{ id: rows[0].id, problem: 'empty owner' }]);
});

test('module reach includes indirect ways to load code', () => {
  assert.deepEqual(moduleReach('import a from "node:fs"; export * from "./b.mjs"; import(name); process.exit(); x.process; globalThis["fetch"]'),
    ['./b.mjs', '<computed import>', '<globalThis>', '<process>', 'node:fs']);
});

test('the independent list detects a changed byte and missing or extra files', t => {
  const root = folder(t), path = closure(root, 'a');
  const members = closureFiles.map(name => ({ path: name, sha256: sha256(readFileSync(join(path, name))) }));
  assert.deepEqual(verifyManifest(path, { members }), []);
  const rules = 'hooks/shared/tool-check/rules.mjs', bytes = readFileSync(join(path, rules));
  writeFileSync(join(path, rules), Buffer.concat([bytes, Buffer.from(' ')]));
  assert.deepEqual(verifyManifest(path, { members }), [{ name: rules, state: 'changed' }]);
  rmSync(join(path, rules));
  assert.deepEqual(verifyManifest(path, { members }), [{ name: rules, state: 'missing' }]);
  writeFileSync(join(path, rules), bytes);
  writeFileSync(join(path, 'hooks/extra.mjs'), '');
  assert.deepEqual(verifyManifest(path, { members }), [{ name: 'hooks/extra.mjs', state: 'extra' }]);
  assert.equal(verifyManifest(path, manifest).filter(row => row.state === 'changed').length, closureFiles.length);
});

test('publication needs the exact approval, scope and purpose', t => {
  const root = folder(t), authority = join(root, 'authority'), packages = join(root, 'packages');
  mkdirSync(packages);
  writeFileSync(join(packages, 'entry'), 'one');
  initialize(authority, 'isolated-trial');
  const a = release(closure(root, 'a'), packages, 'a'), index = 'hooks/shared/tool-check/index.mjs';
  const reviewed = { ...a.decision, capabilities: a.scope };
  assert.throws(() => publish(authority, a), /feature review/);
  for (const decision of [undefined, { ...reviewed, decision: 'pending' }, { ...reviewed, record: '0'.repeat(64) }, { ...reviewed, owner: '' }]) {
    assert.throws(() => publish(authority, { ...a, decision }), /No approval/);
  }
  assert.throws(() => publish(authority, { ...a, decision: { ...reviewed, purpose: 'installation' } }), /different kind/);
  publish(authority, { ...a, decision: reviewed });
  assert.equal(status(authority).current, null);
  activate(authority, 'a');

  const b = release(closure(root, 'b', { [index]: 'export const name = "b";\n' }), packages, 'b');
  publish(authority, b);
  const c = release(closure(root, 'c', { [index]: 'import "node:net";\n' }), packages, 'c');
  assert.throws(() => publish(authority, c), /feature review/);
  const claimed = JSON.stringify({ ...JSON.parse(c.record), capabilities: JSON.parse(a.record).capabilities });
  assert.throws(() => publish(authority, { ...c, record: claimed, decision: { ...c.decision, record: sha256(claimed) } }), /does not describe/);
  assert.throws(() => publish(authority, { ...c, closure: a.closure }), /does not match/);

  activate(authority, 'b');
  withdraw(authority, 'b');
  withdraw(authority, 'b');
  assert.equal(status(authority).withdrawn.length, 1);
  assert.throws(() => activate(authority, 'b'), /not eligible/);
  assert.throws(() => publish(authority, release(b.closure, packages, 'b-again')), /withdrawn/);
  activate(authority, 'a');
  retire(authority, 'b');
  assert.throws(() => publish(authority, b), /withdrawn/);
  assert.throws(() => retire(authority, 'a'), /still selected/);

  // A changed PA file needs its own release record.
  writeFileSync(join(packages, 'entry'), 'two');
  assert.throws(() => activate(authority, 'a'));
  assert.equal(status(authority).current, 'a');
  activate(authority, null);
  retire(authority, 'a');
  assert.equal(existsSync(join(authority, 'closures', identityOf(JSON.parse(a.record).files))), false);
});

/** An authority with release a, no selection and one place for references. */
function retained(t) {
  const root = folder(t), authority = join(root, 'authority'), packages = join(root, 'packages');
  mkdirSync(packages);
  writeFileSync(join(packages, 'entry'), 'one');
  initialize(authority, 'isolated-trial');
  const a = release(closure(root, 'a'), packages, 'a');
  publish(authority, { ...a, decision: { ...a.decision, capabilities: a.scope } });
  const leases = join(authority, 'leases', String(process.getuid())), target = join(authority, 'closures', identityOf(JSON.parse(a.record).files));
  return { root, authority, packages, a, leases, target, location: { schema: 'pa-hook-location/v1', authority, purpose: 'isolated-trial' },
    save: (name, value) => writeFileSync(join(leases, name), typeof value === 'string' ? value : JSON.stringify(value)),
    row: () => status(authority).releases.find(item => item.generation === 'a') };
}
/** Replace one node:fs function for every module until the callback ends. */
function patched(name, change, run) {
  const original = fs[name];
  fs[name] = change(original);
  syncBuiltinESMExports();
  try { return run(); } finally { fs[name] = original; syncBuiltinESMExports(); }
}
const unavailable = code => () => { throw Object.assign(Error('unavailable'), { code }); };
const answer = (path, reply) => read => (name, ...rest) => name === path ? reply() : read(name, ...rest);
const boot = '/proc/sys/kernel/random/boot_id', unsure = /cannot confirm/;

/** Another process that holds a real lease until it is killed. */
async function session(t, { location, packages }) {
  const source = `import { openAuthority } from ${JSON.stringify(new URL('../../packages/pa-core/dist/tracked-hooks/installation.js', import.meta.url).href)};
    const lease = openAuthority(${JSON.stringify(location)}, ${JSON.stringify(packages)}).acquire('pi.interactive', false);
    process.stdin.on('data', () => console.log(lease.eligible()));
    console.log(lease.eligible());`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  const reply = async () => String((await once(child.stdout, 'data'))[0]).trim();
  assert.equal(await reply(), 'true');
  return { pid: child.pid, async eligible() { const next = reply(); child.stdin.write('?'); return await next === 'true'; },
    async crash() { const exit = once(child, 'exit'); child.kill('SIGKILL'); await exit; } };
}

test('missing process evidence keeps a release until its session is proven to have ended', async t => {
  const lab = retained(t), { authority, target, leases } = lab;
  activate(authority, 'a');
  const live = await session(t, lab);
  activate(authority, null);
  assert.deepEqual([lab.row().sessions, lab.row().unconfirmed], [1, []]);
  assert.throws(() => retire(authority, 'a'), /still uses/);
  const stat = `/proc/${live.pid}/stat`;
  const failures = {
    ...Object.fromEntries(['EIO', 'EACCES', 'ENOENT'].map(code => ['stat ' + code, ['readFileSync', answer(stat, unavailable(code))]])),
    'partial stat': ['readFileSync', answer(stat, () => `${live.pid} (node`)],
    'stat without a start time': ['readFileSync', answer(stat, () => `${live.pid} (node) S 1 1`)],
    'boot EIO': ['readFileSync', answer(boot, unavailable('EIO'))],
    'partial boot': ['readFileSync', answer(boot, () => '0123')],
    'namespace unreadable': ['readlinkSync', answer('/proc/self/ns/pid', unavailable('EACCES'))],
  };
  for (const [name, [method, change]] of Object.entries(failures)) {
    const before = readFileSync(join(authority, 'ledger.json'), 'utf8');
    patched(method, change, () => {
      assert.equal(lab.row().sessions, 1, name);
      assert.throws(() => retire(authority, 'a'), name.startsWith('namespace') ? /still uses/ : unsure, name);
    });
    assert.equal(readFileSync(join(authority, 'ledger.json'), 'utf8'), before, name);
  }
  assert.ok(existsSync(target));
  assert.equal(await live.eligible(), true);

  // A withdrawal still denies the session, and its files still stay.
  withdraw(authority, 'a');
  assert.equal(await live.eligible(), false);
  assert.throws(() => retire(authority, 'a'), /still uses/);
  await live.crash();
  // Without the namespace, a missing process could be alive somewhere else.
  patched('readlinkSync', answer('/proc/self/ns/pid', unavailable('EACCES')), () => assert.throws(() => retire(authority, 'a'), unsure));
  assert.equal(readdirSync(leases).length, 1);
  assert.equal(lab.row().sessions, 0);
  retire(authority, 'a');
  assert.deepEqual([existsSync(target), readdirSync(leases), readdirSync(join(authority, 'closures'))], [false, [], []]);
});

test('only valid evidence of an ended process removes a saved reference', t => {
  const lab = retained(t), { authority, leases, target } = lab;
  const bootId = readFileSync(boot, 'utf8').trim(), dead = spawnSync(process.execPath, ['-e', '']).pid;
  const holder = { pid: process.pid, startTimeTicks: '1', bootId, pidNamespace: pidNamespace() }, lease = change => ({ generation: 'a', holder: { ...holder, ...change } });
  const launch = '01234567-89ab-4def-8123-456789abcdef', offer = { generation: 'a', binding: { generation: 'a' } };
  const kept = {
    'x.lease': ['', '{', 'null', '[]', { generation: 'a' }, { generation: 'a', holder: null }, { generation: '../a', holder }, { holder },
      ...[{ pid: 0 }, { pid: '1' }, { pid: dead, pidNamespace: undefined }, { pid: dead, pidNamespace: 'pid:[1]' }, { pidNamespace: 'pid:[1]' },
        { startTimeTicks: undefined }, { startTimeTicks: 'x' }, { bootId: undefined }, { bootId: 'other' }].map(lease)],
    [launch + '.offer']: [offer, { generation: 'a' }, { generation: 'a', binding: { generation: 'b' } }],
    [launch + '.offer.claimed']: [offer],
    'unknown': [lease({ pid: dead })],
  };
  for (const [name, values] of Object.entries(kept)) for (const value of values) {
    lab.save(name, value);
    const label = name + ' ' + JSON.stringify(value);
    assert.deepEqual(lab.row().unconfirmed, [join('leases', String(process.getuid()), name)], label);
    assert.throws(() => retire(authority, 'a'), unsure, label);
    assert.ok(existsSync(join(leases, name)) && existsSync(target), label);
    rmSync(join(leases, name));
  }
  mkdirSync(join(leases, 'folder.lease'));
  assert.throws(() => retire(authority, 'a'), unsure);
  rmSync(join(leases, 'folder.lease'), { recursive: true });
  // The process exists, but this account may not signal it.
  lab.save('x.lease', lease({ pid: dead }));
  const kill = process.kill;
  process.kill = unavailable('EPERM');
  try { assert.throws(() => retire(authority, 'a'), unsure); } finally { process.kill = kill; }

  // A reused number, a missing process and an earlier boot each prove an end.
  lab.save('reused.lease', lease({}));
  lab.save('reboot.lease', lease({ bootId: '00000000-0000-4000-8000-000000000000', pidNamespace: undefined }));
  const other = { generation: 'b', holder: { ...holder, pidNamespace: undefined } };
  lab.save('other.lease', other);
  assert.equal(lab.row().sessions, 0);
  retire(authority, 'a');
  assert.deepEqual([readdirSync(leases), existsSync(target)], [['other.lease'], false]);
});

test('a start or failure during removal restores the release', t => {
  const lab = retained(t), { authority, leases, target, root } = lab;
  const launch = '01234567-89ab-4def-8123-456789abcdef', ledger = join(authority, 'ledger.json');
  const whole = () => { assert.equal(lab.row().eligible, true); assert.ok(existsSync(target)); };
  // The supervisor renames its offer after the scan listed the old name.
  lab.save(launch + '.offer', { generation: 'a', binding: { generation: 'a' } });
  let moved = false;
  patched('lstatSync', real => (path, ...rest) => {
    if (!moved && path === join(leases, launch + '.offer')) { moved = true; renameSync(path, path + '.claimed'); }
    return real(path, ...rest);
  }, () => assert.throws(() => retire(authority, 'a'), unsure));
  assert.ok(moved);
  whole();
  rmSync(join(leases, launch + '.offer.claimed'));

  // A session saves its reference just before the ledger changes.
  let started = false;
  patched('renameSync', real => (from, to) => {
    if (to === ledger && !started) { started = true; lab.save('late.lease', '{'); }
    return real(from, to);
  }, () => assert.throws(() => retire(authority, 'a'), unsure));
  assert.ok(started);
  whole();
  rmSync(join(leases, 'late.lease'));

  // The second scan cannot read the folder.
  let scans = 0;
  patched('readdirSync', real => (path, ...rest) => path === leases && ++scans > 2 ? unavailable('EIO')() : real(path, ...rest),
    () => assert.throws(() => retire(authority, 'a'), { code: 'EIO' }));
  assert.ok(scans > 2);
  whole();

  // A changed record could name the closure of another release.
  const saved = join(authority, 'releases/a.json'), bytes = readFileSync(saved);
  writeFileSync(saved, Buffer.concat([bytes, Buffer.from(' ')]));
  assert.throws(() => retire(authority, 'a'), /does not match the ledger/);
  writeFileSync(saved, bytes);

  // Interrupted deletion leaves no partial closure under the reusable name.
  patched('chmodSync', () => unavailable('EIO'), () => assert.throws(() => retire(authority, 'a'), { code: 'EIO' }));
  assert.equal(existsSync(target), false);
  publish(authority, { ...lab.a, closure: join(root, 'a') });
  whole();
  retire(authority, 'a');
  assert.equal(existsSync(target), false);
});

test('withdrawal checks the published name and digest before blocking a shared closure', async t => {
  const { root, authority, packages, location, a } = retained(t);
  publish(authority, release(a.closure, packages, 'a2'));
  const b = release(closure(root, 'b', { 'hooks/shared/tool-check/index.mjs': 'export const name = "b";\n' }), packages, 'b');
  publish(authority, b);
  const leases = ['a', 'a2', 'b'].map(name => {
    activate(authority, name);
    const lease = openAuthority(location, packages).acquire('pi.interactive', false);
    t.after(() => lease.dispose());
    return lease;
  });
  const path = join(authority, 'releases/a.json'), original = readFileSync(path);
  const ledger = join(authority, 'ledger.json'), before = readFileSync(ledger);
  fs.chmodSync(path, 0o600);
  for (const replacement of [b.record, JSON.stringify({ ...JSON.parse(b.record), generation: 'a' })]) {
    writeFileSync(path, replacement);
    assert.throws(() => withdraw(authority, 'a'), /does not match the ledger/);
    assert.throws(() => activate(authority, 'a'), /does not match the ledger/);
    assert.deepEqual(readFileSync(ledger), before);
  }
  writeFileSync(path, original);
  withdraw(authority, 'a');
  await Promise.all(leases.map(lease => lease.refresh()));
  assert.deepEqual(leases.map(lease => lease.eligible()), [false, false, true]);
  assert.throws(() => activate(authority, 'a2'), /not eligible/);
});

test('rollback verifies the catalog even if the closure file count is unchanged', t => {
  const { root, authority, packages, target } = retained(t);
  publish(authority, release(closure(root, 'b', { 'hooks/shared/tool-check/index.mjs': 'export const name = "b";\n' }), packages, 'b'));
  activate(authority, 'b');
  const path = join(target, 'hooks/default-selection.json'), original = readFileSync(path);
  fs.chmodSync(dirname(path), 0o755);
  fs.chmodSync(path, 0o644);
  writeFileSync(path, '{}');
  assert.throws(() => activate(authority, 'a'));
  assert.equal(status(authority).current, 'b');
  renameSync(path, path + '.extra');
  assert.throws(() => activate(authority, 'a'));
  assert.equal(status(authority).current, 'b');
  renameSync(path + '.extra', path);
  writeFileSync(path, original);
  activate(authority, 'a');
  assert.equal(status(authority).current, 'a');
});

test('rollback keeps the files of sessions that use the later release', t => {
  const lab = retained(t), { authority, root, packages, location } = lab;
  const b = release(closure(root, 'b', { 'hooks/shared/tool-check/index.mjs': 'export const name = "b";\n' }), packages, 'b');
  publish(authority, b);
  activate(authority, 'b');
  const lease = openAuthority(location, packages).acquire('pi.interactive', false);
  activate(authority, 'a');
  assert.throws(() => retire(authority, 'b'), /still uses/);
  assert.ok(existsSync(join(lease.root, closureFiles[1])));
  assert.equal(lease.eligible(), true);
  lease.dispose();
  retire(authority, 'b');
  assert.equal(existsSync(lease.root), false);
  assert.equal(lab.row().eligible, true);
});

test('a receipt needs four separate installed trials', () => {
  const files = Object.fromEntries(manifest.members.map(item => [item.path, item.sha256])), names = Object.keys(variants);
  const native = [{ name: 'pa-core/dist/pi-task-peer.node', state: 'changed', sha256: 'peer' }];
  const bundles = name => ['pi-vimmode', 'proper-base'].filter((_, i) => variants[name][i]).map(file => ({ name: `pi-pa/dist/pi-extension/vendor/${file}.js`, state: 'extra', sha256: file }));
  const make = change => {
    const receipt = { schema: 'pa-hook-receipt/v1', variants: {} }, observed = {};
    for (const name of names) {
      const output = '/nix/store/output-' + name, bound = '/nix/store/bound-' + name, authority = '/authority/' + name;
      receipt.variants[name] = { output, bound, authority, trial: { result: 'passed', installation: 'nix', packages: bound + '/share/pa-platform/packages', files: { ...files }, observations: steps.map(step => ({ step })) } };
      observed[name] = { output, bound, unbound: true, location: { authority, purpose: 'isolated-trial' }, fromPackage: [], fromLocal: [{ name: 'pi-pa/package.json', state: 'changed' }, ...native, ...bundles(name)] };
    }
    change?.(receipt, observed);
    return receiptProblems(receipt, observed, manifest);
  };
  assert.deepEqual(make(), []);
  for (const name of names) assert.deepEqual(make(receipt => { delete receipt.variants[name]; }), [name + ': no installed result']);
  const refused = {
    'default used four times': receipt => { for (const name of names) receipt.variants[name] = receipt.variants['vim-only']; },
    'captured success': receipt => { receipt.variants.both.trial = 'capture-fixture stdout status=success'; },
    'local trial': receipt => { receipt.variants.both.trial.installation = 'local'; },
    'skipped step': receipt => { receipt.variants.both.trial.observations.pop(); },
    'changed hook': receipt => { receipt.variants.both.trial.files[closureFiles[1]] = '0'.repeat(64); },
    'other authority': (_, observed) => { observed.both.location.authority = '/other'; },
    'changed observer': (_, observed) => { observed.both.fromLocal.push({ name: observerModule, state: 'changed' }); },
    'changed dispatcher': (_, observed) => { observed.both.fromLocal.push({ name: 'pa-core/dist/tracked-hooks/server.js', state: 'changed' }); },
    'unselected editor': (_, observed) => { observed.neither.fromLocal.push(...bundles('both')); },
    'missing editor': (_, observed) => { observed.both.fromLocal.pop(); },
    'different addon': (_, observed) => { observed.both.fromLocal[1] = { ...native[0], sha256: 'other' }; },
    'missing dispatcher file': (_, observed) => { observed.both.fromLocal = [{ name: 'pi-pa/package.json', state: 'missing' }]; },
    'binding changed code': (_, observed) => { observed.both.fromPackage.push({ name: 'pi-pa/dist/cli.js', state: 'changed' }); },
    'other source': (_, observed) => { observed.both = { output: '/nix/store/new', bound: '/nix/store/new-bound' }; },
    'default already bound': (_, observed) => { observed.both.unbound = false; },
  };
  for (const [name, change] of Object.entries(refused)) assert.ok(make(change).length, name);
  assert.deepEqual(receiptProblems('capture-fixture stdout status=success', {}, manifest), ['The record is not a hook receipt']);
});

test('the installed observer must hold exactly the values the flake selects', () => {
  const source = readFileSync(new URL('../../packages/' + observerModule, import.meta.url), 'utf8');
  const inputs = { helper: '/nix/store/observer/bin/treehouse-observe', digest: sha256('helper'), version: '3.1.8', git: '/nix/store/git' };
  const good = installedObserver(source, inputs);
  const values = { OBSERVER: inputs.helper, OBSERVER_DIGEST: inputs.digest, OBSERVER_VERSION: 'v3.1.8', OBSERVER_PROTOCOL: 'pa-treehouse-observation/v1', OBSERVER_GIT: '/nix/store/git/bin' };
  for (const value of Object.values(values)) assert.ok(good.includes(`"${value}"`), value);
  const problems = (variant, installed) => {
    const bundles = ['pi-vimmode', 'proper-base'].filter((_, i) => variants[variant][i]).map(file => ({ name: `pi-pa/dist/pi-extension/vendor/${file}.js`, state: 'extra' }));
    return unexplained(variant, [...compareFiles({ [observerModule]: sha256(installed) }, { [observerModule]: sha256(good) }), ...bundles]);
  };
  const refused = {
    'wrong path': installedObserver(source, { ...inputs, helper: '/nix/store/other/bin/treehouse-observe' }),
    'wrong digest': installedObserver(source, { ...inputs, digest: sha256('other') }),
    'wrong version': installedObserver(source, { ...inputs, version: '3.1.9' }),
    'wrong Git': installedObserver(source, { ...inputs, git: '/nix/store/other-git' }),
    'unexpected edit': good + '\n',
    'no substitution': source,
    ...Object.fromEntries(Object.entries(values).map(([name, value]) => ['missing ' + name, good.replace(`"${value}"`, `"@PA_${name}@"`)])),
  };
  for (const variant of Object.keys(variants)) {
    assert.deepEqual(problems(variant, good), [], variant);
    for (const [label, installed] of Object.entries(refused)) {
      assert.deepEqual(problems(variant, installed), [{ name: observerModule, state: 'changed' }], `${variant} ${label}`);
    }
  }
  // A changed source cannot silently drop or add a value.
  assert.throws(() => installedObserver(good, inputs), /needs one @PA_OBSERVER@/);
  assert.throws(() => installedObserver(source + '"@PA_OBSERVER_NEW@"', inputs), /unknown placeholder/);
});

test('repeated PA hook entries are found only in the named files', t => {
  const root = folder(t), save = (name, hooks) => { const path = join(root, name); writeFileSync(path, JSON.stringify({ hooks })); return path; };
  const entry = command => [{ hooks: [{ type: 'command', command }] }];
  const one = save('one.json', { PreToolUse: entry('/nix/store/x/bin/pa-codex-hook'), SessionStart: entry('/nix/store/x/bin/pa-codex-hook'), Stop: entry('other-tool') });
  assert.deepEqual(findDuplicates([one]), []);
  const two = save('two.json', { PreToolUse: entry("'node' '/x/codex-pa/dist/bridge/hook.js'") });
  assert.deepEqual(findDuplicates([one, two]).map(row => [row.event, row.path]), [['PreToolUse', one], ['PreToolUse', two]]);
  const claude = save('claude.json', { PreToolUse: entry('/x/claudecode-pa/dist/bridge/hook.js PreToolUse') });
  assert.deepEqual(findDuplicates([claude]).map(row => row.runtime), ['claudecode']);
});

test('the release command explains a refusal without changing anything', t => {
  const root = folder(t);
  const run = (...args) => spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8' });
  const help = run('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /withdraw/);
  const refused = run('compare', '--closure', closure(root, 'a'));
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /^Hook release command stopped\.[\s\S]*differs from the approved list/);
  assert.equal(run('init', '--authority', join(root, 'x'), '--purpose', 'other').status, 1);
  assert.equal(existsSync(join(root, 'x')), false);
  assert.deepEqual(compareFiles({ a: '1' }, { a: '1' }), []);
});
