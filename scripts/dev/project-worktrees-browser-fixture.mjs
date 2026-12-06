// Disposable browser + real provider fixture. Usage: node <script> BROWSER
// PROVIDER M1 [PPA]; optional PPA exercises the packaged wrapper instead of dist.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [browserBin, provider, mockup, ppa] = process.argv.slice(2);
assert.ok([browserBin, provider, mockup, ...(ppa ? [ppa] : [])].every(path => path && isAbsolute(path)));
const cli = new URL('../../packages/pi-pa/dist/cli.js', import.meta.url).pathname;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const m1 = readFileSync(mockup);
assert.equal(digest(m1), '972dae3e03ffc5d886578e07974c684a37318d9a18921d613077f451b7276fb2');
const fixture = mkdtempSync(join(realpathSync(tmpdir()), 'pap390-browser-'));
const home = join(fixture, 'home'), otherCwd = join(fixture, 'listener'), repo = join(fixture, 'repo'), other = join(fixture, 'other');
const config = join(fixture, 'config'), usage = join(fixture, 'usage'), worktreeRoot = join(fixture, 'worktrees');
const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), NO_COLOR: '1',
  PA_PLATFORM_CONFIG: config, PA_AI_USAGE_HOME: usage, PA_REGISTRY_DB: join(usage, 'no-registry.db'),
  TREEHOUSE_ROOT: worktreeRoot, PA_DASHBOARD_TREEHOUSE_BINARY: provider, GIT_CONFIG_NOSYSTEM: '1' };
const pool = join(worktreeRoot, '.treehouse', `repo-${digest(repo).slice(0, 6)}`);
const stateFile = join(pool, 'treehouse-state.json');
const slotPath = n => join(pool, String(n), 'repo');
const git = (cwd, ...args) => execFileSync('git', args, { env, cwd, stdio: 'ignore', timeout: 10_000 });
const jsonFile = (path, value) => writeFileSync(path, JSON.stringify(value));
const children = [];
const launch = (bin, args, options) => {
  const child = spawn(bin, args, options); child.on('error', () => {}); children.push(child); return child;
};
async function waitFor(probe) {
  for (let i = 0; i < 100; i++) {
    try { const value = await probe(); if (value) return value; } catch { /* page or subprocess starting */ }
    await delay(75);
  }
  throw new Error('Fixture condition did not settle');
}
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const addr = server => `http://127.0.0.1:${server.address().port}`;
let ws, baseline;
try {
  for (const path of [home, otherCwd, config, join(usage, 'tickets'), pool]) mkdirSync(path, { recursive: true });
  for (const path of [repo, other]) {
    git(fixture, 'init', '--initial-branch=main', path);
    writeFileSync(join(path, 'fixture.txt'), 'synthetic fixture content\n');
    git(path, 'add', 'fixture.txt');
    git(path, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture');
  }
  jsonFile(join(config, 'config.yaml'), { repos: { 'docs-lab': { path: repo }, 'other-lab': { path: other } } });
  writeFileSync(join(repo, 'treehouse.toml'), 'base_branch = "develop"\nmax_trees = 16\n');
  const branches = ['feature/docs-layout', 'develop', 'feature/DOC-91-sidebar', null, 'feature/abcdefghijklmnopqrstuvwxyzabcdef', 'feature/DOC-18-spike'];
  branches.forEach((branch, i) => git(repo, 'worktree', 'add', ...(branch ? ['-b', branch] : ['--detach']), slotPath(i + 1)));
  git(repo, 'worktree', 'add', '--detach', join(fixture, 'git-only'));
  writeFileSync(join(slotPath(4), 'dirty.txt'), 'fixture change\n');
  const busy = launch(process.execPath, ['-e', 'console.log("ready"); setInterval(()=>{},1000)'], { cwd: slotPath(3), env, stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise(resolve => busy.stdout.once('data', resolve));
  writeFileSync(join(pool, 'treehouse-state.lock'), '');
  const slots = branches.map((_, i) => ({ name: `Slot-0${i + 1}`, path: slotPath(i + 1) }));
  const lease = (id, sequence) => ({ leased: true, lease_holder: `pa:docs-lab:${id}`, lease_id: String(sequence).repeat(32), leased_at: '2026-12-04T10:00:00Z' });
  Object.assign(slots[0], lease('DOC-42', 1));
  Object.assign(slots[1], { owner_pid: 2147483647, owner_started_at: 1 });
  Object.assign(slots[4], { owner_pid: process.pid, owner_started_at: 1, lease_id: '3'.repeat(32) });
  Object.assign(slots[5], lease('DOC-18', 2));
  const save = () => jsonFile(stateFile, { version: 4, worktrees: slots });
  save();
  for (const [id, project] of [['DOC-42', 'docs-lab'], ['DOC-18', 'other-lab']]) {
    jsonFile(join(usage, 'tickets', `${id}.json`), { id, project, status: 'idea', title: 'Do not serialize this ticket title' });
  }
  const protectedFiles = [join(repo, '.git', 'index'), join(repo, 'treehouse.toml'), join(slotPath(4), 'dirty.txt'), join(usage, 'tickets', 'DOC-42.json')];
  const preserved = () => protectedFiles.map(path => [digest(readFileSync(path)), statSync(path).mtimeMs]);
  const before = preserved();
  const reserve = createServer(); await listen(reserve); const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const daemon = launch(ppa ?? process.execPath, [...(ppa ? [] : [cli]), 'sessions', 'dashboard', '--port', String(port)],
    { cwd: otherCwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const base = `http://127.0.0.1:${port}`, checked = await waitFor(async () => (await fetch(base)).ok);
  assert.ok(checked && daemon.exitCode === null);
  baseline = createServer((_req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(m1); }); await listen(baseline);
  const profile = join(fixture, 'browser');
  launch(browserBin, ['--headless', '--disable-gpu', '--no-first-run', '--disable-background-networking',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { env, stdio: 'ignore' });
  const debug = await waitFor(() => readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
  const target = (await (await fetch(`http://127.0.0.1:${debug}/json/list`)).json()).find(x => x.type === 'page');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });
  const pending = new Map(); let id = 0;
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params }));
  });
  ws.addEventListener('message', event => {
    const value = JSON.parse(event.data), result = pending.get(value.id);
    if (result) { pending.delete(value.id); if (value.error) result.reject(new Error(value.error.message)); else result.resolve(value.result); }
  });
  const evaluate = async expression => (await request('Runtime.evaluate', { expression, returnByValue: true })).result.value;
  const body = () => evaluate('document.querySelector("main").innerText');
  const go = async (url, marker) => { await request('Page.navigate', { url });
    await waitFor(() => evaluate(`location.href===${JSON.stringify(url)}&&document.body.innerText.includes(${JSON.stringify(marker)})`)); };
  const keyboard = async key => {
    const code = { Tab: 9, Enter: 13, Escape: 27 }[key];
    await request('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: code });
    await request('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: code });
  };
  await request('Page.bringToFront');
  const compare = [];
  for (const width of [1440, 390]) {
    await request('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: false });
    await request('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
    await go(addr(baseline) + '/', 'DOC-42');
    const table = selector => evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(selector)})).map(tr=>Array.from(tr.cells).map(td=>td.innerText.trim()))`);
    const mockHead = await table('.state.observed thead tr'), mockRows = await table('.state.observed tbody tr');
    await go(base + '/', 'Show all registered projects');
    assert.equal(await evaluate(`document.querySelector('aside').innerText.includes('docs-lab')`), false);
    await evaluate(`document.querySelector('#show-all-projects').click()`);
    await evaluate(`document.querySelector('a[href="#/docs-lab/overview"]').focus()`);
    await keyboard('Enter'); await waitFor(() => evaluate(`document.querySelector('h1')?.textContent==='docs-lab'`));
    await evaluate(`document.querySelector('main nav a[href$="/tickets"]').focus()`);
    await keyboard('Tab');
    assert.equal(await evaluate(`document.activeElement.textContent`), 'Worktrees');
    await keyboard('Enter'); await waitFor(async () => (await body()).includes('DOC-42'));
    assert.deepEqual(await table('main thead tr'), mockHead);
    const candidateRows = await table('main tbody tr');
    assert.deepEqual(candidateRows.map(row => row.slice(1).map(s => s.replace(/\s+/g, ' '))), mockRows.map(row => row.slice(1).map(s => s.replace(/\s+/g, ' '))));
    assert.equal(await evaluate('document.documentElement.clientWidth===document.documentElement.scrollWidth'), true);
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('tbody [data-worktree-ticket]')).map(a=>a.getAttribute('href'))`), ['#/docs-lab/tickets/DOC-42']);
    assert.ok((await evaluate(`Array.from(document.querySelectorAll('tbody [data-worktree-branch]')).map(a=>a.getAttribute('href'))`))
      .includes('#/docs-lab/worktrees/branch/feature%2Fdocs-layout'));
    assert.equal(await evaluate('document.querySelectorAll("tbody button, input[type=radio]").length'), 0);
    assert.match(await body(), /develop \(configured\)[\s\S]*Configured slot limit: 16/);
    const readCount = () => evaluate(`performance.getEntriesByType('resource').filter(e=>e.name.includes('/v2/project-worktrees?')).length`);
    const beforePopup = await readCount();
    await evaluate(`document.querySelector('[data-worktree-ticket="DOC-42"]').focus()`);
    await keyboard('Enter');
    await waitFor(() => evaluate(`document.querySelector('dialog[open] #ticket-title')?.textContent==='DOC-42 · Do not serialize this ticket title'`));
    assert.equal(await evaluate(`document.querySelector('h1').textContent`), 'docs-lab / Worktrees');
    await keyboard('Escape');
    await waitFor(() => evaluate(`!document.querySelector('dialog').open&&document.activeElement.dataset.worktreeTicket==='DOC-42'`));
    assert.equal(await readCount(), beforePopup);
    const back = await request('Page.getNavigationHistory');
    await request('Page.navigateToHistoryEntry', { entryId: back.entries[back.currentIndex + 1].id });
    await waitFor(() => evaluate(`document.querySelector('dialog[open] #ticket-title')?.textContent.startsWith('DOC-42 ·')`));
    await evaluate(`document.querySelector('dialog[open] button').click()`);
    await waitFor(() => evaluate(`!document.querySelector('dialog').open&&document.activeElement.dataset.worktreeTicket==='DOC-42'`));
    assert.equal(await readCount(), beforePopup);
    compare.push({ width, rows: candidateRows.length, columns: mockHead[0] });
  }
  const endpoint = `${base}/v2/project-worktrees?project=docs-lab`;
  const sample = await (await fetch(endpoint, { method: 'POST', headers: { Origin: base, 'X-PPA-Sessions': '1' } })).text();
  assert.match(sample, /DOC-42/);
  assert.doesNotMatch(sample, /statePath|stateSha256|lease_id|lease_holder|ticket title|git-only|11111111111111111111111111111111/);
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).worktrees[1].owner_pid, undefined);
  const current = base + '/#/docs-lab/worktrees';
  await request('Page.reload'); await waitFor(async () => (await body()).includes('DOC-42'));
  await go(base + '/#/other-lab/worktrees', 'No pool observed for this repository.');
  const history = await request('Page.getNavigationHistory');
  await request('Page.navigateToHistoryEntry', { entryId: history.entries[history.currentIndex - 1].id });
  await waitFor(async () => (await body()).includes('DOC-42'));
  const refresh = async marker => {
    await evaluate('document.getElementById("refresh").click()');
    await waitFor(async () => (await body()).includes(marker));
  };
  slots[1].destroying = true; save();
  await refresh('Some slots could not be confirmed');
  assert.doesNotMatch(await body(), /Managed slots in this sample/);
  writeFileSync(stateFile, '{incomplete');
  await refresh('Worktrees unavailable');
  assert.doesNotMatch(await body(), /DOC-42|Managed slots in this sample/);
  delete slots[1].destroying;
  Object.assign(slots[0], lease('DOC-19', 4)); save();
  jsonFile(join(usage, 'tickets', 'DOC-19.json'), { id: 'DOC-19', project: 'docs-lab', status: 'idea' });
  await refresh('DOC-19');
  assert.doesNotMatch(await body(), /DOC-42/);
  // Deterministically run the age timer without waiting a wall-clock minute.
  await evaluate(`(() => { const later=window.setTimeout, now=Date.now;
    window.setTimeout=(callback,ms,...args)=>ms>59000&&ms<=60000
      ? later(()=>{Date.now=()=>now()+61000;callback();},30) : later(callback,ms,...args); })()`);
  await refresh('Stale: previous observation');
  assert.equal(await evaluate('location.href'), current);
  // Hold a prior response in the browser, not the server slot. Returning to
  // the same key starts a new attempt and must not accept the old response.
  await evaluate(`(() => {
    const fetchNow=fetch; let held=false;
    window.fetch=async (...args)=>{
      const response=await fetchNow(...args);
      if(!held&&args[0]==='/v2/project-worktrees?project=docs-lab'){
        held=true;const stale=await response.json();
        stale.data.rows[0].ticket={state:'verified',id:'DOC-99'};
        await new Promise(resolve=>{window.releaseOlderWorktrees=resolve;});
        return new Response(JSON.stringify(stale));
      }
      return response;
    };
  })()`);
  await evaluate(`location.hash='#/other-lab/worktrees'`);
  await waitFor(async () => (await body()).includes('No pool observed'));
  await evaluate(`location.hash='#/docs-lab/worktrees'`);
  await waitFor(() => evaluate(`typeof window.releaseOlderWorktrees==='function'`));
  await evaluate(`location.hash='#/other-lab/worktrees'`);
  await waitFor(async () => (await body()).includes('No pool observed'));
  await evaluate(`location.hash='#/docs-lab/worktrees'`);
  await waitFor(async () => (await body()).includes('DOC-19'));
  await evaluate('window.releaseOlderWorktrees()');
  await delay(100);
  assert.match(await body(), /DOC-19/);
  assert.doesNotMatch(await body(), /DOC-99/);
  assert.deepEqual(preserved(), before);
  if (process.getuid() !== 0) {
    // A populated read-only pool requiring reconciliation must not be shown
    // as empty or reuse old ticket data on failure.
    Object.assign(slots[1], { owner_pid: 2147483647, owner_started_at: 1 }); save();
    const oldState = readFileSync(stateFile);
    chmodSync(pool, 0o500);
    try {
      await refresh('Worktrees unavailable');
      assert.doesNotMatch(await body(), /DOC-19|pool is empty/i);
      assert.deepEqual(readFileSync(stateFile), oldState);
    } finally { chmodSync(pool, 0o700); }
    await refresh('DOC-19');
  }
  console.log(JSON.stringify({ host: ppa ? 'packaged' : 'built', mockupSha256: digest(m1), compare,
    checks: ['keyboard from All Projects', 'ticket popup with Escape/Close, Forward and focus restoration without pool refresh', 'reload and Back', 'failed refresh clears rows and IDs', 'partial strips counts', 'stale explicitly previous',
      'new lease sampled anew', 'absent pool', 'A → B → A ignores a late result', 'only owner metadata changed', 'private data withheld'],
    differences: ['Live timestamps and project shell', 'PAP-390 status-write notice and dedicated refresh', 'Safe fixture uses an actual process for In use'],
    readOnlyPool: process.getuid() !== 0 ? 'failed closed without replacing state; recovered after permissions restored' : 'not exercised as root',
    humanUat: false }));
} catch (error) {
  process.exitCode = 1;
  console.error(error);
} finally {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ id: 999999, method: 'Browser.close' }));
    await Promise.race([new Promise(resolve => ws.addEventListener('close', resolve, { once: true })), delay(500)]);
    ws.close();
  }
  baseline?.close();
  for (const child of children.reverse()) child.kill();
  await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null || child.pid === undefined ? undefined : new Promise(resolve => child.once('close', resolve))));
  await delay(300);
  rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
