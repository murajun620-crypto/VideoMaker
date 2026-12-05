const allowedWorker = new URL('./media-export.mjs', import.meta.url);
const progressBar = document.getElementById('progress');
const percent = document.getElementById('percent');

function connect({ origin, source, data, ports }) {
  if (origin !== location.origin || source !== parent || parent === window
    || data?.type !== 'matchcut-open-export-worker' || ports.length !== 1) return;
  const [port] = ports;
  window.removeEventListener('message', connect);

  let worker;
  try {
    const url = new URL(data.workerUrl);
    if (url.origin !== allowedWorker.origin || url.pathname !== allowedWorker.pathname
      || url.username || url.password || url.hash || !crossOriginIsolated
      || typeof SharedArrayBuffer !== 'function') throw new Error('Isolated export is unavailable.');
    worker = new Worker(url, { type: 'module', name: 'videomaker-export' });
  } catch {
    port.postMessage({ type: 'unavailable' });
    port.close();
    return;
  }

  const terminate = () => {
    worker.terminate();
    port.close();
  };
  window.addEventListener('pagehide', terminate, { once: true });
  worker.addEventListener('message', ({ data, ports }) => {
    if (data?.type === 'progress' && Number.isFinite(data.progress)) {
      const value = Math.max(0, Math.min(0.99, data.progress));
      if (progressBar) progressBar.value = value;
      if (percent) percent.textContent = `${Math.floor(value * 100)}%`;
    }
    try {
      port.postMessage({ type: 'message', data }, ports);
    } catch {
      port.postMessage({ type: 'messageerror' });
    }
  });
  worker.addEventListener('messageerror', () => port.postMessage({ type: 'messageerror' }));
  worker.addEventListener('error', (event) => {
    event.preventDefault();
    port.postMessage({ type: 'error', message: event.message });
  });
  port.addEventListener('message', ({ data }) => {
    if (data?.type === 'terminate') terminate();
    if (data?.type === 'message') {
      try {
        worker.postMessage(data.data, data.transfer);
      } catch (error) {
        port.postMessage({ type: 'error', message: error.message });
      }
    }
  });
  port.addEventListener('messageerror', () => port.postMessage({ type: 'messageerror' }));
  port.start();
  port.postMessage({ type: 'ready', showsProgress: Boolean(progressBar && percent) });
}

window.addEventListener('message', connect);
