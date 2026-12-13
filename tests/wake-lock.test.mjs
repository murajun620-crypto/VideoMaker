import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWakeLock } from '../wake-lock.mjs';

class Sentinel extends EventTarget {
  released = false;
  releaseCalls = 0;

  interrupt() {
    this.released = true;
    this.dispatchEvent(new Event('release'));
  }

  async release() {
    this.releaseCalls++;
    this.interrupt();
  }
}

function fixture({ supported = true } = {}) {
  const states = [];
  const requests = [];
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const navigator = supported ? { wakeLock: {
    request(type) {
      assert.equal(type, 'screen');
      const request = Promise.withResolvers();
      requests.push(request);
      return request.promise;
    },
  } } : {};
  const { setActive } = createWakeLock({ document, navigator, onState: (state) => states.push(state) });
  return { states, requests, setActive, visibility(state) {
    document.visibilityState = state;
    document.dispatchEvent(new Event('visibilitychange'));
  } };
}

test('holds one screen lock during work and releases it after completion', async () => {
  const { states, requests, setActive } = fixture();
  setActive(true);
  setActive(true);
  assert.deepEqual(states, ['idle', 'pending']);
  assert.equal(requests.length, 1);
  const lock = new Sentinel();
  requests[0].resolve(lock);
  await Promise.resolve();
  assert.equal(states.at(-1), 'active');
  setActive(false);
  setActive(false);
  assert.equal(lock.releaseCalls, 1);
  assert.deepEqual(states, ['idle', 'pending', 'active', 'idle']);
});

test('ignores and releases an older request when the tab returns to view', async () => {
  const { states, requests, setActive, visibility } = fixture();
  visibility('hidden');
  setActive(true);
  assert.deepEqual(states, ['idle', 'hidden']);
  assert.equal(requests.length, 0);
  visibility('visible');
  visibility('hidden');
  visibility('visible');
  assert.equal(requests.length, 2);
  const current = new Sentinel();
  const stale = new Sentinel();
  requests[1].resolve(current);
  requests[0].resolve(stale);
  await Promise.resolve();
  assert.deepEqual(states, ['idle', 'hidden', 'pending', 'hidden', 'pending', 'active']);
  assert.equal(stale.releaseCalls, 1);
  assert.equal(current.releaseCalls, 0);
  visibility('hidden');
  assert.equal(current.releaseCalls, 1);
  assert.equal(states.at(-1), 'hidden');
});

test('releases a lock that arrives after work has already ended', async () => {
  const { states, requests, setActive } = fixture();
  setActive(true);
  setActive(false);
  const lock = new Sentinel();
  requests[0].resolve(lock);
  await Promise.resolve();
  assert.equal(lock.releaseCalls, 1);
  assert.deepEqual(states, ['idle', 'pending', 'idle']);
});

test('reports rejected or browser-released locks and retries on visibility return', async () => {
  const { states, requests, setActive, visibility } = fixture();
  setActive(true);
  requests[0].reject(new DOMException('Denied', 'NotAllowedError'));
  await Promise.resolve();
  assert.equal(states.at(-1), 'unavailable');
  setActive(true);
  assert.equal(requests.length, 1);
  visibility('hidden');
  visibility('visible');
  const lock = new Sentinel();
  requests[1].resolve(lock);
  await Promise.resolve();
  lock.interrupt();
  assert.equal(states.at(-1), 'unavailable');
  assert.equal(requests.length, 2);
  setActive(false);
  assert.equal(lock.releaseCalls, 0);
  assert.equal(states.at(-1), 'idle');
});

test('an unavailable API leaves work active with a reportable wake lock state', () => {
  const { states, setActive } = fixture({ supported: false });
  setActive(true);
  setActive(false);
  assert.deepEqual(states, ['idle', 'unavailable', 'idle']);
});
