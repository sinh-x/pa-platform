#!/usr/bin/env node
// Compare the tracked hook inventory with registrations and switches found in
// the source. The scan never reads the inventory, so a missing row is visible.
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const inventoryFile = join(root, 'docs/pap-463/inventory.json');
const read = path => readFileSync(join(root, path), 'utf8');
const all = (text, pattern) => [...text.matchAll(pattern)].map(match => match[1]);
const some = (values, what) => { if (!values.length) throw Error('The scan found no ' + what); return values; };

export function scan() {
  const found = new Set();
  const add = (kind, values) => some(values, kind).forEach(value => found.add(kind + ':' + value));
  const sources = ['pa-core', 'claudecode-pa', 'codex-pa', 'pi-pa'].flatMap(pkg => readdirSync(join(root, 'packages', pkg, 'src'), { recursive: true })
    .filter(path => path.endsWith('.ts') && !path.split('/').includes('__tests__')).map(path => read(`packages/${pkg}/src/${path}`)));
  // The profile version is a label and CLAUDE_CODE_USE_ is a routing prefix.
  add('switch', sources.flatMap(text => all(text, /\b(PA_RUN_[A-Z_]+|CLAUDE_CODE_[A-Z_]+|PA_CPA_SESSION_ID)\b/g))
    .filter(name => !['CLAUDE_CODE_PROFILE_VERSION', 'CLAUDE_CODE_USE_'].includes(name)));
  add('feature', all(read('packages/pa-core/src/tracked-hooks/selection.ts'), /^ {2}"([a-z]+\.[a-z-]+)": "[a-z.@0-9-]+",$/gm));
  const envelope = read('packages/claudecode-pa/src/envelope.ts');
  add('claude-event', all(/CLAUDE_HOOK_EVENTS = \[([^\]]+)\]/.exec(envelope)[1], /"(\w+)"/g));
  add('claude-file', [...all(envelope, /resolve\((?:root|pluginDir), (?:"[\w.-]+", )?"([\w.-]+\.(?:json|md))"\)/g), ...all(envelope, /"(skills)", skill\.name/g)]);
  add('claude-setting', all(envelope, /const (statusLine) = /g));
  add('claude-command', all(read('packages/claudecode-pa/src/envelope.ts'), /show `\/(pa:\w+) /g));
  add('codex-event', Object.keys(JSON.parse(read('packages/codex-pa/hooks.json')).hooks));
  add('codex-plugin', Object.keys(JSON.parse(read('packages/codex-pa/plugin/.mcp.json')).mcpServers));
  const codex = read('packages/codex-pa/src/run.ts');
  add('codex-setting', [...all(codex, /`(mcp_servers\.[\w-]+)=/g), ...all(codex, /'(tui\.\w+)=/g), ...(codex.includes('`hooks.${start.event}=') ? ['hooks.SessionStart'] : [])]);
  const pi = read('packages/pi-pa/src/run.ts');
  add('pi-extension', all(pi, /"(?:\.\/)?([\w-]+-extension)\.js"/g));
  add('pi-tool', [...all(pi, /\b(pa_[a-z]+)\b/g), ...['todo', 'question'].flatMap(name => all(read(`packages/pi-pa/src/pi-extension/${name}.ts`), /^ {4}name: "(\w+)",$/gm))]);
  add('pi-event', all(read('packages/pi-pa/src/track-extension.ts'), /(?:observe|pi\.on)\("(\w+)"/g));
  // A single event can be owned independently by several utilities. Keep
  // loop registrations, and exclude the legacy Todo publisher below v2.
  for (const owner of ['todo', 'context-ui', 'git-context-ui', 'agent-context-ui']) {
    const source = read('packages/pi-pa/src/pi-extension/' + owner + '.ts');
    const body = owner === 'todo' ? source.split('const publish = options.sessionLocalOnly')[0] : source;
    const events = all(body, /pi\.on\?\.\("(\w+)"/g);
    for (const [, variable, names, registered] of body.matchAll(/for \(const (\w+) of \[([^\]]+)\](?: as const)?\)\s*\{?\s*pi\.on\?\.\((\w+),/g)) {
      if (variable === registered) events.push(...all(names, /"(\w+)"/g));
    }
    add('pi-lifecycle:' + owner, events);
  }
  const flake = read('flake.nix');
  add('build', [...all(flake, /^ {8}(enable\w+) \? /gm), ...all(flake, /^ {8}(hookInstallation) \? /gm)]);
  return [...found].sort();
}

const fields = ['id', 'source', 'routes', 'default', 'override', 'provider', 'target', 'retained', 'proof', 'rollback', 'owner'];
export function compareInventory(rows, found = scan()) {
  const ids = rows.map(row => row.id);
  return [
    ...found.filter(id => !ids.includes(id)).map(id => ({ id, problem: 'missing row' })),
    ...ids.filter(id => !found.includes(id)).map(id => ({ id, problem: 'not found in source' })),
    ...ids.filter((id, i) => ids.indexOf(id) !== i).map(id => ({ id, problem: 'duplicate row' })),
    ...rows.flatMap(row => fields.filter(name => typeof row[name] !== 'string' || !row[name].trim()).map(name => ({ id: row.id, problem: 'empty ' + name }))),
  ];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--scan') console.log(scan().join('\n'));
  else {
    const { rows } = JSON.parse(readFileSync(inventoryFile, 'utf8'));
    const problems = compareInventory(rows);
    if (problems.length) {
      console.error('The hook inventory does not match the source.\n' + problems.map(({ id, problem }) => `  ${id}: ${problem}`).join('\n') +
        '\nCorrect docs/pap-463/inventory.json, then run this check again.');
      process.exitCode = 1;
    } else console.log(`The hook inventory covers all ${rows.length} registrations and switches found in the source.\nInstalled host behavior is a separate check.`);
  }
}
