import test from 'node:test';
import assert from 'node:assert/strict';
import { createHighlightDestinations } from '../highlight-destinations.mjs';

function localStore() {
  const map = new Map();
  return {
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: key => map.delete(key),
    contents: () => [...map.values()].join(''),
  };
}

const a = {
  channelId: 'UC_A', channelTitle: '試合用', playlistId: 'PL_A', playlistTitle: '春季大会', privacy: 'unlisted',
};
const b = {
  channelId: 'UC_B', channelTitle: 'チームB', playlistId: 'PL_B', playlistTitle: '冬季大会', privacy: 'private',
};
const file = new File(['private media bytes'], 'チーム別の試合.mp4');

test('renamed files restore the correct destination after reload and keep the latest selection separate', async () => {
  const storage = localStore();
  const store = createHighlightDestinations(storage);
  await store.remember(a);
  await store.remember(b);
  await store.remember(a, { file, latest: false });
  const restored = createHighlightDestinations(storage);
  assert.deepEqual(restored.latest(), b);
  assert.deepEqual(await restored.lookup(new File([file], '名前変更 (2).mp4')), a);
  assert.equal(await restored.lookup(new File(['other file'], file.name)), undefined);
  assert.deepEqual(restored.latest(), b);
});

test('same-size MP4s with matching beginning and end use the middle sample too', async () => {
  const store = createHighlightDestinations(null);
  const pad = new Uint8Array(16_384);
  const first = new File([pad, 'A', pad], '同名.mp4');
  const second = new File([pad, 'B', pad], first.name);
  await store.remember(a, { file: first });
  await store.remember(b, { file: second });
  assert.deepEqual(await store.lookup(first), a);
  assert.deepEqual(await store.lookup(second), b);
});

test('explicitly clearing a playlist overrides the earlier value, including on a second tab', async () => {
  const storage = localStore();
  const first = createHighlightDestinations(storage);
  const second = createHighlightDestinations(storage);
  await first.remember(a, { file });
  await second.remember({ ...b, playlistId: '' }, { file });
  const none = { ...b, playlistId: '', playlistTitle: '' };
  assert.deepEqual(first.latest(), none);
  assert.deepEqual(await first.lookup(file), none);
  assert.doesNotMatch(storage.contents(), /PL_A|PL_B|春季大会|冬季大会/);
});

test('storage contains only suggestions and an opaque sample identifier, including for public games', async () => {
  const storage = localStore();
  const store = createHighlightDestinations(storage);
  await store.remember({
    ...a, privacy: 'public', accessToken: 'sample-token', clientId: 'sample-client',
    path: 'C:\\secret', title: '個人情報', description: '内部向け', uploadUrl: 'sample-url',
  }, { file });
  assert.deepEqual(await store.lookup(file), a);
  assert.doesNotMatch(storage.contents(), /public|sample-|secret|個人情報|内部向け|チーム別|private media bytes/);
  await store.remember({ channelId: 'invalid id', playlistId: 'PL_BAD' });
  assert.deepEqual(store.latest(), a);
});

test('history expires after 30 days, supports per-channel revocation and clearing while a read is pending', async () => {
  const storage = localStore();
  let now = 10;
  const store = createHighlightDestinations(storage, () => now);
  await store.remember(a, { file });
  const other = new Blob(['other']);
  await store.remember(b, { file: other });
  store.clear(b.channelId);
  assert.equal(store.latest(), undefined);
  assert.equal(await store.lookup(other), undefined);
  assert.deepEqual(await store.lookup(file), a);
  now += 30 * 24 * 60 * 60 * 1000;
  assert.equal(store.hasHistory, false);
  assert.equal(storage.contents(), '');
  const pending = store.remember(b, { file: new Blob(['new video']) });
  store.clear();
  await pending;
  assert.equal(storage.contents(), '');
});

test('storage restrictions do not prevent in-tab suggestions or a successful export', async () => {
  const fail = () => { throw new Error('disabled'); };
  const store = createHighlightDestinations({ getItem: fail, setItem: fail, removeItem: fail });
  await store.remember(a, { file });
  assert.deepEqual(await store.lookup(file), a);
  await store.remember(b, { file: { size: 100_000, slice: fail } });
  assert.deepEqual(store.latest(), b);
  assert.equal(store.hasHistory, true);
});
