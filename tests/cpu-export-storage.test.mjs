import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanupCpuExportStorage, openCpuHelperWriter } from '../cpu-export-storage.mjs';

const id = '01234567-89ab-cdef-0123-456789abcdef';
const name = `matchcut-cpu-export-${id}`;

function mockDirectory(t, removeEntry) {
  Object.defineProperty(navigator, 'storage', {
    value: { getDirectory: async () => ({ removeEntry }) }, configurable: true,
  });
  t.after(() => { delete navigator.storage; });
}

test('cleanup waits for both nested encoders after the parent has stopped', {
  skip: !globalThis.navigator?.locks, timeout: 3000,
}, async (t) => {
  const removed = [];
  mockDirectory(t, async (entry, options) => removed.push([entry, options]));
  const first = await openCpuHelperWriter({ name });
  const second = await openCpuHelperWriter({ name });
  const cleanup = cleanupCpuExportStorage(id);
  await new Promise(setImmediate);
  assert.equal(removed.length, 0);
  first.close();
  await new Promise(setImmediate);
  assert.equal(removed.length, 0);
  second.close();
  await cleanup;
  assert.deepEqual(removed, [[name, { recursive: true }]]);
});

test('cleanup retries a released browser lock if the file is still closing', async (t) => {
  let elapsed = 0;
  let deleted = false;
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => { elapsed += ms; callback(); });
  mockDirectory(t, async (entry) => {
    assert.equal(entry, name);
    if (elapsed < 3000) throw new DOMException('File is closing', 'NoModificationAllowedError');
    deleted = true;
  });
  await cleanupCpuExportStorage(id);
  assert.equal(deleted, true);
});
