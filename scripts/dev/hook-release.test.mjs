import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareInventory, inventoryFile, scan } from '../release/hook-inventory.mjs';
import { receiptProblems, steps, variants } from '../release/hook-receipt.mjs';
import { activate, approvedManifest, compareFiles, describeClosure, findDuplicates, initialize, moduleReach, publish, retire, status, verifyManifest, withdraw } from '../release/hook-release.mjs';
import { closureFiles, identityOf, sha256 } from '../../packages/pa-core/dist/tracked-hooks/installation.js';

const manifest = JSON.parse(readFileSync(approvedManifest, 'utf8'));
const tool = fileURLToPath(new URL('../release/hook-release.mjs', import.meta.url));

function folder(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pa-hook-release-')));
  t.after(() => spawnSync('chmod', ['-R', 'u+w', root]) && rmSync(root, { recursive: true }));
  return root;
}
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
