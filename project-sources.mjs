const DATABASE = 'matchcut-project-sources';
const STORE = 'handles';
const SOURCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isSourceHandle(handle) {
  return typeof globalThis.FileSystemHandle === 'function' && handle instanceof globalThis.FileSystemHandle
    && (handle.kind === 'file' || handle.kind === 'directory') && typeof handle.queryPermission === 'function';
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    let blocked = false;
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(new Error('The project source database is blocked.'));
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      if (blocked) database.close();
      else resolve(database);
    };
  });
}

export async function rememberProjectSources(sources) {
  const handles = new Set(sources.map(({ sourceHandle }) => sourceHandle).filter(isSourceHandle));
  const ids = new Map();
  if (handles.size) {
    let database;
    try {
      database = await openDatabase();
      const transaction = database.transaction(STORE, 'readwrite');
      const completed = new Promise((resolve) => {
        transaction.oncomplete = () => resolve(true);
        transaction.onabort = () => resolve(false);
      });
      const store = transaction.objectStore(STORE);
      for (const handle of handles) {
        try {
          const id = crypto.randomUUID();
          store.add(handle, id);
          ids.set(handle, id);
        } catch {
          // An unavailable or non-serializable handle does not prevent importing the file.
        }
      }
      if (!(await completed)) ids.clear();
    } catch {
      ids.clear();
    } finally {
      database?.close();
    }
  }

  return sources.map(({ sourceHandle, sourceId: previousId, ...source }) => {
    const sourceId = ids.get(sourceHandle);
    return sourceId ? { ...source, sourceId } : source;
  });
}

function pathParts(path) {
  if (typeof path !== 'string' || /[\\\0]/.test(path) || /^[a-z]:\//i.test(path)) return null;
  const parts = path.split('/');
  return parts.some((part) => !part || part === '.' || part === '..') ? null : parts;
}

function matchesHandle(handle, parts) {
  if (handle.kind === 'file') return handle.name === parts.at(-1);
  return parts.length > 1 && handle.name === parts[0];
}

async function readFile(handle, parts) {
  try {
    const name = parts.at(-1);
    if (handle.kind === 'directory') {
      for (const part of parts.slice(1, -1)) {
        handle = await handle.getDirectoryHandle(part);
        if (handle.name !== part) return null;
      }
      handle = await handle.getFileHandle(name);
      if (handle.name !== name) return null;
    }
    const file = await handle.getFile();
    return file.name === name ? file : null;
  } catch {
    return null;
  }
}

function readHandle(store, id) {
  return new Promise((resolve) => {
    const request = store.get(id);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(undefined);
  });
}

export async function resolveProjectSources(clips) {
  const groups = new Map();
  for (const [index, clip] of clips.entries()) {
    const { sourceId } = clip;
    const parts = pathParts(clip.path);
    if (!parts || typeof sourceId !== 'string' || !SOURCE_ID.test(sourceId)) continue;
    if (!groups.has(sourceId)) groups.set(sourceId, []);
    groups.get(sourceId).push({ index, clip, parts });
  }
  if (!groups.size) return { matches: [], requests: [] };

  let database;
  let sources;
  try {
    database = await openDatabase();
    const store = database.transaction(STORE, 'readonly').objectStore(STORE);
    sources = await Promise.all(Array.from(groups, async ([id, group]) => ({ group, handle: await readHandle(store, id) })));
  } catch {
    return { matches: [], requests: [] };
  } finally {
    database?.close();
  }

  const matches = [];
  const requests = await Promise.all(sources.map(async ({ group, handle }) => {
    if (!isSourceHandle(handle)) return null;
    const candidates = group.filter(({ parts }) => matchesHandle(handle, parts));
    if (!candidates.length) return null;
    try {
      const permission = await handle.queryPermission({ mode: 'read' });
      if (permission === 'prompt' && typeof handle.requestPermission === 'function') return handle;
      if (permission !== 'granted') return null;
      await Promise.all(candidates.map(async ({ index, clip, parts }) => {
        const file = await readFile(handle, parts);
        if (file) matches[index] = { clip, file };
      }));
    } catch {
      // A missing or revoked source can still be selected manually.
    }
    return null;
  }));

  return { matches: matches.filter(Boolean), requests: requests.filter(Boolean) };
}
