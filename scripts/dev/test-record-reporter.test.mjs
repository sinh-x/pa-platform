import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compare, slowest } from './test-record-reporter.mjs';

test('serial recording preserves file boundaries and distinguishes equal totals', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pa-recorder-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const simple = "import test from 'node:test'; test('one', () => {});";
  writeFileSync(join(cwd, 'a.mjs'), simple);
  writeFileSync(join(cwd, 'b.mjs'), simple + "test.skip('two', () => {}); test('three', () => {});");
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1',
    '--test-reporter=' + new URL('./test-record-reporter.mjs', import.meta.url), 'a.mjs', 'b.mjs'],
    { cwd, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const events = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  const files = events.filter(e => e.event === 'file-end');
  assert.deepEqual(files.map(e => [e.file, e.outcome, e.counts.passed, e.counts.skipped]),
    [['a.mjs', 'completed', 1, 0], ['b.mjs', 'completed', 2, 1]]);
  assert.equal(events.filter(e => e.event === 'case-end').length, 4);
  assert.ok(files.every(e => e.durationMs > 0 && e.caseMs >= 0));
  assert.deepEqual(compare(files, files.toReversed()).differences, []);
  assert.deepEqual(compare(files, files.map((row, i) => ({ ...row, counts: files[1-i].counts }))).differences, ['a.mjs', 'b.mjs']);
  assert.deepEqual(compare(files, files.slice(1)).differences, ['a.mjs']);
  assert.throws(() => compare(files, files.concat(files[0])), /duplicate/);
});

test('top twenty includes the sixth slow case from a single file', () => {
  const records = Array.from({ length: 30 }, (_, durationMs) =>
    ({ event: 'case-end', file: durationMs >= 24 ? 'slow' : 'other', durationMs }));
  const top = slowest(records, 'case-end');
  assert.equal(top.length, 20);
  assert.equal(top.filter(row => row.file === 'slow').length, 6);
  assert.equal(top.at(-1).durationMs, 10);
});
