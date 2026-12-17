import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { runIsolated } from './isolated-test-env.mjs';
import { runSchedule, runFile } from './run-test-files.mjs';
import { stages, root } from './test-inventory.mjs';

const ok = { code: 0 };
const fixtures = names => names.map(file => ({ file }));
async function run(selected, options) {
  const rows = [];
  const code = await runSchedule({ selected, stages }, {
    jobs: 3, emit: row => rows.push(row), stageRunner: async () => ok, fileRunner: async () => ok,
    digest: () => 'ordinary', ...options,
  });
  return { rows, code, files: rows.filter(row => row.event === 'file-end') };
}

test('stages gate all files, restore follows the pool and failures stay visible', async () => {
  for (const failure of [null, 'build', 'validation', 'plugins', 'restore']) {
    const { rows, code, files } = await run(fixtures(['a', 'b']), {
      stageRunner: async stage => ({ code: stage === failure ? 1 : 0 }),
    });
    assert.equal(code, failure ? 1 : 0);
    const blocked = failure && failure !== 'restore';
    assert.ok(files.every(row => row.outcome === (blocked ? 'unrun' : 'completed')));
    const starts = rows.filter(row => row.event.endsWith('-start')).map(row => row.file ?? row.stage);
    assert.deepEqual(starts, blocked ? [...stages.slice(0, stages.indexOf(failure) + 1), ...(failure === 'plugins' ? ['restore'] : [])]
      : [...stages.slice(0, -1), 'a', 'b', 'restore']);
    if (failure === 'restore') assert.ok(rows.some(e => e.message?.includes('bundle:extensions')));
  }
  let revision = 0;
  assert.equal((await run([], { digest: () => ++revision })).code, 1);
});

test('bounded pool, private homes, line attribution, timeouts and continued execution', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-pool-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = new Map();
  let active = 0, peak = 0;
  const { files, code } = await run(fixtures(['a', 'b', 'bad', 'slow', 'noisy', 'last']), {
    async fileRunner({ file }) {
      peak = Math.max(peak, ++active);
      const lines = [];
      output.set(file, lines);
      const result = await runIsolated(process.execPath, ['-e', `
        const fs = require('node:fs');
        const [dir, file] = process.argv.slice(1);
        fs.writeFileSync(dir + '/' + file, '');
        console.log(file, process.env.HOME);
        if (file === 'a' || file === 'b') {
          const other = dir + '/' + (file === 'a' ? 'b' : 'a');
          const timer = setInterval(() => { if (fs.existsSync(other)) clearInterval(timer) }, 10);
        }
        if (file === 'bad') process.exitCode = 1;
        if (file === 'slow') setInterval(() => {}, 1000);
        if (file === 'noisy') setTimeout(() => console.log('x'.repeat(2000000)), 50);
      `, dir, file], { timeoutMs: file === 'slow' ? 1500 : 10000, limit: 1024, onLine: line => lines.push(line) });
      active--;
      return result;
    },
  });
  assert.equal(code, 1);
  assert.equal(peak, 3);
  assert.equal(files.length, 6);
  assert.equal(readdirSync(dir).length, 6);
  assert.deepEqual(Object.fromEntries(files.map(e => [e.file, e.outcome])),
    { a: 'completed', b: 'completed', bad: 'failed', slow: 'timed-out', noisy: 'completed', last: 'completed' });
  assert.ok(files.find(e => e.file === 'noisy').dropped);
  const homes = new Set();
  for (const [file, lines] of output) {
    assert.equal(lines.length, 1);
    const [marker, home] = lines[0].split(' ');
    assert.equal(file, marker);
    assert.equal(existsSync(home), false);
    homes.add(home);
  }
  assert.equal(homes.size, 6);
});

test('one job retains order, serial entries run after all workers', async () => {
  const entries = fixtures(['a', 'b', 'c']);
  for (const jobs of [1, 3]) {
    entries[1].serial = jobs === 3;
    const { rows } = await run(entries, { jobs });
    const order = rows.filter(e => e.file).map(e => e.file);
    assert.deepEqual(order, jobs === 1 ? ['a', 'a', 'b', 'b', 'c', 'c'] : ['a', 'c', 'a', 'c', 'b', 'b']);
  }
});

test('interrupt stops admission, drains running children and restores', async () => {
  let starts = 0;
  const { code, rows, files } = await run(fixtures(['a', 'b', 'waiting']), {
    jobs: 2, async fileRunner() {
      const result = runIsolated(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 10000 });
      if (++starts === 2) process.emit('SIGINT');
      return result;
    },
  });
  assert.equal(code, 130);
  assert.equal(starts, 2);
  assert.equal(files.filter(e => e.outcome === 'interrupted').length, 2);
  assert.equal(files.find(e => e.file === 'waiting').outcome, 'unrun');
  assert.equal(rows.at(-2).stage, 'restore');
});

test('parallel jobs start longest first and the summary names unfinished work', async () => {
  const selected = fixtures(['short', 'long', 'unknown']);
  selected[0].ms = 2;
  selected[1].ms = 100;
  const { rows } = await run(selected, { jobs: 2, fileRunner: async item => ({ code: Number(item.file === 'long') }) });
  assert.deepEqual(rows.filter(row => row.event === 'file-start').map(row => row.file), ['long', 'short', 'unknown']);
  assert.deepEqual(rows.at(-1).problems, [{ file: 'long', outcome: 'failed' }]);
  await assert.rejects(run(selected, { jobs: 0 }), /positive integer/);
});

test('an interrupt during plugin generation still runs restore', async () => {
  const { code, rows, files } = await run(fixtures(['waiting']), {
    stageRunner: async stage => stage === 'plugins' ? { interrupted: 'SIGINT' } : ok,
  });
  assert.equal(code, 130);
  assert.equal(files[0].outcome, 'unrun');
  assert.equal(rows.at(-2).stage, 'restore');
  assert.equal(rows.at(-2).outcome, 'completed');
});

test('case timeout is a file failure and output from a noisy case stays private', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-timeout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const selected = ['waiting', 'other'].map(name => {
    const path = join(dir, name + '.mjs');
    writeFileSync(path, `
      import test from 'node:test';
      import { setTimeout } from 'node:timers/promises';
      test('fixture', {timeout: 100}, async t => {
        if ('${name}' === 'waiting') await setTimeout(5000, null, {signal: t.signal});
        else console.log('private'.repeat(300000));
      });
    `);
    return { file: relative(root, path), pkg: 'pa-core' };
  });
  const { rows, files, code } = await run(selected, { fileRunner: runFile, timeoutMs: 20000 });
  assert.equal(code, 1);
  assert.deepEqual(files.map(row => row.outcome).sort(), ['completed', 'failed']);
  assert.equal(files.find(row => row.file === selected[0].file).counts.failed, 1);
  assert.equal(files.find(row => row.file === selected[1].file).counts.passed, 1);
  assert.ok(files.find(row => row.file === selected[1].file).dropped);
  assert.ok(!JSON.stringify(rows).includes('private'));
});

test('trial comparison rejects incomplete logs and qualifies identical paths by package', async () => {
  const { readRun } = await import('./compare-test-runs.mjs');
  const entries = ['a', 'b'].map(pkg => ({ file: 'packages/' + pkg + '/src/file.test.ts' }));
  const expected = { entries, stages: ['build'] };
  const logs = ['a', 'b'].map(pkg => '> @pa-platform/' + pkg + '@1 test:source /test\n' +
    JSON.stringify({ event: 'file-end', file: 'src/file.test.ts' })).join('\n');
  assert.throws(() => readRun(logs, expected, true), /exit/);
  assert.throws(() => readRun('partial\nEXIT 0', expected, true), /inventory/);
  const receipt = JSON.stringify({ event: 'stage-end', stage: 'build', outcome: 'completed' });
  assert.throws(() => readRun(logs + '\nEXIT 0', expected, true), /stage/);
  assert.throws(() => readRun([logs, receipt, receipt, 'EXIT 0'].join('\n'), expected, true), /stage/);
  const rows = readRun([logs, receipt, 'EXIT 0'].join('\n'), expected, true);
  assert.deepEqual(rows.slice(0, 2).map(row => row.file), entries.map(e => e.file));
  assert.equal(rows[2].stage, 'build');
});

test('serial receipts follow the live pnpm chains and stop at a failed prerequisite', async t => {
  const { spawnSync } = await import('node:child_process');
  const { readFileSync, chmodSync } = await import('node:fs');
  const bin = mkdtempSync(join(tmpdir(), 'pa-serial-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  for (const name of ['node', 'corepack', 'tsx']) {
    const path = join(bin, name);
    writeFileSync(path, '#!/bin/sh\ncase "$*" in *"test:drivers:run"*) exit "$DRIVER_STATUS";; esac\n');
    chmodSync(path, 0o700);
  }
  function record(folder, script, status = 0) {
    const cwd = join(root, folder);
    const command = JSON.parse(readFileSync(join(cwd, 'package.json'))).scripts[script];
    const result = spawnSync(join(root, 'scripts/dev/record-serial.sh'), ['-c', command], {
      cwd, encoding: 'utf8', env: { PATH: bin + ':' + process.env.PATH, DRIVER_STATUS: String(status) },
    });
    assert.equal(result.status, status, result.stderr);
    return result.stdout.trim().split('\n').map(line => JSON.parse(line).stage);
  }
  assert.deepEqual([...record('.', 'test:run'), ...record('packages/pi-pa', 'test:source:run')], stages);
  assert.deepEqual(record('.', 'test:run', 7), ['build']);
});

test('the trial rejects an absent, repeated or different candidate stamp', async () => {
  const { readTrial } = await import('./compare-test-runs.mjs');
  const head = 'a'.repeat(40);
  const expected = { entries: [], stages: [] };
  const log = 'HEAD ' + head + '\nEXIT 0';
  for (const invalid of ['EXIT 0', 'HEAD ' + head + '\n' + log, log.replace(head, 'b'.repeat(40))]) {
    assert.throws(() => readTrial(invalid, expected, true, head), /candidate/);
  }
  assert.deepEqual(readTrial(log, expected, true, head), []);
});
