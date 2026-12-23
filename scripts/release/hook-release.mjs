#!/usr/bin/env node
// Release-owner tool for the PAPC hook closure (PAP-463). It runs from a PA
// checkout and is not part of the installed runtime. Preparing a candidate
// grants nothing. Publishing needs a decision that names the exact record.
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, openSync, closeSync, fsyncSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';
import { admitted, closureFiles, generationName, identityOf, parseLedger, parseRecord, pidNamespace, readLedger, sha256, trustedDirectory, verifyClosure, verifyDispatcher } from '../../packages/pa-core/dist/tracked-hooks/installation.js';
import { readProcessFingerprint } from '../../packages/pa-core/dist/deploy/process-fingerprint.js';
import { holdTrackedLock } from '../../packages/pa-core/dist/registry/db.js';
import { formatBoundedFiveFieldDiagnostic } from '../../packages/pa-core/dist/repos.js';

// An installed PA session exports its own SQLite binding. This tool uses the
// checkout's copy, which may need a different C library.
delete process.env.PA_SQLITE_NATIVE_BINDING;

export const approvedManifest = fileURLToPath(new URL('../../nix/pap-463/papc-d02.json', import.meta.url));
const text = value => JSON.stringify(value, null, 2) + '\n';
const fail = message => { throw Object.assign(Error(message), { expected: true }); };

// Compiled commands and the files that hosts or supervisors start directly.
const entries = {
  'pa-core': ['cli/launcher.js', 'tracked-hooks/worker.js', 'tracked-hooks/fresh-worker.js'],
  'claudecode-pa': ['cli.js', 'bridge/hook.js', 'bridge/statusline.js'],
  'codex-pa': ['cli.js', 'statusline.js', 'bridge/hook.js', 'bridge/status-start.js'],
  'pi-pa': ['run.js', 'track-extension.js', 'session-utilities-extension.js', 'run-data-worker.js'],
};
// The Pi command also opens unrelated administration routes. Bind its bytes
// and follow only the tracked route above.
const leaves = ['pa-core/dist/pi-task-peer.node', 'pa-core/dist/policies/security-defaults.v1.yaml', 'pi-pa/dist/cli.js'];

/** Every PA file reachable from a tracked entry, with package imports that need separate pins. */
export function describeDispatcher(root) {
  root = realpathSync(root);
  const files = {}, external = new Set(), queue = [];
  const manifests = Object.fromEntries(Object.keys(entries).map(name =>
    [name, JSON.parse(readFileSync(join(root, name, 'package.json'), 'utf8'))]));
  const generated = join(root, 'pi-pa/dist/pi-pa-package.json');
  const selected = existsSync(generated) ? JSON.parse(readFileSync(generated, 'utf8')) : manifests['pi-pa'];
  const add = name => {
    if (files[name]) return false;
    const path = join(root, name);
    if (realpathSync(path) !== path) fail('A PA target resolves outside its own path');
    files[name] = sha256(readFileSync(path));
    return true;
  };
  for (const name of Object.keys(entries)) {
    add(name + '/package.json');
    queue.push(...entries[name].map(path => name + '/dist/' + path));
  }
  leaves.forEach(add);
  while (queue.length) {
    const name = queue.pop();
    if (!add(name) || !name.endsWith('.js')) continue;
    for (const { fileName } of ts.preProcessFile(readFileSync(join(root, name), 'utf8'), true, true).importedFiles) {
      const core = /^@pa-platform\/pa-core(?:\/(.+))?$/.exec(fileName);
      if (fileName.startsWith('.')) queue.push(posix.join(dirname(name), fileName));
      else if (core) {
        const target = manifests['pa-core'].exports[core[1] ? './' + core[1] : '.'];
        queue.push(posix.join('pa-core', target.import ?? target.default));
      } else if (selected.imports?.[fileName]) queue.push(posix.join('pi-pa', selected.imports[fileName]));
      else external.add(fileName);
    }
  }
  return { root, files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a < b ? -1 : 1)), external: [...external].sort() };
}

/** Imports and other ways for a module to reach outside its reviewed files. */
export function moduleReach(source) {
  const reach = new Set();
  const file = ts.createSourceFile('module.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  (function visit(node) {
    const from = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier : undefined;
    if (from) reach.add(from.text);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [target] = node.arguments;
      reach.add(target && ts.isStringLiteral(target) ? target.text : '<computed import>');
    }
    if (ts.isIdentifier(node) && ['require', 'createRequire', 'eval', 'Function', 'process', 'globalThis', 'fetch', 'WebAssembly', 'WebSocket'].includes(node.text) &&
        !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) reach.add('<' + node.text + '>');
    ts.forEachChild(node, visit);
  })(file);
  return [...reach].sort();
}

export function describeClosure(root) {
  root = realpathSync(root);
  const files = Object.fromEntries(closureFiles.map(name => [name, sha256(readFileSync(join(root, name)))]));
  verifyClosure(root, files);
  const catalog = JSON.parse(readFileSync(join(root, closureFiles[0]), 'utf8'));
  return { files, capabilities: {
    api: 'pa-tool-check/v1', catalog: files[closureFiles[0]], routes: Object.keys(catalog.routes).sort(),
    modules: Object.fromEntries(closureFiles.slice(1).map(name => [name, moduleReach(readFileSync(join(root, name), 'utf8'))])),
  } };
}

/** Name each difference from an independent file list. */
export function compareFiles(actual, expected) {
  const rows = [];
  for (const name of [...new Set([...Object.keys(actual), ...Object.keys(expected)])].sort()) {
    if (actual[name] !== expected[name]) rows.push({ name, state: !actual[name] ? 'missing' : !expected[name] ? 'extra' : 'changed' });
  }
  return rows;
}

export function verifyManifest(root, manifest) {
  const expected = Object.fromEntries(manifest.members.map(item => [item.path, item]));
  const present = readdirSync(root, { recursive: true, withFileTypes: true }).filter(item => !item.isDirectory())
    .map(item => relative(root, join(item.parentPath, item.name)));
  const actual = Object.fromEntries(present.map(name => [name, sha256(readFileSync(join(root, name)))]));
  const rows = compareFiles(actual, Object.fromEntries(Object.entries(expected).map(([name, item]) => [name, item.sha256])));
  if (!rows.length) for (const [name, item] of Object.entries(expected)) {
    if (item.imports && JSON.stringify(moduleReach(readFileSync(join(root, name), 'utf8'))) !== JSON.stringify([...item.imports].sort())) rows.push({ name, state: 'imports' });
  }
  return rows;
}

export function candidate({ closure, packages, generation, timing, origin }) {
  const { files, capabilities } = describeClosure(closure);
  const record = { schema: 'pa-hook-release/v1', generation, origin, files, capabilities,
    dispatchers: packages.map(path => { const { root, files } = describeDispatcher(path); return { root, files }; }), ...(timing ? { timing } : {}) };
  parseRecord(Buffer.from(text(record)));
  return { bytes: text(record), record, id: sha256(text(record)), capabilities: identityOf(capabilities) };
}

function replace(path, data) {
  const temp = path + '.' + process.pid;
  const fd = openSync(temp, 'wx', 0o644);
  try {
    try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, path);
  } catch (error) { rmSync(temp, { force: true }); throw error; }
  const dir = openSync(dirname(path), 'r');
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

export function initialize(authority, purpose, uid = process.getuid()) {
  if (!['installation', 'isolated-trial'].includes(purpose)) fail('The purpose must be installation or isolated-trial');
  mkdirSync(authority, { recursive: true, mode: 0o755 });
  for (const dir of ['releases', 'closures', 'decisions', 'leases']) mkdirSync(join(authority, dir), { mode: 0o755 });
  if (uid !== process.getuid()) fail('Run init as the account that starts PA sessions');
  mkdirSync(join(authority, 'leases', String(uid)), { mode: 0o700 });
  trustedDirectory(authority);
  replace(join(authority, 'ledger.json'), text({ schema: 'pa-hook-ledger/v1', purpose, revision: 1, current: null, releases: {}, reviewed: [], withdrawn: [] }));
}

function update(authority, change) {
  trustedDirectory(authority);
  const lock = holdTrackedLock(join(authority, 'owner.sqlite'), 'start');
  try {
    const ledger = readLedger(authority);
    change(ledger, () => {
      ledger.revision++;
      parseLedger(Buffer.from(text(ledger)));
      replace(join(authority, 'ledger.json'), text(ledger));
    });
    return ledger;
  } finally { lock[Symbol.dispose](); }
}

/** Copy and publish the exact bytes a decision names. This does not activate them. */
export function publish(authority, { closure, record: bytes, decision }) {
  const record = parseRecord(Buffer.from(bytes)), id = sha256(bytes);
  const actual = describeClosure(closure);
  if (compareFiles(actual.files, record.files).length) fail('The closure does not match the release record');
  // Recompute the scope from the code. A label in the record is not evidence.
  const scope = identityOf(actual.capabilities);
  if (scope !== identityOf(record.capabilities)) fail('The record does not describe what this code can reach');
  if (decision?.schema !== 'pa-hook-decision/v1' || decision.decision !== 'approved' || !decision.owner || decision.record !== id) {
    fail('No approval names this exact release record');
  }
  return update(authority, (ledger, save) => {
    if (decision.purpose !== ledger.purpose) fail('The approval is for a different kind of installation');
    if (!ledger.reviewed.includes(scope) && decision.capabilities !== scope) fail('This release changes its scope and needs a feature review');
    const name = identityOf(record.files);
    if (ledger.withdrawn.some(item => item.closure === name || item.generation === record.generation)) fail('This release was withdrawn');
    const existing = ledger.releases[record.generation];
    if (existing) { if (existing !== id) fail('This generation already names another release'); return; }
    const target = join(authority, 'closures', name);
    if (!existsSync(target)) {
      const temp = target + '.' + process.pid;
      for (const file of closureFiles) {
        mkdirSync(dirname(join(temp, file)), { recursive: true });
        writeFileSync(join(temp, file), readFileSync(join(closure, file)), { flag: 'wx', mode: 0o444 });
      }
      verifyClosure(realpathSync(temp), record.files);
      for (const dir of ['hooks/shared/tool-check', 'hooks/shared', 'hooks']) chmodSync(join(temp, dir), 0o555);
      renameSync(temp, target);
    }
    verifyClosure(target, record.files);
    replace(join(authority, 'releases', record.generation + '.json'), bytes);
    replace(join(authority, 'decisions', record.generation + '.json'), text(decision));
    ledger.releases[record.generation] = id;
    if (!ledger.reviewed.includes(scope)) ledger.reviewed.push(scope);
    save();
  });
}

function released(authority, generation, ledger) {
  if (!generationName.test(generation) || !Object.hasOwn(ledger.releases, generation)) fail('This release is not published');
  const bytes = readFileSync(join(authority, 'releases', generation + '.json'));
  const record = parseRecord(bytes), id = sha256(bytes);
  if (id !== ledger.releases[generation] || record.generation !== generation) fail(`The saved record for ${generation} does not match the ledger`);
  return { record, id };
}

/** Select a published release for new launches. Rollback uses the same check. */
export function activate(authority, generation) {
  return update(authority, (ledger, save) => {
    if (generation !== null) {
      if (!ledger.releases[generation]) fail('This release is not published');
      const { record, id } = released(authority, generation, ledger);
      if (!admitted(ledger, record, id, ledger.purpose)) fail('This release is not eligible');
      verifyClosure(join(authority, 'closures', identityOf(record.files)), record.files);
      for (const { root } of record.dispatchers) verifyDispatcher(record, root);
    }
    ledger.current = generation;
    save();
  });
}

/** Withdrawals only accumulate. No other command removes one. */
export function withdraw(authority, generation) {
  return update(authority, (ledger, save) => {
    const closure = identityOf(released(authority, generation, ledger).record.files);
    if (ledger.withdrawn.some(item => item.generation === generation)) return;
    ledger.withdrawn.push({ generation, closure });
    save();
  });
}

const bootName = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, ticks = /^\d+$/;

/** Whether the recorded process ended, still runs or cannot be identified.
 * Only another boot, no such process, or another start time under the same
 * number proves an end. Missing or unreadable evidence proves nothing. */
function holderState(holder) {
  const unknown = { ended: false, running: false };
  if (!holder || !Number.isSafeInteger(holder.pid) || holder.pid <= 0 ||
      !ticks.test(holder.startTimeTicks) || !bootName.test(holder.bootId)) return unknown;
  try {
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (!bootName.test(boot)) return unknown;
    if (boot !== holder.bootId) return { ended: true };
    // Another PID namespace, such as a sandbox, reuses the same numbers. A
    // missing or different process proves an end only in the holder's own one.
    const gone = holder.pidNamespace && holder.pidNamespace === pidNamespace() ? { ended: true } : unknown;
    try { process.kill(holder.pid, 0); }
    catch (error) {
      if (error.code === 'ESRCH') return gone;
      if (error.code !== 'EPERM') return unknown;
    }
    const now = readProcessFingerprint(holder.pid);
    if (now?.bootId !== boot || !ticks.test(now.startTimeTicks)) return unknown;
    return now.startTimeTicks === holder.startTimeTicks ? { ended: false, running: true } : gone;
  } catch { return unknown; }
}

/** One reference file. Without a generation it may belong to any release. */
function reference(authority, name) {
  const path = join(authority, 'leases', name), unknown = { name, ended: false, running: false };
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 1024 * 1024 || String(stat.uid) !== dirname(name)) return unknown;
    const { generation, holder, binding } = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof generation !== 'string' || !generationName.test(generation)) return unknown;
    if (name.endsWith('.lease')) return { name, generation, ...holderState(holder) };
    // An offer has no process to check. It stays until it is claimed or cancelled.
    return /\.offer(\.claimed)?$/.test(name) && binding?.generation === generation ? { ...unknown, generation } : unknown;
  } catch (error) { return error.code === 'ENOENT' ? undefined : unknown; }
}

/** Every reference. A background start renames its file while it takes over,
 * so read again until the names stay the same for one whole pass. */
function references(authority) {
  const leases = join(authority, 'leases');
  const list = () => readdirSync(leases).flatMap(uid => readdirSync(join(leases, uid)).map(name => join(uid, name))).sort();
  for (let pass = 0; pass < 100; pass++) {
    const names = list(), found = names.map(name => reference(authority, name));
    if (found.every(Boolean) && JSON.stringify(list()) === JSON.stringify(names)) return found;
  }
  fail('Sessions are starting or ending too quickly to count them');
}
const usedBy = (found, generation) => found.filter(item => !item.generation || item.generation === generation);

/** Remove an unused closure. Only proof that every session ended releases it. */
export function retire(authority, generation) {
  return update(authority, (ledger, save) => {
    if (ledger.current === generation) fail('This release is still selected for new launches');
    const id = ledger.releases[generation];
    if (!id) fail('This release is not published');
    // Check every record first. A changed one could name another closure.
    const closures = Object.fromEntries(Object.keys(ledger.releases).map(name => {
      const { record } = released(authority, name, ledger);
      return [name, identityOf(record.files)];
    }));
    const endedOnly = () => {
      const found = usedBy(references(authority), generation);
      if (found.some(item => item.running)) fail('A session still uses this release');
      if (found.some(item => !item.ended)) {
        fail('PA cannot confirm that every session and background start with this release has ended. The status command lists the unconfirmed files');
      }
      return found;
    };
    endedOnly();
    // A new session saves its reference before it reads the ledger. Remove
    // eligibility, then look again, so one side always sees the other.
    delete ledger.releases[generation];
    try {
      save();
      for (const { name } of endedOnly()) rmSync(join(authority, 'leases', name), { force: true });
    } catch (error) {
      ledger.releases[generation] = id;
      save();
      throw error;
    }
    const name = closures[generation];
    if (Object.keys(ledger.releases).some(other => closures[other] === name)) return;
    // Rename first. An interrupted deletion must not leave a partial closure
    // under the name that a later publication would reuse.
    const target = join(authority, 'closures', name), old = target + '.retired.' + randomUUID();
    renameSync(target, old);
    for (const dir of ['hooks', 'hooks/shared', 'hooks/shared/tool-check']) chmodSync(join(old, dir), 0o755);
    rmSync(old, { recursive: true });
  });
}

export function locate(packages, authority, purpose) {
  trustedDirectory(authority);
  if (readLedger(authority).purpose !== purpose) fail('The authority has a different purpose');
  replace(join(realpathSync(packages), 'pa-core/dist/tracked-hooks/installation.json'),
    text({ schema: 'pa-hook-location/v1', authority, purpose }));
}

export function status(authority) {
  const ledger = readLedger(authority), found = references(authority);
  return { purpose: ledger.purpose, revision: ledger.revision, current: ledger.current, withdrawn: ledger.withdrawn,
    releases: Object.keys(ledger.releases).map(generation => {
      const { record, id } = released(authority, generation, ledger);
      const open = usedBy(found, generation).filter(item => !item.ended);
      return { generation, eligible: admitted(ledger, record, id, ledger.purpose), closure: identityOf(record.files),
        sessions: open.length, unconfirmed: open.filter(item => !item.running).map(item => join('leases', item.name)) };
    }) };
}

/** Read hook files that the operator names and count PA commands for each event. */
export function findDuplicates(paths) {
  const rows = [];
  for (const path of paths) {
    const { hooks = {} } = JSON.parse(readFileSync(path, 'utf8'));
    for (const [event, groups] of Object.entries(hooks)) for (const group of Array.isArray(groups) ? groups : []) for (const { command } of group.hooks ?? []) {
      const runtime = /pa-codex-hook|codex-pa\/dist\/bridge\/hook\.js/.test(command) ? 'codex'
        : /claudecode-pa\/dist\/bridge\/hook\.js/.test(command) ? 'claudecode' : undefined;
      if (runtime) rows.push({ runtime, event, path });
    }
  }
  // Codex needs one saved entry for each event. PA supplies the Claude Code
  // entries at launch, so any saved entry runs the same hook again.
  return rows.filter(row => row.runtime === 'claudecode' || rows.filter(other => other.runtime === row.runtime && other.event === row.event).length > 1);
}

const help = `Usage: node scripts/release/hook-release.mjs <command> [options]

Prepare and control the approved PAPC hook release for a PA installation.
Run it as the account that owns the authority directory.

  describe   --packages <dir>                       List the PA files a release must name
  compare    --closure <dir> [--manifest <file>]    Compare a PAPC closure with its approved list
  candidate  --closure <dir> --packages <dir>... --generation <name> --origin <text>
             --out <file> [--timing <file>]         Write a release record. Grants nothing
  init       --authority <dir> --purpose <installation|isolated-trial>
  locate     --packages <dir> --authority <dir> --purpose <purpose>
                                                    Point one local PA copy at the authority
  publish    --authority <dir> --closure <dir> --record <file> --decision <file>
  activate   --authority <dir> --generation <name|none>
                                                    Select a release for new launches or roll back
  withdraw   --authority <dir> --generation <name>  Stop a release, including running checks
  retire     --authority <dir> --generation <name>  Delete a release after its sessions have ended
  status     --authority <dir>
  duplicates --config <file>...                     Find repeated PA entries in JSON hook files. Changes nothing`;

function main(argv) {
  const command = argv[0];
  if (!command || command === '--help' || command === 'help') { console.log(help); return; }
  const string = { type: 'string' };
  const { values } = parseArgs({ args: argv.slice(1), options: { closure: string, manifest: string, generation: string, origin: string,
    out: string, timing: string, authority: string, purpose: string, record: string, decision: string, packages: { type: 'string', multiple: true }, config: { type: 'string', multiple: true } } });
  const need = name => values[name] ?? fail(`The command needs --${name}`);
  const authority = values.authority && resolve(values.authority);
  const read = name => readFileSync(need(name), 'utf8');
  if (command === 'describe') console.log(text(describeDispatcher(need('packages')[0])).trimEnd());
  else if (command === 'compare') {
    const rows = verifyManifest(realpathSync(need('closure')), JSON.parse(readFileSync(values.manifest ?? approvedManifest, 'utf8')));
    if (rows.length) fail('The closure differs from the approved list: ' + rows.map(row => `${row.name} (${row.state})`).join(', '));
    console.log('The closure matches the approved list. This does not make it eligible.');
  } else if (command === 'candidate') {
    const result = candidate({ closure: need('closure'), packages: need('packages'), generation: need('generation'), origin: need('origin'),
      timing: values.timing && JSON.parse(read('timing')) });
    writeFileSync(need('out'), result.bytes, { flag: 'wx' });
    console.log(`Release record saved to ${values.out}. Nothing was published.\nRecord: ${result.id}\nScope: ${result.capabilities}\nNext: ask the release owner to review both and write a decision.`);
  } else if (command === 'init') { initialize(need('authority') && authority, need('purpose')); console.log('Authority created. No release is selected.'); }
  else if (command === 'locate') { locate(need('packages')[0], need('authority') && authority, need('purpose')); console.log('This PA copy now uses the authority. New launches check it.'); }
  else if (command === 'publish') {
    need('authority');
    publish(authority, { closure: need('closure'), record: read('record'), decision: JSON.parse(read('decision')) });
    console.log('Release published. New launches still use the earlier selection.\nNext: activate it when you are ready.');
  } else if (command === 'activate') {
    need('authority');
    const name = need('generation');
    activate(authority, name === 'none' ? null : name);
    console.log(name === 'none' ? 'No release is selected. New launches run without PA hooks.' : `New launches will use ${name}. Running sessions keep their release.`);
  } else if (command === 'withdraw') {
    need('authority');
    const { current } = withdraw(authority, need('generation'));
    console.log(`${values.generation} is withdrawn. Running sessions that use it now block checked tool calls.` +
      (current === values.generation ? '\nNew launches run without PA hooks until you activate an eligible release.' : ''));
  } else if (command === 'retire') { need('authority'); retire(authority, need('generation')); console.log(`${values.generation} was removed. Every session that used it has ended.`); }
  else if (command === 'status') { need('authority'); console.log(text(status(authority)).trimEnd()); }
  else if (command === 'duplicates') {
    const rows = findDuplicates(need('config'));
    if (rows.length) fail('PA hooks are registered more than once: ' + rows.map(row => `${row.runtime} ${row.event} in ${row.path}`).join(', ') + '. Keep one Codex entry for each event and no saved Claude Code entry');
    console.log('No repeated PA entry was found in these files. Other configuration layers were not checked.');
  } else fail('Unknown command');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) {
    const known = error.expected || error.code?.startsWith?.('ERR_PARSE_ARGS');
    console.error('Hook release command stopped.\n' + formatBoundedFiveFieldDiagnostic({
      condition: 'The requested release step did not complete', source: 'PA hook release tool',
      reason: known ? error.message : 'The files, permissions or saved state could not be verified',
      correction: 'Check the inputs with --help, and an existing authority with the status command. Impact: read-only. Actor: operator. Approval: none. Prerequisite: access to the authority directory',
      resumeAction: 'Correct the cause and run the same command again. Every check runs again',
    }, 1900));
    process.exitCode = 1;
  }
}
