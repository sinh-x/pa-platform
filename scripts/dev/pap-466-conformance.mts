// PA-only conformance. Run after the workspace build; never launch a native host.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runIsolated } from './isolated-test-env.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const core = 'packages/pa-core/src/__tests__';
const runtimes = ['pi', 'claudecode', 'codex'] as const;
const adapterCases = [
  'PAP-466 bare and explicit Rogue-One share the role, only explicit requests kickoff',
  'PAP-466 bare and explicit Rogue-One share the role, only explicit requests kickoff',
  'PAP-466 Codex initializes once through the available transport without assigning work',
];
const reviewerPairs = ['pi', 'claudecode'].flatMap(host => ['analysis', 'development'].map(mode => `${host}-${mode}`));
const budgets = [16384, 16385, 32768, 32769];
const deliveryMetrics = runtimes.flatMap(host => ['idle', 'request', 'populated'].map(mode => `delivery-${host}-${mode}`));
const groups = [
  { name: 'Selection, delivery and recovery', files: [[`${core}/tracked-selection.test.ts`, 26], [`${core}/pap-466-p1.test.ts`, 8], [`${core}/tracked-hooks-fixtures.test.ts`, 7]] as const, metrics: [...deliveryMetrics, ...budgets.map(n => `budget-${n}`)] },
  { name: 'Reviewer preview layout', files: [[`${core}/pap-466-reviewer-layout.test.ts`, 4]] as const, metrics: reviewerPairs.map(pair => `reviewer-${pair}`) },
  { name: 'Standalone adapter startup', files: runtimes.map(host => [`packages/${host}-pa/src/__tests__/run.test.ts`, 1] as const), names: adapterCases, filter: '^PAP-466 ', metrics: [] },
  { name: 'Tracked admission and launch identity', files: [[`${core}/tracked-run.test.ts`, 2]] as const, filter: '^PAP-466 ', metrics: [] },
];

type Result = {
  type: string; file?: string; name?: string; skip?: boolean; todo?: boolean;
  success?: boolean; counts?: { passed: number; failed: number; cancelled: number; skipped: number; todo: number };
  message?: string;
};

async function check(group: typeof groups[number]) {
  const files = new Map<string, { expected: number; passed: Set<string>; name?: string }>(group.files.map(([file, expected], i) => [resolve(root, file), { expected, passed: new Set(), name: group.names?.[i] }]));
  if ([...files.keys()].some(file => !existsSync(file))) return { reason: 'A required test file is missing.' };
  const metrics = new Map<string, number>();
  let summary: Result | undefined;
  let invalid = false;
  const result = await runIsolated(process.execPath, [
    '--import', 'tsx', '--test', '--test-concurrency=1', '--test-timeout=180000',
    '--test-reporter=./scripts/dev/pap-466-conformance-reporter.mts',
    ...(group.filter ? [`--test-name-pattern=${group.filter}`] : []), ...files.keys(),
  ], {
    cwd: root, timeoutMs: 360_000,
    // Pass no caller profile, credential, provider, proxy, loader or PA selectors.
    env: { PATH: process.env.PATH, NO_COLOR: '1', TZ: 'UTC', LC_ALL: 'C' },
    inside: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    onLine(line: string, stream: string) {
      if (stream !== 'stdout') return; // Child stderr is never a source of positive evidence.
      try {
        const event: Result = JSON.parse(line);
        if (event.type === 'test:summary' && !summary) { summary = event; return; }
        if (event.type === 'test:diagnostic') {
          const m = /^PAP-466 metric ([a-z0-9-]+) ([1-9][0-9]{0,6}) bytes$/.exec(event.message ?? '');
          const key = m?.[1] ?? '';
          if (!m || !group.metrics.includes(key) || metrics.has(key)) { invalid = true; return; }
          metrics.set(key, Number(m[2]));
          return;
        }
        const entry = files.get(event.file ?? '');
        if (event.type !== 'test:pass' || event.skip || event.todo || !event.name || !entry || entry.passed.has(event.name) || (entry.name && entry.name !== event.name)) { invalid = true; return; }
        entry.passed.add(event.name);
      } catch { invalid = true; }
    },
  });
  if (result.timedOut || result.interrupted || result.signal) return { reason: 'The isolated test process was interrupted or timed out.' };
  if (result.code !== 0) return { reason: 'The isolated test process did not exit successfully.' };
  const expected = [...files.values()].reduce((sum, row) => sum + row.expected, 0);
  const counts = summary?.counts;
  if (invalid || result.dropped || summary?.success !== true || !counts || counts.passed !== expected || counts.failed !== 0 || counts.cancelled !== 0 || counts.skipped !== 0 || counts.todo !== 0 ||
      [...files.values()].some(row => row.passed.size !== row.expected) || metrics.size !== group.metrics.length ||
      budgets.some(n => group.metrics.includes(`budget-${n}`) && metrics.get(`budget-${n}`) !== n)) {
    return { reason: 'Required case or measurement evidence was missing, duplicated, unexpected or skipped.' };
  }
  return { count: expected, metrics };
}

function blocked(group: string, reason: string) {
  console.error(`PA-only conformance did not pass. No installed host is qualified.\n\nCondition: ${group} did not produce a passing local result.\nSource: Isolated PA fixture checks.\nReason: ${reason}\nCorrection: Inspect the focused tests in docs/pap-466/conformance.md. Impact: read-only to inspect. Actor: PA maintainer. New approval: not required to inspect. Prerequisite: preserve the tested checkout and build.\nResume Action: Run the local check again only after the maintainer resolves the reported failure or missing prerequisite.`);
  process.exitCode = 1;
}

async function main() {
  if (process.argv.length !== 2) { blocked('Command inputs', 'This check takes no arguments and selects no external checkout.'); return; }
  if (Number(process.versions.node.split('.')[0]) < 22 || !existsSync(resolve(root, 'packages/pa-core/dist/index.js'))) {
    blocked('Workspace setup', 'Node 22 or later and a local workspace build are required.'); return;
  }
  let total = 0;
  for (const group of groups) {
    let evidence;
    try { evidence = await check(group); }
    catch { blocked(group.name, 'The isolated test runner could not start or return evidence.'); return; }
    if (!evidence.metrics) { blocked(group.name, evidence.reason); return; }
    total += evidence.count;
    console.log(`${group.name}: ${evidence.count} passed, 0 skipped.`);
    for (const [key, bytes] of [...evidence.metrics].sort(([a], [b]) => a.localeCompare(b))) console.log(`  ${key}: ${bytes} UTF-8 bytes`);
  }
  console.log(`PA-only conformance passed: ${total} tests, no skips. Installed hosts, trust and activation were not tested.`);
  console.log("Shipping remains on hold for PAP-438. A running Rogue-One job still blocks a second background job for that role in the same folder.");
}

await main();
