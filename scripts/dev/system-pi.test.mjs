// Keep PAP-448's portable checks in the root driver inventory. The Nix smoke
// owns installed host discovery, ABI and closure checks.
import './pap-448/pi-host.test.mjs';
import './pap-448/events.test.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { inventory, selectByChange } from './test-inventory.mjs';

const all = inventory();

test('system Pi launch changes retain adapter, resume, retry and manifest checks', () => {
  const pi = 'packages/pi-pa/src/';
  for (const source of ['adapter.ts', 'selected-pi-launch.ts', 'selected-pi-resume.ts']) {
    const plan = selectByChange([pi + source], all);
    assert.equal(plan.fallback, undefined);
    const files = new Set(plan.selected.map(entry => entry.file));
    for (const name of ['run', 'selected-pi-launch', 'pap-167-retry-smoke']) {
      assert.ok(files.has(pi + '__tests__/' + name + '.test.ts'), source + ' should select ' + name);
    }
    assert.ok(files.has('packages/pa-core/src/__tests__/interactions-catalogue.test.ts'));
    assert.deepEqual(plan.stages, all.stages);
  }
});

test('system Pi packaging changes fall back to all files, including manual and retiring cases', () => {
  for (const path of ['flake.nix', 'flake.lock', 'scripts/nix-store-output-smoke.sh', 'scripts/dev/pap-448/pi-host.mjs']) {
    const plan = selectByChange([path], all);
    assert.ok(plan.fallback.includes(path));
    assert.deepEqual(plan.selected.map(entry => entry.file), all.entries.map(entry => entry.file));
    assert.deepEqual(plan.stages, all.stages);
    assert.equal(plan.omitted.length, 0);
  }
});
