import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { runIsolated } from './isolated-test-env.mjs';
import { collectChanges, inventory, root, selectByChange } from './test-inventory.mjs';

const pi = join(root, 'packages/pi-pa');
const bundle = ['node', 'scripts/bundle-extension-sources.mjs'];
const commands = {
  build: ['corepack', 'pnpm', 'build'],
  drivers: ['corepack', 'pnpm', 'run', 'test:drivers:run'],
  boundary: ['corepack', 'pnpm', 'run', 'test:implement-boundary'],
  validation: ['node', 'scripts/validate-extension-sources.mjs'],
  ordinary: bundle,
  'pi-scripts': ['node', '--import=tsx', '--test', 'scripts/**/*.test.mjs'],
  plugins: bundle,
  restore: bundle,
};

export function bundleDigest(dir = pi) {
  const hash = createHash('sha256');
  function visit(path) {
    const full = join(dir, path);
    if (statSync(full).isDirectory()) {
      for (const name of readdirSync(full).sort()) visit(join(path, name));
    } else {
      hash.update(path).update('\0').update(createHash('sha256').update(readFileSync(full)).digest());
    }
  }
  for (const path of ['src/pi-extension/bundled-editor-factories.ts', 'src/pi-extension/vendor',
    'dist/pi-extension', 'dist/pi-pa-package.json', 'dist/THIRD_PARTY_NOTICES.md']) visit(path);
  return hash.digest('hex');
}

async function runStage(stage) {
  const [command, ...args] = commands[stage];
  const cwd = ['build', 'drivers', 'boundary'].includes(stage) ? root : pi;
  const inside = stage === 'plugins' ? { PI_PA_PLUGIN_SELECTION: '{"pi-vimmode":true,"proper-base":true}' } : {};
  const result = await runIsolated(command, args, { cwd, inside, stdio: ['ignore', 2, 2] });
  if (result.code === 0 && stage === 'plugins') {
    const { selectedSources } = JSON.parse(readFileSync(join(pi, 'dist/pi-extension/vendor/provenance.json')));
    if (selectedSources.sort().join(',') !== 'pi-vimmode,proper-base') throw new Error('Unexpected plugin selection');
    result.plugins = selectedSources;
  }
  return result;
}

const reporter = new URL('./test-record-reporter.mjs', import.meta.url).href;
export async function runFile({ file, pkg }, { timeoutMs, emit }) {
  const cwd = join(root, 'packages', pkg);
  const path = relative(cwd, join(root, file));
  let summary, invalid = false, dropped = false;
  const result = await runIsolated(process.execPath,
    ['--import=tsx', '--test', '--test-concurrency=1', '--test-reporter=' + reporter, path], {
      cwd, timeoutMs,
      onLine(line, stream) {
        if (stream !== 'stdout') return;
        try {
          const row = JSON.parse(line);
          if (row.file !== path) invalid = true;
          else if (row.event === 'case-end') emit({ ...row, file });
          else if (row.event === 'output-dropped') dropped = true;
          else if (row.event === 'file-end') {
            if (summary) invalid = true;
            summary = row;
          }
        } catch { invalid = true; }
      },
    });
  if (invalid || summary?.outcome !== 'completed') result.code = 1;
  return { ...result, dropped: dropped || result.dropped, counts: summary?.counts };
}

export async function runSchedule(plan, {
  jobs, emit, stageRunner = runStage, fileRunner = runFile, digest = bundleDigest, timeoutMs = 600000,
}) {
  if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error('Choose a positive integer for --jobs');
  const problems = [];
  const started = performance.now();
  let signal, stopped = false, restore = false, ordinary;
  const interrupt = value => { signal ??= value; };
  const onInt = () => interrupt('SIGINT'), onTerm = () => interrupt('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  const totals = { completed: 0, failed: 0, 'timed-out': 0, interrupted: 0, unrun: 0 };
  async function execute(item, skip) {
    const { stage, file } = item;
    const kind = stage ? 'stage' : 'file';
    const id = stage ? { stage } : { file };
    const start = performance.now();
    let result = {}, outcome = 'unrun';
    if (!skip) {
      emit({ event: kind + '-start', ...id });
      try {
        if (stage === 'ordinary') restore = true;
        result = stage ? await stageRunner(stage) : await fileRunner(item, { timeoutMs, emit });
        if (result.interrupted) interrupt(result.interrupted);
        outcome = result.timedOut ? 'timed-out' : result.interrupted ? 'interrupted'
          : result.code === 0 ? 'completed' : 'failed';
        if (outcome === 'completed' && stage === 'ordinary') ordinary = digest();
        if (stage === 'restore' && outcome === 'completed' && ordinary && digest() !== ordinary) outcome = 'failed';
      } catch { outcome = 'failed'; }
    }
    if (!stage) totals[outcome]++;
    if (outcome !== 'completed') {
      problems.push({ ...id, outcome });
      if (stage) stopped = true;
      if (stage === 'restore' && !skip) emit({ event: 'restore-error',
        message: 'Pi bundle restoration failed. Run corepack pnpm --filter @pa-platform/pi-pa bundle:extensions and check generated files.' });
    }
    emit({ event: kind + '-end', ...id, outcome, durationMs: Math.round(performance.now() - start),
      counts: result.counts ?? (file ? null : undefined), dropped: result.dropped, plugins: result.plugins, exitCode: result.code, signal: result.signal });
  }
  try {
    for (const stage of plan.stages) if (stage !== 'restore') await execute({ stage }, stopped || signal);
    const pool = plan.selected.filter(entry => !entry.serial);
    // Use historical file costs only to order parallel work. Never filter by timing.
    if (jobs > 1) pool.sort((a, b) => (b.ms ?? 0) - (a.ms ?? 0));
    let index = 0;
    async function worker() {
      while (index < pool.length) await execute(pool[index++], stopped || signal);
    }
    await Promise.all(Array.from({ length: Math.min(jobs, pool.length) }, worker));
    for (const entry of plan.selected) if (entry.serial) await execute(entry, stopped || signal);
  } finally {
    if (plan.stages.includes('restore') || (restore && (signal || stopped))) await execute({ stage: 'restore' }, !restore);
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }
  const code = signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : problems.length ? 1 : 0;
  emit({ event: 'run-end', code, signal, totals, problems, durationMs: Math.round(performance.now() - started) });
  return code;
}

async function main() {
  const { values } = parseArgs({ options: { since: { type: 'string' }, jobs: { type: 'string' },
    list: { type: 'boolean' }, complete: { type: 'boolean' } } });
  if (values.complete && values.since !== undefined) throw new Error('Remove --since for the complete inventory');
  const jobs = Number(values.jobs ?? Math.min(8, Math.max(1, Math.floor(availableParallelism() / 2))));
  if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error('Choose a positive integer for --jobs');
  const plan = selectByChange(values.complete ? undefined : collectChanges(root, values.since), inventory());
  const retiring = plan.omitted.filter(entry => entry.ticket).length;
  const counts = { selected: plan.selected.length, notSelected: plan.omitted.length - retiring, retiring };
  const emit = row => console.log(JSON.stringify(row));
  emit({ event: 'selection', ...counts, stages: plan.stages, jobs, fallback: plan.fallback?.slice(0, 300) });
  for (const [state, entries] of [['selected', plan.selected], ['omitted', plan.omitted]]) {
    for (const { file, reason, ticket, manual, serial } of entries) emit({ event: 'inventory', state, file, reason, ticket, manual, serial });
  }
  if (values.list) {
    emit({ event: 'listed', message: 'Selection only, no build or tests ran.' });
    return 0;
  }
  const code = await runSchedule(plan, { jobs, emit: row => emit(row.event === 'run-end' ? { ...row, ...counts } : row) });
  if (!values.complete) emit({ event: 'scope', message: 'Routine selection only. Run corepack pnpm test for a complete-suite result.' });
  return code;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
