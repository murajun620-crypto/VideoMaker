// A suggestion for a Codex prompt only. Never use this history to authorize
// a YouTube request, resume an upload, or change the matching queue item.
const STORAGE_KEY = 'matchcut-highlight-destinations-v1';
const MAX_AGE = 30 * 24 * 60 * 60 * 1000;
const MAX_FILES = 100;
const SAMPLE = 4096;

function destination(settings) {
  const { channelId, channelTitle, playlistId, playlistTitle, privacy } = settings ?? {};
  const validId = value => typeof value === 'string' && /^[\w-]{1,128}$/.test(value);
  const title = value => typeof value === 'string' ? value.replace(/[\r\n]/g, ' ').trim().slice(0, 300) : '';
  if (!validId(channelId) || (playlistId && !validId(playlistId))) return null;
  return {
    channelId, channelTitle: title(channelTitle),
    playlistId: playlistId || '', playlistTitle: playlistId ? title(playlistTitle) : '',
    privacy: privacy === 'private' ? 'private' : 'unlisted',
  };
}

// Match a downloaded MP4 even if renamed. Hash a bounded sample, never
// allocate a full match or persist file paths, bytes or Google credentials.
async function fileKey(blob) {
  if (!blob?.size || !globalThis.crypto?.subtle) return null;
  const size = blob.size;
  const sample = size <= 3 * SAMPLE ? blob : new Blob([
    blob.slice(0, SAMPLE),
    blob.slice(Math.floor((size - SAMPLE) / 2), Math.floor((size + SAMPLE) / 2)),
    blob.slice(-SAMPLE),
  ]);
  const digest = await crypto.subtle.digest('SHA-256', await new Blob([String(size), ':', sample]).arrayBuffer());
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function localStorageIfAvailable() {
  try { return globalThis.localStorage; } catch { return null; }
}

export function createHighlightDestinations(storage = localStorageIfAvailable(), now = Date.now) {
  const keys = new WeakMap();
  let memory = [];
  let generation = 0;

  function save(entries) {
    memory = entries;
    try {
      if (entries.length) storage?.setItem(STORAGE_KEY, JSON.stringify(entries));
      else storage?.removeItem(STORAGE_KEY);
    } catch { storage = null; }
  }

  function read() {
    let data = memory;
    if (storage) {
      try { data = JSON.parse(storage.getItem(STORAGE_KEY) || '[]'); }
      catch { data = memory; }
    }
    if (!Array.isArray(data)) data = [];
    const entries = [];
    const time = now();
    for (const item of data) {
      if (!Number.isFinite(item?.time) || time < item.time || time - item.time >= MAX_AGE) continue;
      if (typeof item.key !== 'string' || !/^(?:last|[a-f0-9]{64})$/.test(item.key)) continue;
      const youtube = destination(item.youtube);
      if (youtube) entries.push({ key: item.key, time: item.time, youtube });
    }
    if (entries.length !== data.length) save(entries);
    return entries;
  }

  function put(key, youtube) {
    const entries = read().filter(entry => entry.key !== key);
    entries.unshift({ key, time: now(), youtube });
    let files = 0;
    save(entries.filter(entry => entry.key === 'last' || ++files <= MAX_FILES));
  }

  function keyFor(blob) {
    if (!keys.has(blob)) keys.set(blob, fileKey(blob).catch(() => null));
    return keys.get(blob);
  }

  read();
  return {
    get hasHistory() { return read().length > 0; },
    latest() { return read().find(item => item.key === 'last')?.youtube; },
    async lookup(file) {
      if (!read().some(item => item.key !== 'last')) return undefined;
      const key = await keyFor(file);
      return key ? read().find(item => item.key === key)?.youtube : undefined;
    },
    async remember(settings, { file, latest = true } = {}) {
      const youtube = destination(settings);
      if (!youtube) return;
      if (latest) put('last', youtube);
      if (!file) return;
      const start = generation;
      const key = await keyFor(file);
      if (key && start === generation) put(key, youtube);
    },
    clear(channelId) {
      generation++;
      save(channelId ? read().filter(item => item.youtube.channelId !== channelId) : []);
    },
  };
}
