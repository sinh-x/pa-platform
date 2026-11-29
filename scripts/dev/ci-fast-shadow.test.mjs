import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import { accountInventory, createShadowInventory, renderShadowSummary, shadowPolicy, shadowStages, validateIdentity, verifyInventoryDigest } from './ci-fast-shadow.mjs';
import { fastEntries } from './run_develop_fast.mjs';

const root = new URL('../../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const workflow = load(read('.github/workflows/ci.yml'));
const full = workflow.jobs.test;
const shadow = workflow.jobs['fast-shadow'];
const sha = value => value.repeat(40);
const env = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: sha('a'), CI_HEAD_SHA: sha('b'), CI_BASE_SHA: sha('c'), GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2', GITHUB_REPOSITORY: 'sinh-x/pa-platform', CI_HEAD_REPOSITORY: 'sinh-x/pa-platform', CI_PR_NUMBER: '360' };
const git = { checkout: sha('a'), tree: sha('d'), parents: [sha('c'), sha('b')] };

test('shadow reuses every common full step with identical commands/budgets and retains no privileged route', () => {
  assert.deepEqual(Object.keys(workflow.jobs), ['test', 'fast-shadow']);
  assert.equal(shadow['runs-on'], full['runs-on']);
  assert.equal(shadow['timeout-minutes'], 45);
  assert.equal(shadow.if, undefined);
  assert.equal(shadow.needs, undefined, 'full and shadow may run concurrently but no source suite gains parallelism');
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(workflow.on).sort(), ['pull_request', 'push']);
  assert.equal(shadow.permissions, undefined);
  const common = full.steps.filter(step => step.id && step.id !== 'code-tests');
  for (const step of common) {
    const shared = shadow.steps.find(candidate => candidate.id === step.id);
    assert.strictEqual(shared, step, `YAML alias must share ${step.id}, not copy it`);
  }
  assert.equal(common.find(s => s.id === 'checkout').with['persist-credentials'], false);
  for (const step of shadow.steps) {
    assert.ok(step['timeout-minutes'] > 0 && step['timeout-minutes'] <= 20);
    assert.equal(step['continue-on-error'], undefined);
    if (step.id !== 'manual-boundary' && step !== shadow.steps.at(-1)) assert.equal(step.if, undefined);
  }
  assert.deepEqual(shadowStages.map(([id]) => id), shadow.steps.filter(step => step.id).map(step => step.id));
  assert.equal(shadow.steps.find(s => s.id === 'fast-tests').run, 'pnpm run test:develop-fast');
  assert.equal(shadow.steps.at(-1).if, 'always()');
  assert.equal(shadow.steps.at(-1).env.CI_STEPS, '${{ toJSON(steps) }}');
  assert.equal(shadow.steps.at(-1).env.CI_INVENTORY_SHA256, '${{ steps.shadow-inventory.outputs.inventory-sha256 }}');
  assert.deepEqual(shadowPolicy, { revision: 1, mode: 'shadow-only', fastMergePaths: [] });
});

test('every full entry gets exactly one disposition; new source defaults to deferred and manual stays separate', () => {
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
  const inventory = createShadowInventory();
  assert.deepEqual(createShadowInventory(), inventory, 'stable inventory digest within candidate');
  const paths = inventory.entries.map(entry => entry.path);
  assert.equal(new Set(paths).size, paths.length);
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
});

test('close evidence rejects changed bytes, changed policy, new inventory and missing opening digest', () => {
  const inventory = createShadowInventory();
  const digest = createHash('sha256').update(JSON.stringify(inventory)).digest('hex');
  assert.equal(verifyInventoryDigest(inventory, digest), digest);
  for (const expected of ['', undefined, 'not-a-digest', '0'.repeat(64)]) assert.throws(() => verifyInventoryDigest(inventory, expected));
  for (const change of [
    { ...inventory, policy: { ...shadowPolicy, revision: 2 } },
    { ...inventory, entries: [...inventory.entries, { path: 'new.test.ts', disposition: 'deferred' }] },
    { ...inventory, entries: inventory.entries.map((entry, index) => index ? entry : { ...entry, sha256: '0'.repeat(64) }) },
  ]) assert.throws(() => verifyInventoryDigest(change, digest));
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

test('non-success required outcomes never become a shadow completion or a full pass', () => {
  const success = Object.fromEntries(shadowStages.map(([id]) => [id, { outcome: 'success' }]));
  const green = renderShadowSummary(env, success);
  assert.match(green, /Selected commands completed; inspect test logs for individual skips/);
  assert.match(green, /cannot authorize merge, release, ticket closeout or human acceptance/);
  assert.doesNotMatch(green, /full.*passed|merge.ready/i);
  for (const [id] of shadowStages) {
    for (const value of ['failure', 'skipped', 'cancelled', 'neutral', 'timed_out', undefined]) {
      const text = renderShadowSummary(env, { ...success, [id]: { outcome: value, conclusion: 'success' } });
      assert.match(text, /incomplete or non-successful/);
      assert.doesNotMatch(text, /Selected commands completed/);
    }
  }
  assert.doesNotMatch(renderShadowSummary({ CI_HEAD_SHA: 'x\n| forged | `code`' }, {}), /\n\| forged|`code`/);
});

test('isolated rules fixture cannot trigger on live refs or grant credentials/product coverage', () => {
  const text = read('scripts/dev/fixtures/pap360-rule-workflow.yml');
  const fixture = load(text);
  assert.deepEqual(fixture.on, { pull_request: { branches: ['qualification/PAP-360-base'], types: ['opened', 'synchronize', 'reopened'] } });
  assert.deepEqual(fixture.permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(fixture.jobs), ['fixture']);
  const job = fixture.jobs.fixture;
  assert.equal(job.name, 'pap360-qualification');
  assert.equal(job.if, "${{ !contains(github.event.pull_request.title, '[skip]') }}");
  assert.equal(job.steps[0].with['persist-credentials'], false);
  assert.ok(job.steps.every(step => step['timeout-minutes'] > 0));
  assert.match(job.steps.at(-1).run, /test "\$mode" = success/);
  assert.match(text, /no product coverage, merge authority or release qualification/);
  assert.doesNotMatch(text, /secrets\.|pull_request_target|contents: write|git push|gh api|pnpm|npm install/);
  assert.equal(fixture.concurrency['cancel-in-progress'], true);
  for (const input of ['github.event.pull_request.number', 'github.event.pull_request.head.sha', 'github.sha']) assert.ok(fixture.concurrency.group.includes(input));
});

test('missing or invalid native evidence exits nonzero without copying arbitrary input into guidance', () => {
  const result = spawnSync(process.execPath, ['scripts/dev/ci-fast-shadow.mjs', 'inventory'], { cwd: root, env: { PATH: process.env.PATH, GITHUB_SHA: 'synthetic-private-input' }, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Shadow evidence could not be verified/);
  assert.doesNotMatch(result.stderr, /synthetic-private-input|Error:|\n\s+at /);
});
