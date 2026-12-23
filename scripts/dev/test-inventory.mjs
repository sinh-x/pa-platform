import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import timings from './test-timings.json' with { type: 'json' };
import { codeOnlyEntries, discoverTests, manualIntegration, partitionTests } from './run_code_tests.mjs';

export const root = fileURLToPath(new URL('../../', import.meta.url));
const packages = ['pa-core', 'claudecode-pa', 'codex-pa', 'pi-pa'];
const manifests = ['packages/pa-core/src/interactions/source-inventory.json'];
const files = (pkg, names) => names.map(name => 'packages/' + pkg + '/src/__tests__/' + name + '.test.ts');
export const retiringFeatures = [
  {
    ticket: 'PAP-426', feature: 'managed-deploy',
    files: [
      ...files('pa-core', ['execution-custody', 'prepared-workflow', 'repository-finalization']),
      ...files('pi-pa', ['pi-deploy', 'pi-execution-custody', 'pi-prepared-workflow']),
    ],
    sources: ['packages/pa-core/src/deploy/execution-custody.ts', 'packages/pa-core/src/deploy/prepared-workflow.ts',
      'packages/pi-pa/src/deploy.ts', 'packages/pi-pa/src/execution-native.ts', 'packages/pi-pa/src/prepared-native.ts'],
  },
  {
    ticket: 'PAP-415', feature: 'pi-native-manager',
    // Ordinary and owner suites also verify the current system Pi refusal path.
    files: files('pi-pa', ['builder-manager-roster', 'builder-manager-startup']),
    sources: ['builder-manager', 'builder-manager-background', 'builder-manager-cli', 'builder-manager-delegation',
      'builder-manager-lineage', 'builder-manager-ordinary', 'builder-manager-owner', 'builder-manager-phase',
      'builder-manager-report', 'builder-manager-shell', 'builder-manager-startup'].map(name => 'packages/pi-pa/src/' + name + '.ts'),
  },
];
// These files failed in the pool and passed alone with the same
// timeout. Keep them in the inventory and run them after the pool drains.
export const serialOnly = {
  'packages/pa-core/src/__tests__/document-reader-worker.test.ts': 'case 2 failed with eight workers',
  'packages/pi-pa/src/__tests__/builder-phase-intake.test.ts': 'cases 21, 7 and 8 failed with eight workers on 68cd156',
  'packages/pi-pa/src/__tests__/herdr-exit-cleanup.test.ts': 'case 51 failed with eight workers on 68cd156',
  'packages/pi-pa/src/__tests__/local-source-security.test.ts': 'case 8 failed with eight workers on 68cd156',
  'packages/pi-pa/src/__tests__/pi-background-runner.test.ts': 'case 20 failed with eight workers',
  'packages/pi-pa/src/__tests__/pi-context-ticket.test.ts': 'case 8 failed with eight workers on 68cd156',
  'packages/pi-pa/src/__tests__/pi-deploy.test.ts': 'reached the 600 s file limit with eight workers',
  'packages/pi-pa/src/__tests__/pi-native-host.test.ts': 'case 14 failed with eight workers',
  'packages/pi-pa/src/__tests__/pi-template-cli.test.ts': 'case 1 failed with eight workers on 3f45701',
};
export const stages = ['build', 'drivers', 'boundary', 'validation', 'ordinary', 'pi-scripts', 'plugins', 'restore'];

export function inventory(cwd = root, { groups = retiringFeatures, serial = serialOnly } = {}) {
  const read = path => readFileSync(join(cwd, path), 'utf8');
  for (const name of readdirSync(join(cwd, 'packages'))) {
    if (!packages.includes(name) && existsSync(join(cwd, 'packages', name, 'package.json'))) {
      throw new Error('No test rule for package ' + name);
    }
  }
  const inputs = manifests.map(path => ({ path, keys: new Set(Object.keys(JSON.parse(read(path)).sources)) }));
  const owners = new Map();
  const triggers = new Map();
  for (const group of groups) {
    for (const path of group.sources) if (!existsSync(join(cwd, path))) throw new Error('Missing feature source ' + path);
    triggers.set(group.ticket, new Set([...group.files, ...group.sources]));
    for (const file of group.files) {
      if (owners.has(file)) throw new Error('Duplicate feature test ' + file);
      owners.set(file, group.ticket);
    }
  }
  const entries = [];
  for (const pkg of packages) {
    const paths = discoverTests(join(cwd, 'packages', pkg));
    const { manual } = partitionTests(paths, manualIntegration[pkg] ?? {}, codeOnlyEntries[pkg]);
    const tests = paths.filter(path => path.endsWith('.test.ts')).sort();
    if (!tests.length) throw new Error('Empty package ' + pkg);
    for (const path of tests) {
      const file = 'packages/' + pkg + '/' + path;
      const text = read(file);
      const ticket = owners.get(file);
      if (ticket) {
        for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
          if (!fileName.startsWith('.')) continue;
          const target = posix.join(dirname(file), fileName);
          triggers.get(ticket).add(target);
          triggers.get(ticket).add(target.replace(/\.js$/, '.ts'));
        }
      }
      entries.push({ file, pkg, ms: timings[file], manual: manual.includes(path), ticket, serial: serial[file],
        mentions: packages.filter(name => text.includes(name)),
        readers: manifests.filter(name => text.includes(basename(name))) });
    }
  }
  for (const path of [...owners.keys(), ...Object.keys(serial)]) {
    if (!entries.some(entry => entry.file === path)) throw new Error('Missing test ' + path);
  }
  return { entries, triggers, inputs, stages };
}

export function collectChanges(cwd = root, since) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    if (since === '') return null;
    const base = (since === undefined ? git('merge-base', 'develop', 'HEAD')
      : git('rev-parse', '--verify', '--end-of-options', since + '^{commit}')).trim();
    const diff = (...args) => git('diff', '--name-only', '--no-renames', '-z', ...args, '--');
    return [...new Set([diff(base, 'HEAD'), diff('--cached'), diff(), git('ls-files', '-z', '--others', '--exclude-standard')]
      .flatMap(text => text.split('\0')).filter(Boolean))];
  } catch {
    return null;
  }
}

export function selectByChange(paths, { entries, triggers, inputs, stages }) {
  // Only an explicit complete run skips Git. Errors and empty diffs fail open to full coverage.
  const affected = new Set(), readers = new Set(), active = new Set();
  let fallback = paths === null ? 'Git change lookup failed' : paths?.length === 0 ? 'Empty change list' : undefined;
  for (const path of paths ?? []) {
    for (const [ticket, keys] of triggers) if (keys.has(path)) active.add(ticket);
    for (const { path: manifest, keys } of inputs) if (path === manifest || keys.has(path)) readers.add(manifest);
    if (inputs.some(input => input.path === path)) continue;
    const pkg = packages.find(name => path.startsWith('packages/' + name + '/'));
    if (!pkg) fallback ??= 'Unmapped path ' + path;
    else affected.add(pkg);
  }
  const selected = [], omitted = [];
  for (const entry of entries) {
    const { ticket, pkg } = entry;
    let reason;
    if (paths === undefined || fallback) reason = 'complete inventory';
    else if (ticket) {
      if (active.has(ticket)) reason = 'feature changed';
    } else if (affected.has('pa-core') || affected.has(pkg)) reason = 'package affected';
    else if (entry.mentions.some(name => affected.has(name))) reason = 'cross-package reference';
    else if (entry.readers.some(name => readers.has(name))) reason = 'manifest reader';
    if (reason) selected.push({ ...entry, reason });
    else omitted.push({ ...entry, reason: ticket ? 'retiring feature' : 'package not affected' });
  }
  const pi = selected.some(entry => entry.pkg === 'pi-pa');
  return { selected, omitted, fallback, stages: stages.filter(stage => pi || !['plugins', 'restore'].includes(stage)) };
}
