// Source-build smoke. Run in a disposable network/PID namespace with the
// worktree read-only and a fresh /tmp, HOME and PA configuration.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import { pathToFileURL } from 'node:url';
import { closeDb, getDb, readDashboardProjects, readDashboardTicketIdentity,
  readProjectDashboardObjectives, readProjectDashboardTicket, readProjectDashboardTickets } from '../../packages/pa-core/dist/index.js';
import { branchDetailsReader } from '../../packages/pi-pa/dist/project-dashboard-branch-details.js';
import { readProjectDashboardSessions } from '../../packages/pi-pa/dist/project-dashboard-sessions.js';
import { worktreesReader } from '../../packages/pi-pa/dist/project-dashboard-worktrees.js';
import { captureSessions } from '../../packages/pi-pa/dist/session-capture.js';
import { startSessionDashboard } from '../../packages/pi-pa/dist/session-dashboard-server.js';

const [chrome, driver] = process.argv.slice(2);
assert.ok(chrome?.startsWith('/nix/store/') && driver?.startsWith('/nix/store/'));
assert.equal(readFileSync('/proc/1/comm', 'utf8').trim(), 'bwrap');
assert.equal(process.env.PA_DEPLOYMENT_ID, undefined);
assert.equal(process.env.TZ, 'UTC');
assert.equal(process.env.HOME, '/tmp/fixture-home');
assert.equal(process.env.PA_PLATFORM_CONFIG, '/tmp/fixture-config');
assert.equal(process.env.PA_REGISTRY_DB, '/tmp/fixture-registry.db');
const { chromium } = await import(pathToFileURL(driver));
const now = '2026-12-08T20:15:00.000Z', clock = Date.parse(now);
const root = mkdtempSync('/tmp/pap399-'), gitRoot = join(root, 'widget'), ticketDir = join(root, 'tickets');
for (const dir of [gitRoot, ticketDir, process.env.HOME, process.env.PA_PLATFORM_CONFIG]) mkdirSync(dir);
const write = (file, body) => writeFileSync(file, body, { flag: 'wx' });
const json = (file, body) => write(file, JSON.stringify(body));
const git = (...args) => execFileSync('git', args, { cwd: gitRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_DATE: now, GIT_COMMITTER_DATE: now } }).trim();
const project = 'widget-lab', id = 'DEMO-1', branch = 'feature/abcdefghijklmnopqrstuvwxyzabcdef';
const marker = '<b>restricted note</b>', path = '.env';
const commit = subject => { git('add', '--all'); git('commit', '-qm', subject); return git('rev-parse', 'HEAD'); };
git('init', '-b', 'develop'); git('config', 'user.name', 'Fixture Author'); git('config', 'user.email', 'fixture@example.invalid');
write(join(gitRoot, 'base.txt'), 'Common fixture\n'); commit('Common fixture');
git('switch', '-c', branch);
write(join(gitRoot, path), marker + '\n'); write(join(gitRoot, 'binary.bin'), Buffer.from([0, 1]));
const sha = commit('Show ' + marker);
assert.equal(Date.parse(git('log', '-1', '--format=%aI')), clock, git('log', '-1', '--format=%aI'));
writeFileSync(join(gitRoot, path), 'Unstaged fixture edit\n');
const gitState = () => [git('show-ref'), readFileSync(join(gitRoot, '.git/index')), readFileSync(join(gitRoot, path))];
const before = gitState();
const repos = { [project]: { path: gitRoot, developBranch: 'develop' }, 'blocked-lab': { path: join(root, 'blocked') } };
write(join(process.env.PA_PLATFORM_CONFIG, 'sensitive-patterns.yaml'), "contents: ['restricted note', 'blocked-lab']\n");
json(join(ticketDir, id + '.json'), { id, project, status: 'implementing', title: marker, createdAt: '2026-12-07T20:15:00Z', updatedAt: now,
  description: marker + '\nhttps://fixture.example.invalid', blockedBy: ['DEMO-2'], doc_refs: [{ path: '/fixture/private-locator', addedAt: now }],
  linkedBranches: [{ repo: project, branch, state: 'materialized', headSha: sha }] });
json(join(ticketDir, 'DEMO-2.json'), { id: 'DEMO-2', project, status: 'idea', title: 'Fixture blocker' });
const poolPath = join(root, 'treehouse-state.json'), slot = 'slot-abcdefghijklmnopqrstuvwxyzabcdef';
json(poolPath, { version: 4, worktrees: [{ name: slot, path: join(root, 'slot'), leased: true, lease_holder: `pa:${project}:${id}`,
  lease_id: 'a'.repeat(32), leased_at: now }] });
const pool = Buffer.from(JSON.stringify({ schema: 'ppa-treehouse-dashboard/v1', presence: 'present', base: 'develop', baseOrigin: 'configured', maxTrees: 2,
  rows: [{ name: slot, branch, status: 'leased' }], statePath: poolPath, stateSha256: createHash('sha256').update(readFileSync(poolPath)).digest('hex') }));
const deployments = ['d-000001', 'd-000002'];
const insert = getDb().prepare("INSERT INTO deployments (deployment_id, team, runtime, binary, objective) VALUES (?, 'fixture', 'pi', 'ppa', ?)");
insert.run(deployments[0], marker + ' first'); insert.run(deployments[1], marker + ' second'); closeDb();
const fingerprint = pid => ({ pid, startTimeTicks: '20000', bootId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
const host = { clock: () => clock, repositories: () => repos,
  candidates: () => ({ complete: true, candidates: deployments.map((deploymentId, i) => ({ deploymentId, repositoryRoot: gitRoot,
    startedAt: now, ticket: id, team: 'fixture', mode: 'analyze', candidatePid: 42 + i, registryStatus: 'running' })) }),
  anchor: id => fingerprint(41 + Number(id.at(-1))),
  process: pid => ({ kind: 'present', fingerprint: fingerprint(pid), parentPid: 0, state: 'S', jobControl: { group: pid, foregroundGroup: pid, tty: 1, session: pid } }) };
const endpoint = { name: 'fixture', socketPath: '/tmp/simulated-topology-socket', identity: 'fixture' };
const topology = { roster: async () => ({ endpoints: [endpoint], complete: true, reasons: [] }),
  snapshot: async () => [1, 2].map(i => ({ paneId: `pane-${i}`, terminalId: `term-${i}`, workspaceId: 'workspace-1', workspaceLabel: 'Fixture workspace',
    tabId: 'tab-1', tabLabel: 'Fixture tab', reportedAgent: { label: 'ppa-pi', activity: 'idle', focused: false } })),
  foreground: async (_endpoint, pane) => [41 + Number(pane.at(-1))] };
const timing = () => ({ bootId: fingerprint(42).bootId, ticksPerSecond: 100n, uptimeCentiseconds: 470_000n, compatibleProcess: () => true });
mock.timers.enable({ apis: ['Date'], now: clock });
let mode = 'ready', worktreeReads = 0;
const witnesses = [], branchEntries = [];
const observe = (p, t) => readDashboardTicketIdentity(p, t, ticketDir);
const ticket = (p, t) => readProjectDashboardTicket(p, t, ticketDir);
const ticketRevision = readProjectDashboardTickets(ticketDir);
const compare = branchDetailsReader({ repositories: () => repos, ticket, ticketIdentity: observe });
const server = await startSessionDashboard({ port: 0, capture: filters => captureSessions(filters, host, topology),
  projectReaders: { projects: () => readDashboardProjects(() => repos), ticket, tickets: () => ticketRevision, sessions: async current => {
    if (mode === 'offline') return { state: 'unavailable', capture: { startedAt: now, endedAt: now }, reasons: ['fixture-offline'] };
    const result = await readProjectDashboardSessions(host, topology, timing, { current, objectives: ids => {
      witnesses.push(ids); if (mode === 'no-metadata') throw new Error('fixture metadata unavailable');
      return readProjectDashboardObjectives(ids);
    } });
    if (mode === 'invalid-time' && result.data) {
      for (const [i, invalid] of ['2026-12-08T20:15:00', '2026-02-30T20:15:00Z'].entries()) result.data.rows[i].activity.observedAt = invalid;
    }
    return result;
  } },
  worktrees: worktreesReader({ repositories: () => repos, provider: async () => { worktreeReads++; return pool; }, ticketIdentity: observe }),
  branchDetails: (selection, current) => { if (!selection.read) branchEntries.push(selection.ticket ?? 'worktrees'); return compare(selection, current); },
});
const url = `http://127.0.0.1:${server.address().port}`;
const api = (route, options = {}) => fetch(url + route, { headers: { 'X-PPA-Sessions': '1' }, ...options });
let browser;
try {
  const old = await api('/sessions-legacy', { redirect: 'manual' });
  assert.equal(old.status, 302); assert.equal(old.headers.get('location'), '/projects');
  for (const route of ['/sessions-legacy?repo=widget-lab', '/dashboard.js', '/dashboard.css']) assert.equal((await api(route)).status, 404);
  assert.equal(witnesses.length + worktreeReads + branchEntries.length, 0);
  assert.equal((await api(`/v2/project-ticket?project=blocked-lab&ticket=${id}`)).status, 503);
  assert.equal((await api('/v2/project-sessions', { headers: { Origin: 'https://fixture.example.invalid' } })).status, 403);
  assert.equal(witnesses.length, 0);
  const v1 = await (await api('/v1/dashboard')).json();
  assert.deepEqual(v1.inventory, await (await api('/v1/sessions')).json());
  assert.ok(deployments.every(id => v1.objectives.byDeployment[id].state === 'withheld'));
  assert.doesNotMatch(JSON.stringify(v1), /restricted note/);
  browser = await chromium.launch({ executablePath: chrome, chromiumSandbox: true, timeout: 10000 });
  const payloads = [];
  const comparison = await compare({ project, branch }, () => true);
  assert.equal(comparison.data.commits[0].date, now, `Git author date: ${git('log', '-1', '--format=%aI')}`);
  for (const [zone, local] of [['Asia/Bangkok', /12\/9\/2026.*3:15:00\s*AM.*GMT\+7/], ['Etc/GMT+8', /12\/8\/2026.*12:15:00\s*PM.*GMT-8/]]) {
    const context = await browser.newContext({ timezoneId: zone, locale: 'en-US' });
    const page = await context.newPage(); page.setDefaultTimeout(7000);
    await page.clock.setFixedTime(clock + 120_000);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    const capture = page.waitForResponse(response => response.url() === url + '/v2/project-sessions');
    await page.goto(url + '/sessions-legacy');
    assert.equal(new URL(page.url()).pathname, '/projects');
    payloads.push(await (await capture).text());
    await page.getByText(`${id} · ${marker}`).waitFor();
    assert.match(await page.locator('#status').innerText(), local);
    assert.match(await page.locator('#status').innerText(), /stale \(2m old\)/);
    assert.equal(await page.locator('a[href="/sessions-legacy"]').count(), 0);
    const go = fragment => page.goto(url + '/projects#/' + project + '/' + fragment);
    await go('sessions');
    for (const [i, label] of ['first', 'second'].entries()) {
      const row = page.locator('article').filter({ hasText: deployments[i] });
      await row.getByText(`Objective: ${marker} ${label}`, { exact: true }).waitFor();
      await row.locator('summary').click();
      assert.match(await row.getByText('Activity observed:').innerText(), local);
      assert.equal(await row.locator('b').count(), 0);
      assert.match(await row.innerText(), /1h 15m alive/);
    }
    assert.match(await page.getByText('Recorded objectives observed').innerText(), local);
    await go('worktrees');
    const branchLink = page.locator('[data-worktree-branch]'); await branchLink.waitFor();
    assert.match(await page.locator('.worktree-table').innerText(), new RegExp(slot));
    assert.match(await page.getByText('Stale: previous observation', { exact: false }).innerText(), local);
    await branchLink.click();
    const dialog = page.locator('dialog[open]');
    await dialog.locator('.branch-counts').waitFor();
    assert.equal(await dialog.locator('.branch-counts').innerText(), '1 ahead · 0 behind');
    assert.match(await dialog.getByText('Complete sample', { exact: false }).innerText(), local);
    await dialog.getByRole('button', { name: 'Added .env', exact: true }).click();
    const patch = dialog.getByRole('region', { name: 'Committed diff for .env' });
    await patch.getByText(marker, { exact: true }).waitFor();
    assert.equal(await patch.locator('b').count(), 0);
    assert.doesNotMatch(await patch.innerText(), /Unstaged fixture edit/);
    await dialog.locator('.branch-touches').getByRole('button', { name: /Show/ }).click();
    assert.match(await dialog.locator('.branch-commit-meta').innerText(), local);
    await dialog.getByRole('button', { name: 'Added binary.bin' }).click();
    await dialog.getByText('Binary file. No text diff.').waitFor();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await go('tickets');
    const card = page.locator(`[data-ticket="${id}"]`); await card.waitFor();
    assert.match(await card.locator('..').innerText(), /Age: 1 day/);
    await card.click(); await dialog.getByText('Age since creation').waitFor();
    assert.match(await dialog.locator('.ticket-observed').innerText(), local);
    assert.equal(await dialog.locator('b, a[href="https://fixture.example.invalid"]').count(), 0);
    assert.doesNotMatch(await dialog.innerText(), /private-locator/);
    await dialog.getByRole('tab', { name: 'Branch Details' }).click();
    await dialog.getByRole('button', { name: 'Added .env', exact: true }).click(); await patch.getByText(marker, { exact: true }).waitFor();
    await context.close(); assert.deepEqual(errors, []);
  }
  assert.equal(payloads[0], payloads[1], 'identical machine session bytes in both browser timezones');
  assert.ok(payloads[0].includes(now));
  assert.deepEqual(branchEntries, ['worktrees', id, 'worktrees', id]);
  assert.ok(witnesses.length >= 2 && witnesses.every(ids => JSON.stringify(ids) === JSON.stringify(deployments)));
  const page = await browser.newPage(); page.setDefaultTimeout(7000);
  await page.goto(url + '/projects#/' + project + '/sessions');
  await page.getByText(`Objective: ${marker} first`, { exact: true }).waitFor();
  mode = 'offline'; await page.locator('#refresh').click();
  await page.getByText('Objective previews are not shown for historical sessions.').waitFor();
  assert.equal(await page.getByText(`Objective: ${marker} first`, { exact: true }).count(), 0);
  mode = 'no-metadata'; await page.locator('#refresh').click();
  await page.getByText('Recorded objectives are unavailable; session observations are still shown.').waitFor();
  assert.equal(await page.locator('.session-grid article').count(), 2);
  mode = 'invalid-time'; await page.locator('#refresh').click();
  await page.getByText('Recorded objectives observed').waitFor();
  for (const row of await page.locator('.session-grid article').all()) {
    await row.locator('summary').click(); await row.getByText('Activity observed: Time unknown').waitFor();
  }
  assert.deepEqual(gitState(), before);
  console.log(JSON.stringify({ browser: browser.version(), serviceZone: 'UTC', browserZones: ['Asia/Bangkok', 'Etc/GMT+8'],
    fixedInstant: now, payloadsIdentical: true, branchEntries, verifiedObjectiveReads: witnesses.length, sourceFixture: 'PAP-399' }));
} finally {
  await browser?.close(); server.close(); mock.timers.reset();
}
