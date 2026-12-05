const frameUrl = new URL('./encoder-frame.html', import.meta.url);
const serviceWorkerUrl = new URL('./cpu-isolation-sw.js', import.meta.url);
const mediaWorkerUrl = new URL('./media-export.mjs', import.meta.url);
const openTimeout = 3500;

async function abortable(promise, signal) {
  let cancel;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
    })]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

async function registerIsolation(signal) {
  const registration = await abortable(
    navigator.serviceWorker.register(serviceWorkerUrl, { scope: frameUrl.href }), signal,
  );
  if (registration.active?.state === 'activated') return;
  const worker = registration.installing || registration.waiting || registration.active;
  if (!worker) throw new Error('The encoder service worker is unavailable.');
  let check;
  try {
    await abortable(new Promise((resolve, reject) => {
      check = () => {
        if (worker.state === 'activated') resolve();
        if (worker.state === 'redundant') reject(new Error('The encoder service worker did not activate.'));
      };
      worker.addEventListener('statechange', check);
      check();
    }), signal);
  } finally {
    worker.removeEventListener('statechange', check);
  }
}

async function openIsolatedWorker(workerUrl, signal, deadline, showProgress) {
  await registerIsolation(deadline);
  deadline.throwIfAborted();
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.className = 'encoder-progress-frame';
  frame.title = 'MP4書き出しの進捗';
  frame.tabIndex = -1;
  frame.setAttribute('aria-hidden', 'true');
  frame.allow = 'cross-origin-isolated';
  frame.src = frameUrl.href;
  const { port1, port2 } = new MessageChannel();
  const transport = new EventTarget();
  let closed = false;
  transport.terminate = () => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener('abort', transport.terminate);
    port1.postMessage({ type: 'terminate' });
    port1.close();
    port2.close();
    frame.remove();
  };
  transport.postMessage = (data, transferOrOptions = []) => {
    if (closed) return;
    const transfer = Array.isArray(transferOrOptions) ? transferOrOptions : transferOrOptions.transfer ?? [];
    port1.postMessage({ type: 'message', data, transfer }, transfer);
  };

  try {
    await abortable(new Promise((resolve, reject) => {
      frame.addEventListener('load', () => {
        try {
          frame.contentWindow.postMessage({ type: 'matchcut-open-export-worker', workerUrl: String(workerUrl) },
            frameUrl.origin, [port2]);
        } catch (error) {
          reject(error);
        }
      }, { once: true });
      port1.addEventListener('message', ({ data, ports }) => {
        if (data.type === 'ready') {
          // A painted status panel lets Edge treat the encoder as visible during the job.
          frame.hidden = !showProgress || !data.showsProgress;
          resolve();
        }
        if (data.type === 'unavailable') reject(new Error('The encoder could not open an isolated worker.'));
        if (data.type === 'message') transport.dispatchEvent(new MessageEvent('message', { data: data.data, ports }));
        if (data.type === 'messageerror') transport.dispatchEvent(new MessageEvent('messageerror'));
        if (data.type === 'error') transport.dispatchEvent(new ErrorEvent('error', { message: data.message }));
      });
      port1.addEventListener('messageerror', () => transport.dispatchEvent(new MessageEvent('messageerror')));
      port1.start();
      document.body.append(frame);
    }), deadline);
    signal?.throwIfAborted();
    signal?.addEventListener('abort', transport.terminate, { once: true });
    return transport;
  } catch (error) {
    transport.terminate();
    throw error;
  }
}

export async function openExportWorker(workerUrl, signal, { showProgress = true } = {}) {
  signal?.throwIfAborted();
  const url = new URL(workerUrl, mediaWorkerUrl);
  if (url.origin !== mediaWorkerUrl.origin || url.pathname !== mediaWorkerUrl.pathname
    || url.username || url.password || url.hash) throw new TypeError('Invalid export worker URL.');
  if (!globalThis.crossOriginIsolated && typeof document !== 'undefined' && globalThis.navigator?.serviceWorker
    && typeof MessageChannel === 'function' && typeof AbortSignal.any === 'function') {
    try {
      const timeout = AbortSignal.timeout(openTimeout);
      const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
      return await openIsolatedWorker(url, signal, deadline, showProgress);
    } catch {
      signal?.throwIfAborted();
    }
  }
  return new Worker(url, { type: 'module', name: 'videomaker-export' });
}
