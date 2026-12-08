import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { renderSummary, stages } from './summarize-ci.mjs';

const root = new URL('../../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const workflow = load(read('.github/workflows/ci.yml'));
const job = workflow.jobs.test;
const steps = Object.fromEntries(job.steps.filter(s => s.id).map(s => [s.id, s]));
// Evaluate the actual small concurrency expressions in YAML, not a second policy.
const evaluate = (value, github) => value.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, expression) => String(Function('github', `return (${expression});`)(github)));
const context = (event, pr, run, head = 'current-head') => ({ workflow: 'CI', event_name: event, event: { pull_request: pr ? { number: pr, head: { sha: head } } : { head: {} } }, run_id: run, sha: 'event-sha' });
const admitted = (event, branch, type) => workflow.on[event]?.branches.includes(branch) && (!workflow.on[event].types || workflow.on[event].types.includes(type));

// Exercise the real selector script instead of restating its policy in the test.
const select = (event, { base = '', ref = '' } = {}) => {
  const output = join(mkdtempSync(join(tmpdir(), 'ci-lane-')), 'output');
  const result = spawnSync('bash', [new URL('scripts/dev/select-ci-suite.sh', root).pathname], {
    encoding: 'utf8', env: { PATH: process.env.PATH, EVENT_NAME: event, BASE_REF: base, REF_NAME: ref, GITHUB_OUTPUT: output },
  });
  let suite = null;
  try { suite = readFileSync(output, 'utf8').trim().replace(/^suite=/, ''); } catch {}
  return { status: result.status, suite, output: `${result.stdout}${result.stderr}` };
};

test('event admission removes duplicate feature pushes, never omits a PR check by draft, fork or paths', () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), ['pull_request', 'push']);
  for (const branch of ['main', 'develop']) {
    assert.equal(admitted('push', branch), true);
    for (const type of ['opened', 'synchronize', 'reopened', 'ready_for_review']) assert.equal(admitted('pull_request', branch, type), true);
  }
  assert.equal(admitted('push', 'feature/PAP-293-ci-reliability'), false);
  assert.equal(admitted('push', 'unrelated'), false);
  assert.equal(admitted('pull_request', 'unrelated', 'opened'), false);
  for (const config of Object.values(workflow.on)) {
    assert.equal(config.paths, undefined); assert.equal(config['paths-ignore'], undefined);
  }
  assert.equal(job.if, undefined);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(steps.checkout.with.ref, undefined, 'retain GitHub merge-ref checkout');
  assert.equal(steps.checkout.with['persist-credentials'], false);
});

test('only duplicate runs of the exact PR head share a key; stale reruns cannot cancel current coverage', () => {
  const key = ctx => evaluate(workflow.concurrency.group, ctx);
  const cancels = ctx => evaluate(workflow.concurrency['cancel-in-progress'], ctx) === 'true';
  const first = context('pull_request', 170, 100), update = context('pull_request', 170, 101);
  assert.equal(key(first), key(update)); assert.equal(cancels(update), true);
  assert.notEqual(key(first), key(context('pull_request', 170, 102, 'stale-head')), 'rerunning a stale revision must not cancel current-head coverage');
  assert.notEqual(key(first), key({ ...first, sha: 'stale-merge-candidate' }), 'same head on a stale base must not cancel the current merge candidate');
  assert.notEqual(key(first), key(context('pull_request', 171, 101)));
  assert.notEqual(key(first), key(context('push', undefined, 100)));
  assert.notEqual(key(context('push', undefined, 100)), key(context('push', undefined, 101)));
  assert.notEqual(key(first), key({ ...first, workflow: 'Version Bump' }));
  assert.equal(cancels(context('push', undefined, 100)), false);
});

test('develop integration selects the fast suite; release main selects the full code inventory', () => {
  assert.equal(steps.lane.run, 'bash scripts/dev/select-ci-suite.sh');
  // The selector is a repository file: it must run after checkout, and before
  // expensive or infrastructure work, or it exits 127 in an empty workspace.
  const laneIndex = job.steps.indexOf(steps.lane);
  assert.equal(job.steps[laneIndex - 1], steps.checkout, 'lane selection needs the checked-out selector script');
  assert.equal(job.steps[0], steps.checkout);
  assert.ok(laneIndex < job.steps.indexOf(steps['fish-provision']), 'lane selection must precede infrastructure provisioning');
  assert.ok(laneIndex < job.steps.indexOf(steps['code-tests']) && laneIndex < job.steps.indexOf(steps['fast-tests']));
  assert.equal(steps.lane.env.EVENT_NAME, '${{ github.event_name }}');
  assert.equal(steps.lane.env.BASE_REF, '${{ github.event.pull_request.base.ref }}');
  assert.equal(steps.lane.env.REF_NAME, '${{ github.ref_name }}');
  assert.deepEqual(
    [['pull_request', { base: 'develop' }], ['push', { ref: 'develop' }], ['pull_request', { base: 'main' }], ['push', { ref: 'main' }]].map(([event, event_context]) => select(event, event_context).suite),
    ['fast', 'fast', 'full', 'full'],
  );
  for (const [event, event_context] of [['pull_request', { base: 'feature/x' }], ['push', { ref: 'feature/x' }], ['pull_request', {}], ['push', {}], ['workflow_dispatch', {}], ['', {}]]) {
    const result = select(event, event_context);
    assert.equal(result.status, 1, `${event || '<unset>'} ${JSON.stringify(event_context)} must fail closed`);
    assert.doesNotMatch(result.output, /suite=(fast|full)/);
  }
  assert.equal(steps['fast-tests'].run, 'pnpm run test:develop-fast');
  assert.equal(steps['fast-tests'].if, "steps.lane.outputs.suite == 'fast'");
  assert.equal(steps['code-tests'].run, 'pnpm run test:code');
  assert.equal(steps['code-tests'].if, "steps.lane.outputs.suite == 'full'");
  assert.equal(steps['fast-tests']['timeout-minutes'], 25);
  assert.equal(steps['code-tests']['timeout-minutes'], 60, 'the release lane keeps the full-inventory budget');
  assert.equal(steps['lane-inventory'].run, 'node scripts/dev/ci-fast-lane.mjs inventory');
  assert.equal(steps['lane-inventory'].if, "steps.lane.outputs.suite == 'fast'");
  assert.equal(steps['lane-inventory'].env.CI_SUITE, '${{ steps.lane.outputs.suite }}');
  const ids = job.steps.filter(step => step.id).map(step => step.id);
  assert.ok(ids.indexOf('build') < ids.indexOf('fast-tests'), 'the fast suite starts only after shared checks');
  assert.equal(ids.includes('code-tests') && ids.includes('fast-tests'), true, 'both lanes stay in the single required job');
});

test('all required checks have finite budgets, stable identity and no success-forcing skips', () => {
  assert.deepEqual(Object.keys(workflow.jobs), ['test'], 'one job owns the stable required-check context');
  assert.equal(job['runs-on'], 'ubuntu-24.04');
  assert.equal(job['timeout-minutes'], 90);
  for (const step of job.steps) {
    assert.ok(step['timeout-minutes'] > 0 && step['timeout-minutes'] <= 60);
    assert.equal(step['continue-on-error'], undefined);
    if (!['manual-boundary', 'lane-inventory', 'fast-tests', 'code-tests'].includes(step.id) && step !== job.steps.at(-1)) assert.equal(step.if, undefined, `lane-conditional step must be a test lane: ${step.id}`);
  }
  for (const step of [steps['fast-tests'], steps['code-tests'], steps['lane-inventory']]) assert.match(step.if, /^steps\.lane\.outputs\.suite == '(fast|full)'$/);
  assert.equal(steps['manual-boundary'].if, 'always()');
  assert.equal(steps['manual-boundary'].env.CI_SUITE, '${{ steps.lane.outputs.suite }}');
  assert.equal(job.steps.at(-1).if, 'always()');
  assert.equal(job.steps.at(-1).env.CI_STEPS, '${{ toJSON(steps) }}');
  assert.equal(job.steps.at(-1).env.CI_SUITE, '${{ steps.lane.outputs.suite }}');
  assert.equal(job.steps.at(-1).env.CI_HEAD_SHA, '${{ github.event.pull_request.head.sha || github.sha }}');
  assert.equal(job.steps.at(-1).env.CI_BASE_SHA, '${{ github.event.pull_request.base.sha }}');
  assert.deepEqual(stages.map(([id]) => id), job.steps.filter(step => step.id).map(step => step.id));
  assert.equal(steps['fish-provision'].run, 'bash scripts/dev/provision-ci-fish.sh');
  assert.equal(steps['fish-provision']['timeout-minutes'], 8);
  assert.ok(job.steps.indexOf(steps['fish-provision']) < job.steps.indexOf(steps['code-tests']));
  for (const [id, command] of Object.entries({
    dependencies: 'pnpm install --frozen-lockfile', typecheck: 'pnpm run typecheck', build: 'pnpm run build',
    'pairing-fixtures': 'pnpm run test:paired-gate', 'fish-timing': 'pnpm run completions:timing',
  })) assert.equal(steps[id].run, command);
  assert.match(steps['generated-completions'].run, /pnpm run completions\ngit diff --exit-code -- completions\/pa-core.fish completions\/opa.fish completions\/ppa.fish/);
  assert.match(steps['fish-syntax'].run, /completions\/\{pa-core,opa,ppa\}.fish/);
  assert.match(steps['fish-syntax'].run, /fish --no-execute/);
  assert.equal(steps.node.with.cache, 'pnpm'); assert.equal(steps.node.with['node-version'], '22');
  assert.deepEqual(readdirSync(new URL('scripts/dev/fixtures/', root)).filter(name => name.startsWith('pap360')), [], 'retired shadow fixtures stay retired');
});

test('pairing and completion checks run after build and before either test lane', () => {
  const ids = job.steps.filter(step => step.id).map(step => step.id);
  assert.deepEqual(ids.slice(ids.indexOf('build'), ids.indexOf('fast-tests') + 1), [
    'build', 'pairing-fixtures', 'generated-completions', 'fish-syntax', 'fish-timing', 'lane-inventory', 'fast-tests',
  ]);
  assert.deepEqual(ids.slice(ids.indexOf('fast-tests')), ['fast-tests', 'code-tests', 'manual-boundary']);
});

test('manual boundary text is lane-specific and never claims the unrun suite', () => {
  const run = steps['manual-boundary'].run;
  assert.match(run, /case "\$\{CI_SUITE\}" in/);
  assert.match(run, /This release lane \(main\) ran the full code inventory/);
  assert.match(run, /This develop integration lane ran the selected fast suite only/);
  assert.match(run, /Deferred entries run on the release lane/);
  assert.match(run, /Required code suite was not selected/);
  assert.match(run, /Operator-local configuration pairing remains a separate check/);
  assert.doesNotMatch(run, /All 16 native[\s\S]{0,200}This develop integration lane/);
});

test('report preserves failure, skipped and cancelled outcomes and cannot certify missing checks', () => {
  const summary = renderSummary({ GITHUB_EVENT_NAME: 'pull_request', GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2', CI_HEAD_SHA: 'head', CI_BASE_SHA: 'base', GITHUB_SHA: 'merge', CI_JOB_STATUS: 'failure', CI_SUITE: 'full' }, {
    checkout: { outcome: 'success' }, 'fish-provision': { outcome: 'failure', conclusion: 'success' },
    'fish-syntax': { outcome: 'skipped' }, 'fish-timing': { outcome: 'cancelled' },
  }, 'checkout');
  assert.match(summary, /Head SHA: head; base SHA: base/);
  assert.match(summary, /merge; checked-out SHA: checkout/);
  assert.match(summary, /attempt: 2/);
  assert.match(summary, /Required code suite for this event: release \(full code inventory\)/);
  assert.match(summary, /Pinned fish provisioning \| Infrastructure \| failure/);
  assert.match(summary, /Actual fish syntax \| Source\/completions \| skipped/);
  assert.match(summary, /Actual fish timing \| Source\/completions \| cancelled/);
  assert.match(summary, /Full code inventory \(release lane\) \| Source \| unverified/);
  assert.match(summary, /Fast code tests \(develop integration lane\) \| Source \| unverified/);
  assert.match(summary, /not full local.*human-UAT qualification/);
  const hostile = renderSummary({ CI_HEAD_SHA: 'head\n| injected | `code`' }, {}, 'sha');
  assert.doesNotMatch(hostile, /\n\| injected|`code`/);
  assert.match(hostile, /Required code suite for this event: unverified/);
});

test('an unselected lane or an early failure does not verify the unrun suite', () => {
  const develop = renderSummary({ CI_JOB_STATUS: 'success', CI_SUITE: 'fast' }, {
    'fast-tests': { outcome: 'success' }, 'code-tests': { outcome: 'skipped' }, 'lane-inventory': { outcome: 'success' },
  }, 'checkout');
  assert.match(develop, /Required code suite for this event: develop integration \(selected fast suite\)/);
  assert.match(develop, /Full code inventory \(release lane\) \| Source \| skipped/);
  assert.doesNotMatch(develop, /Full code inventory \(release lane\) \| Source \| success/);
  assert.match(develop, /never as a pass/);
  for (const outcome of ['unverified', 'skipped']) {
    const summary = renderSummary({ CI_JOB_STATUS: 'failure', CI_SUITE: 'fast' }, {
      'pairing-fixtures': { outcome: 'success' }, 'fish-timing': { outcome: 'failure' },
      ...(outcome === 'skipped' ? { 'fast-tests': { outcome } } : {}),
    }, 'checkout');
    assert.match(summary, /Job state before summary: failure/);
    assert.match(summary, /\| Actual fish timing \| Source\/completions \| failure \|/);
    assert.ok(summary.includes(`| Fast code tests (develop integration lane) | Source | ${outcome} |`));
    assert.doesNotMatch(summary, /\| Fast code tests \(develop integration lane\) \| Source \| success \|/);
  }
});

test('dashboard NixOS contracts run only in the release/manual packaging lane', () => {
  const packaging = load(read('.github/workflows/nix-build.yml'));
  assert.deepEqual(Object.keys(packaging.on).sort(), ['push', 'workflow_dispatch']);
  assert.deepEqual(packaging.on.push.branches, ['main']);
  assert.ok(packaging.on.push.paths.includes('nix/ppa-session-dashboard*.nix'));
  const run = packaging.jobs['nix-build'].steps.map(step => step.run).filter(Boolean).join('\n');
  assert.match(run, /nix eval .*checks\.aarch64-linux\.ppa-session-dashboard-module\.drvPath/);
  assert.match(run, /nix build .*checks\.x86_64-linux\.ppa-session-dashboard-module/);
  assert.match(run, /nix build .*checks\.x86_64-linux\.pa-server-module/);
  assert.doesNotMatch(run, /nixos-rebuild|systemctl|run-.*-vm/);
  assert.doesNotMatch(read('.github/workflows/ci.yml'), /ppa-session-dashboard-module|nixos-rebuild/);
});

test('metadata-only version bump does not cache an unpopulated pnpm store', () => {
  const bump = load(read('.github/workflows/version-bump.yml'));
  const bumpSteps = bump.jobs['bump-patch'].steps;
  const node = bumpSteps.find(step => step.uses === 'actions/setup-node@v4');
  assert.equal(node.with['node-version'], '22');
  assert.equal(node.with.cache, undefined, 'cold runners have no dependency store to save after a metadata-only bump');
  assert.equal(node.with['cache-dependency-path'], undefined);
  assert.equal(bumpSteps.some(step => step.uses?.startsWith('actions/cache@')), false);
  assert.equal(bumpSteps.find(step => step.name === 'Bump patch version').run, 'corepack pnpm run bump:ci-patch');
  for (const step of bumpSteps) assert.equal(step['continue-on-error'], undefined, 'do not hide post-job failures');
});

test('version bump keeps merged-develop admission, serialization and exact rerun guards', () => {
  const bump = load(read('.github/workflows/version-bump.yml'));
  assert.deepEqual(bump.on, { pull_request: { types: ['closed'], branches: ['develop'] } });
  assert.equal(bump.jobs['bump-patch'].if, 'github.event.pull_request.merged == true');
  assert.deepEqual(bump.jobs['bump-patch'].concurrency, { group: 'version-bump-develop', 'cancel-in-progress': false });
  const bumpSteps = bump.jobs['bump-patch'].steps;
  const guard = bumpSteps.find(step => step.id === 'rerun-guard');
  assert.equal(guard.env.PR_NUMBER, '${{ github.event.pull_request.number }}');
  assert.equal(guard.env.MERGE_SHA, '${{ github.event.pull_request.merge_commit_sha }}');
  assert.match(guard.run, /Version-Bump-Source: PR #\$\{PR_NUMBER\} \$\{MERGE_SHA\}/);
  assert.match(guard.run, /git log --fixed-strings/);
  for (const step of bumpSteps.filter(step => /Bump patch version|Commit and push/.test(step.name))) assert.equal(step.if, "steps.rerun-guard.outputs.should-bump == 'true'");
  const push = bumpSteps.find(step => step.name === 'Commit and push version bump');
  assert.match(push.run, /git add package.json packages\/pa-core\/package.json packages\/opencode-pa\/package.json packages\/pi-pa\/package.json\n/);
  assert.doesNotMatch(push.run, /git tag|--tags|flake.nix|pnpm-lock.yaml/);
});
