#!/usr/bin/env node
// Check the approved PAPC closure with every Nix editor selection, and record
// the result. Verification reads the store again. It never trusts the record.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { sha256 } from '../../packages/pa-core/dist/tracked-hooks/installation.js';
import { approvedManifest, compareFiles, describeDispatcher, verifyManifest } from './hook-release.mjs';

const checkout = fileURLToPath(new URL('../../', import.meta.url));
export const variants = { neither: [false, false], 'vim-only': [true, false], 'proper-only': [false, true], both: [true, true] };
export const steps = ['release A', 'previews', 'A on six routes', 'B without rebuilding PA', 'stuck evaluator', 'C feature review',
  'withdraw B and roll back to A', 'tampering', 'no eligible release', 'opt-outs', 'orderly end'];

const flake = () => `builtins.getFlake "git+file://${realpathSync(checkout)}?submodules=1"`;
const constructor = (variant, authority) => {
  const [vim, proper] = variants[variant];
  const location = authority ? ` hookInstallation = { authority = ${JSON.stringify(authority)}; purpose = "isolated-trial"; };` : '';
  return `(${flake()}).lib.mkPaPlatform builtins.currentSystem { enablePiVimMode = ${vim}; enableProperBase = ${proper};${location} }`;
};
const nix = args => execFileSync('nix', args, { encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const evaluate = expr => nix(['eval', '--raw', '--impure', '--expr', `(${expr}).outPath`]);
const build = expr => nix(['build', '--impure', '--no-link', '--print-out-paths', '--expr', expr]);
const packagesOf = output => join(output, 'share/pa-platform/packages');

const observerModule = 'pa-core/dist/worktree-return/observer-selection.js';
/** The local observer module after exactly the values that flake.nix writes. */
export function installedObserver(source, { helper, digest, version, git }) {
  const values = { OBSERVER: helper, OBSERVER_DIGEST: digest, OBSERVER_VERSION: 'v' + version, OBSERVER_PROTOCOL: 'pa-treehouse-observation/v1', OBSERVER_GIT: git + '/bin' };
  for (const [name, value] of Object.entries(values)) {
    const parts = source.split(`@PA_${name}@`);
    assert.equal(parts.length, 2, `The local observer module needs one @PA_${name}@`);
    source = parts.join(value);
  }
  assert.doesNotMatch(source, /@PA_/, 'The local observer module has an unknown placeholder');
  return source;
}

/** Local PA files with the observer values this flake selects. The digest
 * comes from the helper file itself, never from a package or a record. */
export function expectedFiles() {
  const root = join(checkout, 'packages'), { files } = describeDispatcher(root);
  const selected = JSON.parse(nix(['eval', '--json', '--impure', '--expr', `let flake = ${flake()}; system = builtins.currentSystem; in
    if system != "x86_64-linux" then null else let observer = flake.packages.\${system}.treehouse-observe; in
    { helper = "\${observer}/bin/treehouse-observe"; version = observer.version; git = "\${flake.inputs.nixpkgs.legacyPackages.\${system}.git}"; }`]));
  // Other systems keep the placeholders and cannot start the observer.
  if (!selected) return files;
  const digest = sha256(readFileSync(selected.helper));
  console.error(`hook-smoke observer=${selected.helper} sha256=${digest} version=v${selected.version} git=${selected.git}/bin`);
  return { ...files, [observerModule]: sha256(installedObserver(readFileSync(join(root, observerModule), 'utf8'), { ...selected, digest })) };
}
let expected;

/** What the current flake and the store say about one selection. */
export function observe(variant, authority) {
  const output = evaluate(constructor(variant)), bound = evaluate(constructor(variant, authority));
  // A commit changes the package version label, and so its path.
  if ([output, bound].some(path => !existsSync(path))) return { output, bound };
  const files = describeDispatcher(packagesOf(bound)).files;
  return { output, bound, location: JSON.parse(readFileSync(join(packagesOf(bound), 'pa-core/dist/tracked-hooks/installation.json'), 'utf8')),
    unbound: !existsSync(join(packagesOf(output), 'pa-core/dist/tracked-hooks/installation.json')),
    fromPackage: compareFiles(files, describeDispatcher(packagesOf(output)).files),
    fromLocal: compareFiles(files, expected ??= expectedFiles()).map(item => ({ ...item, sha256: files[item.name] })) };
}

const vendor = 'pi-pa/dist/pi-extension/vendor/';
// Every tracked PA file must equal the independent local build with the
// observer values above. These are the only exceptions. Nix compiles the peer
// addon with its own toolchain. The editor selection writes the manifest and
// factory list and adds its own bundles.
const compiled = 'pa-core/dist/pi-task-peer.node';
const rewritten = [compiled, 'pi-pa/package.json', 'pi-pa/dist/pi-extension/bundled-editor-factories.js'];
export function unexplained(variant, rows) {
  const [vim, proper] = variants[variant];
  const bundles = [vim && vendor + 'pi-vimmode.js', proper && vendor + 'proper-base.js'].filter(Boolean);
  return [...rows.filter(item => !(item.state === 'changed' && rewritten.includes(item.name)) && !(item.state === 'extra' && bundles.includes(item.name))),
    ...bundles.filter(name => !rows.some(item => item.name === name)).map(name => ({ name, state: 'missing' }))];
}

/** Compare a record with fresh observations. An empty list means it holds. */
export function receiptProblems(receipt, observed, manifest) {
  const problems = [], problem = (variant, message) => problems.push(`${variant}: ${message}`);
  if (receipt?.schema !== 'pa-hook-receipt/v1' || typeof receipt.variants !== 'object' || !receipt.variants) return ['The record is not a hook receipt'];
  const files = Object.fromEntries(manifest.members.map(item => [item.path, item.sha256]));
  const extra = Object.keys(receipt.variants).filter(name => !Object.hasOwn(variants, name));
  if (extra.length) problems.push('Unknown selections: ' + extra.join(', '));
  const seen = new Set(), shared = new Map();
  for (const variant of Object.keys(variants)) {
    const row = receipt.variants[variant], actual = observed[variant];
    if (!row || !actual) { problem(variant, 'no installed result'); continue; }
    if (row.output !== actual.output || row.bound !== actual.bound) problem(variant, 'the paths do not match this source');
    if (!actual.location) { problem(variant, 'this source has no built package'); continue; }
    if (seen.has(row.output) || seen.has(row.bound) || row.output === row.bound) problem(variant, 'an output is reused');
    seen.add(row.output).add(row.bound);
    if (!actual.unbound) problem(variant, 'the ordinary package already selects an authority');
    if (actual.location.authority !== row.authority || actual.location.purpose !== 'isolated-trial') problem(variant, 'the package names another authority');
    if (actual.fromPackage.length) problem(variant, 'binding changed PA code');
    const drift = unexplained(variant, actual.fromLocal);
    if (drift.length) problem(variant, 'differs from the local build: ' + drift.map(item => item.name).join(', '));
    for (const { name, sha256 } of actual.fromLocal) {
      if (name !== compiled && !name.startsWith(vendor)) continue;
      if (shared.has(name) && shared.get(name) !== sha256) problem(variant, name + ' differs between selections');
      shared.set(name, sha256);
    }
    const trial = row.trial;
    if (trial?.result !== 'passed' || trial.installation !== 'nix' || trial.packages !== packagesOf(actual.bound)) { problem(variant, 'no passed trial of this package'); continue; }
    const missing = steps.filter(step => !trial.observations?.some(item => item.step === step));
    if (missing.length) problem(variant, 'the trial skipped: ' + missing.join(', '));
    if (!trial.files || compareFiles(trial.files, files).length) problem(variant, 'the trial used another PAPC closure');
  }
  return problems;
}

export async function record({ archive, work, evidence }) {
  mkdirSync(work, { recursive: true });
  const manifest = JSON.parse(readFileSync(approvedManifest, 'utf8'));
  const closure = build(`(${flake()}).lib.mkPapcHooks builtins.currentSystem (/. + ${JSON.stringify(realpathSync(archive))})`);
  assert.deepEqual(verifyManifest(closure, manifest), []);
  const names = Object.keys(variants), rows = {}, observed = {};
  for (const variant of names) {
    const authority = join(realpathSync(work), 'authority-' + variant);
    rows[variant] = { output: evaluate(constructor(variant)), authority, bound: build(constructor(variant, authority)) };
    observed[variant] = observe(variant, authority);
  }
  // Two at a time keeps the timed denials meaningful on a busy computer.
  const waiting = [...names];
  await Promise.all([0, 1].map(async () => {
    for (let variant; (variant = waiting.shift());) {
      const file = join(work, `trial-${variant}.json`), { bound, authority } = rows[variant];
      try {
        await promisify(execFile)(process.execPath, [join(checkout, 'scripts/release/hook-trial.mjs'), '--closure', closure, '--output', bound, '--authority', authority, '--evidence', file],
          { env: { ...process.env, TMPDIR: realpathSync(work) }, maxBuffer: 1 << 24 });
      } catch (error) { throw Error(`The ${variant} trial failed.\n${error.stdout}\n${error.stderr}`); }
      rows[variant].trial = JSON.parse(readFileSync(file, 'utf8'));
      console.error(`hook-smoke variant=${variant} package=${bound} trial=passed`);
    }
  }));
  for (const variant of names) rows[variant].fromLocal = observed[variant].fromLocal;
  const receipt = { schema: 'pa-hook-receipt/v1', closure, archive: manifest.archive, hosts: 'stand-ins', variants: rows };
  assert.deepEqual(receiptProblems(receipt, observed, manifest), []);

  // A captured success line with one real default output proves no selection.
  const captured = spawnSync('bash', [join(checkout, 'scripts/nix-store-output-smoke.sh')], { encoding: 'utf8',
    env: { ...process.env, PAP183_SMOKE_CAPTURE_FIXTURE: 'success', PAP183_SMOKE_TEST_FIXTURES: '1' } });
  assert.equal(captured.status, 0);
  const only = rows['vim-only'], bare = { output: only.output, authority: only.authority, bound: only.output, trial: { result: 'passed', text: captured.stdout } };
  const controls = {
    'captured text': captured.stdout,
    'captured text and the default output': { ...receipt, variants: { 'vim-only': bare } },
    'default output for every selection': { ...receipt, variants: Object.fromEntries(names.map(name => [name, only])) },
    ...Object.fromEntries(names.map(name => ['missing ' + name, { ...receipt, variants: Object.fromEntries(Object.entries(rows).filter(([key]) => key !== name)) }])),
  };
  receipt.rejected = {};
  for (const [name, control] of Object.entries(controls)) {
    receipt.rejected[name] = receiptProblems(control, observed, manifest);
    assert.ok(receipt.rejected[name].length, 'Accepted: ' + name);
  }
  writeFileSync(openSync(evidence, 'wx', 0o600), JSON.stringify(receipt, null, 2) + '\n');
  return receipt;
}

export function verify(path) {
  const receipt = JSON.parse(readFileSync(path, 'utf8'));
  const observed = Object.fromEntries(Object.entries(receipt.variants ?? {}).filter(([name]) => Object.hasOwn(variants, name))
    .map(([name, row]) => [name, observe(name, row.authority)]));
  return receiptProblems(receipt, observed, JSON.parse(readFileSync(approvedManifest, 'utf8')));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const string = { type: 'string' };
  const { values } = parseArgs({ options: { archive: string, work: string, evidence: string, verify: string } });
  if (values.verify) {
    const problems = verify(values.verify);
    if (problems.length) {
      console.error('The hook receipt does not match the installed packages.\n  ' + problems.join('\n  ') + '\nRun the Nix smoke again from this source.');
      process.exitCode = 1;
    } else console.log('The hook receipt matches four installed editor selections.\nReal AI hosts were not tested.');
  } else if (values.archive && values.work && values.evidence) {
    const { rejected } = await record(values);
    console.error(`hook-smoke closures=4/4 trials=4/4 rejected-controls=${Object.keys(rejected).length} hosts=stand-ins receipt=${values.evidence}`);
  } else {
    console.error('Usage: node scripts/release/hook-receipt.mjs --archive <approved PAPC archive> --work <directory> --evidence <new file>\n       node scripts/release/hook-receipt.mjs --verify <receipt>');
    process.exitCode = 2;
  }
}
