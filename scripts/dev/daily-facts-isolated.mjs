import { spawnSync } from 'node:child_process';
import {
  accessSync, closeSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync,
  rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const workspace = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const roots = {
  HOME: 'home',
  XDG_CONFIG_HOME: 'xdg/config',
  XDG_DATA_HOME: 'xdg/data',
  XDG_CACHE_HOME: 'xdg/cache',
  XDG_STATE_HOME: 'xdg/state',
  XDG_RUNTIME_DIR: 'xdg/run',
  TMPDIR: 'tmp',
  PA_PLATFORM_CONFIG: 'config',
  PA_PLATFORM_DATA: 'data',
  PA_AI_USAGE_HOME: 'usage',
  PA_REGISTRY_DB: 'usage/deployments/registry.db',
  PI_CODING_AGENT_DIR: 'pi',
  PI_CODING_AGENT_SESSION_DIR: 'pi/sessions',
  CLAUDE_CONFIG_DIR: 'claude',
  CODEX_HOME: 'codex',
  PA_AGY_USAGE_FILE: 'agy/usage.json',
};

export function verifyFixturePaths(paths, root = process.env.DAILY_FACTS_FIXTURE_ROOT) {
  if (!root || !isAbsolute(root) || realpathSync(root) !== root)
    throw new Error('Daily Facts requires a verified disposable fixture root');
  for (const path of Object.values(paths)) {
    if (!path || !isAbsolute(path) || resolve(path) !== path)
      throw new Error('Daily Facts fixture path must be absolute and normalized');
    const local = relative(root, path);
    if (!local || local === '..' || local.startsWith('../') || isAbsolute(local))
      throw new Error('Daily Facts fixture path leaves its disposable root');
    let current = root;
    for (const part of local.split('/')) {
      current = join(current, part);
      if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Daily Facts fixture path contains a symbolic link');
    }
  }
}

export function verifyDailyFactsChild() {
  const root = process.env.DAILY_FACTS_FIXTURE_ROOT;
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8').split('\n')
    .map(line => line.split(' '));
  const mounted = (path, mode) => mounts.some(parts =>
    parts[4] === path && parts[5]?.split(',').includes(mode));
  if (!root || !mounted(root, 'rw') || !mounted(workspace, 'ro'))
    throw new Error('Daily Facts child must run inside the disposable mount namespace');
  verifyFixturePaths(Object.fromEntries(Object.keys(roots).map(key => [key, process.env[key]])), root);
}

export function runDailyFactsChild(child, { poison = false } = {}) {
  if (process.platform !== 'linux') throw new Error('Daily Facts fixture requires Linux');
  const temp = realpathSync(tmpdir());
  const scratch = mkdtempSync(join(temp, 'pa-facts-test-'));
  const root = join(scratch, 'fixture');
  try {
    const decoy = join(scratch, 'outside.txt');
    writeFileSync(decoy, 'synthetic data outside the fixture\n', { mode: 0o600 });
    const paths = Object.fromEntries(Object.entries(roots)
      .map(([key, path]) => [key, join(root, path)]));
    for (const [key, path] of Object.entries(paths)) {
      mkdirSync(key === 'PA_REGISTRY_DB' || key === 'PA_AGY_USAGE_FILE' ? dirname(path) : path,
        { recursive: true, mode: 0o700 });
    }
    verifyFixturePaths(paths, root);
    const node = realpathSync(process.execPath);
    const shell = realpathSync('/bin/sh');
    const commands = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
    const findExecutable = name => commands.map(dir => join(dir, name)).find(path => {
      try { accessSync(path, constants.X_OK); return true; } catch { return false; }
    });
    const flock = findExecutable('flock');
    if (!flock) throw new Error('Daily Facts fixture requires flock');
    const tsx = realpathSync(join(workspace, 'packages/pa-core/node_modules/tsx/dist/loader.mjs'));
    const entry = realpathSync(fileURLToPath(child));
    const fixtureDirectory = join(workspace, 'packages/pa-core/src/__tests__/fixtures');
    const restart = join(workspace, 'packages/pi-pa/src/__tests__/fixtures/daily-facts-restart.mts');
    if (entry !== restart && (!entry.startsWith(fixtureDirectory + '/daily-facts') || !entry.endsWith('.mts'))) {
      throw new Error('Invalid Daily Facts child fixture');
    }
    const binding = process.env.DAILY_FACTS_TEST_SQLITE;
    if (binding && (!isAbsolute(binding) || realpathSync(binding) !== binding ||
          !binding.startsWith('/nix/store/') || !binding.endsWith('/better_sqlite3.node'))) {
      throw new Error('Daily Facts SQLite override must name an exact packaged native binding');
    }
    const env = {
      ...paths,
      PATH: '/bin',
      LANG: 'C.UTF-8',
      NO_COLOR: '1',
      DAILY_FACTS_FIXTURE_ROOT: root,
      DAILY_FACTS_TEST_DECOY: decoy,
      ...(binding ? { PA_SQLITE_NATIVE_BINDING: binding } : {}),
      ...(poison ? { PA_AI_USAGE_HOME: decoy } : {}),
    };
    const args = [
      '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
      '--die-with-parent', '--new-session', '--ro-bind', '/nix/store', '/nix/store',
      // A disposable checkout can itself be under /tmp. Hide the host's
      // temporary files first, then expose only the source and fixture.
      '--tmpfs', '/tmp', '--ro-bind', workspace, workspace, '--dev', '/dev', '--proc', '/proc',
      '--bind', root, root, '--ro-bind', shell, '/bin/sh',
      '--ro-bind', realpathSync(flock), '/bin/flock',
      '--chdir', workspace, '--clearenv',
    ];
    for (const [key, value] of Object.entries(env)) args.push('--setenv', key, value);
    args.push(node, '--import', tsx, '--test', '--experimental-test-isolation=none', entry);
    const bwrap = findExecutable('bwrap');
    if (!bwrap) throw new Error('bubblewrap is unavailable');
    const transcript = join(scratch, 'child.log');
    const log = openSync(transcript, 'wx', 0o600);
    try {
      const result = spawnSync(realpathSync(bwrap), args, { stdio: ['ignore', log, log], timeout: 120_000 });
      const output = lstatSync(transcript).size <= 4 * 1024 * 1024
        ? readFileSync(transcript, 'utf8') : 'Daily Facts fixture output exceeded its limit';
      return { ...result, stdout: output };
    } finally {
      closeSync(log);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// Browser probes use instrumented collectors only. Prepare the same disposable
// roots before importing any application module and drop inherited PA settings.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [script, playwright, chromium, shots] = process.argv.slice(2);
  if (!["daily-facts", "dashboard-shell", "daily-activity"].some(name =>
      script === "scripts/dev/" + name + "-browser-fixture.mjs")) throw Error("Unknown dashboard fixture");
  const root = mkdtempSync(join(realpathSync(tmpdir()), "daily-browser-"));
  try {
    const env = { DAILY_FACTS_FIXTURE_ROOT: root, PATH: process.env.PATH, LANG: "C.UTF-8", TZ: "UTC" };
    for (const [name, path] of Object.entries(roots)) {
      env[name] = join(root, path);
      mkdirSync(["PA_REGISTRY_DB", "PA_AGY_USAGE_FILE"].includes(name) ? dirname(env[name]) : env[name],
        {recursive: true, mode: 0o700});
    }
    verifyFixturePaths(Object.fromEntries(Object.keys(roots).map(key => [key, env[key]])), root);
    const result = spawnSync(process.execPath, [script, realpathSync(playwright), realpathSync(chromium),
      ...(shots ? [realpathSync(shots)] : [])], { env, stdio:"inherit" });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally { rmSync(root, { recursive:true, force:true }); }
}
