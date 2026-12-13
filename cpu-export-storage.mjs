import { Mp4OutputFile } from './mp4-output.mjs';

const PREFIX = 'matchcut-cpu-export-';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COPY_CHUNK = 8 * 1024 * 1024;
// When a parent and its nested encoders are terminated together, browser
// file handles can outlive the export's Web Lock by several seconds.
const RELEASE_DELAYS_MS = [40, 80, 160, 320, 640, 1280, 2000, 2000, 2000, 2000, 2000];

function directoryName(exportId, purpose) {
  if (typeof exportId !== 'string' || !UUID.test(exportId)) throw new TypeError('Invalid export ID.');
  if (purpose && purpose !== 'video' && purpose !== 'audio') throw new TypeError('Invalid storage purpose.');
  return `${PREFIX}${exportId.toLowerCase()}${purpose ? '-' + purpose : ''}`;
}

function quotaError(error) {
  if (error?.name !== 'QuotaExceededError') return error;
  const message = '書き出し用の一時保存領域が不足しています。空き容量を確保してから再試行してください。';
  return Object.assign(new Error(message, { cause: error }), { name: error.name });
}

async function storageRoot() {
  try {
    return await globalThis.navigator?.storage?.getDirectory?.();
  } catch (error) {
    if (error?.name === 'QuotaExceededError') throw quotaError(error);
    return undefined;
  }
}

async function removeEntry(directory, name, options) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await directory.removeEntry(name, options);
    } catch (error) {
      if (error?.name === 'NotFoundError') return;
      const delay = RELEASE_DELAYS_MS[attempt];
      if (!delay || !['NoModificationAllowedError', 'InvalidStateError'].includes(error?.name)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

function removeDirectory(root, name) {
  return removeEntry(root, name, { recursive: true });
}

async function holdLock(name, mode = 'exclusive') {
  const locks = globalThis.navigator?.locks;
  if (!locks) return () => {};
  let acquired;
  let failed;
  let release;
  const ready = new Promise((resolve, reject) => { acquired = resolve; failed = reject; });
  const finished = new Promise((resolve) => { release = resolve; });
  try {
    locks.request(name, { mode }, () => {
      acquired();
      return finished;
    }).catch(failed);
    await ready;
    return release;
  } catch {
    return () => {};
  }
}

function createMemoryStorage() {
  return {
    diskBacked: false,
    async createFile() {
      const output = new Mp4OutputFile();
      return {
        get size() { return output.size; },
        read(position, target) { return output.read(position, target); },
        write(position, data) { return output.write(position, data); },
        truncate(size) { output.truncate(size); },
        async finish() { return output.toBlob(); },
        close() {},
      };
    },
    async removeFile() {},
    async dispose() {},
    async detachOutput(file) { return file; },
  };
}

// A nested encoder can outlive its parent on cancellation. Keep a shared
// lock until this writer has closed, so exclusive cleanup waits for it too.
export async function openCpuHelperWriter(directory) {
  const release = await holdLock(directory.name, 'shared');
  const writer = createCpuFileWriter(directory);
  return {
    createFile: writer.createFile,
    close() {
      try { writer.close(); }
      finally { release(); }
    },
  };
}

function createCpuFileWriter(directory) {
  let closeActive;
  let opening = false;
  let disposed = false;
  return {
    async createFile(filename) {
      if (disposed || opening || closeActive) throw new Error('The CPU export storage is unavailable.');
      opening = true;
      let file;
      let handle;
      try {
        file = await directory.getFileHandle(filename, { create: true });
        handle = await file.createSyncAccessHandle();
        if (disposed) throw new Error('The CPU export storage is unavailable.');
        if (handle.getSize()) handle.truncate(0);
      } catch (error) {
        try { handle?.close(); }
        catch (closeError) { console.warn(closeError); }
        throw quotaError(error);
      } finally {
        opening = false;
      }
      let size = 0;
      const close = () => {
        if (closeActive !== close) return;
        try {
          handle.close();
        } finally {
          closeActive = undefined;
        }
      };
      closeActive = close;
      return {
        get size() { return size; },
        read(position, target) { return handle.read(target, { at: position }); },
        write(position, data) {
          let written = 0;
          try {
            while (written < data.byteLength) {
              const count = handle.write(data.subarray(written), { at: position + written });
              if (!count) throw new Error('書き出し用の一時ファイルに書き込めませんでした。');
              written += count;
              size = Math.max(size, position + written);
            }
            return written;
          } catch (error) {
            throw quotaError(error);
          }
        },
        truncate(length) {
          try {
            handle.truncate(length);
            size = length;
          } catch (error) {
            throw quotaError(error);
          }
        },
        async finish() {
          try {
            if (closeActive === close) {
              handle.flush();
              close();
            }
            return await file.getFile();
          } catch (error) {
            throw quotaError(error);
          }
        },
        close,
      };
    },
    close() {
      if (disposed) return;
      disposed = true;
      closeActive?.();
    },
  };
}

function createDiskStorage(root, directory, name, release) {
  const writer = createCpuFileWriter(directory);
  return {
    diskBacked: true,
    directory,
    createFile: writer.createFile,
    async removeFile(filename) { await removeEntry(directory, filename); },
    async dispose() {
      try {
        writer.close();
      } catch (error) {
        console.warn(error);
      }
      try {
        await removeDirectory(root, name);
      } catch (error) {
        // Keep the original export error. The parent retries cleanup after termination.
        console.warn(error);
      } finally {
        release();
      }
    },
    async detachOutput(file, onProgress) {
      const parts = [];
      try {
        for (let offset = 0; offset < file.size; offset += COPY_CHUNK) {
          const end = Math.min(offset + COPY_CHUNK, file.size);
          parts.push(new Blob([await file.slice(offset, end).arrayBuffer()]));
          onProgress?.(end / file.size);
        }
        return new Blob(parts, { type: file.type || 'video/mp4' });
      } catch (error) {
        throw quotaError(error);
      }
    },
  };
}

export async function createCpuExportStorage(exportId, purpose) {
  let name = exportId === undefined ? undefined : directoryName(exportId, purpose);
  if (typeof globalThis.FileSystemFileHandle?.prototype.createSyncAccessHandle !== 'function') return createMemoryStorage();
  const root = await storageRoot();
  if (!root) return createMemoryStorage();
  name ??= directoryName(globalThis.crypto.randomUUID(), purpose);
  const release = await holdLock(name, 'shared');
  let directory;
  try {
    directory = await root.getDirectoryHandle(name, { create: true });
    const probe = await directory.getFileHandle('probe', { create: true });
    (await probe.createSyncAccessHandle()).close();
    await removeEntry(directory, 'probe');
    return createDiskStorage(root, directory, name, release);
  } catch (error) {
    try {
      if (directory) await removeDirectory(root, name);
    } catch (cleanupError) {
      console.warn(cleanupError);
    } finally {
      release();
    }
    if (error?.name === 'QuotaExceededError') throw quotaError(error);
    return createMemoryStorage();
  }
}

export async function cleanupCpuExportStorage(exportId, purpose) {
  const name = directoryName(exportId, purpose);
  const root = await storageRoot();
  if (!root) return;
  const release = await holdLock(name);
  try {
    await removeDirectory(root, name);
  } finally {
    release();
  }
}
