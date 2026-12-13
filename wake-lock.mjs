async function release(lock) {
  try {
    if (!lock.released) await lock.release();
  } catch {
    // The browser can release the lock independently of the editor.
  }
}

export function createWakeLock({
  onState = () => {}, document = globalThis.document, navigator = globalThis.navigator,
} = {}) {
  let active = false;
  let state;
  let lock;
  let pending;

  function publish(next) {
    if (next === state) return;
    state = next;
    try { onState(next); } catch { /* Keep the lock lifecycle independent of the display. */ }
  }

  function inactiveState() {
    if (!active) return 'idle';
    if (document?.visibilityState === 'hidden') return 'hidden';
    return undefined;
  }

  async function acquire(attempt, wakeLock) {
    let candidate;
    try {
      candidate = await wakeLock.request('screen');
      const inactive = inactiveState();
      if (pending !== attempt) {
        void release(candidate);
        return;
      }
      if (inactive || candidate.released) {
        pending = undefined;
        void release(candidate);
        publish(inactive ?? 'unavailable');
        return;
      }
      candidate.addEventListener('release', () => {
        if (lock !== candidate) return;
        lock = undefined;
        publish(inactiveState() ?? 'unavailable');
      }, { once: true });
      lock = candidate;
      pending = undefined;
      publish('active');
    } catch {
      if (candidate) void release(candidate);
      if (pending !== attempt) return;
      pending = undefined;
      publish(inactiveState() ?? 'unavailable');
    }
  }

  function refresh() {
    const inactive = inactiveState();
    if (inactive) {
      pending = undefined;
      const previous = lock;
      lock = undefined;
      if (previous) void release(previous);
      publish(inactive);
      return;
    }
    if (lock || pending) return;
    const wakeLock = navigator?.wakeLock;
    if (typeof wakeLock?.request !== 'function') {
      publish('unavailable');
      return;
    }
    const attempt = {};
    pending = attempt;
    publish('pending');
    if (pending === attempt) void acquire(attempt, wakeLock);
  }

  document?.addEventListener('visibilitychange', refresh);
  publish('idle');
  return {
    setActive(value) {
      const next = Boolean(value);
      if (next === active) return;
      active = next;
      refresh();
    },
  };
}
