// Run the built local dashboard with disposable Git/ticket data and a synthetic
// Treehouse provider projection. Arguments: absolute Chrome and approved diff-review mockup HTML paths.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readDashboardProjects, readDashboardTicket, readDashboardTicketIdentity, readDashboardTickets } from '../../packages/pa-core/dist/index.js';
import { branchDetailsReader } from '../../packages/pi-pa/dist/project-dashboard-branch-details.js';
import { worktreesReader } from '../../packages/pi-pa/dist/project-dashboard-worktrees.js';
import { startSessionDashboard } from '../../packages/pi-pa/dist/session-dashboard-server.js';

const [chrome, mockupPath] = process.argv.slice(2);
assert.ok([chrome, mockupPath].every(path => path && isAbsolute(path)));
const digest = data => createHash('sha256').update(data).digest('hex');
const mockup = readFileSync(mockupPath);
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pap393-browser-')));
const home = join(dir, 'home'), root = join(dir, 'repo'), store = join(dir, 'tickets'), profile = join(dir, 'chrome');
const env = { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const project = 'widget-lab', branch = 'feature/EX-42-export', other = 'feature/alternate', ticket = 'EX-42';
const capture = { startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', stdio: ['ignore','pipe','pipe'], timeout: 10000 }).trim();
const addr = server => `http://127.0.0.1:${server.address().port}`;
async function waitFor(label, probe) {
  for (let i = 0; i < 120; i++) {
    const result = await probe(); if (result) return result;
    await delay(60);
  }
  throw new Error('Browser fixture did not settle: ' + label);
}
let ws, browser, server, reference;
try {
  for (const path of [home, root, store]) mkdirSync(path);
  const put = (path, text) => writeFileSync(join(root, path), text);
  const commit = message => { git('add', '--all'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
  git('init', '-b', 'develop'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  const middle = Array.from({length:20},(_,i)=>'Unchanged note '+(i+1)+'\n').join('');
  put('export.ts', 'return rows;\n'); put('guide.txt', 'Overview\n'+middle+'Last note\n');
  const ancestor = commit('Start export example');
  git('branch', branch); git('branch', other);
  put('base-only.ts', 'Base only\n'); git('update-ref', 'refs/remotes/origin/develop', commit('Base note'));
  git('switch', branch); put('export.ts', 'return applyFilters(rows, filters);\n// <em>Literal preview</em>\n');
  put('debug.ts', 'Temporary log\n'); const first = commit('Apply export filters');
  put('export.test.ts', 'expect(filtered).toEqual(rows);\n'); commit('Cover filtered exports');
  rmSync(join(root,'debug.ts'));
  put('guide.txt','Overview\n'+Array.from({length:280},(_,i)=>'Review line '+(i+1)+'\n').join('')+middle+'Fixture path /home/example/demo\n');
  const branchTip = commit('Remove temporary logging and document filters');
  const finalTree = git('rev-parse', `${branchTip}^{tree}`);
  const oldest = git('commit-tree', finalTree, '-p', ancestor, '-m', 'Review history step 1');
  let historyTip = oldest;
  for (let i = 2; i <= 21; i++) historyTip = git('commit-tree', finalTree, '-p', historyTip, '-m', `Review history step ${i}`);
  const historyBranch = 'feature/paged-history';
  git('update-ref', `refs/heads/${historyBranch}`, historyTip);
  put('export.ts', 'Unstaged fixture line\n');
  const ticketRead = (project, id) => readDashboardTicket(project, id, store);
  const identity = (project, id) => readDashboardTicketIdentity(project, id, store);
  const link = (name = branch, fields = {}) => ({ repo: project, branch: name, state: 'materialized', headSha: ancestor, ...fields });
  for (const [id, linkedBranches] of [[ticket, [link()]], ['EX-43', [link(), link(other)]], ['EX-44', []],
    ['EX-45', [link(branch, { state: 'planned' }), link(other, { repo: 'foreign' })]], ['EX-46', [link(historyBranch)]]]) {
    writeFileSync(join(store, id + '.json'), JSON.stringify({ id, project, status: 'implementing', title: 'Export filters',
      summary: 'Preserve filters in exports.', description: 'Summary persists across tabs.', linkedBranches, blockedBy: [] }));
  }
  const statePath = join(dir, 'treehouse-state.json');
  const state = Buffer.from(JSON.stringify({ version: 4, worktrees: [
    { name: 'Slot-04', path: join(dir, 'slot4'), leased: true, lease_id: '1'.repeat(32), lease_holder: `pa:${project}:${ticket}`, leased_at: capture.startedAt },
    { name: 'Slot-05', path: join(dir, 'slot5') }, { name: 'Slot-06', path: join(dir, 'slot6') },
  ] }));
  writeFileSync(statePath, state);
  const repositories = () => ({ [project]: { path: root, developBranch: 'develop' } });
  let providerReads = 0, branchReads = 0, patchReads = 0;
  const worktrees = worktreesReader({ repositories, ticketIdentity: identity, provider: async cwd => {
    assert.equal(cwd, root); providerReads++;
    return Buffer.from(JSON.stringify({ schema: 'ppa-treehouse-dashboard/v1', presence: 'present', maxTrees: 16, base: 'develop',
      baseOrigin: 'configured', statePath, stateSha256: digest(state), rows: [{ name: 'Slot-04', status: 'leased', branch },
        { name: 'Slot-05', status: 'available', detached: true }, { name: 'Slot-06', status: 'unknown' }] }));
  } });
  const compare = branchDetailsReader({ repositories, ticket: ticketRead, ticketIdentity: identity });
  server = await startSessionDashboard({ port: 0, worktrees, branchDetails: (query, current) => {
    if (query.read?.view === 'patch') patchReads++; else if (!query.read) branchReads++;
    return compare(query, current);
  }, projectReaders: { projects: () => readDashboardProjects(repositories), tickets: () => readDashboardTickets(store), ticket: ticketRead,
    sessions: async () => ({ state: 'unavailable', capture, reasons: ['synthetic-fixture'] }) } });
  reference = createServer((_req, response) => { response.setHeader('content-type','text/html; charset=utf-8'); response.end(mockup); });
  await new Promise(resolve => reference.listen(0, '127.0.0.1', resolve));
  browser = spawn(chrome, ['--headless', '--disable-gpu', '--disable-background-networking', '--no-first-run',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { env, detached: true, stdio: ['ignore','ignore','inherit'] });
  const debug = await waitFor('Chrome DevTools', () => {
    if (browser.exitCode !== null) throw new Error('Chrome exited before DevTools was ready');
    try { return readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { return false; }
  });
  const target = (await (await fetch(`http://127.0.0.1:${debug}/json/list`)).json()).find(x => x.type === 'page');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('DevTools socket did not open')), 7000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('DevTools socket failed')); }, { once: true });
  });
  const pending = new Map(); let seq = 0;
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq, timer = setTimeout(() => { pending.delete(id); reject(new Error('DevTools did not answer ' + method)); }, 7000);
    pending.set(id, { resolve, reject, timer }); ws.send(JSON.stringify({ id, method, params }));
  });
  ws.addEventListener('message', event => {
    const value = JSON.parse(event.data), result = pending.get(value.id);
    if (result) { clearTimeout(result.timer); pending.delete(value.id); if (value.error) result.reject(new Error(value.error.message)); else result.resolve(value.result); }
  });
  const evalIn = async expression => {
    const response = await call('Runtime.evaluate', { expression, returnByValue: true });
    if(response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || 'Browser expression failed');
    return response.result.value;
  };
  const awaitJs = (label, js) => waitFor(label, () => evalIn(js));
  const click = selector => evalIn(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const focus = selector => evalIn(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  const key = async (key, code) => {
    for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key, code: key===' '?'Space':key, windowsVirtualKeyCode: code,
      ...(key===' '&&type==='keyDown'&&{text:' ',unmodifiedText:' '}) });
  };
  const go = async (base, hash) => {
    const url = base + '/#' + hash;
    await call('Page.navigate', { url });
    await awaitJs('navigation', `location.href===${JSON.stringify(url)}&&document.readyState==='complete'`);
  };
  const open = 'dialog[open]', tab = '#ticket-tab-1', pane = '#ticket-tabpanel-1';
  const comparison = async selector => {
    try { return await awaitJs('branch comparison', `document.querySelector(${JSON.stringify(selector)})?.querySelector('[data-branch-counts]')?.textContent`); }
    catch (error) {
      const contents = await evalIn(`document.querySelector(${JSON.stringify(selector)})?.innerText`);
      throw new Error(`Comparison in ${selector} did not render: ${contents}`, { cause: error });
    }
  };
  const noOverflow = () => evalIn('document.documentElement.clientWidth===document.documentElement.scrollWidth');
  const facts = selector => evalIn(`(() => {const n=document.querySelector(${JSON.stringify(selector)});return [...n.querySelectorAll('.ticket-facts dd,[data-branch-counts],.branch-commit-select option,[data-diff-file]>summary')].map(row=>row.textContent);})()`);
  const files = () => evalIn(`Array.from(document.querySelectorAll('[data-diff-file]'),row=>row.dataset.diffFile)`);
  const chooseCommit = oid => evalIn(`(() => {const select=document.querySelector('.branch-commit-select');select.value=${JSON.stringify(oid)};select.dispatchEvent(new Event('change'));})()`);
  const pressNamed = text => evalIn(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent===${JSON.stringify(text)}).click()`);
  const screenshot = async () => digest(Buffer.from((await call('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  const shownSummary = () => awaitJs('default Ticket Summary', `document.querySelector('#ticket-tab-0')?.getAttribute('aria-selected')==='true' && !document.querySelector('#ticket-tabpanel-0').hidden && document.querySelector('#ticket-tabpanel-0').innerText.includes('Preserve filters')`);
  const sections = [];
  await call('Page.bringToFront');
  for (const width of [1440, 390]) {
    await call('Emulation.setDeviceMetricsOverride', { width, height: 850, deviceScaleFactor: 1, mobile: false });
    await go(addr(reference), '');
    await awaitJs('Approved interactive mockup', '!!document.querySelector("#commit-picker")');
    assert.match(await evalIn('document.querySelector(".fact-strip").innerText'), /3 ahead · 1 behind/);
    await click('[data-mode="commit"]');
    assert.equal(await evalIn('document.querySelectorAll(".commit-choice").length'), 3);
    assert.match(await evalIn('document.querySelector(".commit-choice").innerText'), /2d71a3e[\s\S]*\+5[\s\S]*−1/);
    const mockupImage = await screenshot();
    await go(addr(server), `/${project}/worktrees`);
    await awaitJs('named Worktrees branch', '!!document.querySelector("[data-worktree-branch]")');
    assert.equal(await evalIn('document.querySelectorAll("[data-worktree-branch]").length'), 1);
    assert.match(await evalIn('document.querySelector("tbody").innerText'), /Detached[\s\S]*Unknown/);
    const before = [providerReads, branchReads, patchReads];
    await focus('[data-worktree-branch]');
    const scroll = await evalIn('scrollY');
    await key('Enter', 13);
    assert.equal(await comparison(open), '3 ahead · 1 behind');
    const rows = await facts(open);
    assert.match(rows.join('\n'), /origin\/develop.*local origin tracking ref/);
    for (const label of ['Cover filtered exports', 'Apply export filters', 'export.ts', 'export.test.ts', 'guide.txt']) assert.ok(rows.some(x=>x.includes(label)));
    assert.doesNotMatch(rows.join('\n'), /debug\.ts/);
    assert.doesNotMatch(rows.join('\n'), /base-only|Unstaged/);
    assert.equal(await noOverflow(), true);
    assert.equal(patchReads, before[2]);
    await click('[data-diff-file="export.ts"] summary');
    await awaitJs('first committed patch', '!!document.querySelector(".branch-patch .branch-diff-row.add")');
    assert.match(await evalIn('document.querySelector(".branch-patch").textContent'), /\+return applyFilters[\s\S]*<em>Literal preview<\/em>/);
    assert.equal(await evalIn('document.querySelector(".branch-patch em")'), null);
    const worktreesImage = await screenshot();
    await pressNamed('By commit'); await awaitJs('Worktrees commit dropdown', 'document.querySelector("dialog[open] .branch-commit-picker:not([hidden]) select")?.options.length===3');
    await chooseCommit(first); await awaitJs('Worktrees commit files', '!!document.querySelector(`dialog[open] [data-diff-file="export.ts"]`)');
    assert.deepEqual(await files(), ['debug.ts','export.ts']);
    await key('Escape', 27);
    await awaitJs('Escape returns to original branch', '!document.querySelector("dialog").open && !!document.activeElement.dataset.worktreeBranch');
    assert.equal(await evalIn('scrollY'), scroll);
    const history = await call('Page.getNavigationHistory');
    await call('Page.navigateToHistoryEntry', { entryId: history.entries[history.currentIndex + 1].id });
    await comparison(open); await click('dialog header button');
    await awaitJs('Close returns to original branch', '!document.querySelector("dialog").open && !!document.activeElement.dataset.worktreeBranch');
    await focus('[data-worktree-ticket]'); await key('Enter', 13); await shownSummary();
    assert.equal(branchReads, before[1]+2);
    const summaryImage = await screenshot();
    await focus('#ticket-tab-0'); await key('ArrowRight', 39); assert.equal(await evalIn('document.activeElement.id'), 'ticket-tab-1');
    await key('Enter', 13); await comparison(pane); assert.deepEqual(await facts(pane), rows);
    assert.equal(await noOverflow(), true);
    assert.equal(await evalIn('document.querySelector(".branch-commit-picker").hidden'), true);
    const ticketImage = await screenshot();
    await click('dialog header button');
    await awaitJs('Close returns to original ticket', '!document.querySelector("dialog").open && !!document.activeElement.dataset.worktreeTicket');
    assert.equal(providerReads, before[0]);
    assert.equal(patchReads, before[2]+1);
    await go(addr(server), `/${project}/tickets`); await awaitJs('board card', '!!document.querySelector(`[data-ticket="EX-42"]`)');
    await click('[data-ticket="EX-42"]'); await shownSummary();
    await click(tab); await comparison(pane); assert.deepEqual(await facts(pane), rows);
    assert.equal(await noOverflow(), true);
    const boardImage = await screenshot();
    await key('Escape', 27);
    await awaitJs('board retention', 'document.activeElement.dataset.ticket==="EX-42" && !document.querySelector("dialog").open');
    await go(addr(server), `/${project}/tickets/${ticket}`); await shownSummary();
    assert.equal(await evalIn('!!document.querySelector("main #ticket-title") && !document.querySelector("dialog").open'), true);
    await click(tab); await comparison(pane); assert.deepEqual(await facts(pane), rows);
    assert.equal(await noOverflow(), true);
    const directImage = await screenshot();
    await pressNamed('By commit'); await awaitJs('newest commit file details', '!!document.querySelector(`[data-diff-file="guide.txt"]`)');
    assert.deepEqual(await files(), ['debug.ts','guide.txt']);
    assert.match(await evalIn('document.querySelector(`[data-diff-file="debug.ts"] summary`).textContent'), /^Deleted/);
    const options = await evalIn('Array.from(document.querySelectorAll(".branch-commit-select option"), option=>option.value)');
    assert.equal(options.length, 3); assert.equal(options[0], branchTip); assert.equal(options.at(-1), first);
    assert.equal(await evalIn('document.querySelector(".branch-commit-select").value'), branchTip);
    assert.equal(await evalIn('document.querySelector(".branch-commit-select").labels[0].firstChild.textContent'), 'Commit');
    assert.equal(await evalIn('!document.querySelector(".branch-commit-list, .branch-commit-choice")'), true);
    assert.equal(await evalIn('document.querySelector(".branch-commit-picker").nextElementSibling.classList.contains("branch-review-workspace")'), true);
    await focus('.branch-commit-select'); await key('End',35);
    await awaitJs('selected oldest commit', 'document.querySelector(".branch-review-files h2").textContent.includes("Apply export filters")');
    await awaitJs('oldest commit files', '!!document.querySelector(`[data-diff-file="export.ts"]`)');
    assert.deepEqual(await files(), ['debug.ts','export.ts']);
    assert.match(await evalIn('document.querySelector(".branch-commit-details").innerText'), /Fixture[\s\S]*\+3[\s\S]*−1/);
    assert.equal(await noOverflow(), true);
    const byCommitImage = await screenshot();
    await pressNamed('All file changes'); await click('[data-diff-file="export.ts"] summary');
    await awaitJs('file-to-commit link', '!!document.querySelector(".branch-touches button")');
    await click('.branch-touches button');
    await awaitJs('file-to-commit jump', 'document.activeElement.closest("[data-diff-file]")?.dataset.diffFile==="export.ts"');
    assert.equal(await evalIn('document.querySelector(".branch-commit-select").value'), first);
    await pressNamed('All file changes'); await click('[data-diff-file="guide.txt"] summary');
    await awaitJs('chunked preview', 'Array.from(document.querySelectorAll("button")).some(b=>b.textContent==="Load more diff")');
    assert.doesNotMatch(await evalIn('document.querySelector(`[data-diff-file="guide.txt"]`).textContent'), /Review line 280|Fixture path/);
    await pressNamed('Load more diff');
    await awaitJs('screened and admitted hunks', 'document.querySelector(`[data-diff-file="guide.txt"]`).textContent.includes("One hunk withheld")');
    assert.match(await evalIn('document.querySelector(`[data-diff-file="guide.txt"]`).textContent'), /Review line 280/);
    assert.doesNotMatch(await evalIn('document.querySelector(`[data-diff-file="guide.txt"]`).textContent'), /Fixture path/);
    assert.equal(await noOverflow(), true);
    sections.push({ width, facts: rows, commitDropdown: ['newest to oldest', 'keyboard selects exact files', 'file-to-commit jump'],
      treehouseReadsWhileOpeningAndClosing: 0, pagedAndScreenedDiff: true,
      screenshotSha256: { mockup: mockupImage, worktrees: worktreesImage, ticketSummary: summaryImage, worktreesTicket: ticketImage, board: boardImage, direct: directImage, byCommit: byCommitImage } });
  }

  // Hold the first commit's files after its network response. Switching to a
  // different commit must not wait for or paint the first response.
  await evalIn(`(() => {const live=fetch;window.originalCommitFetch=live;
    window.fetch=async (...args)=>{const response=await live(...args), url=new URL(args[0],location.href);
      if(url.searchParams.get('view')==='files'&&url.searchParams.get('commit')===${JSON.stringify(first)}){
        await new Promise(resolve=>{window.releaseOldCommit=resolve;});
      }return response;};})()`);
  await pressNamed('By commit'); await awaitJs('held commit file response', '!!window.releaseOldCommit');
  await chooseCommit(branchTip);
  await awaitJs('other commit files before old response releases', '!!document.querySelector(`[data-diff-file="guide.txt"]`)');
  assert.deepEqual(await files(), ['debug.ts','guide.txt']);
  await evalIn('window.releaseOldCommit();window.fetch=window.originalCommitFetch'); await delay(100);
  assert.deepEqual(await files(), ['debug.ts','guide.txt']);

  // A commit from file history can be selected even when its page has not loaded.
  // Loading the rest should keep that selection without duplicating the option.
  await go(addr(server), `/${project}/tickets/EX-46`); await shownSummary(); await click(tab);
  assert.equal(await comparison(pane), '21 ahead · 1 behind');
  await click('[data-diff-file="export.ts"] summary'); await awaitJs('oldest commit link', '!!document.querySelector(".branch-touches button")');
  await click('.branch-touches button'); await awaitJs('oldest commit selected', `document.querySelector('.branch-commit-select')?.value===${JSON.stringify(oldest)}`);
  assert.match(await evalIn('document.querySelector(".branch-commit-select option:checked").textContent'), /outside loaded list/);
  await pressNamed('Load more commits'); await awaitJs('oldest commit page loaded', '!document.querySelector(".branch-commit-select option:checked").textContent.includes("outside loaded list")');
  assert.equal(await evalIn('document.querySelector(".branch-commit-select").value'), oldest);
  const allOptions = await evalIn('Array.from(document.querySelectorAll(".branch-commit-select option"), option=>option.value)');
  assert.equal(allOptions.length, 21); assert.equal(allOptions[0], historyTip); assert.equal(allOptions.at(-1), oldest);

  // Unqualified links never read Git; multiple require choosing. Hold A after
  // the network response so even a browser ignoring abort cannot publish it.
  for (const id of ['EX-44', 'EX-45']) {
    const before = branchReads;
    await go(addr(server), `/${project}/tickets/${id}`); await shownSummary(); await click(tab);
    assert.match(await evalIn(`document.querySelector('${pane}').innerText`), /No materialized branch/);
    assert.equal(branchReads, before);
  }
  await go(addr(server), `/${project}/tickets/EX-43`); await shownSummary();
  const before = branchReads; await click(tab); assert.equal(branchReads, before);
  const delayA = async () => evalIn(`(() => {const live=window.originalFetch??fetch;window.originalFetch=live;delete window.releaseA;
    window.fetch=async (...args)=>{const response=await live(...args);
      if(args[0].startsWith('/v2/project-branch?') && new URL(args[0],location.href).searchParams.get('branch')===${JSON.stringify(branch)}){
        await new Promise(resolve=>{window.releaseA=resolve;});
      }return response;};})()`);
  const select = name => evalIn(`(() => {const s=document.querySelector('select');s.value=${JSON.stringify(name)};s.dispatchEvent(new Event('change'));})()`);
  await delayA(); await select(branch); await awaitJs('held A', '!!window.releaseA');
  await select(other); assert.equal(await comparison(pane), '0 ahead · 1 behind');
  await evalIn('window.releaseA()'); await delay(100);
  assert.equal(await comparison(pane), '0 ahead · 1 behind');
  await delayA(); await select(branch); await awaitJs('held A before dismissal', '!!window.releaseA');
  await click('#ticket-tab-0'); await shownSummary(); await evalIn('window.releaseA()'); await delay(100);
  assert.equal(await evalIn('!!document.querySelector("[data-branch-counts]")'), false);
  await go(addr(server), `/${project}/worktrees`); await awaitJs('Worktrees for dismissal', '!!document.querySelector("[data-worktree-branch]")');
  const beforeDismiss = providerReads;
  await delayA(); await click('[data-worktree-branch]'); await awaitJs('held A in Worktrees pane', '!!window.releaseA');
  await key('Escape', 27); await awaitJs('dismissed held branch pane', '!document.querySelector("dialog").open && !!document.activeElement.dataset.worktreeBranch');
  await evalIn('window.releaseA()'); await delay(100);
  assert.equal(await evalIn('document.querySelector("dialog").open'), false); assert.equal(providerReads, beforeDismiss);
  await evalIn('window.fetch=window.originalFetch');

  await go(addr(server), `/${project}/tickets/${ticket}`); await shownSummary();
  git('update-ref', '-d', `refs/heads/${branch}`);
  await click(tab); await awaitJs('missing ref', `document.querySelector('${pane}').innerText.includes('local branch ref was not found')`);
  assert.equal(await evalIn('!!document.querySelector("[data-branch-counts]")'), false);
  git('update-ref', `refs/heads/${branch}`, branchTip);
  await evalIn(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Retry comparison').click()`);
  assert.equal(await comparison(pane), '3 ahead · 1 behind');
  assert.equal(digest(readFileSync(statePath)), digest(state));
  console.log(JSON.stringify({ mockupSha256: digest(mockup), chrome: (await call('Browser.getVersion')).product, sections,
    recovery: ['Loading more commits preserves an already selected commit without duplicating it', 'A delayed commit file response cannot block or replace a newer selection', 'No Git reads for unqualified links or a multiple-branch tab before selection', 'Delayed A cannot replace B or reopen the comparison after dismissal', 'Missing ref is not zero; exact retry recovers'],
    limitations: ['Built listener with synthetic provider, not installed PPA/Treehouse', 'Automated comparison and keyboard checks, not independent review or human UAT'] }));
} finally {
  ws?.close();
  if (browser && browser.exitCode === null && browser.signalCode === null) {
    const exited = new Promise(resolve => browser.once('exit', resolve));
    browser.kill(); const timer = setTimeout(() => browser.kill('SIGKILL'), 2000);
    await exited; clearTimeout(timer);
  }
  if (browser?.pid) try { process.kill(-browser.pid, 'SIGKILL'); } catch { /* group already gone */ }
  await Promise.all([server, reference].filter(Boolean).map(s => new Promise(resolve => { s.close(resolve); s.closeAllConnections(); })));
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
  catch { console.error('Fixture cleanup did not settle; discard its isolated temporary filesystem.'); }
}
