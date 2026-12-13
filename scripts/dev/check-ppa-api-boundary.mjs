// Exercise the public PPA server, not an app with injected execution hooks.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readlink, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const binary = process.argv[2];
assert.ok(binary, 'Usage: node scripts/dev/check-ppa-api-boundary.mjs /path/to/ppa');
const root = await mkdtemp(join(tmpdir(), 'ppa-api-boundary-'));
let child;
try {
  const config = join(root, 'config');
  const teams = join(root, 'teams');
  const pathTrap = join(root, 'bin');
  await Promise.all([config, teams, pathTrap].map(path => mkdir(path)));
  await writeFile(join(config, 'config.yaml'), '{}\n');
  await writeFile(join(teams, 'probe.yaml'), 'name: probe\ndescription: Fixture\nobjective: Fixture\nagents: []\n');
  // General-session authorization depends on the resolved team and mode.
  await writeFile(join(teams, 'rogue-one.yaml'), 'name: rogue-one\ndescription: Fixture\nobjective: Fixture\nagents: []\ndefault_mode: direct\ndeploy_modes:\n  - id: direct\n    mode_type: interactive\n');
  // A PATH Pi must never be called by the public API. No credentials or live PA
  // settings are inherited by the server or its potential children.
  const marker = join(root, 'path-pi-started');
  await writeFile(join(pathTrap, 'pi'), `#!/bin/sh\nprintf invoked > "$PPA_PATH_TRAP"\n`, { mode: 0o700 });
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((res, rej) => listener.close(err => err ? rej(err) : res()));
  const base = `http://127.0.0.1:${port}`;
  const entry = resolve(binary);
  const [executable, ...prefix] = entry.endsWith('.js') ? [process.execPath, entry] : [entry];
  child = spawn(executable, [...prefix, 'serve', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      HOME: root, PATH: `${pathTrap}:${process.env.PATH}`, PPA_PATH_TRAP: marker, NO_COLOR: '1',
      PA_AI_USAGE_HOME: root, PA_PLATFORM_CONFIG: config, PA_PLATFORM_TEAMS: teams,
      PA_PLATFORM_DATA: join(root, 'data'), PA_REGISTRY_DB: join(root, 'registry.db'),
    },
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output = (output + data).slice(-2000); });
  for (let tries = 0; ; tries++) {
    if (child.exitCode !== null || tries >= 100) throw new Error(`PPA did not become ready: ${output}`);
    const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(500) }).catch(() => null);
    if (response?.ok) {
      assert.deepEqual(await response.json(), { status: 'ok' });
      break;
    }
    await new Promise(res => setTimeout(res, 50));
  }
  const deploy = body => fetch(`${base}/api/deploy`, {
    method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(2000),
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal((await deploy({ team: 'probe', listModes: true })).status, 202);
  assert.equal((await deploy({ team: 'rogue-one', runtime: 'pi' })).status, 403);
  const result = await deploy({ team: 'probe', runtime: 'pi', background: true });
  assert.equal(result.status, 501);
  assert.equal((await result.json()).code, 'NOT_IMPLEMENTED');
  for (const runtime of [undefined, 'opencode', 'codex', null, 'untrusted-\u001bselector']) {
    const rejected = await deploy({ team: 'probe', runtime, force: true });
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json()).error, /^Deployment not started:/);
  }
  for (const message of [
    { type: 'start', prompt: 'fixture', runtime: 'pi' },
    { type: 'start', prompt: 'fixture' },
    { type: 'resume', prompt: 'fixture', runtime: 'opencode', sessionId: 'unknown' },
    { type: 'resume', prompt: 'fixture', runtime: 'pi', sessionId: 'unknown' },
  ]) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/session`);
    const response = new Promise((res, rej) => {
      ws.addEventListener('message', event => res(JSON.parse(event.data)), { once: true });
      ws.addEventListener('error', () => rej(new Error('WebSocket connection failed')), { once: true });
    });
    ws.addEventListener('open', () => ws.send(JSON.stringify(message)), { once: true });
    const timer = setTimeout(() => ws.close(), 2000);
    try {
      const event = await Promise.race([response, new Promise((_, rej) => ws.addEventListener('close', () => rej(new Error('WebSocket closed before reply')), { once: true }))]);
      assert.equal(event.type, 'error');
      assert.equal(event.sessionId, undefined);
      assert.match(event.message, /^Session not (started|resumed):/);
      assert.ok(event.message.length <= 2000);
      for (const label of ['Condition', 'Source', 'Reason', 'Correction', 'Resume Action']) {
        assert.equal(event.message.split(`${label}:`).length, 2);
      }
    } finally { clearTimeout(timer); ws.close(); }
  }
  const sessions = await fetch(`${base}/api/sessions`, { signal: AbortSignal.timeout(2000) });
  assert.equal(sessions.status, 200);
  assert.deepEqual(await sessions.json(), []);
  assert.ok(!(await readdir(root)).includes('path-pi-started'));
  const serverExecutable = process.platform === 'linux' ? await readlink(`/proc/${child.pid}/exe`) : 'not observed';
  console.log(JSON.stringify({ ppa: entry, serverExecutable, health: 200, listModes: 202,
    protected: 403, explicitPiDeploy: result.status, piSessionStartAndResume: 'rejected', registeredSessions: 0, pathTrapCalled: false }));
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const stopped = once(child, 'exit');
    child.kill();
    await stopped;
  }
  await rm(root, { recursive: true, force: true });
}
