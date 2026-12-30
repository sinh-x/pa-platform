import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inventory, selectByChange, collectChanges, retiringFeatures, root } from './test-inventory.mjs';

const all = inventory();
const core = 'packages/pa-core/src/';
const manifest = core + 'interactions/source-inventory.json';
const usage = core + 'usage/report.ts';
const codex = 'packages/codex-pa/src/run.ts';
const guards = ['interactions-catalogue', 'interactions-pap327'].map(name => core + '__tests__/' + name + '.test.ts');
function select(paths) {
  const plan = selectByChange(paths, all);
  assert.deepEqual(new Set([...plan.selected, ...plan.omitted].map(e => e.file)), new Set(all.entries.map(e => e.file)));
  assert.equal(plan.selected.length + plan.omitted.length, all.entries.length);
  for (const stage of ['drivers', 'boundary', 'pi-scripts']) assert.ok(plan.stages.includes(stage));
  return plan;
}

test('selected timing-sensitive files run serially while ordinary Pi files stay pooled', () => {
  const pi = 'packages/pi-pa/src/__tests__/';
  const expected = [
    core + '__tests__/document-reader-worker.test.ts',
    ...['builder-phase-intake', 'herdr-exit-cleanup', 'local-source-security', 'pi-background-runner',
      'pi-context-ticket', 'pi-deploy', 'pi-native-host', 'pi-template-cli'].map(name => pi + name + '.test.ts'),
  ];
  const { selected } = select(undefined);
  assert.deepEqual(selected.filter(e => e.serial).map(e => e.file).sort(), expected);
  const affected = select(['packages/pi-pa/src/document-session.ts']).selected;
  for (const file of expected.filter(file => file.startsWith(pi) && !file.endsWith('/pi-deploy.test.ts'))) {
    assert.ok(affected.some(e => e.file === file && e.serial), file);
  }
  assert.ok(affected.some(e => e.file === pi + 'pi-question.test.ts' && !e.serial));
});

test('adapters, manifest readers and cross-package references', () => {
  for (const paths of [[codex], [codex, manifest], ['packages/codex-pa/src/bridge/hook.ts'], ['packages/claudecode-pa/src/run.ts']]) {
    const pkg = paths[0].split('/')[1];
    const expected = all.entries.filter(e => e.pkg === pkg || e.mentions.includes(pkg) || guards.includes(e.file));
    assert.deepEqual(select(paths).selected.map(e => e.file), expected.map(e => e.file));
  }
  assert.deepEqual(select([manifest]).selected.map(e => e.file), guards);
  const codexTestChange = select(['packages/codex-pa/src/__tests__/run.test.ts']).selected;
  const trackedSelection = core + '__tests__/tracked-selection.test.ts';
  assert.ok(codexTestChange.some(e => e.file === trackedSelection && e.reason === 'cross-package reference'));
  assert.ok(codexTestChange.every(e => !guards.includes(e.file)));
  const expectedCodexTests = all.entries.filter(e => e.pkg === 'codex-pa' || e.mentions.includes('codex-pa'));
  assert.deepEqual(codexTestChange.map(e => e.file), expectedCodexTests.map(e => e.file));
  const pi = select(['packages/pi-pa/src/document-session.ts']).selected;
  assert.ok(pi.some(e => e.file === guards[0]));
  assert.ok(pi.some(e => e.pkg === 'pi-pa'));
});

test('all packages for Core, whole retiring features only for direct changes', () => {
  for (const paths of [[usage], [usage, manifest]]) {
    const { selected, omitted } = select(paths);
    assert.equal(new Set(selected.map(e => e.pkg)).size, 4);
    assert.ok(omitted.every(e => e.ticket && e.reason === 'retiring feature'));
    for (const name of ['ticket-admin-native', 'analyst-workflow', 'render']) {
      assert.ok(selected.some(e => e.file.endsWith('/' + name + '.test.ts')));
    }
  }
  for (const group of retiringFeatures) {
    for (const file of [group.sources[0], group.files[0]]) {
      assert.deepEqual(select([file]).selected.filter(e => e.ticket).map(e => e.file).sort(), group.files.toSorted());
    }
  }
  assert.ok(select(['packages/pi-pa/src/treehouse.ts']).selected.some(e => e.ticket === 'PAP-426'));
  assert.equal(all.entries.filter(e => e.manual).length, 9);
  assert.equal(select(undefined).omitted.length, 0);
  for (const paths of [[], null, ['pnpm-lock.yaml'], ['docs/test-suite.md'], ['scripts/dev/x.mjs'], [codex, 'flake.nix'], [usage, 'pnpm-lock.yaml']]) {
    const plan = select(paths);
    assert.ok(plan.fallback);
    assert.equal(plan.omitted.length, 0);
  }
});

test('stale and overlapping groups fail before scheduling', () => {
  const group = retiringFeatures[0];
  assert.throws(() => inventory(root, { serial: { missing: 'fixture' } }), /missing/);
  assert.throws(() => inventory(root, { groups: [{ ...group, files: ['gone'] }] }), /gone/);
  assert.throws(() => inventory(root, { groups: [group, group] }), /Duplicate/);
});

test('Git change collection retains both ends of moves, dirty paths and errors', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pa-diff-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd });
  git('init', '-q');
  const old = 'packages/pi-pa/src/f.ts';
  for (const name of ['pi-pa', 'codex-pa', 'extra']) mkdirSync(join(cwd, 'packages', name, 'src'), { recursive: true });
  writeFileSync(join(cwd, old), 'data');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
  renameSync(join(cwd, old), join(cwd, codex));
  git('add', '-A');
  const paths = collectChanges(cwd, 'HEAD');
  assert.deepEqual(paths.sort(), [codex, old]);
  assert.ok(select(paths).selected.some(e => e.pkg === 'pi-pa'));
  assert.ok(select(paths).selected.some(e => e.pkg === 'codex-pa'));
  assert.equal(collectChanges(cwd, 'missing'), null);
  writeFileSync(join(cwd, 'packages/extra/package.json'), '{}');
  assert.throws(() => inventory(cwd), /extra/);
  assert.ok(collectChanges(cwd, 'HEAD').includes('packages/extra/package.json'));
});

test('complete inventory agrees with independent discovery, and indirect dependencies stay indirect', async () => {
  const { globSync } = await import('node:fs');
  const actual = globSync('packages/*/src/**/*.test.ts', { cwd: root }).sort();
  assert.deepEqual(all.entries.map(e => e.file).sort(), actual);
  const plan = select(['packages/pi-pa/src/pi-extension/prepared-workflow.ts']);
  assert.ok(plan.selected.some(e => e.ticket === 'PAP-426'));
  assert.ok(!select(['packages/pi-pa/src/phase-report-native.ts']).selected.some(e => e.ticket));
  assert.ok(select(['packages/pi-pa/src/document-session.ts']).selected.some(e => e.manual));
});
