// Read captured pnpm logs, including the serial command's normal stage headings.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compare } from './test-record-reporter.mjs';
import { inventory, root } from './test-inventory.mjs';

export function readRun(text, expected, serial) {
  let pkg, summary;
  const rows = [];
  const seen = new Set();
  for (const line of text.split('\n')) {
    const heading = line.match(/^> @pa-platform\/([\w-]+)@\S+ test:source /);
    if (heading) pkg = heading[1];
    if (!line.startsWith('{"event":')) continue;
    const row = JSON.parse(line);
    if (row.event === 'run-end') {
      if (serial || summary) throw new Error('Unexpected run summary');
      summary = row;
    }
    if (row.event === 'file-end') {
      if (serial) row.file = 'packages/' + pkg + '/' + row.file;
      rows.push(row);
      if (seen.has(row.file)) throw new Error('Duplicate file: ' + row.file);
      seen.add(row.file);
    }
    if (row.event === 'stage-end') rows.push(row);
  }
  if (!text.trimEnd().endsWith('\nEXIT 0')) throw new Error('Expected a recorded successful process exit');
  if (!serial && (summary?.code !== 0 || summary.notSelected !== 0 || summary.retiring !== 0
    || summary.totals?.completed !== expected.entries.length || summary.problems?.length !== 0)) {
    throw new Error('Expected a successful complete run');
  }
  if (expected.entries.some(e => !seen.has(e.file)) || seen.size !== expected.entries.length) {
    throw new Error('Source files differ from inventory');
  }
  const receipts = rows.filter(row => row.event === 'stage-end');
  if (receipts.length !== expected.stages.length || receipts.some((row, index) =>
    row.stage !== expected.stages[index] || row.outcome !== 'completed')) {
    throw new Error('Missing, failed or out-of-order stage in trial');
  }
  return rows;
}

export function readTrial(text, expected, serial, head) {
  const records = [...text.matchAll(/^HEAD ([a-f0-9]{40})$/gm)];
  if (records.length !== 1 || records[0][1] !== head) throw new Error('Trial must use the current candidate commit');
  return readRun(text, expected, serial);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const expected = inventory();
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const read = (path, serial) => readTrial(readFileSync(path, 'utf8'), expected, serial, head);
  const result = compare(read(process.argv[2], true), read(process.argv[3], false));
  console.log(JSON.stringify(result));
  if (result.differences.length) process.exitCode = 1;
}
