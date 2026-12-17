import assert from 'node:assert/strict';
import test from 'node:test';
import { missingPiInterfaces } from './pi-host.mjs';

const markers = Object.freeze({
  PA_READ_PUBLICATION_VERSION: 'pa-read-publication/v1',
  PA_EXTENSION_PATH_FILTER_VERSION: 'pa-extension-path-filter/v1',
  PA_WORKSPACE_PRIVATE_STREAM_VERSION: 'pa-workspace-private-stream/v1',
});

test('all three v1 declarations satisfy the interface probe', () => {
  assert.deepEqual(missingPiInterfaces(markers), []);
});

for (const name of Object.keys(markers)) {
  test(`reports missing ${name}`, () => {
    const host = { ...markers };
    delete host[name];
    assert.deepEqual(missingPiInterfaces(host), [name]);
  });

  test(`rejects a different version of ${name}`, () => {
    const host = { ...markers, [name]: markers[name].replace('/v1', '/v2') };
    assert.deepEqual(missingPiInterfaces(host), [name]);
  });
}

test('empty and version-only hosts lack all three interfaces', () => {
  for (const host of [{}, { VERSION: '1.6.0' }, { VERSION: '1.7.0' }]) {
    assert.deepEqual(missingPiInterfaces(host).sort(), Object.keys(markers).sort());
  }
});
