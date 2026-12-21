// Print the source-file and stage table for docs/test-suite.md.
import { fastEntries } from './run_develop_fast.mjs';
import { codeOnlyEntries } from './run_code_tests.mjs';
import { inventory } from './test-inventory.mjs';

const { entries, stages } = inventory();
const rows = stages.map(stage => [stage, 'stage',
  ['plugins', 'restore'].includes(stage) ? 'when affected' : 'always',
  ['build', 'drivers', 'pi-scripts'].includes(stage) ? 'always' : 'never', 'always', 'always']);
for (const { file, pkg, manual, ticket, serial } of entries) {
  const path = file.slice(('packages/' + pkg + '/').length);
  const replacement = codeOnlyEntries[pkg]?.[path];
  const fast = pkg === 'codex-pa' || fastEntries[pkg]?.includes(replacement ?? path);
  const code = pkg !== 'claudecode-pa' && (!manual || replacement);
  const lane = enabled => !enabled ? 'never' : replacement ? 'portable replacement' : 'always';
  const tags = [pkg, manual && 'manual', ticket, serial && 'serial'].filter(Boolean).join(', ');
  rows.push([file, tags, ticket ? 'only when the feature changes' : 'when affected', lane(fast), lane(code), 'always']);
}
const commands = ['test:routine', 'test:develop-fast', 'test:code', 'test'];
function counts(values) {
  const totals = new Map();
  for (const value of values) totals.set(value, (totals.get(value) ?? 0) + 1);
  return [...totals].map(([name, total]) => name + ' ' + total).join(', ');
}
console.log('Inventory of ' + rows.length + ' entries. Tags overlap.\n');
console.log('- ' + counts(rows.flatMap(row => row[1].split(', '))));
commands.forEach((name, i) => console.log('- ' + name + ' — ' + counts(rows.map(row => row[i + 2]))));
console.log('\n| Entry | Tags | ' + commands.join(' | ') + ' |\n| --- | --- | --- | --- | --- | --- |');
for (const [file, ...rest] of rows) console.log('| `' + file + '` | ' + rest.join(' | ') + ' |');
