// Read captured pnpm logs, including the serial command's normal stage headings.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compare } from './test-record-reporter.mjs';
import { inventory } from './test-inventory.mjs';

export function readRun(text, expected, serial) {
  let pkg, summary;
  const rows = [];
  const seen = new Set();
  for (const line of text.split('\n')) {
    const heading = line.match(/^> @pa-platform\/([\w-]+)@\S+ test:source /);
    if (heading) pkg = heading[1];
    if (!line.startsWith('{"event":')) continue;
    const row = JSON.parse(line);
    if (row.event === 'run-end') summary = row;
    if (row.event === 'file-end') {
      if (serial) row.file = 'packages/' + pkg + '/' + row.file;
      rows.push(row);
      seen.add(row.file);
    }
    if (!serial && row.event === 'stage-end') rows.push(row);
  }
  if (!text.trimEnd().endsWith('\nEXIT 0')) throw new Error('Expected a recorded successful process exit');
  if (serial) {
    // The unmodified serial chain joins every mandatory stage with &&.
    for (const stage of expected.stages) rows.push({ event: 'stage-end', stage, outcome: 'completed' });
  } else if (summary?.code !== 0 || summary.notSelected !== 0 || summary.retiring !== 0) {
    throw new Error('Expected a successful complete run');
  }
  if (expected.entries.some(e => !seen.has(e.file)) || seen.size !== expected.entries.length) {
    throw new Error('Source files differ from inventory');
  }
  return rows;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const expected = inventory();
  const read = (path, serial) => readRun(readFileSync(path, 'utf8'), expected, serial);
  const result = compare(read(process.argv[2], true), read(process.argv[3], false));
  console.log(JSON.stringify(result));
  if (result.differences.length) process.exitCode = 1;
}
