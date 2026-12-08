import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { accountInventory, createLaneInventory, lanePolicy, renderLaneInventory, validateIdentity } from './ci-fast-lane.mjs';
import { fastEntries } from './run_develop_fast.mjs';

const root = new URL('../../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const sha = value => value.repeat(40);
const env = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: sha('a'), CI_HEAD_SHA: sha('b'), CI_BASE_SHA: sha('c'), GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2', GITHUB_REPOSITORY: 'sinh-x/pa-platform', CI_HEAD_REPOSITORY: 'sinh-x/pa-platform', CI_PR_NUMBER: '360', CI_SUITE: 'fast' };
const git = { checkout: sha('a'), tree: sha('d'), parents: [sha('c'), sha('b')] };

test('lanes are separate: develop selects the fast suite, main keeps the full inventory', () => {
  assert.deepEqual(lanePolicy, { revision: 1, develop: 'fast-selected', main: 'full-inventory' });
});

test('every code entry gets exactly one disposition; manual integration stays separate', () => {
  const result = accountInventory(['a.test.ts', 'b.test.ts', 'new.test.ts'], ['a.test.ts'], { 'native.test.ts': 'native toolchain' });
  assert.deepEqual(result.map(({ path, disposition }) => [path, disposition]), [
    ['a.test.ts', 'selected'], ['b.test.ts', 'deferred'], ['native.test.ts', 'manual'], ['new.test.ts', 'deferred'],
  ]);
  assert.ok(result.every(entry => entry.owner && entry.route));
  for (const args of [
    [['a'], ['absent'], {}], [['a', 'a'], ['a'], {}], [['a'], ['a', 'a'], {}],
    [['a'], ['a'], { a: 'overlap' }], [[], [], {}],
  ]) assert.throws(() => accountInventory(...args));
});

test('real inventory reconciles runner selection, manual originals, shared suites and byte identities', () => {
  const inventory = createLaneInventory();
  assert.deepEqual(createLaneInventory(), inventory, 'stable inventory within a candidate');
  const paths = inventory.entries.map(entry => entry.path);
  assert.equal(new Set(paths).size, paths.length);
  assert.ok(inventory.entries.some(entry => entry.disposition === 'deferred'), 'deferred coverage is recorded, not implied as passing');
  for (const [workspace, selected] of Object.entries(fastEntries)) {
    assert.deepEqual(inventory.entries.filter(e => e.path.startsWith(`packages/${workspace}/src/`) && e.disposition === 'selected').map(e => e.path).sort(), selected.map(path => `packages/${workspace}/${path}`).sort());
  }
  assert.equal(inventory.entries.find(e => e.path.endsWith('/pi-workflow-runtime.test.ts')).disposition, 'manual');
  assert.equal(inventory.entries.find(e => e.path.endsWith('/pi-workflow-code-cases.ts')).disposition, 'selected');
  for (const prefix of ['scripts/dev/', 'packages/opencode-pa/', 'packages/runtime-host/', 'packages/pi-pa/scripts/']) {
    assert.ok(inventory.entries.some(e => e.path.startsWith(prefix) && e.disposition === 'selected'));
  }
  for (const entry of [...inventory.entries, ...inventory.inputs]) {
    assert.equal(entry.sha256, createHash('sha256').update(readFileSync(new URL(entry.path, root))).digest('hex'));
  }
  for (const input of ['scripts/dev/select-ci-suite.sh', 'scripts/dev/ci-fast-lane.mjs', '.github/workflows/ci.yml']) {
    assert.ok(inventory.inputs.some(entry => entry.path === input), `lane input must be attested: ${input}`);
  }
});

test('exact merge provenance requires current H/B in parent order, checkout, tree, run and attempt', () => {
  assert.equal(validateIdentity(env, git).head, env.CI_HEAD_SHA);
  const fork = validateIdentity({ ...env, CI_HEAD_REPOSITORY: 'fork/pa-platform' }, git);
  assert.equal(fork.headRepository, 'fork/pa-platform', 'fork identity is recorded, never treated as trusted verdict');
  assert.equal(fork.pullRequest, '360');
  for (const change of [{ CI_HEAD_SHA: sha('e') }, { CI_BASE_SHA: sha('e') }, { GITHUB_SHA: sha('e') }, { GITHUB_RUN_ID: '' }, { GITHUB_RUN_ATTEMPT: '0' }, { GITHUB_REPOSITORY: 'bad\nrepo' }, { CI_PR_NUMBER: '' }, { CI_HEAD_REPOSITORY: '' }, { GITHUB_EVENT_NAME: 'pull_request_target' }]) {
    assert.throws(() => validateIdentity({ ...env, ...change }, git));
  }
  for (const change of [{ parents: git.parents.toReversed() }, { checkout: sha('e') }, { tree: 'unknown' }]) assert.throws(() => validateIdentity(env, { ...git, ...change }));
  assert.equal(validateIdentity({ ...env, GITHUB_EVENT_NAME: 'push', CI_HEAD_SHA: sha('a'), CI_BASE_SHA: '' }, git).base, null);
  assert.throws(() => validateIdentity({ ...env, GITHUB_EVENT_NAME: 'push' }, git));
});

test('rendered inventory never presents deferred or manual entries as passing coverage', () => {
  const inventory = createLaneInventory();
  const text = renderLaneInventory(env, inventory);
  assert.match(text, /coverage inventory \(not results\)/);
  assert.match(text, /not passes/);
  assert.match(text, /Required code suite: fast/);
  assert.match(text, /Inventory SHA-256: [0-9a-f]{64}/);
  assert.match(text, /Deferred and manual entries are not passes/);
  const prose = text.split('```json')[0];
  assert.doesNotMatch(prose, /full coverage (is )?(complete|verified)|merge.ready|zero skipped cases/i);
  assert.doesNotMatch(renderLaneInventory({ ...env, CI_HEAD_SHA: 'x\n| forged | `code`' }, inventory), /\n\| forged|`code`/);
});

test('missing or invalid native evidence exits nonzero without copying arbitrary input into guidance', () => {
  const result = spawnSync(process.execPath, ['scripts/dev/ci-fast-lane.mjs', 'inventory'], { cwd: root, env: { PATH: process.env.PATH, GITHUB_SHA: 'synthetic-private-input', CI_SUITE: 'full' }, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Fast-lane inventory could not be verified/);
  assert.doesNotMatch(result.stderr, /synthetic-private-input|Error:|\n\s+at /);
});
