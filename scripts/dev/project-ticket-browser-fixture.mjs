// Run in a disposable network/PID namespace with the worktree mounted read-only.
// Uses the same built listener/readers seam as project-dashboard-browser-fixture.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readDashboardProjects, readDashboardTicket, readDashboardTickets } from '../../packages/pa-core/dist/index.js';
import { startSessionDashboard } from '../../packages/pi-pa/dist/session-dashboard-server.js';

const [chrome, driver] = process.argv.slice(2);
assert.ok(chrome?.startsWith('/nix/store/') && driver?.startsWith('/nix/store/'));
assert.equal(process.env.HOME, '/tmp/fixture-home');
assert.equal(process.env.PA_DEPLOYMENT_ID, undefined);
assert.equal(readFileSync('/proc/1/comm', 'utf8').trim(), 'bwrap');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const mockup = readFileSync('/fixture/mockup.html'), reference = readFileSync('/fixture/reference.png');
assert.equal(digest(mockup), '80575c965a2d88891df8ada46b073969fc78ca282a483bc7b847755c25dfa3f4');
assert.equal(digest(reference), '9218c6ec17b426b99d91ea816e588851785f496d626cf001d8ea1d301179491c');
const { chromium } = await import(pathToFileURL(driver));
const dir = mkdtempSync('/tmp/ticket-browser-');
const now = '2024-03-11T07:00:00.000Z';
const clock = { startedAt: now, endedAt: now };
const ageDates = ['2024-03-10T00:00:01-07:00', '2024-03-10T00:00:00-07:00', '2024-03-09T07:00:00Z', undefined, '2024-03-11T07:00:01Z'];
const put = (id, fields, flag = 'wx') => writeFileSync(join(dir, id + '.json'), JSON.stringify({ id, ...fields }), { flag });
for (let i = 1; i <= 34; i++) {
  put('DEMO-' + i, { project: 'widget-lab', status: 'pending-implementation', title: 'Active fixture ticket ' + i,
    createdAt: i < 6 ? ageDates[i - 1] : ageDates[2] });
  put('DONE-' + i, { project: 'widget-lab', status: 'done', title: 'Completed fixture ticket ' + i, createdAt: ageDates[1],
    resolvedAt: now, summary: 'Review movement references across tables.\nValidate the observed labels.',
    description: 'Read the published notes and compare the fixture values. '.repeat(16),
    assignee: 'Mira', priority: 'medium', type: 'feature', estimate: 'M', blockedBy: ['DEMO-2', 'DEMO-99'],
    doc_refs: [{ title: 'Layout notes', path: '/private/reference', type: 'attachment', addedAt: now }],
    comments: [{ author: 'Mira', content: 'Safe notes\nfollow up next week.', timestamp: now }],
    linkedBranches: [{ repo: 'widget-lab', branch: 'feature/ticket-layout', state: 'materialized' }],
    subTickets: [{ id: 'DONE-' + i + '-ST-1', status: 'open', title: 'Verify screen reader labels' }] });
}
put('DEMO-99', { status: 'idea', project: 'other-lab', title: 'Foreign fixture title' });
let sessionMode = 'complete', boardClock = clock;
const candidate = await startSessionDashboard({ port: 0, projectReaders: {
  projects: () => readDashboardProjects(() => ({ 'widget-lab': { path: '/fixture/widget' }, 'other-lab': { path: '/fixture/other' } })),
  tickets: () => ({ ...readDashboardTickets(dir), capture: boardClock }),
  ticket: (project, id) => {
    const read = readDashboardTicket(project, id, dir);
    return read.state === 'available' ? { ...read, observedAt: now } : read;
  },
  sessions: async () => sessionMode === 'unavailable' ? { state: 'unavailable', capture: clock, reasons: ['fixture-source-unavailable'] } : {
    state: sessionMode, capture: clock, ...(sessionMode === 'partial' && { reasons: ['fixture-source-incomplete'] }),
    data: { countsComplete: sessionMode === 'complete', rows: [
      { project: 'widget-lab', ticket: 'DONE-33' }, { project: 'other-lab', ticket: 'DONE-33' }, { project: 'widget-lab', ticket: 'DEMO-1' },
    ] },
  },
} });
const baseline = createServer((_req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(mockup); });
await new Promise(resolve => baseline.listen(0, '127.0.0.1', resolve));
const url = server => `http://127.0.0.1:${server.address().port}/`;
const boardUrl = url(candidate) + '#/widget-lab/tickets';
let browser;
const observations = [];
try {
  browser = await chromium.launch({ executablePath: chrome, chromiumSandbox: true, timeout: 10000 });
  for (const width of [1440, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage(), baselinePage = await context.newPage();
    await baselinePage.goto(url(baseline) + '#pap-386');
    const mockDetail = baselinePage.locator('#pap-386');
    await mockDetail.waitFor();
    const mockText = await mockDetail.textContent();
    for (const heading of ['Summary', 'Description', 'Details', 'Age since creation', 'Development']) assert.ok(mockText.includes(heading), heading);
    const mockShot = digest(await baselinePage.screenshot());
    await baselinePage.close();
    sessionMode = 'complete'; boardClock = clock;
    await page.goto(boardUrl);
    const card = id => page.locator('[data-ticket="' + id + '"]');
    const detail = page.locator('dialog[open]');
    const active = page.getByRole('region', { name: 'Active PA ticket stages' });
    await card('DEMO-1').waitFor();
    for (const [i, text] of ['0 days', '1 day', '2 days', 'Unknown', 'Unknown'].entries()) {
      assert.match(await card('DEMO-' + (i + 1)).locator('..').innerText(), new RegExp('Age: ' + text));
    }
    assert.match(await active.innerText(), /Pending implementation\s+34/);
    const lanePositions = await active.locator('[data-stage]').evaluateAll(lanes => lanes.map(lane => Math.round(lane.getBoundingClientRect().left)));
    assert.equal(new Set(lanePositions).size, width > 700 ? 6 : 1);
    await page.getByRole('button', { name: 'Next active tickets' }).click();
    await card('DEMO-33').waitFor();
    await card('DEMO-33').click();
    await detail.getByText('Age since creation').waitFor();
    assert.match(await detail.locator('.ticket-facts').innerText(), /Age since creation\s+2 days/);
    await page.goBack();
    await page.getByText('Restored board · checking').waitFor({ state: 'hidden' });
    assert.equal(await card('DEMO-33').evaluate(a => document.activeElement === a), true);
    await page.getByText('Closed stages · Done, Rejected, Cancelled', { exact: true }).click();
    await page.getByRole('button', { name: 'Next closed tickets' }).click();
    await card('DONE-33').scrollIntoViewIfNeeded();
    assert.match(await card('DONE-33').locator('..').innerText(), /Age: 1 day/);
    await card('DONE-33').focus();
    const before = await page.evaluate(() => scrollY);
    await page.keyboard.press('Enter');
    assert.equal(page.url(), boardUrl + '/DONE-33');
    await detail.getByText('Age since creation').waitFor();
    const text = await detail.innerText();
    for (const heading of ['Native stage', 'Summary', 'Description', 'Blockers and subtickets', 'Attachments', 'Comments', 'Details', 'Development', 'Associated session evidence']) assert.ok(text.includes(heading), heading);
    assert.match(text, /Age since creation\s+1 day/);
    assert.match(text, /1 verified-open session ·/);
    assert.doesNotMatch(text, /private\/reference|Foreign fixture title/);
    const candidateShot = digest(await page.screenshot());
    const geometry = await detail.evaluate(dialog => {
      const rect = name => { const r = dialog.querySelector(name).getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width }; };
      return { width: innerWidth, client: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth,
        story: rect('.ticket-story'), details: rect('.ticket-details'), docs: rect('.ticket-attachments'), dev: rect('.ticket-development'),
        dialog: dialog.getBoundingClientRect().width, body: dialog.querySelector('.ticket-detail-body').scrollWidth };
    });
    assert.equal(geometry.scroll, geometry.client);
    assert.ok(geometry.body <= geometry.dialog);
    if (width > 700) {
      assert.ok(geometry.details.x > geometry.story.x + geometry.story.w && geometry.dev.x > geometry.docs.x + geometry.docs.w);
    } else {
      assert.equal(geometry.details.x, geometry.story.x);
      assert.ok(geometry.details.y > geometry.story.y && geometry.docs.y > geometry.details.y);
    }
    const close = detail.getByRole('button', { name: 'Close', exact: true });
    await close.focus();
    await page.keyboard.press('Shift+Tab');
    assert.equal(await detail.getByText('Show more text').evaluate(a => document.activeElement === a), true);
    await page.keyboard.press('Tab');
    assert.equal(await close.evaluate(a => document.activeElement === a), true);
    await page.locator('#refresh').evaluate(a => a.focus());
    assert.equal(await close.evaluate(a => document.activeElement === a), true);
    await page.keyboard.press('Escape');
    await detail.waitFor({ state: 'hidden' });
    assert.equal(page.url(), boardUrl);
    assert.equal(await card('DONE-33').evaluate(a => document.activeElement === a), true);
    const returned = await page.evaluate(() => scrollY);
    assert.ok(Math.abs(returned - before) <= 2, `${width}: scrollY ${before} → ${returned}`);
    assert.equal(await card('DEMO-33').count(), 1);
    await page.goForward();
    await detail.getByText('Age since creation').waitFor();
    await close.click();
    await detail.waitFor({ state: 'hidden' });
    assert.equal(page.url(), boardUrl);
    const share = await card('DONE-33').evaluate(a => {
      const event = new MouseEvent('click', { button: 0, ctrlKey: true, cancelable: true });
      return { allowed: a.dispatchEvent(event), href: a.href };
    });
    assert.equal(share.allowed, true);
    const pasted = await context.newPage();
    await pasted.goto(share.href);
    await pasted.getByText('Age since creation').waitFor();
    assert.equal(await pasted.locator('dialog[open]').count(), 0);
    assert.equal(pasted.url(), boardUrl + '/DONE-33');
    assert.equal(page.url(), boardUrl);
    const standaloneShot = digest(await pasted.screenshot());
    await pasted.close();
    await card('DONE-33').click();
    await detail.getByText('Age since creation').waitFor();
    const other = await context.newPage();
    boardClock = { startedAt: '2024-03-12T07:00:00.000Z', endedAt: '2024-03-12T07:00:00.000Z' };
    await other.goto(boardUrl);
    assert.match(await other.locator('[data-ticket="DEMO-1"]').locator('..').innerText(), /Age: 1 day/);
    await page.goBack();
    await page.getByText('Restored historical board', { exact: false }).waitFor();
    assert.match(await card('DONE-33').locator('..').innerText(), /Age: 1 day/);
    assert.equal(await card('DEMO-33').count(), 1);
    assert.equal(await page.getByRole('button', { name: 'Previous active tickets' }).isDisabled(), true);
    await page.goForward();
    await detail.getByText('Age since creation').waitFor();
    assert.match(await detail.locator('.ticket-facts').innerText(), /Age since creation\s+1 day/);
    await page.reload();
    await page.getByText('Age since creation').waitFor();
    assert.equal(await detail.count(), 0);
    await page.goBack();
    await page.getByText('The previous board position is no longer available.', { exact: false }).waitFor();
    await card('DEMO-1').waitFor();
    observations.push({ width, geometry, lanePositions, origin: 'DONE-33', activePage: 2, closedPage: 2, scrollY: before,
      clock, ages: ['0 days', '1 day', '2 days', 'Unknown', 'Unknown'], mockShot, candidateShot, standaloneShot });
    await context.close();
  }
  const context = await browser.newContext();
  const page = await context.newPage();
  sessionMode = 'partial';
  writeFileSync(join(dir, 'DEMO-77.json'), 'temporary unreadable fixture', { flag: 'wx' });
  await page.goto(boardUrl);
  await page.getByText('34 observed · partial').waitFor();
  assert.match(await page.locator('main').innerText(), /total unknown/);
  // The exact detail route does not depend on a board revision or its coverage.
  put('LATE-1', { status: 'idea', project: 'widget-lab', title: 'Late exact fixture', description: 'Safe prefix '.repeat(120) + '/private/ending' });
  const exact = await context.newPage();
  await exact.goto(boardUrl + '/LATE-1');
  await exact.getByText('Withheld by screening').waitFor();
  assert.match(await exact.locator('[data-associated]').innerText(), /Unknown.*partial/);
  await exact.goto(boardUrl + '/DONE-33');
  await exact.getByText('Age since creation').waitFor();
  assert.match(await exact.locator('[data-associated]').innerText(), /1 verified-open session.*partial/);
  sessionMode = 'unavailable';
  const failedSessions = await context.newPage();
  await failedSessions.goto(boardUrl + '/DONE-33');
  await failedSessions.getByText('Unknown · no session observation available').waitFor();
  await failedSessions.getByText('Layout notes').waitFor();
  await exact.goto(boardUrl + '/DEMO-99');
  await exact.getByText('Ticket not found in this project.').waitFor();
  assert.doesNotMatch(await exact.locator('main').innerText(), /Foreign fixture title|Layout notes/);

  // Delay delivery of a real successful listener response, then navigate to an
  // exact unreadable target. Never paint the earlier ticket on the new route.
  let release, requested;
  const gate = new Promise(resolve => { release = resolve; });
  const inFlight = new Promise(resolve => { requested = resolve; });
  await exact.route('**/v2/project-ticket?*ticket=DONE-33', async route => {
    const response = await route.fetch(); requested(); await gate; await route.fulfill({ response });
  });
  await exact.goto(boardUrl + '/DONE-33');
  await inFlight;
  await exact.goto(boardUrl + '/DEMO-77');
  try {
    await exact.getByText('Loading ticket…').waitFor();
    assert.doesNotMatch(await exact.locator('main').innerText(), /Layout notes|Completed fixture ticket/);
  } finally { release(); }
  await exact.getByText('Ticket unavailable.', { exact: false }).waitFor();
  assert.doesNotMatch(await exact.locator('main').innerText(), /Layout notes|Completed fixture ticket/);
  put('DEMO-77', { status: 'idea', project: 'widget-lab', title: 'Recovered exact fixture' }, 'w');
  await exact.getByRole('button', { name: 'Retry ticket' }).click();
  await exact.getByRole('heading', { name: /Recovered exact fixture/ }).waitFor();
  console.log(JSON.stringify({ observations, reference: digest(reference), mockup: digest(mockup),
    checked: ['mouse and keyboard', 'Back and Forward, Close and Escape', 'focus, inert background and scroll', 'modified click and standalone',
      'historical and lost origins', 'partial counts and independent sessions', 'wrong scope, unavailable, stale result and exact retry'] }));
} finally {
  await browser?.close();
  candidate.close(); baseline.close();
}
