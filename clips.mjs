const QUICKTIME_EPOCH = Date.UTC(1904, 0, 1);
const CAPTURE_DATE_KEY = 'com.apple.quicktime.creationdate';
const utf8 = new TextDecoder();
const filenameOrder = new Intl.Collator('ja', { numeric: true });

export function isVideoFile(file) {
  return /^video\//i.test(file.type) || /\.(mov|mp4|m4v|webm)$/i.test(file.name);
}

async function readView(file, start, length) {
  return new DataView(await file.slice(start, start + length).arrayBuffer());
}

function decodeText(view, start = 0, length = view.byteLength - start) {
  return utf8.decode(new Uint8Array(view.buffer, view.byteOffset + start, length));
}

async function* atoms(file, start, end) {
  let offset = start;
  while (offset + 8 <= end) {
    const header = await readView(file, offset, Math.min(16, end - offset));
    const declaredSize = header.getUint32(0);
    let size = declaredSize || end - offset;
    let headerSize = 8;
    if (declaredSize === 1) {
      if (header.byteLength < 16) return;
      size = Number(header.getBigUint64(8));
      headerSize = 16;
    }

    if (!Number.isSafeInteger(size) || size < headerSize || size > end - offset) return;
    const atomEnd = offset + size;
    yield {
      type: decodeText(header, 4, 4),
      index: header.getUint32(4),
      start: offset + headerSize,
      end: atomEnd,
    };
    offset = atomEnd;
  }
}

async function captureKeyIndex(file, keys) {
  if (keys.end - keys.start < 8) return null;
  const header = await readView(file, keys.start, 8);
  const count = header.getUint32(4);
  let offset = keys.start + 8;
  for (let index = 1; index <= count && offset + 8 <= keys.end; index += 1) {
    const entry = await readView(file, offset, 8);
    const size = entry.getUint32(0);
    if (size < 8 || size > keys.end - offset) return null;
    if (size === 8 + CAPTURE_DATE_KEY.length && decodeText(entry, 4, 4) === 'mdta') {
      const key = await readView(file, offset + 8, size - 8);
      if (decodeText(key) === CAPTURE_DATE_KEY) return index;
    }
    offset += size;
  }
  return null;
}

function parseCaptureDate(value) {
  // A timezone is necessary to compare recordings from phones with different settings.
  const text = value.replace(/\0+$/, '').trim();
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z|[+-]\d{2}:?\d{2})$/i.exec(text);
  if (!match) return null;
  const [, date, time, rawZone] = match;
  const zone = rawZone.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const timestamp = Date.parse(`${date}T${time}${zone}`);
  return Number.isFinite(timestamp) ? timestamp : null;
}

async function captureFromMetadata(file, metadata) {
  // QuickTime uses a plain meta atom. ISO base media can add four version/flag bytes.
  for (const start of [metadata.start, metadata.start + 4]) {
    let keys;
    let items;
    for await (const child of atoms(file, start, metadata.end)) {
      if (child.type === 'keys') keys = child;
      if (child.type === 'ilst') items = child;
      if (keys && items) break;
    }
    if (!keys || !items) continue;

    const keyIndex = await captureKeyIndex(file, keys);
    if (keyIndex === null) continue;
    for await (const item of atoms(file, items.start, items.end)) {
      if (item.index !== keyIndex) continue;
      for await (const data of atoms(file, item.start, item.end)) {
        const valueLength = data.end - data.start - 8;
        if (data.type !== 'data' || valueLength <= 0 || valueLength > 1024) continue;
        const value = await readView(file, data.start + 8, valueLength);
        const timestamp = parseCaptureDate(decodeText(value));
        if (timestamp !== null) return timestamp;
      }
    }
  }
  return null;
}

async function captureFromUserData(file, userData) {
  for await (const atom of atoms(file, userData.start, userData.end)) {
    if (atom.type === 'meta') {
      const timestamp = await captureFromMetadata(file, atom);
      if (timestamp !== null) return timestamp;
    }
  }
  return null;
}

async function readMovieHeader(file, atom) {
  if (atom.end - atom.start < 8) return null;
  const header = await readView(file, atom.start, Math.min(32, atom.end - atom.start));
  const version = header.getUint8(0);
  if (version !== 0 && version !== 1) return null;
  if (version === 1 && header.byteLength < 12) return null;
  const seconds = version === 1 ? Number(header.getBigUint64(4)) : header.getUint32(4);
  const timestamp = Number.isSafeInteger(seconds) && seconds !== 0 ? QUICKTIME_EPOCH + seconds * 1000 : null;

  let durationMs = null;
  const timescaleOffset = version === 1 ? 20 : 12;
  if (header.byteLength >= (version === 1 ? 32 : 20)) {
    const timescale = header.getUint32(timescaleOffset);
    const ticks = version === 1 ? header.getBigUint64(timescaleOffset + 4) : BigInt(header.getUint32(timescaleOffset + 4));
    // An all-ones duration is reserved for movies whose duration is unknown.
    const unknown = version === 1 ? 0xffffffffffffffffn : 0xffffffffn;
    if (timescale && ticks > 0n && ticks !== unknown) {
      const milliseconds = Number(ticks) / timescale * 1000;
      if (Number.isSafeInteger(Math.ceil(milliseconds))) durationMs = milliseconds;
    }
  }
  return {
    timestamp: timestamp !== null && Number.isFinite(new Date(timestamp).getTime()) ? timestamp : null,
    durationMs,
  };
}

async function readMovieCapture(file) {
  let topLevelTime = null;
  let movieHeader = null;
  for await (const atom of atoms(file, 0, file.size)) {
    if (atom.type === 'meta' && topLevelTime === null) {
      topLevelTime = await captureFromMetadata(file, atom);
    }
    if (atom.type !== 'moov') continue;

    let directTime = null;
    let userDataTime = null;
    for await (const child of atoms(file, atom.start, atom.end)) {
      if (child.type === 'meta' && directTime === null) {
        directTime = await captureFromMetadata(file, child);
      }
      if (child.type === 'udta' && userDataTime === null) {
        userDataTime = await captureFromUserData(file, child);
      }
      if (child.type === 'mvhd' && movieHeader === null) {
        movieHeader = await readMovieHeader(file, child);
      }
      if (directTime !== null && movieHeader) break;
    }
    const recorded = directTime ?? userDataTime;
    if (recorded !== null) return { timestamp: recorded, source: 'recorded', durationMs: movieHeader?.durationMs ?? null };
  }
  const durationMs = movieHeader?.durationMs ?? null;
  if (topLevelTime !== null) return { timestamp: topLevelTime, source: 'recorded', durationMs };
  if (movieHeader?.timestamp != null) return { timestamp: movieHeader.timestamp, source: 'container', durationMs };
  return { timestamp: null, durationMs };
}

export async function readCaptureTime(file) {
  let durationMs = null;
  try {
    const embedded = await readMovieCapture(file);
    if (embedded.timestamp !== null) return embedded;
    durationMs = embedded.durationMs;
  } catch {
    // An unreadable container can still be placed using the file's timestamp.
  }
  if (Number.isFinite(file.lastModified) && Number.isFinite(new Date(file.lastModified).getTime())) {
    return { timestamp: file.lastModified, source: 'modified', durationMs };
  }
  return { timestamp: null, source: 'unknown', durationMs };
}

export function compareClips(a, b) {
  const timeA = a.timestamp ?? Infinity;
  const timeB = b.timestamp ?? Infinity;
  if (timeA !== timeB) return timeA < timeB ? -1 : 1;
  const pathA = a.path || a.file?.webkitRelativePath || a.file?.name || a.name || '';
  const pathB = b.path || b.file?.webkitRelativePath || b.file?.name || b.name || '';
  return filenameOrder.compare(pathA, pathB);
}

function joinSourcePath(directory, name) {
  return [directory, name].filter(Boolean).join('/');
}

function droppedSource(file, directory = '') {
  const path = directory ? joinSourcePath(directory, file.name) : file.webkitRelativePath || file.name;
  return { file, path };
}

async function walkFileHandle(handle, result, directory = '', sourceHandle = handle) {
  try {
    if (handle.kind === 'file') {
      const file = await handle.getFile();
      result.sources.push({ file, path: joinSourcePath(directory, handle.name), sourceHandle });
    } else if (handle.kind === 'directory') {
      const path = joinSourcePath(directory, handle.name);
      for await (const entry of handle.values()) {
        await walkFileHandle(entry, result, path, sourceHandle);
      }
    }
  } catch (error) {
    // A renamed or unreadable child should not prevent importing its siblings.
    result.error ??= error;
  }
}

export async function getHandleSources(handles) {
  const result = { sources: [], error: null };
  for (const handle of handles) await walkFileHandle(handle, result);
  if (!result.sources.length && result.error) throw result.error;
  return result.sources;
}

async function walkFileEntry(entry, sources, directory = '') {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    sources.push(droppedSource(file, directory));
  } else if (entry.isDirectory) {
    const path = joinSourcePath(directory, entry.name);
    const reader = entry.createReader();
    let entries = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    while (entries.length) {
      for (const child of entries) await walkFileEntry(child, sources, path);
      entries = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    }
  }
}

function readDropItem(item) {
  // These accessors must all be called while the synchronous drop event is active.
  let handle;
  let entry;
  let file;
  try {
    handle = item.getAsFileSystemHandle?.().catch(() => null);
  } catch {
    // Legacy entries are available in browsers without file handles.
  }
  try {
    entry = (item.getAsEntry ?? item.webkitGetAsEntry)?.call(item);
  } catch {
    // Flat file drops can still be read from the item or DataTransfer.files.
  }
  try {
    file = item.getAsFile();
  } catch {
    // Directory drops may only expose an entry or handle.
  }
  return { handle, entry, file };
}

async function resolveDropItem({ handle, entry, file }) {
  const access = await handle;
  const result = { sources: [], error: null };
  if (access) {
    await walkFileHandle(access, result);
    if (!result.error) return result.sources;
  }
  if (entry) {
    const legacySources = [];
    try {
      await walkFileEntry(entry, legacySources);
    } catch {
      // Keep readable entries found before a legacy traversal failed.
    }
    if (legacySources.length) {
      const nativePaths = new Set(result.sources.map(({ path }) => path));
      return [...result.sources, ...legacySources.filter(({ path }) => !nativePaths.has(path))];
    }
  }
  if (result.sources.length) return result.sources;
  if (access?.kind === 'directory' || entry?.isDirectory) return [];
  return file ? [droppedSource(file)] : null;
}

export async function getDroppedSources(dataTransfer) {
  if (!dataTransfer) return [];
  const fallback = Array.from(dataTransfer.files ?? [], (file) => droppedSource(file));
  const items = Array.from(dataTransfer.items ?? [])
    .filter(item => item.kind === 'file')
    .map(readDropItem);
  if (!items.length) return fallback;
  const results = await Promise.all(items.map(resolveDropItem));
  if (results.every(sources => sources === null)) return fallback;
  return results.flatMap(sources => sources ?? []);
}

export async function getDroppedFiles(dataTransfer) {
  return (await getDroppedSources(dataTransfer)).map(({ file }) => file);
}
