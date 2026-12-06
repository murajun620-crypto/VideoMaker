import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { rememberProjectSources, resolveProjectSources } from '../project-sources.mjs';

const nativeDatabase = globalThis.indexedDB;
const nativeHandle = globalThis.FileSystemHandle;
after(() => {
  globalThis.indexedDB = nativeDatabase;
  globalThis.FileSystemHandle = nativeHandle;
});

class SourceHandle {
  constructor(name, { entries, permission = 'granted' } = {}) {
    this.name = name;
    this.kind = entries ? 'directory' : 'file';
    this.entries = entries;
    this.permission = permission;
    this.queries = 0;
  }

  queryPermission(options) {
    assert.deepEqual(options, { mode: 'read' });
    this.queries++;
    return this.permission;
  }

  requestPermission() { assert.fail('Permissions must be requested by the UI.'); }
  getFile() { return new File(['source'], this.name); }

  getDirectoryHandle(name) {
    const entry = this.entries[name];
    if (entry?.kind !== 'directory') throw new DOMException('Missing directory', 'NotFoundError');
    return entry;
  }

  getFileHandle(name) {
    const entry = this.entries[name];
    if (entry?.kind !== 'file') throw new DOMException('Missing file', 'NotFoundError');
    return entry;
  }
}

globalThis.FileSystemHandle = SourceHandle;

function useDatabase({ abortWrites = false } = {}) {
  const values = new Map();
  const reads = [];
  const database = {
    close() {},
    transaction(_store, mode) {
      const pending = new Map();
      const transaction = {
        objectStore: () => ({
          add(handle, id) { pending.set(id, handle); },
          get(id) {
            reads.push(id);
            const request = { result: values.get(id) };
            queueMicrotask(() => request.onsuccess());
            return request;
          },
        }),
      };
      if (mode === 'readwrite') queueMicrotask(() => {
        if (abortWrites) {
          transaction.onabort();
        } else {
          for (const [id, handle] of pending) values.set(id, handle);
          transaction.oncomplete();
        }
      });
      return transaction;
    },
  };
  globalThis.indexedDB = {
    open() {
      const request = { result: database };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
  return { values, reads };
}

function source(path, sourceHandle) {
  return { path, file: new File(['original'], path.split('/').at(-1)), sourceHandle };
}

test('stores each root handle once and keeps file data and transient handles out of the persisted references', async () => {
  const { values } = useDatabase();
  const directory = new SourceHandle('Folder', { entries: {} });
  const single = new SourceHandle('single.mov');
  const inputs = [source('Folder/one.mov', directory), source('Folder/two.mov', directory), source('single.mov', single), source('ordinary.mov')];
  const saved = await rememberProjectSources(inputs);
  assert.deepEqual([...values.values()], [directory, single]);
  assert.equal(saved[0].sourceId, saved[1].sourceId);
  assert.notEqual(saved[0].sourceId, saved[2].sourceId);
  assert.ok(saved.slice(0, 3).every(({ sourceId }) => /^[a-f0-9-]{36}$/.test(sourceId)));
  assert.deepEqual(saved.map(({ file }) => file), inputs.map(({ file }) => file));
  assert.ok(saved.every((entry) => !('sourceHandle' in entry)));
  assert.equal(saved[3].sourceId, undefined);
});

test('leaves imported files available when the database is unavailable or the write aborts', async () => {
  const { values } = useDatabase({ abortWrites: true });
  const { file, path, sourceHandle } = source('single.mov', new SourceHandle('single.mov'));
  assert.deepEqual(await rememberProjectSources([{ file, path, sourceHandle }]), [{ file, path }]);
  assert.equal(values.size, 0);
  globalThis.indexedDB = undefined;
  assert.deepEqual(await rememberProjectSources([{ file, path, sourceHandle }]), [{ file, path }]);
  assert.deepEqual(await resolveProjectSources([{ path, sourceId: crypto.randomUUID() }]), { matches: [], requests: [] });
});

test('reconnects exact paths, omits missing clips, and requests only real roots awaiting permission', async () => {
  const { values, reads } = useDatabase();
  const first = new SourceHandle('one.mov');
  const second = new SourceHandle('two.mov');
  const nested = new SourceHandle('Series', { entries: { 'one.mov': first } });
  const folder = new SourceHandle('Folder', { entries: { Series: nested, 'two.mov': second } });
  const flat = new SourceHandle('same.mov');
  const prompt = new SourceHandle('Prompt', { permission: 'prompt', entries: {} });
  const denied = new SourceHandle('Denied', { permission: 'denied', entries: {} });
  const [root, single, pending, blocked] = await rememberProjectSources([
    source('Folder/Series/one.mov', folder), source('same.mov', flat), source('Prompt/later.mov', prompt), source('Denied/skip.mov', denied),
  ]);
  const fakeId = crypto.randomUUID();
  values.set(fakeId, { kind: 'directory', name: 'Fake', queryPermission: () => 'prompt', requestPermission() {} });
  const valid = [root, { ...single, path: 'Cam/same.mov' }, { ...root, path: 'Folder/two.mov' }];
  const invalid = [
    { ...root, path: 'Folder/absent.mov' }, { ...root, path: 'Other/Series/one.mov' },
    { ...root, path: 'Folder/../two.mov' }, { ...root, path: 'Folder\\two.mov' },
    { ...single, path: 'Same.mov' }, { ...single, path: 'C:/same.mov' },
    { ...root, path: 'Folder/two.mov', sourceId: 'unsaved' },
    { path: 'Fake/skip.mov', sourceId: fakeId },
  ];
  const { matches, requests } = await resolveProjectSources([valid[0], ...invalid, pending, blocked, ...valid.slice(1)]);
  assert.deepEqual(matches.map(({ clip }) => clip), valid);
  assert.deepEqual(matches.map(({ file }) => file.name), ['one.mov', 'same.mov', 'two.mov']);
  assert.deepEqual(requests, [prompt]);
  assert.equal(folder.queries, 1);
  assert.equal(flat.queries, 1);
  assert.equal(prompt.queries, 1);
  assert.equal(denied.queries, 1);
  assert.equal(reads.length, 5);
});
