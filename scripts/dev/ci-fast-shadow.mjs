// Advisory evidence only. Candidate-controlled code cannot issue merge/release authority.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDevelopFastPlan } from './run_develop_fast.mjs';
import { discoverTests, manualIntegration } from './run_code_tests.mjs';
import { stages } from './summarize-ci.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const hash = value => createHash('sha256').update(value).digest('hex');
const safe = value => String(value || 'unavailable').replace(/[^a-zA-Z0-9_./:@+ -]/g, '?').slice(0, 300);
const outcome = value => ['success', 'failure', 'skipped', 'cancelled'].includes(value) ? value : 'unverified';
export const shadowStages = Object.freeze([
  ...stages.filter(([id]) => !['code-tests', 'manual-boundary'].includes(id)),
  ['shadow-inventory', 'Exact selected/deferred/manual inventory', 'Accounting'],
  ['fast-tests', 'Selected commands only (inspect skips)', 'Partial source'],
  stages.find(([id]) => id === 'manual-boundary'),
]);

// No allowlist or active policy: even a completely successful shadow run grants nothing.
export const shadowPolicy = Object.freeze({ revision: 1, mode: 'shadow-only', fastMergePaths: Object.freeze([]) });

export function accountInventory(code, selected, manual) {
  for (const list of [code, selected, Object.keys(manual)]) {
    if (new Set(list).size !== list.length) throw new Error('Duplicate inventory entry');
  }
  const all = new Set(code), chosen = new Set(selected);
  if (!code.length || !selected.length) throw new Error('Empty code or selected inventory');
  for (const path of selected) if (!all.has(path)) throw new Error('Selected entry outside code inventory');
  for (const path of Object.keys(manual)) if (all.has(path)) throw new Error('Manual/code overlap');
  return [
    ...code.map(path => ({ path, disposition: chosen.has(path) ? 'selected' : 'deferred', owner: 'CI maintainer', route: chosen.has(path) ? 'test:develop-fast' : 'CI/test: test:code on this exact candidate (still required before merge)' })),
    ...Object.entries(manual).map(([path, reason]) => ({ path, disposition: 'manual', owner: 'Ticket qualification owner', route: 'test in supported immutable toolchain; applicable installed/selected-host gates', reason })),
  ].sort((a, b) => a.path.localeCompare(b.path));
}

function scriptTests(folder) {
  return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
    const path = resolve(folder, entry.name);
    return entry.isDirectory() ? scriptTests(path) : entry.isFile() && entry.name.endsWith('.test.mjs') ? [relative(root, path).split('\\').join('/')] : [];
  }).sort();
}

export function createShadowInventory() {
  const { inventories } = createDevelopFastPlan();
  const entries = [];
  for (const [name, inventory] of Object.entries(inventories)) {
    entries.push(...accountInventory([...inventory.selected, ...inventory.deferred], inventory.selected, manualIntegration[name])
      .map(entry => ({ ...entry, path: `packages/${name}/${entry.path}` })));
  }
  const shared = [];
  for (const name of ['opencode-pa', 'runtime-host']) {
    shared.push(...discoverTests(resolve(root, 'packages', name)).filter(path => path.endsWith('.test.ts')).map(path => `packages/${name}/${path}`));
  }
  shared.push(...scriptTests(resolve(root, 'packages/pi-pa/scripts')));
  const drivers = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).scripts['test:drivers:run'];
  if (!/^node --test(?: scripts\/dev\/[a-zA-Z0-9_.-]+\.test\.mjs)+$/.test(drivers)) throw new Error('Unaccounted root driver command');
  shared.push(...drivers.split(' ').slice(2));
  entries.push(...accountInventory(shared, shared, {}));
  const paths = entries.map(entry => entry.path);
  if (new Set(paths).size !== paths.length) throw new Error('Overlapping inventory scopes');
  return {
    schemaVersion: 1, policy: shadowPolicy,
    // All entries are planned work, never claims of passed cases or zero skips.
    entries: entries.sort((a, b) => a.path.localeCompare(b.path)).map(entry => ({ ...entry, sha256: hash(readFileSync(resolve(root, entry.path))) })),
    inputs: ['.github/workflows/ci.yml', 'pnpm-lock.yaml', 'package.json',
      'scripts/dev/run_develop_fast.mjs', 'scripts/dev/run_code_tests.mjs', 'scripts/dev/ci-fast-shadow.mjs',
      ...['pa-core', 'pi-pa', 'opencode-pa', 'runtime-host'].map(name => `packages/${name}/package.json`)]
      .map(path => ({ path, sha256: hash(readFileSync(resolve(root, path))) })),
  };
}

export function verifyInventoryDigest(inventory, expected) {
  const digest = hash(JSON.stringify(inventory));
  if (!/^[0-9a-f]{64}$/.test(expected || '') || digest !== expected) throw new Error('Inventory missing or changed');
  return digest;
}

export function validateIdentity(env, git) {
  const sha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
  if (!['pull_request', 'push'].includes(env.GITHUB_EVENT_NAME)
      || !sha(env.GITHUB_SHA) || !sha(env.CI_HEAD_SHA) || !sha(git.checkout) || !sha(git.tree)
      || git.checkout !== env.GITHUB_SHA
      || !/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID || '') || !/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ATTEMPT || '')
      || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(env.GITHUB_REPOSITORY || '')
      || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(env.CI_HEAD_REPOSITORY || '')) throw new Error('Unverified candidate identity');
  if (env.GITHUB_EVENT_NAME === 'pull_request') {
    if (!sha(env.CI_BASE_SHA) || !/^[1-9][0-9]*$/.test(env.CI_PR_NUMBER || '')
        || git.parents.join(' ') !== `${env.CI_BASE_SHA} ${env.CI_HEAD_SHA}`) throw new Error('Unverified merge parents');
  } else if (git.checkout !== env.CI_HEAD_SHA) throw new Error('Unverified push identity');
  return {
    repository: env.GITHUB_REPOSITORY, event: env.GITHUB_EVENT_NAME, run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT,
    head: env.CI_HEAD_SHA, base: env.CI_BASE_SHA || null, checkout: git.checkout, tree: git.tree,
    pullRequest: env.GITHUB_EVENT_NAME === 'pull_request' ? env.CI_PR_NUMBER : null,
    headRepository: env.CI_HEAD_REPOSITORY, headRef: env.GITHUB_HEAD_REF || null, baseRef: env.GITHUB_BASE_REF || null,
    ref: env.GITHUB_REF || null, workflowRef: env.GITHUB_WORKFLOW_REF || null, workflowSha: env.GITHUB_WORKFLOW_SHA || null,
  };
}

export function renderShadowSummary(env, steps) {
  const complete = shadowStages.every(([id]) => steps[id]?.outcome === 'success');
  return [
    '## Fast shadow — not a merge gate', '',
    complete ? 'Selected commands completed; inspect test logs for individual skips. Full coverage remains required.' : 'Shadow checks are incomplete or non-successful; unrun work remains unverified.',
    'This candidate-controlled reading view cannot authorize merge, release, ticket closeout or human acceptance. No fast merge paths are enabled.',
    `Repository: ${safe(env.GITHUB_REPOSITORY)}; event: ${safe(env.GITHUB_EVENT_NAME)}; run: ${safe(env.GITHUB_RUN_ID)}; attempt: ${safe(env.GITHUB_RUN_ATTEMPT)}.`,
    `Head: ${safe(env.CI_HEAD_SHA)}; base: ${safe(env.CI_BASE_SHA)}; event SHA: ${safe(env.GITHUB_SHA)}.`,
    `Job state before summary: ${safe(env.CI_JOB_STATUS)}.`, '',
    '| Stage | Category | Actual step outcome |', '| --- | --- | --- |',
    ...shadowStages.map(([id, label, category]) => `| ${label} | ${category} | ${outcome(steps[id]?.outcome)} |`), '',
    'Missing, failed, skipped, neutral, cancelled or timed-out work is not verified. A zero-exit process is not proof of zero skipped test cases. No shadow run qualifies the proposed active policy.',
    'Deferred source entries still run in CI / test on this exact candidate before merge; manual/installed/selected-host, independent review and human UAT remain separate. See docs/fast-ci-gate.md.', '',
  ].join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const mode = process.argv[2];
    if (process.argv.length !== 3 || !['inventory', 'summary'].includes(mode)) throw new Error('Unsupported mode');
    const env = process.env;
    const emit = text => env.GITHUB_STEP_SUMMARY ? appendFileSync(env.GITHUB_STEP_SUMMARY, text) : process.stdout.write(text);
    if (mode === 'summary') emit(renderShadowSummary(env, JSON.parse(env.CI_STEPS || '{}')));
    const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const identity = validateIdentity(env, { checkout: git(['rev-parse', 'HEAD']), tree: git(['rev-parse', 'HEAD^{tree}']), parents: git(['show', '-s', '--format=%P', 'HEAD']).split(' ') });
    if (git(['status', '--porcelain', '--untracked-files=normal'])) throw new Error('Checkout changed');
    const inventory = createShadowInventory();
    const digest = hash(JSON.stringify(inventory));
    if (mode === 'inventory') {
      if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `inventory-sha256=${digest}\n`);
      emit(`## Planned shadow inventory (not results)\n\nExact identity: ${JSON.stringify(identity)}\n\nInventory SHA-256: ${digest}\n\n\`\`\`json\n${JSON.stringify(inventory, null, 2)}\n\`\`\`\n`);
    } else {
      verifyInventoryDigest(inventory, env.CI_INVENTORY_SHA256);
      emit(`\nInventory unchanged at close: ${digest}. Checkout tree: ${identity.tree}.\n`);
    }
  } catch {
    // Do not copy arbitrary exception text or paths into public guidance.
    console.error('Shadow evidence could not be verified. This run cannot qualify the fast lane; keep CI / test as the merge requirement. Inspect the inventory, checkout identity and named step outcomes before owner reconciliation.');
    process.exitCode = 1;
  }
}
